import { Ajv } from 'ajv';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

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
