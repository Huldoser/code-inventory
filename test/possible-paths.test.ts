import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { callers, callGraphMermaid, changeImpact, entryPath, reachability, scan } from '../src/index.ts';
import { reachabilityText, summary } from '../src/report.ts';
import { shortestPaths } from '../src/search.ts';

const library = `export interface Store { save(): void }
export class Memory implements Store { save(): void { void 0; } }
export class Other implements Store { save(): void {} }
export function viaInterface(store: Store): void { store.save(); }
export function direct(store: Memory): void { store.save(); }
`;

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'inventory-possible-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const config = '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}';
  for (const [file, content] of Object.entries({ 'tsconfig.json': config, ...files })) {
    writeFileSync(join(root, file), content);
  }
  return root;
}

const idOf = (inventory: ReturnType<typeof scan>, name: string, line: number) =>
  inventory.symbols.find((symbol) => symbol.name === name && symbol.location.line === line)!.id;

it('takes the shortest path, then the one with the fewest possible steps', () => {
  const edges: Record<string, [string, boolean][]> = {
    start: [
      ['maybe', true],
      ['sure', false],
    ],
    maybe: [['end', false]],
    sure: [
      ['end', false],
      ['far', false],
    ],
    far: [['end', false]],
  };
  const found = shortestPaths(['start'], (id) =>
    (edges[id] ?? []).map(([to, possible]) => ({ to, via: `${id}>${to}`, possible })),
  );
  expect(found.get('end')).toEqual({ via: 'sure>end', depth: 2, possible: 0 });
  expect(found.get('maybe')).toEqual({ via: 'start>maybe', depth: 1, possible: 1 });
});

it('prefers a certain path of the same length, even when a possible one comes first', () => {
  const root = project({
    'lib.ts': library,
    'main.ts':
      "import { viaInterface, direct, Memory, Other } from './lib';\nviaInterface(new Other()); direct(new Memory());\n",
  });
  const inventory = scan(root);
  const save = idOf(inventory, 'save', 2);
  const path = entryPath(reachability(inventory, ['main.ts']), save)!;
  expect(path.at(-1)!.via).toMatchObject({ from: idOf(inventory, 'direct', 5) });
  expect(path.at(-1)!.via).not.toHaveProperty('dispatch');
});

it('marks possible steps in Markdown and diagrams, and counts only calls in the summary', () => {
  const root = project({
    'lib.ts': library,
    'main.ts':
      "import { viaInterface, Memory, type Store } from './lib';\nviaInterface(new Memory());\nexport const read = (store: Store) => store.save;\n",
  });
  const inventory = scan(root);
  const save = idOf(inventory, 'save', 2);
  const report = reachabilityText(reachability(inventory, ['main.ts']), true);
  expect(report).toContain('(possible call at lib.ts:4)');
  expect(callGraphMermaid(callers(inventory, save), inventory)).toContain('possible call');
  // Two implementations of one interface call. The read in main.ts isn't a call.
  expect(summary(inventory)).toContain(', 2 possible through interfaces or overrides');
  const reads = reachability(inventory, ['main.ts'], { includeReads: true });
  expect(reads.reached.filter(({ via }) => via?.kind === 'read' && via.dispatch === undefined)).toEqual([]);
});

it('shows a certain test path in change impact', () => {
  const root = project({
    'lib.ts': library,
    'lib.test.ts':
      "import { viaInterface, direct, Memory, Other } from './lib';\nviaInterface(new Other()); direct(new Memory());\n",
  });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'lib.ts'), library.replace('void 0;', 'void 1;'));
  const inventory = scan(root);
  const [change] = changeImpact(root, 'HEAD', inventory).changes.filter(({ symbol }) => symbol.name === 'save');
  expect(change!.tests).toHaveLength(1);
  expect(change!.tests[0]!.path.map((step) => step.targetId)).toEqual([
    idOf(inventory, 'direct', 5),
    idOf(inventory, 'save', 2),
  ]);
});
