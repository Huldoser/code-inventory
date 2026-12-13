import type { BaselineSummary } from './baseline.ts';
import { moduleCycles } from './cycles.ts';
import { compare } from './discovery.ts';
import { globMatcher } from './globs.ts';
import type { Inventory, Location, ModuleReference } from './model.ts';
import { escapeMarkdown } from './report.ts';

export interface BoundaryRule {
  name: string;
  from: string[];
  disallow: string[];
  allowTypeOnly?: boolean;
  message?: string;
}

export interface BoundariesConfig {
  rules?: BoundaryRule[];
  noCycles?: boolean;
  includeTypeOnlyCycles?: boolean;
}

export interface BoundaryViolation {
  rule: string;
  kind: 'forbidden-import' | 'cycle';
  from: string;
  to: string;
  specifier?: string;
  moduleKind?: ModuleReference['kind'];
  location: Location;
  files?: string[];
  path?: string[];
  message: string;
}

export interface BoundaryReport {
  schemaVersion: 1;
  kind: 'boundary-report';
  snapshotId: string;
  completeness: Inventory['completeness'];
  diagnostics: Inventory['diagnostics'];
  rulesChecked: number;
  violations: BoundaryViolation[];
  baseline?: BaselineSummary;
}

/** Check declarative module import boundary rules and optional cycle prohibitions against an inventory. */
export function checkBoundaries(inventory: Inventory, config: BoundariesConfig): BoundaryReport {
  const rules = config.rules ?? [];
  const seenNames = new Set<string>();
  for (const rule of rules) {
    const trimmed = rule.name.trim();
    if (!trimmed) throw new Error('Each boundary rule requires a non-empty "name".');
    if (seenNames.has(rule.name)) throw new Error(`Duplicate boundary rule name "${rule.name}".`);
    if (config.noCycles && rule.name === 'no-cycles') {
      throw new Error('Boundary rule name "no-cycles" is reserved when "noCycles" is enabled.');
    }
    seenNames.add(rule.name);
    if (!rule.from.length || rule.from.some((pattern) => !pattern.trim())) {
      throw new Error(`Boundary rule "${rule.name}" requires at least one non-empty "from" glob.`);
    }
    if (!rule.disallow.length || rule.disallow.some((pattern) => !pattern.trim())) {
      throw new Error(`Boundary rule "${rule.name}" requires at least one non-empty "disallow" glob.`);
    }
  }

  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
  const violations: BoundaryViolation[] = [];

  for (const rule of rules) {
    const matchFrom = globMatcher(rule.from);
    const matchDisallow = globMatcher(rule.disallow);
    for (const dep of inventory.modules) {
      if (rule.allowTypeOnly && dep.typeOnly) continue;
      if (!dep.resolvedFile || !analyzed.has(dep.location.file) || !analyzed.has(dep.resolvedFile)) continue;
      if (matchFrom(dep.location.file) && matchDisallow(dep.resolvedFile)) {
        violations.push({
          rule: rule.name,
          kind: 'forbidden-import',
          from: dep.location.file,
          to: dep.resolvedFile,
          specifier: dep.specifier,
          moduleKind: dep.kind,
          location: dep.location,
          message: rule.message ?? `${dep.location.file} must not import ${dep.resolvedFile} (rule: ${rule.name})`,
        });
      }
    }
  }

  if (config.noCycles) {
    const cycleReport = moduleCycles(inventory, { includeTypeOnly: Boolean(config.includeTypeOnlyCycles) });
    for (const cycle of cycleReport.cycles) {
      const edge =
        (cycle.path.length >= 2
          ? cycle.edges.find((candidate) => candidate.from === cycle.path[0] && candidate.to === cycle.path[1])
          : undefined) ?? cycle.edges[0]!;
      violations.push({
        rule: 'no-cycles',
        kind: 'cycle',
        from: edge.from,
        to: edge.to,
        specifier: edge.specifier,
        moduleKind: edge.kind,
        location: edge.location,
        files: cycle.files,
        path: cycle.path,
        message: `Circular module dependency: ${cycle.path.join(' → ')}`,
      });
    }
  }

  violations.sort(
    (a, b) =>
      compare(a.rule, b.rule) ||
      compare(a.from, b.from) ||
      compare(a.to, b.to) ||
      a.location.start - b.location.start ||
      compare(a.kind, b.kind),
  );

  return {
    schemaVersion: 1,
    kind: 'boundary-report',
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    rulesChecked: rules.length + (config.noCycles ? 1 : 0),
    violations,
  };
}

/** Render a boundary-check report as concise terminal summary text. */
export function boundariesText(report: BoundaryReport): string {
  const count = report.violations.length;
  const rulesLabel = report.rulesChecked === 1 ? '1 rule' : `${report.rulesChecked} rules`;
  const lines = [
    count === 0
      ? `No boundary violations found (${rulesLabel} checked).`
      : `${count} boundary ${count === 1 ? 'violation' : 'violations'} found (${rulesLabel} checked)`,
  ];
  for (const violation of report.violations) {
    const at = `${violation.location.file}:${violation.location.line}:${violation.location.column}`;
    lines.push(`- [${violation.rule}] ${at}: ${violation.message}`);
  }
  if (report.baseline) {
    lines.push(`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`);
  }
  lines.push(`Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`);
  return lines.join('\n') + '\n';
}

/** Render a boundary-check report as Markdown with escaped source strings. */
export function boundariesMarkdown(report: BoundaryReport): string {
  const lines = [
    '# Boundary check',
    '',
    `Snapshot: ${report.snapshotId}`,
    '',
    ...(report.baseline
      ? [`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`, '']
      : []),
    `Rules checked: ${report.rulesChecked}`,
    '',
    `Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`,
    '',
    '## Violations',
    '',
  ];
  if (!report.violations.length) {
    lines.push('No boundary violations found.');
  } else {
    for (const violation of report.violations) {
      const at = `${escapeMarkdown(violation.location.file)}:${violation.location.line}:${violation.location.column}`;
      lines.push(`- **${escapeMarkdown(violation.rule)}** (${at}): ${escapeMarkdown(violation.message)}`);
    }
  }
  lines.push(
    '',
    '## Diagnostics',
    '',
    ...(report.diagnostics.length
      ? report.diagnostics.map(
          (diagnostic) =>
            `- ${escapeMarkdown(diagnostic.code)}${diagnostic.location ? ` at ${escapeMarkdown(diagnostic.location.file)}:${diagnostic.location.line}` : ''}: ${escapeMarkdown(diagnostic.message)}`,
        )
      : ['No diagnostics.']),
    '',
  );
  return lines.join('\n');
}
