import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analysisLine } from './diagnostics.ts';
import { sourceExtension } from './discovery.ts';
import type { CodeSymbol, Inventory, Reference } from './model.ts';
import { diagnosticsMarkdown, escapeMarkdown } from './report.ts';
import { shortestPaths } from './search.ts';

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

type DiffNote =
  | { kind: 'removed-lines' | 'outside-declaration'; file: string; first: number; last: number }
  | { kind: 'deleted-file' | 'no-hunks'; file: string }
  | { kind: 'renamed-file'; from: string; file: string }
  | { kind: 'outside-scan'; file: string; reason: string };

function noteText(note: DiffNote): string {
  switch (note.kind) {
    case 'deleted-file':
      return 'Deleted file: ' + note.file;
    case 'no-hunks':
      return 'No text hunks: ' + note.file;
    case 'renamed-file':
      return 'Renamed file: ' + note.from + ' → ' + note.file;
    case 'outside-scan':
      return 'Outside scan: ' + note.file + ' (' + note.reason + ')';
    case 'removed-lines':
    case 'outside-declaration':
      return (
        (note.kind === 'removed-lines' ? 'Removed base lines: ' : 'Outside a declaration: ') +
        note.file +
        ':' +
        range(note.first, note.last)
      );
  }
}

function range(first: number, last: number): string {
  return first === last ? String(first) : `${first}-${last}`;
}

/** Check the part of a changed line belonging to the parent between nested declaration spans. */
function ownsText(source: string, parent: CodeSymbol, children: CodeSymbol[], start: number, end: number): boolean {
  let cursor = Math.max(start, parent.location.start);
  const limit = Math.min(end, parent.location.end);
  for (const child of children) {
    if (source.slice(cursor, Math.min(limit, child.location.start)).trim()) return true;
    cursor = Math.max(cursor, child.location.end);
  }
  return Boolean(source.slice(cursor, limit).trim());
}

