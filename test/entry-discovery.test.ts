import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { scan, workspaceEntries } from '../src/index.ts';
import { parsePnpmWorkspacePackages } from '../src/pnpm-workspace.ts';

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

it('discovers workspace entries from pnpm-workspace.yaml via library and CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'pnpm-workspace-entries-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pnpmWorkspace = [
    '\uFEFF---',
    '# Workspace catalog with a nested packages key that must be ignored',
    'catalog:',
    '  packages: ^1.0.0',
    '  react: ^19.0.0',
    '',
    'packages: # member patterns',
    '  # Core workspace members',
    "  - 'packages/*'",
    '  - "apps/*" # double quoted',
    '  - tools/* # unquoted',
    "  - '!packages/ignored' # exclusion",
    '',
    'onlyBuiltDependencies:',
    '  - esbuild',
    '...',
    '',
  ].join('\r\n');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, name: 'pnpm-monorepo' }),
    'pnpm-workspace.yaml': pnpmWorkspace,
    'packages/ignored/package.json': JSON.stringify({ main: './absent.ts' }),
    'packages/lib/package.json': JSON.stringify({ exports: { '.': './index.ts' } }),
    'packages/lib/index.ts': 'export function helper() { return 1; }\n',
    'apps/web/package.json': JSON.stringify({ main: './main.ts' }),
    'apps/web/main.ts': "import { helper } from '../../packages/lib/index';\nhelper();\n",
    'tools/check/package.json': JSON.stringify({ bin: { check: './cli.ts' } }),
    'tools/check/cli.ts': 'export function run() {}\nrun();\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  const origins = workspaceEntries(root, inventory).sort((a, b) => a.file.localeCompare(b.file));
  expect(origins).toEqual([
    { file: 'apps/web/main.ts', manifest: 'apps/web/package.json', field: 'main' },
    { file: 'packages/lib/index.ts', manifest: 'packages/lib/package.json', field: 'exports[.]' },
    { file: 'tools/check/cli.ts', manifest: 'tools/check/package.json', field: 'bin.check' },
  ]);

  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, '../dist/cli.js'), root, '--workspace-entries', '--format', 'json'],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout);
  expect(report.entries).toEqual(['apps/web/main.ts', 'packages/lib/index.ts', 'tools/check/cli.ts']);
  expect(report.entryOrigins).toEqual([
    { file: 'apps/web/main.ts', manifest: 'apps/web/package.json', field: 'main' },
    { file: 'packages/lib/index.ts', manifest: 'packages/lib/package.json', field: 'exports[.]' },
    { file: 'tools/check/cli.ts', manifest: 'tools/check/package.json', field: 'bin.check' },
  ]);
});

it('supports inline flow sequences and pnpm workspaces without a root package.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'pnpm-workspace-no-root-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'pnpm-workspace.yaml': "packages: ['packages/*', '!packages/ignored'] # inline flow\n",
    'packages/ignored/package.json': JSON.stringify({ main: './absent.ts' }),
    'packages/core/package.json': JSON.stringify({ main: './index.ts' }),
    'packages/core/index.ts': 'export function core() {}\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  expect(workspaceEntries(root, inventory)).toEqual([
    { file: 'packages/core/index.ts', manifest: 'packages/core/package.json', field: 'main' },
  ]);

  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, '../dist/cli.js'), root, '--workspace-entries', '--format', 'json'],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout);
  expect(report.entries).toEqual(['packages/core/index.ts']);
});

it('prefers package.json workspaces over pnpm-workspace.yaml when both are defined', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-precedence-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
    'packages/a/package.json': JSON.stringify({ main: './index.ts' }),
    'packages/a/index.ts': 'export const a = 1;\n',
    'apps/b/package.json': JSON.stringify({ main: './index.ts' }),
    'apps/b/index.ts': 'export const b = 2;\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  expect(workspaceEntries(root, inventory)).toEqual([
    { file: 'packages/a/index.ts', manifest: 'packages/a/package.json', field: 'main' },
  ]);

  // Malformed package.json#workspaces still throws instead of falling back.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, workspaces: 'packages/*' }));
  expect(() => workspaceEntries(root, inventory)).toThrow('Expected an npm workspaces array in package.json.');
});

