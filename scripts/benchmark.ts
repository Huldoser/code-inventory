/**
 * Compare code-inventory with other code-intelligence tools on one question: which other files use this function or
 * method? TypeScript's own find-references is the judge. See docs/benchmark.html for the method and the results.
 *
 *   npm run build
 *   node scripts/benchmark.ts <project> [--fallow <bin>] [--fallow-mcp <bin>] [--codegraph <bin>] [--symbols 60]
 *
 * CodeGraph needs an index first: `codegraph init <project>`.
 */
import { execFile, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, promisify } from 'node:util';
import { scan, usages, type CodeSymbol, type Inventory } from '../src/index.ts';
import { configuredFiles, referencingFiles } from './language-service.ts';

const run = promisify(execFile);
const PARALLEL = 4;
/** Follow-up questions to ask each MCP server when measuring response size and time. */
const FOLLOW_UPS = 12;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    fallow: { type: 'string' },
    'fallow-mcp': { type: 'string' },
    codegraph: { type: 'string' },
    symbols: { type: 'string', default: '60' },
    'skip-accuracy': { type: 'boolean', default: false },
    'skip-servers': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
});
const root = resolve(positionals[0] ?? '.');
const cli = resolve(import.meta.dirname, '../dist/cli.js');

interface Question {
  symbol: CodeSymbol;
  /** The class that declares a method. */
  owner: string | undefined;
}

/** Pick exported functions and the methods of exported classes, evenly spread over the project. */
function questions(inventory: Inventory, count: number): Question[] {
  // The judge knows one project, so leave out others in the repository, such as a documentation site. A root config
  // that only references other configs selects nothing itself, and then every file counts.
  const selected = configuredFiles(root, inventory);
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const key = (symbol: CodeSymbol) => `${symbol.location.file}#${symbol.name}`;
  const seen = new Map<string, number>();
  for (const symbol of inventory.symbols) seen.set(key(symbol), (seen.get(key(symbol)) ?? 0) + 1);
  const all = inventory.symbols.flatMap((symbol): Question[] => {
    if (selected.size && !selected.has(symbol.location.file)) return [];
    if (symbol.scope !== 'production' || seen.get(key(symbol)) !== 1 || !/^[\w$]+$/.test(symbol.name)) return [];
    if (symbol.name === 'default' || !/\.[cm]?tsx?$/.test(symbol.location.file)) return [];
    const container = symbol.containerId === null ? undefined : byId.get(symbol.containerId);
    if (symbol.kind === 'function' && symbol.exportedAs.length) return [{ symbol, owner: undefined }];
    if (symbol.kind === 'method' && container?.kind === 'class' && container.exportedAs.length)
      return [{ symbol, owner: container.name }];
    return [];
  });
  const length = Math.min(count, all.length);
  return Array.from({ length }, (_, i) => all[Math.floor((i * all.length) / length)]!);
}

/** A tool's answer: the files it lists, or null when it can't answer. */
type Answer = Set<string> | null;

const answers: Record<string, ((question: Question) => Promise<Answer>) | undefined> = {
  'code-inventory': async ({ symbol }) =>
    new Set(
      usages(inventory, symbol.id)
        .references.filter(({ kind }) => kind !== 'import' && kind !== 'reexport')
        .map(({ location }) => location.file),
    ),
  fallow: values.fallow
    ? async ({ symbol, owner }) => {
        const target = `${symbol.location.file}:${owner ? `${owner}.` : ''}${symbol.name}`;
        const report = await json(values.fallow!, ['dead-code', '--type-aware', '--symbol-impact', target]);
        const consumers = report?.direct_consumers as { path: string }[] | undefined;
        return consumers ? new Set(consumers.map(({ path }) => path)) : null;
      }
    : undefined,
  codegraph: values.codegraph
    ? async ({ symbol, owner }) => {
        const answer = await codegraphCallers(symbol.name, symbol.location.file);
        const found = answer.targets.some(
          ({ filePath, qualifiedName }) =>
            filePath === symbol.location.file && (!owner || qualifiedName.split('::').includes(owner)),
        );
        if (!found) return null;
        // CodeGraph links a method to the interface or base method that calls go through. Follow that link for it.
        const bases = answer.callers.filter(
          ({ name, filePath }) => name === symbol.name && filePath !== symbol.location.file,
        );
        const through = await Promise.all(bases.map(({ name, filePath }) => codegraphCallers(name, filePath)));
        return new Set([answer, ...through].flatMap(({ callers }) => callers.map(({ filePath }) => filePath)));
      }
    : undefined,
};