/** Intersect Git's LF-delimited lines with the compiler's end-exclusive UTF-16 spans. */
function mapHunks(
  patch: string,
  file: string,
  source: string,
  declarations: CodeSymbol[],
  changed: Set<CodeSymbol>,
  notes: DiffNote[],
): void {
  const starts = [0];
  for (const newline of source.matchAll(/\n/g)) starts.push(newline.index + 1);
  declarations.sort((a, b) => a.location.start - b.location.start);
  let next = 0;
  let active: CodeSymbol[] = [];
  let hunks = 0;
  for (const hunk of patch.matchAll(/(?:^|\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/g)) {
    hunks++;
    const oldStart = Number(hunk[1]);
    const oldCount = Number(hunk[2] ?? 1);
    const first = Number(hunk[3]);
    const count = Number(hunk[4] ?? 1);
    if (oldCount) notes.push({ kind: 'removed-lines', file, first: oldStart, last: oldStart + oldCount - 1 });
    let outsideStart: number | undefined;
    // A pure deletion has a zero-width position between two surviving lines.
    for (let line = first; line < first + Math.max(1, count); line++) {
      const start = starts[count ? line - 1 : line] ?? source.length;
      const end = count ? (starts[line] ?? source.length) : start;
      while (next < declarations.length && declarations[next]!.location.start < end) {
        active.push(declarations[next++]!);
      }
      active = active.filter((symbol) => symbol.location.end > start);
      const children = groupBy(active, (symbol) => symbol.containerId);
      for (const symbol of active) {
        const nested = children.get(symbol.id);
        if (!nested || ownsText(source, symbol, nested, start, end)) changed.add(symbol);
      }
      if (count && !active.length) outsideStart ??= line;
      if (outsideStart !== undefined && (active.length || line === first + count - 1)) {
        notes.push({ kind: 'outside-declaration', file, first: outsideStart, last: active.length ? line - 1 : line });
        outsideStart = undefined;
      }
    }
  }
  if (!hunks) notes.push({ kind: 'no-hunks', file });
}

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function referenceGroups(references: Reference[], byId: Map<string, CodeSymbol>): { label: string; sites: string[] }[] {
  const groups = new Map<string, { label: string; sites: string[] }>();
  for (const ref of references) {
    const { file, line, column } = ref.location;
    const caller = ref.callerId ? byId.get(ref.callerId) : undefined;
    const container = caller?.containerId ? byId.get(caller.containerId) : undefined;
    const label =
      ref.scope === 'test' ? file : caller ? [container?.name, caller.name].filter(Boolean).join('.') : file;
    const key = ref.scope === 'test' ? file : (ref.callerId ?? file);
    let group = groups.get(key);
    if (!group) {
      group = { label: `[${ref.scope}] ${label}`, sites: [] };
      groups.set(key, group);
    }
    group.sites.push(`${ref.dispatch ? `${ref.dispatch} ` : ''}${ref.kind} ${file}:${line}:${column}`);
  }
  return Array.from(groups.values());
}

/** For each test file that reaches the target, find a shortest path with the fewest possible calls. */
function testPaths(target: string, byTarget: Map<string, Reference[]>) {
  const callsTo = (id: string) =>
    (byTarget.get(id) ?? []).filter(({ kind }) => kind === 'call' || kind === 'construct' || kind === 'jsx');
  const found = shortestPaths([target], (id) =>
    callsTo(id).flatMap((ref) => (ref.callerId ? [{ to: ref.callerId, via: ref, possible: !!ref.dispatch }] : [])),
  );
  const tests = new Map<string, { ref: Reference; depth: number; possible: number }>();
  for (const [id, step] of found) {
    for (const ref of callsTo(id)) {
      if (ref.scope !== 'test') continue;
      const possible = step.possible + (ref.dispatch ? 1 : 0);
      const best = tests.get(ref.location.file);
      if (best && (best.depth < step.depth || best.possible <= possible)) continue;
      tests.set(ref.location.file, { ref, depth: step.depth, possible });
    }
  }
  return Array.from(tests, ([file, { ref }]) => {
    const path = [ref];
    for (let step = found.get(ref.targetId)!.via; step; step = found.get(step.targetId)!.via) path.push(step);
    return { file, path };
  });
}

function resolveDiffTrees(directory: string, revision: string): { baseTree: string; headTree?: string } {
  const resolveTree = (rev: string): string => {
    if (!rev || rev.startsWith('-')) throw new Error(`Invalid Git revision for --changed-since: ${revision}`);
    return git(directory, 'rev-parse', '--verify', '--end-of-options', rev + '^{tree}').trim();
  };
  if (revision.includes('...')) {
    const parts = revision.split('...');
    if (parts.length !== 2) throw new Error(`Invalid Git revision range for --changed-since: ${revision}`);
    const left = parts[0] || 'HEAD';
    const right = parts[1] || 'HEAD';
    if (left.startsWith('-') || right.startsWith('-')) {
      throw new Error(`Invalid Git revision range for --changed-since: ${revision}`);
    }
    const headTree = resolveTree(right);
    const mergeBase = git(directory, 'merge-base', left, right).trim();
    const baseTree = resolveTree(mergeBase);
    return { baseTree, headTree };
  }
  if (revision.includes('..')) {
    const parts = revision.split('..');
    if (parts.length !== 2) throw new Error(`Invalid Git revision range for --changed-since: ${revision}`);
    const left = parts[0] || 'HEAD';
    const right = parts[1] || 'HEAD';
    return { baseTree: resolveTree(left), headTree: resolveTree(right) };
  }
  return { baseTree: resolveTree(revision) };
}

/**
 * Compare a Git revision against the tracked working tree, or compare a `base..head` / `base...head` commit range,
 * resolving references in the provided inventory.
 */
export function changeImpact(directory: string, base: string, inventory: Inventory) {
  if (!base) throw new Error('Provide a Git revision for --changed-since.');
  const { baseTree, headTree } = resolveDiffTrees(directory, base);
  const diff = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '-M', '--no-color'];
  const rangeArgs = headTree ? [baseTree, headTree] : [baseTree];
  const rawFields = git(directory, ...diff, '--name-status', '-z', ...rangeArgs, '--', '.');
  const fields = rawFields ? rawFields.split('\0') : [];
  const prefix = headTree ? git(directory, 'rev-parse', '--show-prefix').replace(/\r?\n$/, '') : '';
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const filesByLowerPath = new Map<string, (typeof inventory.files)[number] | null>();
  for (const file of inventory.files) {
    const lower = file.path.toLowerCase();
    filesByLowerPath.set(lower, filesByLowerPath.has(lower) ? null : file);
  }
  const findFile = (path: string) => files.get(path) ?? filesByLowerPath.get(path.toLowerCase()) ?? undefined;
  const symbolsByFile = groupBy(inventory.symbols, (symbol) => symbol.location.file);
  const changed = new Set<CodeSymbol>();
  const notes: DiffNote[] = [];

  function readFileIfExists(filePath: string): string | undefined {
    if (!existsSync(filePath)) return undefined;
    try {
      return readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  function readTargetSource(path: string, canonicalPath: string): string {
    if (headTree) {
      return git(directory, 'show', `${headTree}:${prefix}${path}`);
    }
    const source = readFileIfExists(resolve(directory, path)) ?? readFileIfExists(resolve(directory, canonicalPath));
    if (source === undefined) throw new Error(`Cannot read changed file: ${path}`);
    return source;
  }

  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) break;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = fields[i++];
      const newPath = fields[i++];
      if (oldPath === undefined || newPath === undefined) break;
      if (!sourceExtension.test(oldPath) && !sourceExtension.test(newPath)) continue;
      if (status.startsWith('R')) {
        notes.push({ kind: 'renamed-file', from: oldPath, file: newPath });
      }
      if (!sourceExtension.test(newPath)) continue;
      const file = findFile(newPath);
      if (file?.status !== 'analyzed') {
        notes.push({ kind: 'outside-scan', file: newPath, reason: file?.reason ?? 'not inventoried' });
        continue;
      }
      if (status === 'R100') continue;
      const patch = git(
        directory,
        ...diff,
        '--unified=0',
        '--inter-hunk-context=0',
        ...rangeArgs,
        '--',
        oldPath,
        newPath,
      );
      const source = readTargetSource(newPath, file.path);
      mapHunks(patch, file.path, source, symbolsByFile.get(file.path) ?? [], changed, notes);
      continue;
    }
    const path = fields[i++];
    if (path === undefined) break;
    if (!sourceExtension.test(path)) continue;
    if (status === 'D') {
      notes.push({ kind: 'deleted-file', file: path });
      continue;
    }
    const file = findFile(path);
    if (file?.status !== 'analyzed') {
      notes.push({ kind: 'outside-scan', file: path, reason: file?.reason ?? 'not inventoried' });
      continue;
    }
    const patch = git(directory, ...diff, '--unified=0', '--inter-hunk-context=0', ...rangeArgs, '--', path);
    const source = readTargetSource(path, file.path);
    mapHunks(patch, file.path, source, symbolsByFile.get(file.path) ?? [], changed, notes);
  }
  const byTarget = groupBy(inventory.references, (ref) => ref.targetId);
  return {
    schemaVersion: 1 as const,
    kind: 'change-impact' as const,
    base,
    baseTree,
    ...(headTree ? { headTree } : {}),
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    changes: Array.from(changed, (symbol) => ({
      symbol,
      references: byTarget.get(symbol.id) ?? [],
      tests: testPaths(symbol.id, byTarget),
    })),
    notes,
  };
}

