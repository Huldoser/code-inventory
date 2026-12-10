import { expect, it, onTestFinished } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scan, usages, workspaceEntries } from '../src/index.ts';

const root = resolve(import.meta.dirname, 'fixtures/projects');
const options = {
  projects: ['solution.json', 'other.json'],
  exclude: ['**/ignored.ts'],
  scopes: { test: ['app/**'], tooling: ['demo.ts'] },
};

it('counts shared files once and resolves cross-project calls using the owning project', () => {
  const inventory = scan(root, options);
  expect(inventory.diagnostics).toEqual([]);
  const usage = usages(inventory, 'format');
  expect(usage.counts.directCallSites).toBe(2);
  expect(
    usages(inventory, 'extra')
      .references.filter((ref) => ref.kind === 'call')
      .map((ref) => ref.location.file),
  ).toEqual(['demo.ts']);
  expect(
    usage.references
      .filter((ref) => ref.kind === 'call')
      .map((ref) => [ref.location.file, ref.location.line, ref.scope]),
  ).toEqual([
    ['app/client.ts', 3, 'test'],
    ['demo.ts', 2, 'tooling'],
  ]);
  expect(inventory.files.find((file) => file.path === 'app/client.ts')?.project).toBe('app/custom.json');
  expect(inventory.files.find((file) => file.path === 'app/ignored.ts')?.reason).toBe('scan-exclude');
  expect(scan(root, { ...options, projects: [...options.projects].reverse() })).toEqual(inventory);
});

it('traverses solution references and fingerprints inherited configuration', () => {
  const inventory = scan(root, { projects: ['solution.json'] });
  expect(inventory.config.projects).toEqual(['app/custom.json', 'lib/tsconfig.json', 'solution.json']);
  expect(inventory.config.inputs).toContainEqual({
    path: 'base.json',
    hash: createHash('sha256')
      .update(readFileSync(resolve(root, 'base.json')))
      .digest('hex'),
  });
  expect(inventory.files.find((file) => file.path === 'demo.ts')?.reason).toBe('project-config');
  expect(usages(inventory, 'format').counts.directCallSites).toBe(2);
});

it('exposes repeated projects, exclusions and scope globs through the CLI', () => {
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const result = spawnSync(
    process.execPath,
    [
      cli,
      root,
      '--project',
      'solution.json',
      '--project',
      'other.json',
      '--exclude',
      '**/ignored.ts',
      '--test',
      'app/**',
      '--tooling',
      'demo.ts',
      '--format',
      'json',
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(scan(root, options));
  expect(() => scan(root, { projects: ['missing.json'] })).toThrow('missing.json');
});

it('auto-discovers per-workspace tsconfig.json files in npm monorepos without a root tsconfig', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monorepo-tsconfig-npm-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', '!packages/ignored'] }),
    'packages/lib/package.json': JSON.stringify({ name: '@mono/lib', exports: { '.': './dist/index.js' } }),
    'packages/lib/tsconfig.json': JSON.stringify({
      compilerOptions: {
        outDir: 'dist',
        rootDir: 'src',
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: { '@lib/*': ['./src/*'] },
      },
      include: ['src'],
    }),
    'packages/lib/src/helper.ts': 'export function helper() { return 42; }\n',
    'packages/lib/src/index.ts':
      "import { helper } from '@lib/helper';\nexport function runLib() { return helper(); }\n",
    'packages/app/package.json': JSON.stringify({ name: '@mono/app', main: './src/main.ts' }),
    'packages/app/tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: { '@app/*': ['./src/*'] },
      },
      include: ['src'],
    }),
    'packages/app/src/util.ts': 'export function appUtil() { return 1; }\n',
    'packages/app/src/main.ts': "import { appUtil } from '@app/util';\nappUtil();\n",
    'packages/ignored/package.json': JSON.stringify({ name: '@mono/ignored', main: './src/x.ts' }),
    'packages/ignored/tsconfig.json': JSON.stringify({ include: ['src'] }),
    'packages/ignored/src/x.ts': 'export function ignoredFn() {}\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  const inventory = scan(dir);
  expect(inventory.diagnostics).toEqual([]);
  expect(inventory.config.entries).toEqual(['packages/app/tsconfig.json', 'packages/lib/tsconfig.json']);
  expect(inventory.config.projects).toEqual(['packages/app/tsconfig.json', 'packages/lib/tsconfig.json']);
  expect(inventory.files.find((f) => f.path === 'packages/lib/src/index.ts')?.project).toBe(
    'packages/lib/tsconfig.json',
  );
  expect(inventory.files.find((f) => f.path === 'packages/app/src/main.ts')?.project).toBe(
    'packages/app/tsconfig.json',
  );
  expect(inventory.files.find((f) => f.path === 'packages/ignored/src/x.ts')?.reason).toBe('project-config');
  expect(usages(inventory, 'helper').counts.directCallSites).toBe(1);
  expect(usages(inventory, 'appUtil').counts.directCallSites).toBe(1);
  // workspaceEntries automatically reuses the discovered workspace tsconfigs for compiled output mapping!
  expect(workspaceEntries(dir, inventory)).toEqual([
    { file: 'packages/app/src/main.ts', manifest: 'packages/app/package.json', field: 'main' },
    { file: 'packages/lib/src/index.ts', manifest: 'packages/lib/package.json', field: 'exports[.]' },
  ]);
});

it('auto-discovers pnpm workspace tsconfigs when root tsconfig has no references, and respects root solution references', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monorepo-tsconfig-pnpm-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
      files: [],
    }),
    'packages/a/package.json': JSON.stringify({ name: 'a' }),
    'packages/a/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.json', include: ['src'] }),
    'packages/a/src/a.ts': 'export function alpha() { return 1; }\n',
    'packages/b/package.json': JSON.stringify({ name: 'b' }),
    'packages/b/jsconfig.json': JSON.stringify({ include: ['src'] }),
    'packages/b/src/b.js': 'export function beta() { return 2; }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  const auto = scan(dir);
  expect(auto.config.entries).toEqual(['packages/a/tsconfig.json', 'packages/b/jsconfig.json', 'tsconfig.json']);
  expect(auto.files.find((f) => f.path === 'packages/a/src/a.ts')?.project).toBe('packages/a/tsconfig.json');
  expect(auto.files.find((f) => f.path === 'packages/b/src/b.js')?.project).toBe('packages/b/jsconfig.json');

  // When explicit --project is given, auto-discovery does not add other workspace configs.
  const explicit = scan(dir, { projects: ['packages/a/tsconfig.json'] });
  expect(explicit.config.entries).toEqual(['packages/a/tsconfig.json']);
  expect(explicit.files.find((f) => f.path === 'packages/b/src/b.js')?.status).toBe('excluded');

  // When root tsconfig declares solution references, only referenced projects are loaded.
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [{ path: './packages/a' }],
    }),
  );
  const solution = scan(dir);
  expect(solution.config.entries).toEqual(['tsconfig.json']);
  expect(solution.config.projects).toEqual(['packages/a/tsconfig.json', 'tsconfig.json']);
  expect(solution.files.find((f) => f.path === 'packages/b/src/b.js')?.status).toBe('excluded');
});
