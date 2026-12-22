import { Ajv } from 'ajv';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { changeImpact, changeImpactMarkdown, scan, type ChangeImpact } from '../src/index.ts';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'inventory-impact-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'package');
  cpSync(resolve(import.meta.dirname, 'fixtures/basic'), directory, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const run = (base: string, ...args: string[]) =>
    spawnSync(process.execPath, [cli, directory, '--changed-since', base, ...args], {
      encoding: 'utf8',
      timeout: 10_000,
    });
  return { directory, git, run };
}

it('groups changed function uses across aliases, callbacks, exports and test files', () => {
  const { directory, git, run } = repository();
  const removed = join(directory, 'removed file.ts');
  writeFileSync(removed, 'export function gone() {}\n');
  git('add', '--', 'package');
  const base = git('write-tree');
  const definitions = join(directory, 'definitions.ts');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimEnd()'));
  rmSync(removed);
  const result = run(base);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('function normalize');
  expect(result.stdout).toMatch(/main.*call app\.ts:6:3.*call app\.ts:8:3/);
  expect(result.stdout).toContain('read app.ts:9:19');
  expect(result.stdout).toContain('barrel.ts#clean');
  expect(result.stdout).toContain('call spec.test.ts:4:3');
  expect(result.stdout).toContain('Deleted file: removed file.ts');
  expect(result.stdout).not.toContain('app.ts:18');
});

it('attributes a deletion inside a method and reports a removed sibling only by its old lines', () => {
  const { directory, git, run } = repository();
  const file = join(directory, 'class with spaces.ts');
  writeFileSync(file, 'class Example {\n  run() {\n    return 1;\n  }\n}\nfunction removed() {}\n');
  git('add', '--', 'package');
  const base = git('write-tree');
  writeFileSync(file, 'class Example {\n  run() {\n  }\n}\n');
  const result = run(base);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('method run (class with spaces.ts:2)');
  expect(result.stdout).not.toContain('class Example');
  expect(result.stdout).toContain('Removed base lines: class with spaces.ts:6');
});

it('maps a staged addition, flags top-level lines and ignores untracked files', () => {
  const { directory, git, run } = repository();
  git('add', '--', 'package');
  const base = git('write-tree');
  writeFileSync(join(directory, 'untracked.ts'), 'export function invisible() {}\n');
  expect(run(base).stdout).toContain('No tracked source changes.');
  writeFileSync(join(directory, '[new].ts'), 'const value = 1;\nexport function added() { return value; }\n');
  git('add', '--', 'package/[new].ts');
  const result = run(base);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('function added ([new].ts:2)');
  expect(result.stdout).toContain('Outside a declaration: [new].ts:1');
  expect(result.stdout).not.toContain('invisible');
  expect(run(base, '--symbol', 'normalize').status).toBe(1);
  expect(run('missing-revision').status).toBe(1);
});

it('keeps the enclosing function when a changed line also contains a callback', () => {
  const { directory, git, run } = repository();
  const file = join(directory, 'nested.ts');
  writeFileSync(file, 'export function outer() { return [1].map(x => x); }\nouter();\n');
  git('add', '--', 'package');
  const base = git('write-tree');
  writeFileSync(file, 'export function outer() { return [2].map(x => x); }\nouter();\n');
  const result = run(base);
  expect(result.stdout).toContain('function outer (nested.ts:1)');
  expect(result.stdout).toContain('call nested.ts:2:1');
});

it('traces a shortest test path through a recursive wrapper and excludes reads and unrelated callers', () => {
  const { directory, git, run } = repository();
  writeFileSync(join(directory, 'leaf.ts'), 'export function leaf(){return 1;}\nexport function other(){return 0;}\n');
  writeFileSync(
    join(directory, 'wrapper.ts'),
    "import {leaf} from './leaf'; export function wrap(n:number):number{return n ? wrap(n-1) : leaf();}",
  );
  writeFileSync(join(directory, 'indirect.test.ts'), "import {wrap} from './wrapper'; wrap(1);");
  writeFileSync(join(directory, 'other.test.ts'), "import {leaf,other} from './leaf'; void leaf; other();");
  git('add', '--', 'package');
  const base = git('write-tree');
  writeFileSync(join(directory, 'leaf.ts'), 'export function leaf(){return 2;}\nexport function other(){return 0;}\n');
  const result = run(base, '--format', 'json');
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  expect(report.changes).toHaveLength(1);
  expect(report.changes[0].tests).toHaveLength(1);
  expect(report.changes[0].tests[0]).toMatchObject({
    file: 'indirect.test.ts',
    path: [{ location: { file: 'indirect.test.ts' } }, { location: { file: 'wrapper.ts' } }],
  });
  expect(run(base).stdout).toContain('Candidate test indirect.test.ts');
  writeFileSync(join(directory, 'broken.ts'), "import './missing';");
  const partial = run(base, '--format', 'json', '--strict');
  expect(partial.status).toBe(2);
  expect(JSON.parse(partial.stdout).diagnostics.length).toBeGreaterThan(0);
});

