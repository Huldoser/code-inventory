import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { packageEntries, reachability, scan, workspaceEntries } from '../src/index.ts';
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

it('supports package.json module field alongside main when exports is absent, including compiled outputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'package-module-field-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: 'src', module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['src'],
    }),
    'package.json': JSON.stringify({
      name: 'dual-legacy',
      main: './src/cjs.ts',
      module: './dist/esm.js',
    }),
    'src/cjs.ts': 'export function fromCjs() { return 1; }\n',
    'src/esm.ts': 'export function fromEsm() { return 2; }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  expect(packageEntries(root, inventory)).toEqual(['src/cjs.ts', 'src/esm.ts']);

  // Module-only manifest (no main or exports).
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'esm-only', module: './dist/esm.js' }));
  expect(packageEntries(root, inventory)).toEqual(['src/esm.ts']);

  // Exports takes precedence over both main and module.
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'with-exports',
      exports: './src/cjs.ts',
      main: './src/missing-main.ts',
      module: './src/missing-module.ts',
    }),
  );
  expect(packageEntries(root, inventory)).toEqual(['src/cjs.ts']);
});

it('resolves referenced local #imports across runtime conditions and wildcards without promoting unused files', () => {
  const root = mkdtempSync(join(tmpdir(), 'package-subpath-imports-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: 'src', module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['src'],
    }),
    'package.json': JSON.stringify({
      name: 'subpath-imports-pkg',
      exports: { '.': './src/index.ts' },
      imports: {
        '#platform': {
          types: './dist/platform.d.ts',
          node: './src/platform-node.ts',
          browser: './src/platform-browser.ts',
        },
        '#internal/*': './src/internal/*.ts',
        '#internal/secret': null,
        '#compiled': './dist/compiled.js',
        '#type-only': './src/types.ts',
        '#unused': './src/unused.ts',
        '#external': 'external-dep',
      },
    }),
    'src/index.ts': [
      "import { initPlatform } from '#platform';",
      "import { used } from '#internal/used';",
      "import { compiled } from '#compiled';",
      "import type { Shape } from '#type-only';",
      "import ext from '#external';",
      'export function run(s: Shape) { return [initPlatform(), used(), compiled(), s, ext]; }',
      'run({ ok: true });',
      '',
    ].join('\n'),
    'src/platform-node.ts': 'export function initPlatform() { return "node"; }\n',
    'src/platform-browser.ts': 'export function initPlatform() { return "browser"; }\n',
    'src/internal/used.ts': 'export function used() { return 1; }\n',
    'src/internal/dead.ts': 'export function dead() { return 0; }\n',
    'src/compiled.ts': 'export function compiled() { return 2; }\n',
    'src/types.ts': 'export interface Shape { ok: boolean }\nexport function unusedTypeFileFn() {}\n',
    'src/unused.ts': 'export function neverImported() { return 3; }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  const entries = packageEntries(root, inventory);
  expect(entries).toEqual([
    'src/compiled.ts',
    'src/index.ts',
    'src/internal/used.ts',
    'src/platform-browser.ts',
    'src/platform-node.ts',
  ]);

  const paths = reachability(inventory, entries);
  expect(paths.declarations.find((d) => d.name === 'dead')?.status).toBe('no-known-path');
  expect(paths.declarations.find((d) => d.name === 'neverImported')?.status).toBe('no-known-path');
  expect(paths.declarations.find((d) => d.name === 'unusedTypeFileFn')?.status).toBe('no-known-path');
});

it('reports module and imports origins in workspaceEntries respecting nearest package.json boundaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-module-imports-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      imports: { '#shared': './root-shared.ts' },
    }),
    'root-shared.ts': 'export function rootShared() {}\n',
    'packages/a/package.json': JSON.stringify({
      name: '@ws/a',
      module: './index.ts',
      imports: {
        '#shared': {
          node: './shared-node.ts',
          default: './shared-default.ts',
        },
      },
    }),
    'packages/a/index.ts': "import { s } from '#shared';\ns();\n",
    'packages/a/shared-node.ts': 'export function s() { return 1; }\n',
    'packages/a/shared-default.ts': 'export function s() { return 2; }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  const origins = workspaceEntries(root, inventory).sort(
    (a, b) => a.file.localeCompare(b.file) || a.field.localeCompare(b.field),
  );
  expect(origins).toEqual([
    { file: 'packages/a/index.ts', manifest: 'packages/a/package.json', field: 'module' },
    { file: 'packages/a/shared-default.ts', manifest: 'packages/a/package.json', field: 'imports[#shared]' },
    { file: 'packages/a/shared-node.ts', manifest: 'packages/a/package.json', field: 'imports[#shared]' },
  ]);
});

