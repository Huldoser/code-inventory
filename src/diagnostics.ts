import type { Inventory } from './model.ts';

/** Codes that describe ordinary dynamic code or a chosen option, which a correct project can always produce. */
const expected = new Set([
  'unresolved-call',
  'mutable-binding',
  // Reported by versions before 0.11.
  'accessor-dispatch',
  'dispatch-limit',
  'dynamic-module',
  'typecheck-skipped',
]);

/** Compiler errors that mean the scan lacks a file or type package it needs. */
const missingInputs = new Set([
  'TS2318', // Cannot find global type.
  'TS2688', // Cannot find type definition file.
  'TS2875', // Cannot find the module that JSX needs.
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
 * Errors that the compiler's parser reports for source and JSON configuration. The checker reports other codes from the
 * same ranges, such as TS1192 for a missing default export, and those are ordinary type errors.
 */
const syntaxErrors = new Set([
  1002, 1003, 1005, 1007, 1010, 1011, 1012, 1034, 1068, 1069, 1109, 1110, 1121, 1124, 1125, 1126, 1127, 1128, 1129,
  1130, 1131, 1132, 1134, 1135, 1136, 1137, 1138, 1139, 1140, 1142, 1144, 1145, 1146, 1160, 1161, 1177, 1178, 1179,
  1180, 1181, 1185, 1198, 1199, 1209, 1260, 1327, 1328, 1351, 1352, 1353, 1357, 1359, 1369, 1381, 1382, 1385, 1386,
  1387, 1388, 1389, 1390, 1433, 1434, 1435, 1436, 1437, 1438, 1439, 1440, 1441, 1442, 1443, 1472, 1477, 1478, 1487,
  1488, 1489, 1490, 2657, 2809, 5092, 6188, 6189, 17002, 17006, 17007, 17008, 17014, 17015, 17021, 18026, 18030,
]);

/**
 * Tell whether a diagnostic means that the scan itself is broken: source or configuration that doesn't parse, and
 * modules, type packages or files that can't be found. Type errors and deprecated compiler options aren't, because the
 * compiler reports them and the scan still resolves the code around them. A missing import has both a compiler error
 * and `unresolved-module`, and only the second one counts.
 */
export function isBlockingDiagnostic(code: string): boolean {
  if (expected.has(code)) return false;
  return !code.startsWith('TS') || missingInputs.has(code) || syntaxErrors.has(Number(code.slice(2)));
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