it('traces candidate test paths through JSX component rendering chains for changed helpers and components', () => {
  const root = mkdtempSync(join(tmpdir(), 'inventory-impact-jsx-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'app');
  cpSync(resolve(import.meta.dirname, 'fixtures/jsx-reachability'), directory, { recursive: true });
  writeFileSync(
    join(directory, 'app.test.tsx'),
    "import { App } from './app';\nconst rendered = <App />;\nvoid rendered;\n",
  );
  writeFileSync(
    join(directory, 'other.test.tsx'),
    "import { Card, UnusedComponent } from './components';\nvoid Card;\nconst rendered = <UnusedComponent />;\nvoid rendered;\n",
  );
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('add', '--', 'app');
  const base = git('write-tree');

  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, directory, '--changed-since', base, ...args], {
      encoding: 'utf8',
      timeout: 10_000,
    });
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );

  // 1. Change a helper called inside a nested JSX component (<App /> -> <Card>...</Card> -> formatLabel()).
  const helperFile = join(directory, 'helper.ts');
  const originalHelper = readFileSync(helperFile, 'utf8');
  writeFileSync(helperFile, originalHelper.replace('text.trim()', 'text.trimEnd()'));
  const helperJson = run('--format', 'json');
  expect(helperJson.stderr).toBe('');
  expect(helperJson.status).toBe(0);
  const helperReport = JSON.parse(helperJson.stdout);
  expect(validate(helperReport), JSON.stringify(validate.errors)).toBe(true);
  expect(helperReport.diagnostics).toEqual([]);
  expect(helperReport.changes).toHaveLength(1);
  expect(helperReport.changes[0].symbol.name).toBe('formatLabel');
  expect(helperReport.changes[0].tests).toHaveLength(1);
  expect(helperReport.changes[0].tests[0]).toMatchObject({
    file: 'app.test.tsx',
    path: [
      { kind: 'jsx', location: { file: 'app.test.tsx', line: 2 } },
      { kind: 'jsx', location: { file: 'app.tsx', line: 6 } },
      { kind: 'call', location: { file: 'components.tsx', line: 14 } },
    ],
  });
  expect(run().stdout).toContain('Candidate test app.test.tsx');

  // 2. Restore helper and change the nested JSX component itself (Card).
  writeFileSync(helperFile, originalHelper);
  const componentsFile = join(directory, 'components.tsx');
  writeFileSync(
    componentsFile,
    readFileSync(componentsFile, 'utf8').replace('formatLabel(props.label);', 'formatLabel(props.label.trim());'),
  );
  const componentJson = run('--format', 'json');
  expect(componentJson.stderr).toBe('');
  expect(componentJson.status).toBe(0);
  const componentReport = JSON.parse(componentJson.stdout);
  expect(validate(componentReport), JSON.stringify(validate.errors)).toBe(true);
  expect(componentReport.diagnostics).toEqual([]);
  expect(componentReport.changes).toHaveLength(1);
  expect(componentReport.changes[0].symbol.name).toBe('Card');
  expect(componentReport.changes[0].tests).toHaveLength(1);
  expect(componentReport.changes[0].tests[0]).toMatchObject({
    file: 'app.test.tsx',
    path: [
      { kind: 'jsx', location: { file: 'app.test.tsx', line: 2 } },
      { kind: 'jsx', location: { file: 'app.tsx', line: 6 } },
    ],
  });
});

