import { compare } from './discovery.ts';
import type { CodeSymbol, Finding, Inventory } from './model.ts';
import { findings } from './query.ts';
import { escapeMarkdown } from './report.ts';

export interface DiffFinding {
  symbol: CodeSymbol;
  kind: Finding['kind'];
  message: string;
  uncertainty: boolean;
}

export interface DiagnosticDelta {
  code: string;
  before: number;
  after: number;
  delta: number;
}

export interface InventoryDiff {
  schemaVersion: 1;
  kind: 'inventory-diff';
  before: { snapshotId: string; completeness: Inventory['completeness']; diagnostics: number };
  after: { snapshotId: string; completeness: Inventory['completeness']; diagnostics: number };
  files: { added: string[]; removed: string[]; modified: string[] };
  symbols: { added: CodeSymbol[]; removed: CodeSymbol[] };
  exports: { added: string[]; removed: string[] };
  findings: { added: DiffFinding[]; removed: DiffFinding[] };
  diagnostics: DiagnosticDelta[];
}

function normalizeName(name: string): string {
  return /^<anonymous@[^>]+>$/.test(name) ? '<anonymous>' : name;
}

function compareSymbol(left: CodeSymbol, right: CodeSymbol): number {
  return (
    compare(left.location.file, right.location.file) ||
    left.location.start - right.location.start ||
    left.location.end - right.location.end ||
    compare(left.kind, right.kind) ||
    compare(left.name, right.name) ||
    compare(left.id, right.id)
  );
}

function compareDiffFinding(left: DiffFinding, right: DiffFinding): number {
  return compareSymbol(left.symbol, right.symbol) || compare(left.kind, right.kind);
}

function stableSymbolKey(symbol: CodeSymbol, byId: Map<string, CodeSymbol>): string {
  const containerChain: string[] = [];
  const seen = new Set<string>([symbol.id]);
  let currentId = symbol.containerId;
  while (currentId !== null && !seen.has(currentId)) {
    seen.add(currentId);
    const container = byId.get(currentId);
    if (!container) break;
    containerChain.push(normalizeName(container.name));
    currentId = container.containerId;
  }
  containerChain.reverse();
  return JSON.stringify([symbol.location.file, containerChain, symbol.kind, normalizeName(symbol.name)]);
}

function groupByKey<T>(items: T[], keyOf: (item: T) => string, sortItems: (a: T, b: T) => number): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  for (const group of groups.values()) {
    group.sort(sortItems);
  }
  return groups;
}

function diffGrouped<T>(
  beforeGroups: Map<string, T[]>,
  afterGroups: Map<string, T[]>,
  sortResult: (a: T, b: T) => number,
): { added: T[]; removed: T[] } {
  const added: T[] = [];
  const removed: T[] = [];
  const keys = new Set([...beforeGroups.keys(), ...afterGroups.keys()]);
  for (const key of keys) {
    const beforeItems = beforeGroups.get(key) ?? [];
    const afterItems = afterGroups.get(key) ?? [];
    const paired = Math.min(beforeItems.length, afterItems.length);
    for (let i = paired; i < afterItems.length; i++) added.push(afterItems[i]!);
    for (let i = paired; i < beforeItems.length; i++) removed.push(beforeItems[i]!);
  }
  added.sort(sortResult);
  removed.sort(sortResult);
  return { added, removed };
}

function countDiagnostics(inventory: Inventory): Map<string, number> {
  const counts = new Map<string, number>();
  for (const diagnostic of inventory.diagnostics) {
    counts.set(diagnostic.code, (counts.get(diagnostic.code) ?? 0) + 1);
  }
  return counts;
}

function toDiffFindings(inventory: Inventory, byId: Map<string, CodeSymbol>): DiffFinding[] {
  const result: DiffFinding[] = [];
  for (const finding of findings(inventory)) {
    const symbol = byId.get(finding.symbolId);
    if (!symbol) continue;
    result.push({
      symbol,
      kind: finding.kind,
      message: finding.message,
      uncertainty: finding.uncertainty,
    });
  }
  return result;
}

