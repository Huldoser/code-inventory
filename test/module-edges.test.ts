import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { reachability, scan } from '../src/index.ts';

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'inventory-edges-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

it('distinguishes a CommonJS loader from parameter and import bindings named require', () => {
  const root = fixture({
    'settings.cjs': 'exports.ready = true;',
    'loader.cjs': "require('./settings.cjs');",
    'callback.ts': 'export function custom(name: string) { return name; }',
    'shadow.ts': "export function call(require: (name: string) => void) { require('./settings.cjs'); }",
    'alias.ts': "import { custom as require } from './callback'; require('./settings.cjs');",
  });
  const inventory = scan(root);
  expect(inventory.modules.filter((edge) => edge.kind === 'require').map((edge) => edge.location.file)).toEqual([
    'loader.cjs',
  ]);
});

it.each([false, true])('follows inline type imports according to verbatimModuleSyntax=%s', (verbatimModuleSyntax) => {
  const root = fixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'esnext', moduleResolution: 'bundler', verbatimModuleSyntax },
    }),
    'settings.ts': 'export type Options = {}; export const value = 1;',
    'entry.ts': "import { type Options } from './settings'; export type Config = Options;",
    'whole.ts': "import type { Options } from './settings'; export type Config = Options;",
    'mixed.ts': "import { type Options, value } from './settings'; export const pair: [Options, number] = [{}, value];",
    'side.ts': "import './settings';",
  });
  const inventory = scan(root);
  const loadsSettings = (entry: string) =>
    reachability(inventory, [entry]).reached.some((node) => node.id === 'module:settings.ts');
  expect(loadsSettings('entry.ts')).toBe(verbatimModuleSyntax);
  expect(loadsSettings('whole.ts')).toBe(false);
  expect(loadsSettings('mixed.ts')).toBe(true);
  expect(loadsSettings('side.ts')).toBe(true);
});

it('resolves nodenext conditional exports and subpath imports with the compiler usage mode', () => {
  const root = fixture({
    'package.json': JSON.stringify({
      type: 'module',
      imports: {
        '#esm-only': { import: './src/esm-only.ts' },
        '#dual': { import: './src/dual-esm.ts', require: './src/dual-cjs.cts' },
      },
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'nodenext',
        moduleResolution: 'nodenext',
      },
      include: ['src/**/*'],
    }),
    'src/esm-only.ts': 'export function onlyEsm() { return 1; }\n',
    'src/dual-esm.ts': 'export function dualValue() { return "esm"; }\n',
    'src/dual-cjs.cts': 'export function dualValue() { return "cjs"; }\n',
    'src/app.ts': [
      "import { onlyEsm } from '#esm-only';",
      "import { dualValue } from '#dual';",
      'onlyEsm();',
      'dualValue();',
    ].join('\n'),
    'src/legacy.cts': [
      "import dual = require('#dual');",
      'dual.dualValue();',
      "export async function loadEsm() { return import('#esm-only'); }",
    ].join('\n'),
  });

  const inventory = scan(root);
  expect(inventory.diagnostics).toEqual([]);
  expect(inventory.completeness).toBe('complete');

  const edgeFor = (file: string, specifier: string) =>
    inventory.modules.find((edge) => edge.location.file === file && edge.specifier === specifier);

  expect(edgeFor('src/app.ts', '#esm-only')?.resolvedFile).toBe('src/esm-only.ts');
  expect(edgeFor('src/app.ts', '#dual')?.resolvedFile).toBe('src/dual-esm.ts');
  expect(edgeFor('src/legacy.cts', '#dual')?.resolvedFile).toBe('src/dual-cjs.cts');
  expect(edgeFor('src/legacy.cts', '#esm-only')?.resolvedFile).toBe('src/esm-only.ts');

  const appReach = reachability(inventory, ['src/app.ts']);
  expect(appReach.reached.some((node) => node.id === 'module:src/esm-only.ts')).toBe(true);
  expect(appReach.reached.some((node) => node.id === 'module:src/dual-esm.ts')).toBe(true);
  expect(appReach.reached.some((node) => node.id === 'module:src/dual-cjs.cts')).toBe(false);
});

it('reports missing modules but not assets that a bundler loads or that a declaration covers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-assets-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'tsconfig.json'), '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}');
  writeFileSync(join(dir, 'style.css'), 'body {}\n');
  writeFileSync(
    join(dir, 'globals.d.ts'),
    "declare module '*.svg' {\n  const url: string;\n  export default url;\n}\n",
  );
  writeFileSync(
    join(dir, 'app.ts'),
    [
      "import './style.css';",
      "import './style.css?inline';",
      "import logo from './logo.svg';",
      "import './missing.css';",
      "import { gone } from './gone';",
      'export const used = [logo, gone];',
    ].join('\n'),
  );
  const unresolved = scan(dir).diagnostics.filter((diagnostic) => diagnostic.code === 'unresolved-module');
  expect(unresolved.map((diagnostic) => diagnostic.location?.line)).toEqual([4, 5]);
});

it('scans modules that destructure each other or themselves', () => {
  const root = fixture({
    'tsconfig.json': '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"}}',
    'a.ts': "import * as b from './b'; export const { run } = b; run();",
    'b.ts': "import * as a from './a'; export const { run } = a; run();",
    'self.ts': "import * as self from './self'; export const { walk } = self; walk();",
    'real.ts': "import * as api from './api'; export const { save } = api; save();",
    'api.ts': 'export function save() {}',
  });
  const inventory = scan(root);
  const save = inventory.symbols.find((symbol) => symbol.name === 'save' && symbol.kind === 'function')!;
  const calls = inventory.references.filter((reference) => reference.targetId === save.id && reference.kind === 'call');
  expect(calls.map((reference) => reference.location.file)).toEqual(['real.ts']);
});