it('renders clean and notes-only change impact as Markdown', () => {
  const { directory, git, run } = repository();
  const removed = join(directory, 'removed file.ts');
  writeFileSync(removed, 'export function gone() {}\n');
  git('add', '--', 'package');
  const base = git('write-tree');

  // Clean working tree: no changes, no diff notes, no diagnostics.
  const cleanCli = run(base, '--format', 'markdown');
  expect(cleanCli.stderr).toBe('');
  expect(cleanCli.status).toBe(0);
  expect(cleanCli.stdout).toContain(`# Change impact since ${base}`);
  expect(cleanCli.stdout).toContain('Analysis: complete; 0 diagnostics');
  expect(cleanCli.stdout).toContain('## Changed declarations\n\nNo tracked source changes.');
  expect(cleanCli.stdout).toContain('## Diff notes\n\nNo diff notes.');
  expect(cleanCli.stdout).toContain('## Diagnostics\n\nNo diagnostics.');

  // Notes-only change (deleted file only, no changed declarations).
  rmSync(removed);
  const inventory = scan(directory);
  const notesOnly = changeImpactMarkdown(changeImpact(directory, base, inventory), inventory);
  expect(notesOnly).toContain('## Changed declarations\n\nNo changed declarations.');
  expect(notesOnly).toContain('## Diff notes\n\n- Deleted file: removed file.ts');
  expect(notesOnly).toContain('## Diagnostics\n\nNo diagnostics.');
});

it('renders changed declarations, references, candidate tests, diff notes and diagnostics as Markdown', () => {
  const { directory, git, run } = repository();
  const removed = join(directory, 'removed file.ts');
  writeFileSync(removed, 'export function gone() {}\n');
  writeFileSync(join(directory, 'leaf.ts'), 'export function leaf(){return 1;}\n');
  writeFileSync(join(directory, 'wrapper.ts'), "import {leaf} from './leaf'; export function wrap(){return leaf();}\n");
  writeFileSync(join(directory, 'indirect.test.ts'), "import {wrap} from './wrapper'; wrap();\n");
  git('add', '--', 'package');
  const base = git('write-tree');

  rmSync(removed);
  const definitions = join(directory, 'definitions.ts');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimEnd()'));
  writeFileSync(join(directory, 'leaf.ts'), 'export function leaf(){return 2;}\n');
  writeFileSync(
    join(directory, 'extra.ts'),
    'const topLevel = 1;\nexport function unusedHelper() { return topLevel; }\n',
  );
  writeFileSync(join(directory, 'broken.ts'), "import './missing<tag>|`pipe`&amp';\n");
  git('add', '--', 'package/extra.ts', 'package/broken.ts');

  const inventory = scan(directory);
  const report = changeImpact(directory, base, inventory);
  const directMd = changeImpactMarkdown(report, inventory);

  const cliMd = run(base, '--format', 'markdown');
  expect(cliMd.stderr).toBe('');
  expect(cliMd.status).toBe(0);
  expect(cliMd.stdout).toBe(directMd);

  expect(directMd).toContain(`# Change impact since ${base}`);
  expect(directMd).toContain(`Snapshot: ${inventory.snapshotId}`);
  expect(directMd).toContain(`Analysis: partial; ${inventory.diagnostics.length} diagnostics`);
  expect(directMd).toContain('### function normalize (definitions.ts:1)');
  expect(directMd).toContain('Exports: barrel.ts#clean, definitions.ts#normalize');
  expect(directMd).toMatch(/- \[production\] main:.*call app\.ts:6:3.*call app\.ts:8:3.*read app\.ts:9:19/);
  expect(directMd).toContain('- [test] spec.test.ts: import spec.test.ts:1:10, call spec.test.ts:4:3');
  expect(directMd).toContain('Candidate tests:\n\n- spec.test.ts: spec.test.ts:4:3 → normalize');
  expect(directMd).toContain('### function leaf (leaf.ts:1)');
  expect(directMd).toContain('- indirect.test.ts: indirect.test.ts:1:33 → wrap, wrapper.ts:1:60 → leaf');
  expect(directMd).toContain(
    '### function unusedHelper (extra.ts:2)\n\nExports: extra.ts#unusedHelper\n\nNo references found in this scan.',
  );
  expect(directMd).toContain('- Deleted file: removed file.ts');
  expect(directMd).toContain('- Removed base lines: definitions.ts:2');
  expect(directMd).toContain('- Outside a declaration: extra.ts:1');
  expect(directMd).toContain('## Diagnostics');
  expect(directMd).toContain('broken.ts:1');
  expect(directMd).toContain('&lt;tag&gt;&#124;&#96;pipe&#96;&amp;amp');
  expect(directMd).not.toContain('<tag>');
});