it('falls back to unambiguous bundler source conventions in packageEntries when tsconfig has noEmit', () => {
  const root = mkdtempSync(join(tmpdir(), 'package-bundler-fallback-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        noEmit: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        jsx: 'react',
      },
      include: ['src', 'root-entry.ts'],
    }),
    'package.json': JSON.stringify({
      name: 'bundled-pkg',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.mjs',
          require: './dist/index.cjs',
        },
        './cli': './build/cli.cjs',
        './ui': './lib/sub/widget.js',
        './feature': './out/esm/feature.mjs',
        './root': './root-entry.js',
        './plugins/*': './dist/plugins/*.mjs',
        './styles.css': './dist/styles.css',
      },
    }),
    'root-entry.ts': 'export function fromRoot() { return 0; }\n',
    'src/index.ts': 'export function main() { return 1; }\n',
    'src/cli.ts': 'export function runCli() { return 2; }\n',
    'src/sub/widget.tsx': 'export function Widget() { return null; }\n',
    'src/feature.ts': 'export function feature() { return 3; }\n',
    'src/plugins/alpha.ts': 'export function alpha() { return 4; }\n',
    'src/plugins/beta.mts': 'export function beta() { return 5; }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  expect(packageEntries(root, inventory)).toEqual([
    'root-entry.ts',
    'src/cli.ts',
    'src/feature.ts',
    'src/index.ts',
    'src/plugins/alpha.ts',
    'src/plugins/beta.mts',
    'src/sub/widget.tsx',
  ]);

  // Ambiguous fallback matches (both .ts and .mts analyzed) still throw in packageEntries.
  writeFileSync(join(root, 'src/dup.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src/dup.mts'), 'export const b = 2;\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ambiguous-pkg', main: './dist/dup.js' }));
  const ambiguousInventory = scan(root);
  expect(
    ambiguousInventory.files.filter((file) => file.status === 'analyzed' && file.path.startsWith('src/dup.')),
  ).toHaveLength(2);
  expect(() => packageEntries(root, ambiguousInventory)).toThrow(
    'Cannot map package entry to one analyzed source: dist/dup.js',
  );

  // Unmapped compiled targets still throw in packageEntries.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'unmapped-pkg', main: './dist/missing.js' }));
  expect(() => packageEntries(root, ambiguousInventory)).toThrow(
    'Cannot map package entry to one analyzed source: dist/missing.js',
  );
});

it('keeps workspaceEntries resilient across bundled packages, non-code assets, and unmapped members', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-bundler-resilient-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'packages/bundled/package.json': JSON.stringify({
      name: '@mono/bundled',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.mjs',
          require: './dist/index.cjs',
        },
        './styles.css': './dist/styles.css',
        './package.json': './package.json',
      },
      bin: { bundled: './dist/bin.mjs' },
    }),
    'packages/bundled/tsconfig.json': JSON.stringify({
      compilerOptions: { noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['src'],
    }),
    'packages/bundled/src/index.ts': 'export function bundledMain() { return 1; }\n',
    'packages/bundled/src/bin.ts': 'export function bundledBin() { return 2; }\n',
    'packages/assets/package.json': JSON.stringify({
      name: '@mono/assets',
      exports: {
        './theme.css': './theme.css',
        './App.vue': './src/App.vue',
        './Page.astro': './src/Page.astro',
        './Widget.svelte': './src/Widget.svelte',
        './types': './dist/index.d.ts',
        './meta': './meta.json',
      },
    }),
    'packages/unmapped/package.json': JSON.stringify({
      name: '@mono/unmapped',
      exports: {
        '.': './dist/generated-only.js',
        './sub/*': './dist/sub/*.js',
      },
    }),
    'packages/ambiguous/package.json': JSON.stringify({
      name: '@mono/ambiguous',
      main: './dist/entry.js',
    }),
    'packages/ambiguous/tsconfig.json': JSON.stringify({
      compilerOptions: { noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['src'],
    }),
    'packages/ambiguous/src/entry.ts': 'export const one = 1;\n',
    'packages/ambiguous/src/entry.mts': 'export const two = 2;\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const inventory = scan(root);
  const origins = workspaceEntries(root, inventory).sort(
    (a, b) => a.file.localeCompare(b.file) || a.field.localeCompare(b.field),
  );
  expect(origins).toEqual([
    { file: 'packages/bundled/src/bin.ts', manifest: 'packages/bundled/package.json', field: 'bin.bundled' },
    { file: 'packages/bundled/src/index.ts', manifest: 'packages/bundled/package.json', field: 'exports[.]' },
  ]);

  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, '../dist/cli.js'), root, '--workspace-entries', '--format', 'json'],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout).entries).toEqual(['packages/bundled/src/bin.ts', 'packages/bundled/src/index.ts']);

  // When zero entries resolve across all workspaces, workspaceEntries still throws.
  const emptyRoot = mkdtempSync(join(tmpdir(), 'workspace-zero-entries-'));
  onTestFinished(() => rmSync(emptyRoot, { recursive: true, force: true }));
  mkdirSync(join(emptyRoot, 'packages/assets'), { recursive: true });
  mkdirSync(join(emptyRoot, 'packages/unmapped'), { recursive: true });
  writeFileSync(join(emptyRoot, 'package.json'), JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  writeFileSync(
    join(emptyRoot, 'packages/assets/package.json'),
    JSON.stringify({ name: '@mono/assets', exports: { './style.css': './style.css' } }),
  );
  writeFileSync(
    join(emptyRoot, 'packages/unmapped/package.json'),
    JSON.stringify({ name: '@mono/unmapped', main: './dist/absent.js' }),
  );
  writeFileSync(join(emptyRoot, 'packages/unmapped/other.ts'), 'export const x = 1;\n');
  const emptyInventory = scan(emptyRoot);
  expect(() => workspaceEntries(emptyRoot, emptyInventory)).toThrow(
    'No explicit runtime entries found in the selected workspaces.',
  );
});
