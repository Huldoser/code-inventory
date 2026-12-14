import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { reachability, scan, workspaceEntries } from '../src/index.ts';

function project(prefix: string, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const sources = [
  '.eslintrc.ts',
  '.config/c.ts',
  'app/(marketing)/page/route.ts',
  'app/[id]/route.ts',
  'src/.hidden/h.ts',
  'src/a.test.ts',
  'src/a.ts',
  'src/b.ts',
  'src/deep/x/d.ts',
];
const root = project(
  'globs-',
  Object.fromEntries(sources.map((path, index) => [path, `export function f${index}() {}\n`])),
);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const excluded = (...exclude: string[]) =>
  scan(root, { exclude })
    .files.filter((file) => file.reason === 'scan-exclude')
    .map((file) => file.path)
    .sort();

it('skips dot files and folders in glob options unless the pattern names them', () => {
  const visible = [
    'app/(marketing)/page/route.ts',
    'app/[id]/route.ts',
    'src/a.test.ts',
    'src/a.ts',
    'src/b.ts',
    'src/deep/x/d.ts',
  ];
  expect(excluded('**')).toEqual(visible);
  expect(excluded('**/*.ts')).toEqual(visible);
  expect(excluded('*')).toEqual([]);
  expect(excluded('src/**')).toEqual(['src/a.test.ts', 'src/a.ts', 'src/b.ts', 'src/deep/x/d.ts']);
  expect(excluded('src/.hidden/**', '.config/*')).toEqual(['.config/c.ts', 'src/.hidden/h.ts']);
  expect(excluded('**/.*')).toEqual(['.eslintrc.ts']);
  expect(excluded('**/.*/**')).toEqual(['.config/c.ts', 'src/.hidden/h.ts']);
  expect(excluded('.*.ts', 'src/{a,.hidden/h}.ts')).toEqual(['.eslintrc.ts', 'src/.hidden/h.ts', 'src/a.ts']);
});

it('supports globstars, braces, extglobs and character classes in glob options', () => {
  expect(excluded('src/**/*.ts')).toEqual(['src/a.test.ts', 'src/a.ts', 'src/b.ts', 'src/deep/x/d.ts']);
  expect(excluded('src/deep/**/d.ts', '**/x/*')).toEqual(['src/deep/x/d.ts']);
  expect(excluded('src/{a,b}.ts')).toEqual(['src/a.ts', 'src/b.ts']);
  expect(excluded('src/*.{test,spec}.ts')).toEqual(['src/a.test.ts']);
  expect(excluded('src/@(a|b).ts')).toEqual(['src/a.ts', 'src/b.ts']);
  expect(excluded('src/!(*.test).ts')).toEqual(['src/a.ts', 'src/b.ts']);
  expect(excluded('src/[!a].ts', 'src/?.test.ts')).toEqual(['src/a.test.ts', 'src/b.ts']);
});

it('reads parentheses, pipes, backslashes and a leading ! in glob options literally', () => {
  expect(excluded('app/(marketing)/**')).toEqual(['app/(marketing)/page/route.ts']);
  expect(excluded('app/[[]id]/route.ts')).toEqual(['app/[id]/route.ts']);
  expect(excluded('src/a.ts|src/b.ts')).toEqual([]);
  expect(excluded('!src/a.ts')).toEqual([]);
  expect(excluded('src\\a.ts', 'src//b.ts', 'src/./deep/../a.test.ts')).toEqual([
    'src/a.test.ts',
    'src/a.ts',
    'src/b.ts',
  ]);
  expect(excluded('')).toEqual([]);
});

it('matches glob options case-sensitively and accepts a leading ./', () => {
  expect(excluded('SRC/*.ts', 'src/[A-B].ts', 'src/@(A).ts')).toEqual([]);
  expect(excluded('./src/*.ts')).toEqual(['src/a.test.ts', 'src/a.ts', 'src/b.ts']);
});

it('assigns scopes and entry files with glob options', () => {
  const inventory = scan(root, { scopes: { test: ['.config/**'], tooling: ['src/**/*.test.ts'] } });
  const scopes = Object.fromEntries(inventory.symbols.map((symbol) => [symbol.location.file, symbol.scope]));
  expect(scopes['.config/c.ts']).toBe('test');
  expect(scopes['src/a.test.ts']).toBe('tooling');
  expect(scopes['src/a.ts']).toBe('production');
  const report = reachability(inventory, [], { entryGlobs: ['app/(marketing)/**/route.ts', './src/{a,b}.ts'] });
  expect(report.entries).toEqual(['app/(marketing)/page/route.ts', 'src/a.ts', 'src/b.ts']);
  expect(() => reachability(inventory, [], { entryGlobs: ['src/**/.*.ts'] })).toThrow(
    'No analyzed entry files match: src/**/.*.ts',
  );
});

it('prints no warnings from the library or the CLI when glob options are used', () => {
  const workspaces = project('globs-workspaces-', {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', '!packages/b'] }),
    'packages/a/package.json': JSON.stringify({ main: './index.ts' }),
    'packages/a/index.ts': 'export function a() {}\n',
    'packages/b/package.json': JSON.stringify({ main: './index.ts' }),
    'packages/b/index.ts': 'export function b() {}\n',
  });
  onTestFinished(() => rmSync(workspaces, { recursive: true, force: true }));
  const library = pathToFileURL(resolve(import.meta.dirname, '../dist/index.js')).href;
  const script = `
    import { reachability, scan, workspaceEntries } from ${JSON.stringify(library)};
    const inventory = scan(process.argv[1], { exclude: ['src/b.ts'], scopes: { test: ['**/*.test.ts'] } });
    reachability(inventory, [], { entryGlobs: ['src/*.ts'] });
    const entries = workspaceEntries(process.argv[2], scan(process.argv[2])).map((origin) => origin.file);
    process.stdout.write(JSON.stringify(entries));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root, workspaces], {
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual(['packages/a/index.ts']);
  expect(workspaceEntries(workspaces, scan(workspaces)).map((origin) => origin.file)).toEqual(['packages/a/index.ts']);

  const cli = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, '../dist/cli.js'), root, '--exclude', 'src/b.ts', '--entry-glob', 'src/*.ts'],
    { encoding: 'utf8' },
  );
  expect(cli.stderr).toBe('');
  expect(cli.status).toBe(0);
});