it('supports --from and --strict and rejects incompatible options with --changed-since --format markdown', () => {
  const { directory, git, run } = repository();
  git('add', '--', 'package');
  const base = git('write-tree');

  const definitions = join(directory, 'definitions.ts');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimEnd()'));
  writeFileSync(join(directory, 'broken.ts'), "import './missing';\n");
  git('add', '--', 'package/broken.ts');

  const inventory = scan(directory);
  const expected = changeImpactMarkdown(changeImpact(directory, base, inventory), inventory);
  const savedPath = join(directory, '..', 'saved-inventory.json');
  writeFileSync(savedPath, JSON.stringify(inventory, null, 2) + '\n');

  const fromMd = run(base, '--from', savedPath, '--format', 'markdown');
  expect(fromMd.stderr).toBe('');
  expect(fromMd.status).toBe(0);
  expect(fromMd.stdout).toBe(expected);

  const strictMd = run(base, '--from', savedPath, '--format', 'markdown', '--strict');
  expect(strictMd.stderr).toBe('');
  expect(strictMd.status).toBe(2);
  expect(strictMd.stdout).toBe(expected);

  expect(run(base, '--format', 'markdown', '--symbol', 'normalize').status).toBe(1);
  expect(run(base, '--format', 'markdown', '--entry', 'app.ts').status).toBe(1);
  expect(run(base, '--format', 'markdown', '--entry', 'app.ts', '--path', 'normalize').status).toBe(1);
});