/** Compare two schemaVersion 1 inventory snapshots using stable structural symbol matching. */
export function diffInventories(before: Inventory, after: Inventory): InventoryDiff {
  const beforeFiles = new Map(
    before.files.filter((file) => file.status === 'analyzed').map((file) => [file.path, file.hash]),
  );
  const afterFiles = new Map(
    after.files.filter((file) => file.status === 'analyzed').map((file) => [file.path, file.hash]),
  );
  const filesAdded: string[] = [];
  const filesRemoved: string[] = [];
  const filesModified: string[] = [];
  for (const [path, hash] of afterFiles) {
    const previousHash = beforeFiles.get(path);
    if (previousHash === undefined) filesAdded.push(path);
    else if (previousHash !== hash) filesModified.push(path);
  }
  for (const path of beforeFiles.keys()) {
    if (!afterFiles.has(path)) filesRemoved.push(path);
  }
  filesAdded.sort(compare);
  filesRemoved.sort(compare);
  filesModified.sort(compare);

  const beforeById = new Map(before.symbols.map((symbol) => [symbol.id, symbol]));
  const afterById = new Map(after.symbols.map((symbol) => [symbol.id, symbol]));
  const beforeSymbolGroups = groupByKey(before.symbols, (symbol) => stableSymbolKey(symbol, beforeById), compareSymbol);
  const afterSymbolGroups = groupByKey(after.symbols, (symbol) => stableSymbolKey(symbol, afterById), compareSymbol);
  const symbolsDiff = diffGrouped(beforeSymbolGroups, afterSymbolGroups, compareSymbol);

  const beforeExports = new Set(before.exports.map((entry) => `${entry.file}#${entry.name}`));
  const afterExports = new Set(after.exports.map((entry) => `${entry.file}#${entry.name}`));
  const exportsAdded = [...afterExports].filter((entry) => !beforeExports.has(entry)).sort(compare);
  const exportsRemoved = [...beforeExports].filter((entry) => !afterExports.has(entry)).sort(compare);

  const beforeFindingGroups = groupByKey(
    toDiffFindings(before, beforeById),
    (item) => JSON.stringify([stableSymbolKey(item.symbol, beforeById), item.kind]),
    compareDiffFinding,
  );
  const afterFindingGroups = groupByKey(
    toDiffFindings(after, afterById),
    (item) => JSON.stringify([stableSymbolKey(item.symbol, afterById), item.kind]),
    compareDiffFinding,
  );
  const findingsDiff = diffGrouped(beforeFindingGroups, afterFindingGroups, compareDiffFinding);

  const beforeDiag = countDiagnostics(before);
  const afterDiag = countDiagnostics(after);
  const diagCodes = [...new Set([...beforeDiag.keys(), ...afterDiag.keys()])].sort(compare);
  const diagnostics: DiagnosticDelta[] = [];
  for (const code of diagCodes) {
    const beforeCount = beforeDiag.get(code) ?? 0;
    const afterCount = afterDiag.get(code) ?? 0;
    if (beforeCount !== afterCount) {
      diagnostics.push({ code, before: beforeCount, after: afterCount, delta: afterCount - beforeCount });
    }
  }

  return {
    schemaVersion: 1,
    kind: 'inventory-diff',
    before: {
      snapshotId: before.snapshotId,
      completeness: before.completeness,
      diagnostics: before.diagnostics.length,
    },
    after: {
      snapshotId: after.snapshotId,
      completeness: after.completeness,
      diagnostics: after.diagnostics.length,
    },
    files: { added: filesAdded, removed: filesRemoved, modified: filesModified },
    symbols: symbolsDiff,
    exports: { added: exportsAdded, removed: exportsRemoved },
    findings: findingsDiff,
    diagnostics,
  };
}

function hasDifferences(diff: InventoryDiff): boolean {
  return (
    diff.files.added.length > 0 ||
    diff.files.removed.length > 0 ||
    diff.files.modified.length > 0 ||
    diff.symbols.added.length > 0 ||
    diff.symbols.removed.length > 0 ||
    diff.exports.added.length > 0 ||
    diff.exports.removed.length > 0 ||
    diff.findings.added.length > 0 ||
    diff.findings.removed.length > 0 ||
    diff.diagnostics.length > 0
  );
}

function formatDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

/** Render a concise terminal summary of an inventory diff. */
export function diffText(diff: InventoryDiff): string {
  const lines = [
    'Inventory diff',
    `Before: ${diff.before.snapshotId} (${diff.before.completeness}; ${diff.before.diagnostics} diagnostics)`,
    `After: ${diff.after.snapshotId} (${diff.after.completeness}; ${diff.after.diagnostics} diagnostics)`,
  ];
  if (!hasDifferences(diff)) {
    lines.push('No differences.');
    return lines.join('\n') + '\n';
  }
  lines.push(`Files: +${diff.files.added.length} -${diff.files.removed.length} ~${diff.files.modified.length}`);
  for (const file of diff.files.added) lines.push(`  + ${file}`);
  for (const file of diff.files.removed) lines.push(`  - ${file}`);
  for (const file of diff.files.modified) lines.push(`  ~ ${file}`);

  lines.push(`Symbols: +${diff.symbols.added.length} -${diff.symbols.removed.length}`);
  for (const symbol of diff.symbols.added) {
    lines.push(`  + ${symbol.kind} ${symbol.name} (${symbol.location.file}:${symbol.location.line})`);
  }
  for (const symbol of diff.symbols.removed) {
    lines.push(`  - ${symbol.kind} ${symbol.name} (${symbol.location.file}:${symbol.location.line})`);
  }

  lines.push(`Exports: +${diff.exports.added.length} -${diff.exports.removed.length}`);
  for (const entry of diff.exports.added) lines.push(`  + ${entry}`);
  for (const entry of diff.exports.removed) lines.push(`  - ${entry}`);

  lines.push(`Findings: +${diff.findings.added.length} -${diff.findings.removed.length}`);
  for (const finding of diff.findings.added) {
    lines.push(
      `  + ${finding.kind}: ${finding.symbol.name} (${finding.symbol.location.file}:${finding.symbol.location.line})${finding.uncertainty ? ' [partial]' : ''}`,
    );
  }
  for (const finding of diff.findings.removed) {
    lines.push(
      `  - ${finding.kind}: ${finding.symbol.name} (${finding.symbol.location.file}:${finding.symbol.location.line})${finding.uncertainty ? ' [partial]' : ''}`,
    );
  }

  lines.push(`Diagnostics: ${diff.diagnostics.length} changed`);
  for (const entry of diff.diagnostics) {
    lines.push(`  ${entry.code}: ${entry.before} → ${entry.after} (${formatDelta(entry.delta)})`);
  }
  return lines.join('\n') + '\n';
}

