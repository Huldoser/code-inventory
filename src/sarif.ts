import manifest from '../package.json' with { type: 'json' };
import type { BoundaryReport } from './boundaries.ts';
import type { ModuleCyclesReport } from './cycles.ts';
import type { DependencyAuditReport } from './deps.ts';
import { compare } from './discovery.ts';
import type { Inventory, Location } from './model.ts';
import { findings } from './query.ts';

export interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string };
    region?: { startLine: number; startColumn?: number };
  };
}

export interface SarifRule {
  id: string;
  shortDescription: { text: string };
}

export interface SarifResult {
  ruleId: string;
  level: 'error' | 'warning' | 'note';
  message: { text: string };
  locations?: SarifLocation[];
}

export interface SarifLog {
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json';
  version: '2.1.0';
  runs: [
    {
      tool: {
        driver: {
          name: 'code-inventory';
          version: string;
          informationUri: string;
          rules: SarifRule[];
        };
      };
      results: SarifResult[];
    },
  ];
}

function encodeSarifUri(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function sarifLocation(location: Location): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri: encodeSarifUri(location.file) },
      region: {
        startLine: Math.max(1, location.line),
        startColumn: Math.max(1, location.column),
      },
    },
  };
}

function buildSarif(rulesMap: Map<string, string>, results: SarifResult[]): SarifLog {
  const rules: SarifRule[] = Array.from(rulesMap, ([id, text]) => ({
    id,
    shortDescription: { text },
  })).sort((a, b) => compare(a.id, b.id));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'code-inventory',
            version: manifest.version,
            informationUri: manifest.homepage,
            rules,
          },
        },
        results,
      },
    ],
  };
}

/** Render scan findings and diagnostics as a SARIF 2.1.0 log for GitHub Code Scanning and CI tools. */
export function inventorySarif(inventory: Inventory): SarifLog {
  const rules = new Map<string, string>();
  const results: SarifResult[] = [];
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));

  for (const finding of findings(inventory)) {
    const symbol = byId.get(finding.symbolId);
    if (!symbol) continue;
    if (finding.kind === 'no-references-found') {
      rules.set(finding.kind, 'Declaration has no references found in analyzed source.');
    } else {
      rules.set(finding.kind, 'Exported declaration has no local usage found in analyzed source.');
    }
    results.push({
      ruleId: finding.kind,
      level: 'note',
      message: {
        text: `${symbol.kind} ${symbol.name}: ${finding.message}${finding.uncertainty ? ' Analysis has unresolved evidence.' : ''}`,
      },
      locations: [sarifLocation(symbol.location)],
    });
  }

  for (const diagnostic of inventory.diagnostics) {
    if (!rules.has(diagnostic.code)) {
      rules.set(diagnostic.code, `Analysis diagnostic (${diagnostic.code}).`);
    }
    results.push({
      ruleId: diagnostic.code,
      level: 'warning',
      message: { text: diagnostic.message },
      ...(diagnostic.location ? { locations: [sarifLocation(diagnostic.location)] } : {}),
    });
  }

  return buildSarif(rules, results);
}

/** Render module dependency cycles as a SARIF 2.1.0 log. */
export function cyclesSarif(report: ModuleCyclesReport): SarifLog {
  const rules = new Map<string, string>();
  const results: SarifResult[] = [];
  for (const cycle of report.cycles) {
    rules.set('module-cycle', 'Circular module dependency detected among analyzed source files.');
    const edge =
      (cycle.path.length >= 2
        ? cycle.edges.find((candidate) => candidate.from === cycle.path[0] && candidate.to === cycle.path[1])
        : undefined) ?? cycle.edges[0];
    results.push({
      ruleId: 'module-cycle',
      level: 'warning',
      message: { text: `Circular module dependency: ${cycle.path.join(' → ')}` },
      ...(edge ? { locations: [sarifLocation(edge.location)] } : {}),
    });
  }
  return buildSarif(rules, results);
}

/** Render architecture boundary violations as a SARIF 2.1.0 log. */
export function boundariesSarif(report: BoundaryReport): SarifLog {
  const rules = new Map<string, string>();
  const results: SarifResult[] = [];
  for (const violation of report.violations) {
    if (!rules.has(violation.rule)) {
      rules.set(
        violation.rule,
        violation.kind === 'cycle'
          ? 'Circular module dependency prohibited by boundary configuration.'
          : `Import prohibited by boundary rule "${violation.rule}".`,
      );
    }
    results.push({
      ruleId: violation.rule,
      level: 'error',
      message: { text: violation.message },
      locations: [sarifLocation(violation.location)],
    });
  }
  return buildSarif(rules, results);
}

/** Render static package dependency audit findings as a SARIF 2.1.0 log. */
export function depsSarif(report: DependencyAuditReport): SarifLog {
  const rules = new Map<string, string>();
  const results: SarifResult[] = [];
  for (const pkg of report.packages) {
    for (const item of pkg.unlisted) {
      rules.set('unlisted-dependency', 'External package is imported in source but missing from package.json.');
      for (const site of item.sites) {
        results.push({
          ruleId: 'unlisted-dependency',
          level: 'error',
          message: {
            text: `Package "${item.name}" is imported via "${site.specifier}" but not listed in ${pkg.manifest}.`,
          },
          locations: [sarifLocation(site.location)],
        });
      }
    }
    for (const item of pkg.devInProduction) {
      rules.set(
        'dev-dependency-in-production',
        'Package declared only in devDependencies is imported at runtime from production-scoped code.',
      );
      for (const site of item.sites) {
        results.push({
          ruleId: 'dev-dependency-in-production',
          level: 'warning',
          message: {
            text: `devDependency "${item.name}" is imported at runtime from production code (${pkg.manifest}).`,
          },
          locations: [sarifLocation(site.location)],
        });
      }
    }
    for (const item of pkg.noStaticImports) {
      rules.set(
        'dependency-no-static-imports',
        'Declared package has no static source imports found in analyzed files.',
      );
      results.push({
        ruleId: 'dependency-no-static-imports',
        level: 'note',
        message: {
          text: `Declared ${item.section} entry "${item.name}" in ${pkg.manifest} has no static source imports found.`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: encodeSarifUri(pkg.manifest) },
              region: { startLine: 1 },
            },
          },
        ],
      });
    }
  }
  return buildSarif(rules, results);
}
