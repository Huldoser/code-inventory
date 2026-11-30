import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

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