async function codegraphCallers(name: string, file: string) {
  const report = await json(values.codegraph!, ['callers', name, '--file', file, '--limit', '5000', '--json']);
  return {
    targets: (report?.targets ?? []) as { filePath: string; qualifiedName: string }[],
    callers: (report?.callers ?? []) as { name: string; filePath: string }[],
  };
}

async function json(command: string, args: string[]): Promise<Record<string, unknown> | null> {
  const format = args.includes('--json') ? [] : ['--format', 'json', '--quiet'];
  const options = { cwd: root, maxBuffer: 64 * 1024 * 1024 };
  const text = await run(command, [...args, ...format], options).then(
    ({ stdout }) => stdout,
    // Both tools can exit with a nonzero code after printing a complete report.
    (error: { stdout?: string }) => error.stdout ?? '',
  );
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const inventory = scan(root);
const asked = questions(inventory, Number(values.symbols));
const truth = referencingFiles(
  root,
  inventory,
  asked.map(({ symbol }) => symbol),
);
const judged = asked.filter(({ symbol }) => truth.has(symbol.id));
// TypeScript can't judge files that the scan leaves out, or whose imports it can't find, such as tests that import a
// build that isn't there. Ignore them in every answer.
const unresolved = new Set(
  inventory.diagnostics.flatMap(({ code, location }) => (code === 'unresolved-module' ? [location?.file] : [])),
);
const judgeable = new Set(
  inventory.files.flatMap(({ path, status }) => (status === 'analyzed' && !unresolved.has(path) ? [path] : [])),
);
for (const { used, listed } of truth.values()) {
  for (const files of [used, listed]) for (const file of files) if (!judgeable.has(file)) files.delete(file);
}
const uses = judged.reduce((sum, { symbol }) => sum + truth.get(symbol.id)!.used.size, 0);
print(`${root}: ${judged.length} functions and methods, used in ${uses} other files according to TypeScript`);

for (const [tool, ask] of Object.entries(answers)) {
  if (!ask || values['skip-accuracy']) continue;
  const answered = new Map<string, Answer>();
  const queue = [...judged];
  const worker = async () => {
    for (let question = queue.shift(); question; question = queue.shift())
      answered.set(question.symbol.id, await ask(question));
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  print(`\n${tool}: ${[...answered.values()].filter((answer) => !answer).length} unanswered`);
  print(`  files that use it:   ${score(answered, 'used')}`);
  print(`  files an editor lists: ${score(answered, 'listed')}`);
  if (values.verbose) for (const line of mistakes(answered)) print(`    ${line}`);
}

/** Compare one answer with the judge's list, ignoring files that only import or declare the symbol, or that it can't judge. */
function compare({ symbol }: Question, answer: Answer, judge: 'used' | 'listed') {
  const files = truth.get(symbol.id)!;
  const listed = [...(answer ?? [])].filter(
    (file) => file !== symbol.location.file && judgeable.has(file) && !files.mentioned.has(file),
  );
  const missed = [...files[judge]].filter((file) => !listed.includes(file));
  return { found: files[judge].size - missed.length, missed, wrong: listed.filter((file) => !files[judge].has(file)) };
}

function score(answered: Map<string, Answer>, judge: 'used' | 'listed'): string {
  const all = judged.map((question) => ({ ...compare(question, answered.get(question.symbol.id)!, judge), question }));
  const found = all.reduce((sum, item) => sum + item.found, 0);
  const missed = all.reduce((sum, item) => sum + item.missed.length, 0);
  const wrong = all.reduce((sum, item) => sum + item.wrong.length, 0);
  const exact = all.filter(
    (item) => answered.get(item.question.symbol.id) && !item.missed.length && !item.wrong.length,
  ).length;
  const percent = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '-');
  return (
    `finds ${percent(found, found + missed)} (${found}/${found + missed}); ` +
    `${percent(found, found + wrong)} of its answer is right (${wrong} wrong files); ` +
    `${exact}/${judged.length} answers exactly right`
  );
}

function mistakes(answered: Map<string, Answer>): string[] {
  return judged.flatMap((question) => {
    const { missed, wrong } = compare(question, answered.get(question.symbol.id)!, 'used');
    if (!missed.length && !wrong.length) return [];
    const name = `${question.symbol.location.file}#${question.symbol.name}`;
    return [`${name} missed: ${missed.slice(0, 3).join(' ') || '-'} wrong: ${wrong.slice(0, 3).join(' ') || '-'}`];
  });
}

type Arguments = Record<string, unknown>;
const servers: [string, string | undefined, string[], string, (question: Question) => Arguments][] = [
  ['code-inventory', process.execPath, [cli, 'mcp', root], 'symbol_usages', ({ symbol }) => ({ symbol: symbol.id })],
  [
    'fallow',
    values['fallow-mcp'],
    [],
    'symbol_impact',
    ({ symbol, owner }) => ({
      file: symbol.location.file,
      ...(owner ? { class_name: owner, member_name: symbol.name } : { export_name: symbol.name }),
    }),
  ],
  [
    'codegraph (callers)',
    values.codegraph,
    ['serve', '--mcp'],
    'codegraph_callers',
    ({ symbol }) => ({ symbol: symbol.name, file: symbol.location.file }),
  ],
  [
    'codegraph (explore)',
    values.codegraph,
    ['serve', '--mcp'],
    'codegraph_explore',
    ({ symbol, owner }) => ({ query: `${owner ? `${owner}.` : ''}${symbol.name} ${symbol.location.file} callers` }),
  ],
];

if (!values['skip-servers']) {
  print('\nMCP server: size of the tool list, time to the first answer, then median of follow-up answers');
  const step = Math.max(1, Math.floor(judged.length / (FOLLOW_UPS + 1)));
  const sample = judged.filter((_, i) => i % step === 0).slice(0, FOLLOW_UPS + 1);
  for (const [name, command, args, tool, input] of servers) {
    if (command) print(await measure(name, command, args, tool, sample.map(input)));
  }
}

async function measure(name: string, command: string, args: string[], tool: string, inputs: Arguments[]) {
  const started = performance.now();
  const child = spawn(command, args, {
    cwd: root,
    // CodeGraph lists only its explore tool unless told otherwise.
    env: {
      ...process.env,
      CODEGRAPH_NO_DAEMON: '1',
      ...(tool === 'codegraph_callers' ? { CODEGRAPH_MCP_TOOLS: 'callers' } : {}),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiting = new Map<number, (line: string) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const id = /^\{/.test(line) ? (JSON.parse(line) as { id?: number }).id : undefined;
    if (id !== undefined) waiting.get(id)?.(line);
  });
  let last = 0;
  const request = (method: string, params: object): Promise<string> => {
    const id = ++last;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((done) => waiting.set(id, done));
  };
  const clientInfo = { name: 'benchmark', version: '1' };
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools = (JSON.parse(await request('tools/list', {})) as { result: { tools: unknown[] } }).result.tools;
  const times: number[] = [];
  const sizes: number[] = [];
  for (const input of inputs) {
    const before = performance.now();
    const line = await request('tools/call', { name: tool, arguments: input });
    times.push(performance.now() - (times.length ? before : started));
    const { content } = (JSON.parse(line) as { result: { content: { text?: string }[] } }).result;
    sizes.push(content.reduce((sum, { text }) => sum + (text?.length ?? 0), 0));
  }
  child.stdin.end();
  child.kill();
  const [first, ...rest] = times;
  return (
    `${name}: ${tools.length} tools, ${JSON.stringify(tools).length} characters; ` +
    `first ${(first! / 1000).toFixed(1)} s, then ${median(rest).toFixed(0)} ms; ` +
    `answers ${median(sizes)} characters (median), ${Math.max(...sizes)} (largest)`
  );
}

function median(numbers: number[]): number {
  return numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)] ?? 0;
}

function print(line: string): void {
  process.stdout.write(line + '\n');
}