it('escapes Markdown and HTML characters in changeImpactMarkdown()', () => {
  const inventory = scan(resolve(import.meta.dirname, 'fixtures/basic'));
  const targetSymbol = {
    ...inventory.symbols[0]!,
    id: 'src/a<b|c>`d`&e.ts:0:function',
    name: 'fn<T>|`x`&y',
    location: { file: 'src/a<b|c>`d`&e.ts', line: 3, column: 1, start: 0, end: 10 },
    exportedAs: ['barrel|1.ts#<exp>`name`&1'],
  };
  const callerSymbol = {
    ...inventory.symbols[0]!,
    id: 'src/caller.ts:0:function',
    name: 'caller<1>|`a`&b',
    location: { file: 'src/caller.ts', line: 1, column: 1, start: 0, end: 10 },
  };
  const customInventory = {
    ...inventory,
    symbols: [targetSymbol, callerSymbol],
  };
  const report: ChangeImpact = {
    schemaVersion: 1,
    kind: 'change-impact',
    base: 'refs/heads/feat<1>|`x`&y\nnext',
    baseTree: '0000000000000000000000000000000000000000',
    snapshotId: inventory.snapshotId,
    completeness: 'partial',
    diagnostics: [
      {
        code: 'unresolved-module',
        message: 'Bad <import> | `mod` & more\nline2',
        location: { file: 'src/bad<file>|`1`&2.ts', line: 4, column: 1, start: 0, end: 1 },
      },
      {
        code: 'TS1005',
        message: 'Global <msg> | `x` & y',
        location: null,
      },
    ],
    changes: [
      {
        symbol: targetSymbol,
        references: [
          {
            targetId: targetSymbol.id,
            kind: 'call',
            scope: 'production',
            callerId: callerSymbol.id,
            location: { file: 'src/call<site>|`1`&2.ts', line: 5, column: 2, start: 0, end: 1 },
          },
        ],
        tests: [
          {
            file: 'test/<spec>|`1`&2.test.ts',
            path: [
              {
                targetId: targetSymbol.id,
                kind: 'call',
                scope: 'test',
                callerId: null,
                location: { file: 'test/<spec>|`1`&2.test.ts', line: 7, column: 3, start: 0, end: 1 },
              },
            ],
          },
        ],
      },
    ],
    notes: [
      { kind: 'deleted-file', file: 'src/del<1>|`x`&y.ts' },
      { kind: 'outside-scan', file: 'src/out<2>.ts', reason: 'excluded <rule>|`g`&1' },
    ],
  };

  const md = changeImpactMarkdown(report, customInventory);
  expect(md).toContain('# Change impact since refs/heads/feat&lt;1&gt;&#124;&#96;x&#96;&amp;y next');
  expect(md).toContain('### function fn&lt;T&gt;&#124;&#96;x&#96;&amp;y (src/a&lt;b&#124;c&gt;&#96;d&#96;&amp;e.ts:3)');
  expect(md).toContain('Exports: barrel&#124;1.ts#&lt;exp&gt;&#96;name&#96;&amp;1');
  expect(md).toContain(
    '- [production] caller&lt;1&gt;&#124;&#96;a&#96;&amp;b: call src/call&lt;site&gt;&#124;&#96;1&#96;&amp;2.ts:5:2',
  );
  expect(md).toContain(
    '- test/&lt;spec&gt;&#124;&#96;1&#96;&amp;2.test.ts: test/&lt;spec&gt;&#124;&#96;1&#96;&amp;2.test.ts:7:3 → fn&lt;T&gt;&#124;&#96;x&#96;&amp;y',
  );
  expect(md).toContain('- Deleted file: src/del&lt;1&gt;&#124;&#96;x&#96;&amp;y.ts');
  expect(md).toContain('- Outside scan: src/out&lt;2&gt;.ts (excluded &lt;rule&gt;&#124;&#96;g&#96;&amp;1)');
  expect(md).toContain(
    '- unresolved-module at src/bad&lt;file&gt;&#124;&#96;1&#96;&amp;2.ts:4: Bad &lt;import&gt; &#124; &#96;mod&#96; &amp; more line2',
  );
  expect(md).toContain('- TS1005: Global &lt;msg&gt; &#124; &#96;x&#96; &amp; y');
  expect(md).not.toMatch(/[<>|`]/);
});

it('supports base..head and base...head commit ranges without relying on working-tree edits', () => {
  const { directory, git, run } = repository();
  const commit = (message: string) =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', message);
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );

  git('add', '--', 'package');
  commit('base');
  const baseCommit = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', '-b', 'feature');

  // Edit normalize on feature branch and commit.
  const definitions = join(directory, 'definitions.ts');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimStart()'));
  git('add', '--', 'package');
  commit('feature edit');
  const featureCommit = git('rev-parse', 'HEAD');

  // Save snapshot at featureCommit, then add an unrelated dirty edit to working tree.
  const featureInventory = scan(directory);
  const snapPath = join(directory, 'feature.json');
  writeFileSync(snapPath, JSON.stringify(featureInventory));
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('return 1;', 'return 999;'));

  // Two-dot range base..feature ignores dirty working tree edit to publicOnly!
  const rangeRes = run(`${baseCommit}..${featureCommit}`, '--from', snapPath, '--format', 'json');
  expect(rangeRes.status).toBe(0);
  expect(rangeRes.stderr).toBe('');
  const rangeReport = JSON.parse(rangeRes.stdout);
  expect(validate(rangeReport), JSON.stringify(validate.errors)).toBe(true);
  expect(rangeReport.base).toBe(`${baseCommit}..${featureCommit}`);
  expect(rangeReport.headTree).toMatch(/^[0-9a-f]{40}$/);
  expect(rangeReport.changes.map((c: { symbol: { name: string } }) => c.symbol.name)).toEqual(['normalize']);

  // Diverge main with an unrelated edit and verify three-dot merge-base range main...feature.
  git('checkout', '--quiet', '--force', baseCommit);
  git('checkout', '--quiet', '-b', 'main-branch');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('return 2;', 'return 22;'));
  git('add', '--', 'package');
  commit('main edit');
  const mainCommit = git('rev-parse', 'HEAD');

  const threeDot = changeImpact(directory, `${mainCommit}...${featureCommit}`, featureInventory);
  expect(validate(threeDot), JSON.stringify(validate.errors)).toBe(true);
  expect(threeDot.headTree).toMatch(/^[0-9a-f]{40}$/);
  expect(threeDot.changes.map((c) => c.symbol.name)).toEqual(['normalize']);

  // Invalid ranges reject cleanly.
  expect(() => changeImpact(directory, 'a..b..c', featureInventory)).toThrow(/Invalid Git revision range/);
  expect(() => changeImpact(directory, '-bad..HEAD', featureInventory)).toThrow(/Invalid Git revision/);
});

it('tracks pure and edited file renames in diff notes without falsely flagging untouched declarations', () => {
  const { directory, git, run } = repository();
  const commit = (message: string) =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', message);
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );

  writeFileSync(
    join(directory, 'pure.ts'),
    'export function unchangedOne() { return 1; }\nexport function unchangedTwo() { return 2; }\n',
  );
  writeFileSync(
    join(directory, 'edited.ts'),
    [
      'export function alpha() { return "a1"; }',
      'export function beta() { return "b1"; }',
      'export function gamma() { return "c1"; }',
      'export function delta() { return "d1"; }',
      'export function epsilon() { return "e1"; }',
      '',
    ].join('\n'),
  );
  git('add', '--', 'package');
  commit('initial');

  // 1. Pure rename (R100): pure.ts -> pure-renamed.ts.
  git('mv', 'package/pure.ts', 'package/pure-renamed.ts');

  // 2. Rename with edit (R08x): edited.ts -> edited-renamed.ts, modifying only beta().
  git('mv', 'package/edited.ts', 'package/edited-renamed.ts');
  writeFileSync(
    join(directory, 'edited-renamed.ts'),
    readFileSync(join(directory, 'edited-renamed.ts'), 'utf8').replace('"b1"', '"b2"'),
  );
  git('add', '--', 'package');

  const jsonRes = run('HEAD', '--format', 'json');
  expect(jsonRes.status).toBe(0);
  expect(jsonRes.stderr).toBe('');
  const report = JSON.parse(jsonRes.stdout);
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  expect(report.notes).toContainEqual({ kind: 'renamed-file', from: 'pure.ts', file: 'pure-renamed.ts' });
  expect(report.notes).toContainEqual({ kind: 'renamed-file', from: 'edited.ts', file: 'edited-renamed.ts' });
  expect(report.notes.some((n: { kind: string }) => n.kind === 'deleted-file' || n.kind === 'no-hunks')).toBe(false);
  expect(report.changes.map((c: { symbol: { name: string } }) => c.symbol.name)).toEqual(['beta']);

  const textRes = run('HEAD');
  expect(textRes.status).toBe(0);
  expect(textRes.stdout).toContain('Renamed file: pure.ts → pure-renamed.ts');
  expect(textRes.stdout).toContain('Renamed file: edited.ts → edited-renamed.ts');

  const mdRes = run('HEAD', '--format', 'markdown');
  expect(mdRes.status).toBe(0);
  expect(mdRes.stdout).toContain('- Renamed file: pure.ts → pure-renamed.ts');
});

it('resolves case-drifted paths from git diff against inventoried files without falling into outside-scan', () => {
  const { directory, git } = repository();
  const commit = (message: string) =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', message);
  writeFileSync(
    join(directory, 'rename-src.ts'),
    [
      'export function alpha() { return "a1"; }',
      'export function beta() { return "b1"; }',
      'export function gamma() { return "c1"; }',
      'export function delta() { return "d1"; }',
      'export function epsilon() { return "e1"; }',
      '',
    ].join('\n'),
  );
  git('add', '--', 'package');
  commit('initial');

  const definitions = join(directory, 'definitions.ts');
  writeFileSync(definitions, readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimEnd()'));
  git('mv', 'package/rename-src.ts', 'package/rename-dst.ts');
  writeFileSync(
    join(directory, 'rename-dst.ts'),
    readFileSync(join(directory, 'rename-dst.ts'), 'utf8').replace('"b1"', '"b2"'),
  );
  git('add', '--', 'package');

  const scanned = scan(directory);
  const reCase = (filePath: string) =>
    filePath === 'definitions.ts' ? 'Definitions.ts' : filePath === 'rename-dst.ts' ? 'Rename-Dst.ts' : filePath;
  const driftedInventory = {
    ...scanned,
    files: scanned.files.map((file) => ({ ...file, path: reCase(file.path) })),
    symbols: scanned.symbols.map((symbol) => ({
      ...symbol,
      location: { ...symbol.location, file: reCase(symbol.location.file) },
    })),
    references: scanned.references.map((ref) => ({
      ...ref,
      location: { ...ref.location, file: reCase(ref.location.file) },
    })),
  };

  const report = changeImpact(directory, 'HEAD', driftedInventory);
  expect(report.notes.some((note) => note.kind === 'outside-scan')).toBe(false);
  expect(report.changes.map((change) => change.symbol.name).sort()).toEqual(['beta', 'normalize']);

  const definitionsEntry = driftedInventory.files.find((file) => file.path === 'Definitions.ts')!;
  const ambiguousInventory = {
    ...driftedInventory,
    files: [...driftedInventory.files, { ...definitionsEntry, path: 'DEFINITIONS.TS' }],
  };
  const ambiguousReport = changeImpact(directory, 'HEAD', ambiguousInventory);
  expect(ambiguousReport.notes).toContainEqual({
    kind: 'outside-scan',
    file: 'definitions.ts',
    reason: 'not inventoried',
  });
});
