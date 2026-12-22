import type { Inventory } from './model.ts';

/** Codes that describe ordinary dynamic code or a chosen option, which a correct project can always produce. */
const expected = new Set([
  'unresolved-call',
  'mutable-binding',
  // Reported by versions before 0.11.
  'accessor-dispatch',
  'dynamic-module',
  'typecheck-skipped',
]);

/** Compiler errors that mean the scan lacks a file or type package it needs. */
const missingInputs = new Set([
  'TS2318', // Cannot find global type.
  'TS2688', // Cannot find type definition file.
  'TS5012', // Cannot read file.
  'TS5014', // Failed to parse file.
  'TS5083', // Cannot read file, such as a missing "extends" target.
  'TS6053', // File not found.
  'TS18000', // Circular "extends".
  'TS18001', // Invalid path in "extends".
  'TS18002', // The "files" list is empty.
  'TS18003', // No inputs were found.
]);

/**
 * Tell whether a diagnostic means that the scan itself is broken: source or configuration that doesn't parse, and
 * modules, type packages or files that can't be found. Type errors and deprecated compiler options aren't, because the
 * compiler reports them and the scan still resolves the code around them. A missing import has both a compiler error
 * and `unresolved-module`, and only the second one counts.
 */
export function isBlockingDiagnostic(code: string): boolean {
  if (expected.has(code)) return false;
  return !code.startsWith('TS') || missingInputs.has(code) || /^TS1\d{3}$/.test(code);
}

export function blockingDiagnostics(diagnostics: Inventory['diagnostics']): Inventory['diagnostics'] {
  return diagnostics.filter((diagnostic) => isBlockingDiagnostic(diagnostic.code));
}

/** Count diagnostics by code, sorted by code. */
export function diagnosticCounts(diagnostics: Inventory['diagnostics']): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { code } of diagnostics) counts.set(code, (counts.get(code) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** One line that says how complete a report's analysis is, for text and Markdown output. */
export function analysisLine(report: Pick<Inventory, 'completeness' | 'diagnostics'>): string {
  const blocking = blockingDiagnostics(report.diagnostics).length;
  return (
    `Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics` +
    (blocking ? ` (${blocking} fail --strict)` : '')
  );
}
