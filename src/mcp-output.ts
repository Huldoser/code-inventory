import { blockingDiagnostics, diagnosticCounts } from './diagnostics.ts';
import type { Inventory, Location } from './model.ts';

/**
 * Largest tool response in characters. MCP clients put the whole response in the model's context, and Claude Code
 * warns above 10,000 tokens. JSON of this kind has about three characters per token.
 */
export const MAX_RESPONSE_CHARS = 30_000;

/** Longest error message in characters. An ambiguous name can match hundreds of symbols. */
const MAX_ERROR_CHARS = 4_000;
/** Text shorter than this is never cut. */
const MIN_TEXT_CHARS = 400;

/** Render a tool result as compact JSON that fits in a model's context. `parameters` are the ones the tool accepts. */
export function toolText(result: unknown, parameters: readonly string[] = [], maxChars = MAX_RESPONSE_CHARS): string {
  const compact = compactValue(result);
  const text = JSON.stringify(compact);
  return text.length <= maxChars || !isRecord(compact) ? text : shorten(compact, hint(parameters), maxChars);
}

/** Keep the first lines of a long error message. */
export function errorText(message: string): string {
  if (message.length <= MAX_ERROR_CHARS) return message;
  const lines = message.split('\n');
  let size = 0;
  let kept = 0;
  while (kept < lines.length && size + lines[kept]!.length < MAX_ERROR_CHARS) size += lines[kept++]!.length + 1;
  if (!kept) return cut(message, MAX_ERROR_CHARS);
  return `${lines.slice(0, kept).join('\n')}\n… and ${lines.length - kept} more. Narrow the query, or use list_symbols.`;
}

function cut(text: string, length: number): string {
  // Don't leave half of a surrogate pair behind.
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function hint(parameters: readonly string[]): string {
  const narrowing = ['query', 'file', 'kind', 'scope', 'maxDepth', 'cyclesOnly'].filter((name) =>
    parameters.includes(name),
  );
  const steps = [
    ...(parameters.includes('offset') ? ['read on with offset'] : []),
    ...(narrowing.length ? [`narrow the query with ${narrowing.join(', ')}`] : []),
    'run the CLI with --format json --output <file> for the full report',
  ].join(', or ');
  return `${steps[0]!.toUpperCase()}${steps.slice(1)}.`;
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

interface LongText {
  path: string;
  value: string;
  size: number;
  replace: (value: string) => void;
}

/**
 * Halve the largest list or long text until the response fits, keeping the first part, and report what was left out.
 */
function shorten(result: Record<string, unknown>, advice: string, maxChars: number): string {
  const totals = new Map<string, number>();
  for (;;) {
    const lists: List[] = [];
    const texts: LongText[] = [];
    measure(result, '', lists, texts);
    const text = JSON.stringify({ ...result, ...omission(lists, texts, totals, advice) });
    if (text.length <= maxChars) return text;
    const list = lists.filter(({ items }) => items.length > 1).sort((a, b) => b.size - a.size)[0];
    const long = texts.filter(({ value }) => value.length >= MIN_TEXT_CHARS).sort((a, b) => b.size - a.size)[0];
    if (long && long.size >= (list?.size ?? 0) / 2) {
      if (!totals.has(long.path)) totals.set(long.path, long.value.length);
      long.replace(cut(long.value, Math.ceil(long.value.length / 2)));
    } else if (list) {
      // A paged tool reports `total` and `returned`. Keep them true, because clients add `returned` to `offset`.
      const paged = typeof result.returned === 'number' && result[list.path] === list.items;
      if (!totals.has(list.path)) totals.set(list.path, paged ? Number(result.total) : list.items.length);
      list.items.length = Math.ceil(list.items.length / 2);
      if (paged) result.returned = list.items.length;
    } else {
      return text;
    }
  }
}

function omission(lists: List[], texts: LongText[], totals: Map<string, number>, advice: string) {
  if (!totals.size) return {};
  // A shortened list or text can itself be dropped later with the item that holds it.
  const shown = <T extends { path: string }>(items: T[], length: (item: T) => number) =>
    Object.fromEntries(
      items
        .filter(({ path }) => totals.has(path))
        .map((item) => [item.path, { total: totals.get(item.path), returned: length(item) }]),
    );
  const characters = shown(texts, ({ value }) => value.length);
  return {
    shortened: {
      lists: shown(lists, ({ items }) => items.length),
      ...(Object.keys(characters).length ? { characters } : {}),
      hint: advice,
    },
  };
}

/** Collect the lists and long texts in a value, and return how many characters it takes without nested lists. */
function measure(
  value: unknown,
  path: string,
  lists: List[],
  texts: LongText[],
  replace: LongText['replace'] = () => undefined,
): number {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const list: List = { path, items, size: 0 };
    lists.push(list);
    items.forEach((item, i) => {
      list.size += measure(item, `${path}[${i}]`, lists, texts, (text) => (items[i] = text)) + 1;
    });
    return 2;
  }
  if (isRecord(value)) {
    let size = 2;
    for (const [key, item] of Object.entries(value)) {
      const itemPath = path ? `${path}.${key}` : key;
      size += key.length + 4 + measure(item, itemPath, lists, texts, (text) => (value[key] = text));
    }
    return size;
  }
  const size = JSON.stringify(value)?.length ?? 0;
  if (typeof value === 'string' && value.length >= MIN_TEXT_CHARS / 2) texts.push({ path, value, size, replace });
  return size;
}
