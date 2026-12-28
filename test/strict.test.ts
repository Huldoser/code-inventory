import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { blockingDiagnostics, diagnosticCounts, isBlockingDiagnostic, scan } from '../src/index.ts';

const config = '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","jsx":"preserve"}}';

function scanFiles(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'inventory-strict-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ 'tsconfig.json': config, 'a.tsx': 'export {};', ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const { diagnostics } = scan(root);
  return { codes: diagnostics.map(({ code }) => code), blocking: blockingDiagnostics(diagnostics) };
}

it.each([
  ['a missing default export', { 'b.ts': 'export const x = 1;', 'a.tsx': "import b from './b'; b;" }, 'TS1192'],
  ['a repeated property', { 'a.tsx': 'export const x = { a: 1, a: 2 };' }, 'TS1117'],
])('does not count %s as a broken scan', (_, files, code) => {
  const { codes, blocking } = scanFiles(files as Record<string, string>);
  expect(codes).toContain(code);
  expect(blocking).toEqual([]);
});

it.each([
  ['an unclosed bracket', 'export function f( {', 'TS1005'],
  ['a mismatched closing tag', 'export const x = <div>hi</span>;', 'TS17002'],
  ['two JSX roots', 'export const f = () => { return <a/><b/>; };', 'TS2657'],
])('counts %s as a broken scan', (_, source, code) => {
  expect(scanFiles({ 'a.tsx': source }).blocking.map((diagnostic) => diagnostic.code)).toContain(code);
});

it.each([
  ['a truncated config', { 'tsconfig.json': '{ "compilerOptions": { "strict": true' }, 'TS1005', 'tsconfig.json'],
  [
    'merge conflict markers',
    { 'tsconfig.json': '<<<<<<< HEAD\n{"include":["."]}\n=======\n{"include":["src"]}\n>>>>>>> topic\n' },
    'TS1185',
    'tsconfig.json',
  ],
  [
    'a base config that does not parse',
    { 'tsconfig.json': '{"extends":"./base.json"}', 'base.json': '{ "compilerOptions" { } }' },
    'TS1005',
    'base.json',
  ],
])('reports %s', (_, files, code, file) => {
  const { blocking } = scanFiles(files as Record<string, string>);
  expect(blocking).toContainEqual(expect.objectContaining({ code, location: expect.objectContaining({ file }) }));
});

it('reports a listed file that does not exist', () => {
  const { blocking } = scanFiles({ 'tsconfig.json': '{"files":["a.tsx","gone.ts"]}' });
  expect(blocking).toEqual([{ code: 'TS6053', message: "File './gone.ts' not found.", location: null }]);
});

it('accepts comments, trailing commas, a byte order mark and an empty config', () => {
  expect(scanFiles({ 'tsconfig.json': '\uFEFF{ // note\n "include": ["."], }' }).blocking).toEqual([]);
  expect(scanFiles({ 'tsconfig.json': '' }).blocking).toEqual([]);
});

it('exports isBlockingDiagnostic, blockingDiagnostics, and diagnosticCounts from the package root', () => {
  expect(isBlockingDiagnostic('unresolved-module')).toBe(true);
  expect(isBlockingDiagnostic('TS1005')).toBe(true);
  expect(isBlockingDiagnostic('TS6053')).toBe(true);
  expect(isBlockingDiagnostic('unresolved-call')).toBe(false);
  expect(isBlockingDiagnostic('typecheck-skipped')).toBe(false);
  expect(isBlockingDiagnostic('TS2322')).toBe(false);

  const sample = [
    { code: 'unresolved-call', message: 'call', location: null },
    { code: 'unresolved-module', message: 'mod', location: null },
    { code: 'unresolved-call', message: 'call 2', location: null },
    { code: 'TS2322', message: 'type error', location: null },
  ];
  expect(blockingDiagnostics(sample)).toEqual([{ code: 'unresolved-module', message: 'mod', location: null }]);
  expect(diagnosticCounts(sample)).toEqual({
    TS2322: 1,
    'unresolved-call': 2,
    'unresolved-module': 1,
  });
});
