import { blockingDiagnostics, diagnosticCounts } from './diagnostics.ts';
import type { Inventory, Location } from './model.ts';

/**
 * Largest tool response in characters. MCP clients put the whole response in the model's context, and Claude Code
 * warns above 10,000 tokens. JSON of this kind has about three characters per token.
 */
export const MAX_RESPONSE_CHARS = 30_000;

/** Render a tool result as compact JSON that fits in a model's context. */
export function toolText(result: unknown, maxChars = MAX_RESPONSE_CHARS): string {
  const compact = compactValue(result);
  const text = JSON.stringify(compact);
  return text.length <= maxChars || !isRecord(compact) ? text : shorten(compact, maxChars);
}

/** Say how complete the analysis is without listing thousands of diagnostics in every response. */
export function diagnosticSummary(diagnostics: Inventory['diagnostics']) {
  return {
    total: diagnostics.length,
    blocking: blockingDiagnostics(diagnostics).length,
    byCode: diagnosticCounts(diagnostics),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLocation(value: Record<string, unknown>): boolean {
  return typeof value.file === 'string' && typeof value.line === 'number' && typeof value.column === 'number';
}

/** Write locations as `file:line:column`, which is shorter and is how editors and agents refer to code. */
function compactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactValue);
  if (!isRecord(value)) return value;
  if (isLocation(value)) {
    const { file, line, column } = value as unknown as Location;
    return `${file}:${line}:${column}`;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactValue(item)]));
}

interface List {
  path: string;
  items: unknown[];
  /** Characters in the items themselves, without the lists nested in them. */
  size: number;
}

/** Halve the largest list until the response fits, keeping the first items, and report what was left out. */
function shorten(result: Record<string, unknown>, maxChars: number): string {
  const totals = new Map<string, number>();
  for (;;) {
    const lists: List[] = [];
    measure(result, '', lists);
    const text = JSON.stringify({ ...result, ...omission(lists, totals) });
    const largest = lists.filter((list) => list.items.length > 1).sort((a, b) => b.size - a.size)[0];
    if (text.length <= maxChars || !largest) return text;
    // A paged tool reports `total` and `returned`. Keep them true, because clients add `returned` to `offset`.
    const paged = typeof result.returned === 'number' && result[largest.path] === largest.items;
    if (!totals.has(largest.path)) totals.set(largest.path, paged ? Number(result.total) : largest.items.length);
    largest.items.length = Math.ceil(largest.items.length / 2);
    if (paged) result.returned = largest.items.length;
  }
}

function omission(lists: List[], totals: Map<string, number>) {
  if (!totals.size) return {};
  // A shortened list can itself be dropped later with the item that holds it.
  const shown = lists.filter((list) => totals.has(list.path));
  return {
    shortened: {
      lists: Object.fromEntries(
        shown.map((list) => [list.path, { total: totals.get(list.path), returned: list.items.length }]),
      ),
      hint: 'Read on with offset, or narrow the query with maxDepth, file, scope or directory. The CLI with --format json --output <file> writes the full report.',
    },
  };
}

function measure(value: unknown, path: string, lists: List[]): number {
  if (Array.isArray(value)) {
    const list: List = { path, items: value, size: 0 };
    lists.push(list);
    value.forEach((item, i) => (list.size += measure(item, `${path}[${i}]`, lists) + 1));
    return 2;
  }
  if (isRecord(value)) {
    let size = 2;
    for (const [key, item] of Object.entries(value)) {
      size += key.length + 4 + measure(item, path ? `${path}.${key}` : key, lists);
    }
    return size;
  }
  return JSON.stringify(value)?.length ?? 0;
}
