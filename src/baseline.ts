import { readFileSync } from 'node:fs';
import type { BoundaryReport, BoundaryViolation } from './boundaries.ts';
import type { ModuleCycle, ModuleCyclesReport } from './cycles.ts';
import type { DependencyAuditReport, PackageDependencyAudit } from './deps.ts';
import { compare } from './discovery.ts';

export interface BaselineSummary {
  snapshotId: string;
  suppressed: number;
}

export type BaselineReportKind = 'boundary-report' | 'module-cycles' | 'dependency-audit';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read and validate a saved schemaVersion 1 report file to use as a baseline. */
export function loadBaselineReport(filePath: string, expectedKind: 'boundary-report'): BoundaryReport;
export function loadBaselineReport(filePath: string, expectedKind: 'module-cycles'): ModuleCyclesReport;
export function loadBaselineReport(filePath: string, expectedKind: 'dependency-audit'): DependencyAuditReport;
export function loadBaselineReport(
  filePath: string,
  expectedKind: BaselineReportKind,
): BoundaryReport | ModuleCyclesReport | DependencyAuditReport {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `Could not read baseline file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in baseline file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(data)) {
    throw new Error(`${filePath} is not a code-inventory report object.`);
  }
  if (data.schemaVersion !== 1) {
    throw new Error(
      data.schemaVersion === undefined
        ? `${filePath} is missing schemaVersion; expected a schemaVersion 1 "${expectedKind}" report.`
        : `Unsupported schemaVersion ${String(data.schemaVersion)} in ${filePath}; expected 1.`,
    );
  }
  if (data.kind !== expectedKind) {
    const actual = typeof data.kind === 'string' ? `"${data.kind}" report` : 'full inventory or unknown report';
    throw new Error(`${filePath} is a ${actual}; expected a schemaVersion 1 "${expectedKind}" report.`);
  }
  if (typeof data.snapshotId !== 'string') {
    throw new Error(`${filePath} is missing a valid snapshotId.`);
  }
  if (expectedKind === 'boundary-report') {
    if (!Array.isArray(data.violations)) {
      throw new Error(`${filePath} is not a valid boundary-report baseline (missing "violations" array).`);
    }
    return data as unknown as BoundaryReport;
  }
  if (expectedKind === 'module-cycles') {
    if (!Array.isArray(data.cycles)) {
      throw new Error(`${filePath} is not a valid module-cycles baseline (missing "cycles" array).`);
    }
    return data as unknown as ModuleCyclesReport;
  }
  if (!Array.isArray(data.packages)) {
    throw new Error(`${filePath} is not a valid dependency-audit baseline (missing "packages" array).`);
  }
  return data as unknown as DependencyAuditReport;
}

function boundaryViolationKey(violation: BoundaryViolation): string {
  if (violation.kind === 'cycle') {
    const files = violation.files?.length
      ? [...new Set(violation.files)].sort(compare)
      : violation.path?.length
        ? [...new Set(violation.path)].sort(compare)
        : [violation.from, violation.to].sort(compare);
    return `cycle\0${violation.rule}\0${files.join('\0')}`;
  }
  return `import\0${violation.rule}\0${violation.from}\0${violation.to}\0${violation.specifier ?? ''}\0${violation.moduleKind ?? ''}`;
}

/**
 * Filter a boundary report against a saved baseline boundary report, retaining only newly introduced violations.
 * Matches violations structurally (independent of line numbers) using multiset counting for repeated imports.
 */
export function filterBoundariesBaseline(report: BoundaryReport, baseline: BoundaryReport): BoundaryReport {
  const counts = new Map<string, number>();
  for (const violation of baseline.violations) {
    const key = boundaryViolationKey(violation);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let suppressed = 0;
  const violations: BoundaryViolation[] = [];
  for (const violation of report.violations) {
    const key = boundaryViolationKey(violation);
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) {
      counts.set(key, remaining - 1);
      suppressed++;
    } else {
      violations.push(violation);
    }
  }
  return {
    ...report,
    violations,
    baseline: {
      snapshotId: baseline.snapshotId,
      suppressed,
    },
  };
}

function moduleCycleKey(cycle: ModuleCycle): string {
  return [...cycle.files].sort(compare).join('\0');
}

/**
 * Filter a module cycles report against a saved baseline cycles report, retaining only newly introduced or expanded cycles.
 */
export function filterCyclesBaseline(report: ModuleCyclesReport, baseline: ModuleCyclesReport): ModuleCyclesReport {
  const baselineKeys = new Set(baseline.cycles.map(moduleCycleKey));
  let suppressed = 0;
  const cycles: ModuleCycle[] = [];
  for (const cycle of report.cycles) {
    if (baselineKeys.has(moduleCycleKey(cycle))) {
      suppressed++;
    } else {
      cycles.push(cycle);
    }
  }
  return {
    ...report,
    cycles,
    baseline: {
      snapshotId: baseline.snapshotId,
      suppressed,
    },
  };
}

/**
 * Filter a dependency audit report against a saved baseline dependency audit report, retaining only newly introduced
 * unlisted imports, production runtime imports of devDependencies, and declared packages without static imports.
 */
export function filterDepsBaseline(
  report: DependencyAuditReport,
  baseline: DependencyAuditReport,
): DependencyAuditReport {
  const unlistedKeys = new Set<string>();
  const devInProdKeys = new Set<string>();
  const noStaticKeys = new Set<string>();
  for (const pkg of baseline.packages) {
    for (const item of pkg.unlisted) unlistedKeys.add(`${pkg.manifest}\0${item.name}`);
    for (const item of pkg.devInProduction) devInProdKeys.add(`${pkg.manifest}\0${item.name}`);
    for (const item of pkg.noStaticImports) noStaticKeys.add(`${pkg.manifest}\0${item.section}\0${item.name}`);
  }
  let suppressed = 0;
  const packages: PackageDependencyAudit[] = report.packages.map((pkg) => {
    const unlisted = pkg.unlisted.filter((item) => {
      if (unlistedKeys.has(`${pkg.manifest}\0${item.name}`)) {
        suppressed++;
        return false;
      }
      return true;
    });
    const devInProduction = pkg.devInProduction.filter((item) => {
      if (devInProdKeys.has(`${pkg.manifest}\0${item.name}`)) {
        suppressed++;
        return false;
      }
      return true;
    });
    const noStaticImports = pkg.noStaticImports.filter((item) => {
      if (noStaticKeys.has(`${pkg.manifest}\0${item.section}\0${item.name}`)) {
        suppressed++;
        return false;
      }
      return true;
    });
    return {
      ...pkg,
      unlisted,
      devInProduction,
      noStaticImports,
    };
  });
  return {
    ...report,
    packages,
    baseline: {
      snapshotId: baseline.snapshotId,
      suppressed,
    },
  };
}