export type ChangeImpact = ReturnType<typeof changeImpact>;

export function changeImpactText(report: ChangeImpact, inventory: Inventory): string {
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const lines = [`Change impact since ${report.base}`];
  for (const { symbol, references, tests } of report.changes) {
    lines.push('', `${symbol.kind} ${symbol.name} (${symbol.location.file}:${symbol.location.line})`);
    if (symbol.exportedAs.length) lines.push(`  Exports: ${symbol.exportedAs.join(', ')}`);
    const groups = referenceGroups(references, byId).map(({ label, sites }) => `  ${label}: ${sites.join(', ')}`);
    lines.push(...(groups.length ? groups : ['  No references found in this scan.']));
    for (const test of tests) {
      const path = test.path.map((ref) => {
        const at = ref.location;
        return `${at.file}:${at.line}:${at.column} → ${ref.dispatch ? 'possible ' : ''}${byId.get(ref.targetId)?.name ?? ref.targetId}`;
      });
      lines.push('  Candidate test ' + test.file + ': ' + path.join(', '));
    }
  }
  if (!report.changes.length && !report.notes.length) lines.push('No tracked source changes.');
  return [...lines, ...report.notes.map(noteText), analysisLine(report), ''].join('\n');
}

/** Render a change-impact report as Markdown suitable for pull request comments or CI summaries. */
export function changeImpactMarkdown(report: ChangeImpact, inventory: Inventory): string {
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const lines = [
    `# Change impact since ${escapeMarkdown(report.base)}`,
    '',
    `Snapshot: ${report.snapshotId}`,
    '',
    analysisLine(report),
    '',
    '## Changed declarations',
  ];
  if (report.changes.length) {
    for (const { symbol, references, tests } of report.changes) {
      lines.push(
        '',
        `### ${symbol.kind} ${escapeMarkdown(symbol.name)} (${escapeMarkdown(symbol.location.file)}:${symbol.location.line})`,
      );
      if (symbol.exportedAs.length) {
        lines.push('', `Exports: ${symbol.exportedAs.map(escapeMarkdown).join(', ')}`);
      }
      const groups = referenceGroups(references, byId).map(
        ({ label, sites }) => `- ${escapeMarkdown(label)}: ${sites.map(escapeMarkdown).join(', ')}`,
      );
      lines.push('', ...(groups.length ? groups : ['No references found in this scan.']));
      if (tests.length) {
        lines.push('', 'Candidate tests:', '');
        for (const test of tests) {
          const path = test.path.map((ref) => {
            const at = ref.location;
            const target = byId.get(ref.targetId)?.name ?? ref.targetId;
            return `${escapeMarkdown(at.file)}:${at.line}:${at.column} → ${ref.dispatch ? 'possible ' : ''}${escapeMarkdown(target)}`;
          });
          lines.push(`- ${escapeMarkdown(test.file)}: ${path.join(', ')}`);
        }
      }
    }
  } else {
    lines.push('', report.notes.length ? 'No changed declarations.' : 'No tracked source changes.');
  }
  lines.push(
    '',
    '## Diff notes',
    '',
    ...(report.notes.length ? report.notes.map((note) => `- ${escapeMarkdown(noteText(note))}`) : ['No diff notes.']),
    '',
    '## Diagnostics',
    '',
    ...diagnosticsMarkdown(report.diagnostics),
    '',
  );
  return lines.join('\n');
}