it('reports a clear error when neither package.json workspaces nor pnpm-workspace.yaml is present', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-missing-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'index.ts'), 'export const value = 1;\n');
  const inventory = scan(root);

  expect(() => workspaceEntries(root, inventory)).toThrow(
    'Expected a workspaces array in package.json or a packages list in pnpm-workspace.yaml.',
  );

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'plain-pkg' }));
  expect(() => workspaceEntries(root, inventory)).toThrow(
    'Expected a workspaces array in package.json or a packages list in pnpm-workspace.yaml.',
  );
});

it('parses pnpm-workspace.yaml edge cases and rejects invalid or unsupported YAML constructs', () => {
  // Zero-indented block sequence, hash inside quotes, escaped quotes.
  expect(
    parsePnpmWorkspacePackages(
      ['packages:', "- 'packages/#team/*'", '- "apps/\\"quoted\\"/\\\\sub"', "- 'it''s-a-dir/*'", 'other: true'].join(
        '\n',
      ),
    ),
  ).toEqual(['packages/#team/*', 'apps/"quoted"/\\sub', "it's-a-dir/*"]);

  // Inline flow sequence with mixed quoting and trailing comma.
  expect(parsePnpmWorkspacePackages('packages: ["packages/*", \'!packages/ignored\', tools/*,] # comment')).toEqual([
    'packages/*',
    '!packages/ignored',
    'tools/*',
  ]);

  // Missing top-level packages key (only nested under catalog).
  expect(() => parsePnpmWorkspacePackages('catalog:\n  packages:\n    - foo\n')).toThrow(
    /Expected a packages list in pnpm-workspace\.yaml/,
  );

  // Empty packages list (flow and block).
  expect(() => parsePnpmWorkspacePackages('packages: []\n')).toThrow(/non-empty packages list/);
  expect(() => parsePnpmWorkspacePackages('packages:\ncatalog:\n  foo: 1\n')).toThrow(/non-empty packages list/);

  // Non-list packages scalar.
  expect(() => parsePnpmWorkspacePackages("packages: 'packages/*'\n")).toThrow(/Expected a packages list/);

  // Unclosed quotes and brackets.
  expect(() => parsePnpmWorkspacePackages("packages:\n  - 'packages/*\n")).toThrow(/Unclosed single-quoted/);
  expect(() => parsePnpmWorkspacePackages('packages:\n  - "packages/*\n')).toThrow(/Unclosed double-quoted/);
  expect(() => parsePnpmWorkspacePackages("packages: ['packages/*'\n")).toThrow(/Unclosed flow sequence/);
  expect(() => parsePnpmWorkspacePackages("packages: ['packages/*',")).toThrow(/Unclosed flow sequence/);

  // Block scalar indicators.
  expect(() => parsePnpmWorkspacePackages('packages: |\n  packages/*\n')).toThrow(/Block scalars are not supported/);
  expect(() => parsePnpmWorkspacePackages('packages:\n  - |\n    packages/*\n')).toThrow(
    /Block scalars are not supported/,
  );
  expect(() => parsePnpmWorkspacePackages('packages:\n  - >-\n    packages/*\n')).toThrow(
    /Block scalars are not supported/,
  );

  // Anchors and aliases.
  expect(() => parsePnpmWorkspacePackages("packages:\n  - &pkg 'packages/*'\n")).toThrow(
    /YAML anchors and aliases are not supported/,
  );
  expect(() => parsePnpmWorkspacePackages('packages:\n  - *pkg\n')).toThrow(
    /YAML anchors and aliases are not supported/,
  );
  expect(() => parsePnpmWorkspacePackages('packages: [*pkg]\n')).toThrow(/YAML anchors and aliases are not supported/);

  // Nested mappings inside packages.
  expect(() => parsePnpmWorkspacePackages('packages:\n  - name: foo\n')).toThrow(/Nested mappings are not supported/);
  expect(() => parsePnpmWorkspacePackages('packages:\n  foo: bar\n')).toThrow(/Expected a packages list/);
  expect(() => parsePnpmWorkspacePackages('packages: [name: foo]\n')).toThrow(/Nested mappings are not supported/);
});
