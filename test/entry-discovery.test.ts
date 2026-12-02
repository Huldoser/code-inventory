import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { scan, workspaceEntries } from '../src/index.ts';

it('reports workspace manifest origins and scopes HTTP handler invocations to each route', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-entries-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', '!packages/ignored'] }),
    'packages/ignored/package.json': JSON.stringify({ main: './absent.ts' }),
    'packages/lib/package.json': JSON.stringify({ exports: { '.': './service.ts' } }),
    'packages/lib/service.ts': 'export function serve() {}',
    'packages/cli/package.json': JSON.stringify({ bin: { example: './cli.ts' } }),
    'packages/cli/cli.ts': "import {serve} from '../lib/service'; serve();",
    'app/a/route.ts': 'export function GET(){ one(); } function one() {} export function helper() {}',
    'app/b/route.ts': 'export function GET(){ two(); } function two() {}',
    'app/_private/route.ts': 'export function GET(){}',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, '../dist/cli.js'), root, '--workspace-entries', '--next-routes', '--format', 'json'],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout);
  expect(report.entryOrigins).toEqual([
    { file: 'packages/cli/cli.ts', manifest: 'packages/cli/package.json', field: 'bin.example' },
    { file: 'packages/lib/service.ts', manifest: 'packages/lib/package.json', field: 'exports[.]' },
  ]);
  expect(report.entries).toEqual([
    'app/a/route.ts',
    'app/b/route.ts',
    'packages/cli/cli.ts',
    'packages/lib/service.ts',
  ]);
  expect(
    report.declarations
      .filter((s: { status: string }) => s.status === 'reachable')
      .map((s: { name: string }) => s.name)
      .sort(),
  ).toEqual(['GET', 'GET', 'one', 'serve', 'two']);
});

it('selects workspace folders as npm does, including dot folders and exclusions', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-globs-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const member of ['packages/a', 'packages/b', 'packages/b/nested', 'packages/.hidden']) {
    mkdirSync(join(root, member), { recursive: true });
    writeFileSync(join(root, member, 'package.json'), JSON.stringify({ main: './index.ts' }));
    writeFileSync(join(root, member, 'index.ts'), 'export const value = 1;\n');
  }
  writeFileSync(join(root, 'root.ts'), 'export const value = 1;\n');
  const inventory = scan(root);
  const members = (workspaces: string[]) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ main: './root.ts', workspaces }));
    return workspaceEntries(root, inventory)
      .map((origin) => dirname(origin.manifest))
      .filter((member) => member !== '.')
      .sort();
  };
  expect(members(['packages/*'])).toEqual(['packages/a', 'packages/b']);
  expect(members(['packages/**'])).toEqual(['packages/a', 'packages/b', 'packages/b/nested']);
  expect(members(['packages/.*'])).toEqual(['packages/.hidden']);
  expect(members(['packages/{a,b}', '!!packages/.hidden'])).toEqual(['packages/.hidden', 'packages/a', 'packages/b']);
  expect(members(['./packages/*/', '!/packages/b'])).toEqual(['packages/a']);
  expect(members(['packages/**', '!packages/b'])).toEqual(['packages/a', 'packages/b/nested']);
  // A later pattern that an exclusion matches cancels the exclusion.
  expect(members(['packages/*', '!packages/b', 'packages/b'])).toEqual(['packages/a', 'packages/b']);
  expect(members(['packages/*', '!packages/*', 'packages/a'])).toEqual(['packages/a', 'packages/b']);
  // Otherwise an exclusion applies wherever it is listed, and to dot folders too.
  expect(members(['!packages/b', 'packages/*'])).toEqual(['packages/a']);
  expect(members(['packages/**', '!packages/b/**'])).toEqual(['packages/a']);
  expect(members(['packages/.*', '!packages/*'])).toEqual([]);
});