/** Render an inventory diff as Markdown suitable for pull request comments or CI summaries. */
export function diffMarkdown(diff: InventoryDiff): string {
  const fileLines = [
    ...diff.files.added.map((file) => `- Added: ${escapeMarkdown(file)}`),
    ...diff.files.removed.map((file) => `- Removed: ${escapeMarkdown(file)}`),
    ...diff.files.modified.map((file) => `- Modified: ${escapeMarkdown(file)}`),
  ];
  const symbolLines = [
    ...diff.symbols.added.map(
      (symbol) =>
        `- Added: ${symbol.kind} ${escapeMarkdown(symbol.name)} (${escapeMarkdown(symbol.location.file)}:${symbol.location.line})`,
    ),
    ...diff.symbols.removed.map(
      (symbol) =>
        `- Removed: ${symbol.kind} ${escapeMarkdown(symbol.name)} (${escapeMarkdown(symbol.location.file)}:${symbol.location.line})`,
    ),
  ];
  const exportLines = [
    ...diff.exports.added.map((entry) => `- Added: ${escapeMarkdown(entry)}`),
    ...diff.exports.removed.map((entry) => `- Removed: ${escapeMarkdown(entry)}`),
  ];
  const findingLines = [
    ...diff.findings.added.map(
      (finding) =>
        `- Added (${finding.kind}): ${escapeMarkdown(finding.symbol.name)} (${escapeMarkdown(finding.symbol.location.file)}:${finding.symbol.location.line}) — ${escapeMarkdown(finding.message)}${finding.uncertainty ? ' Analysis has unresolved evidence.' : ''}`,
    ),
    ...diff.findings.removed.map(
      (finding) =>
        `- Resolved (${finding.kind}): ${escapeMarkdown(finding.symbol.name)} (${escapeMarkdown(finding.symbol.location.file)}:${finding.symbol.location.line}) — ${escapeMarkdown(finding.message)}${finding.uncertainty ? ' Analysis has unresolved evidence.' : ''}`,
    ),
  ];
  const diagnosticLines = diff.diagnostics.length
    ? [
        '| Code | Before | After | Delta |',
        '| --- | ---: | ---: | ---: |',
        ...diff.diagnostics.map(
          (entry) =>
            `| ${escapeMarkdown(entry.code)} | ${entry.before} | ${entry.after} | ${formatDelta(entry.delta)} |`,
        ),
      ]
    : ['No diagnostic changes.'];

  return [
    '# Inventory diff',
    '',
    `- Before: ${escapeMarkdown(diff.before.snapshotId)} (${diff.before.completeness}; ${diff.before.diagnostics} diagnostics)`,
    `- After: ${escapeMarkdown(diff.after.snapshotId)} (${diff.after.completeness}; ${diff.after.diagnostics} diagnostics)`,
    '',
    '| Category | Added | Removed | Modified |',
    '| --- | ---: | ---: | ---: |',
    `| Files | ${diff.files.added.length} | ${diff.files.removed.length} | ${diff.files.modified.length} |`,
    `| Symbols | ${diff.symbols.added.length} | ${diff.symbols.removed.length} | — |`,
    `| Exports | ${diff.exports.added.length} | ${diff.exports.removed.length} | — |`,
    `| Findings | ${diff.findings.added.length} | ${diff.findings.removed.length} | — |`,
    `| Diagnostic codes | — | — | ${diff.diagnostics.length} |`,
    '',
    '## Files',
    '',
    ...(fileLines.length ? fileLines : ['No file changes.']),
    '',
    '## Symbols',
    '',
    ...(symbolLines.length ? symbolLines : ['No symbol changes.']),
    '',
    '## Exports',
    '',
    ...(exportLines.length ? exportLines : ['No export changes.']),
    '',
    '## Findings',
    '',
    ...(findingLines.length ? findingLines : ['No finding changes.']),
    '',
    '## Diagnostics',
    '',
    ...diagnosticLines,
    '',
  ].join('\n');
}
