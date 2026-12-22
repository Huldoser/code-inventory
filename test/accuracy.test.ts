import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { findings, moduleCycles, scan, usages } from '../src/index.ts';
import { compareWithLanguageService } from '../scripts/language-service.ts';

const root = resolve(import.meta.dirname, '..');
const fixture = resolve(import.meta.dirname, 'fixtures/resolution');

describe('accuracy against the TypeScript language service', () => {
  it('agrees with TypeScript on the resolution fixture, apart from known differences', () => {
    const inventory = scan(fixture);
    // `app.header('b')` calls whatever the getter returns, and `twice` is reassigned.
    expect(inventory.diagnostics.map(({ code, location }) => `${code}:${location?.line}`)).toEqual([
      'unresolved-call:7',
      'mutable-binding:61',
      'unresolved-call:63',
    ]);

    const result = compareWithLanguageService(fixture, inventory);
    expect(result.compared).toBeGreaterThan(35);
    expect(result.references).toBeGreaterThan(50);
    const byName = (list: typeof result.missing) =>
      Object.fromEntries(list.map(({ symbol, sites }) => [symbol.split(' ')[1], sites]));
    // An assignment that replaces the function isn't a use of it.
    expect(byName(result.missing)).toEqual({ twice: ['uses.ts:62:1'] });
    // Calls through a destructured or renamed function, where TypeScript stops at the local name.
    expect(byName(result.extra)).toEqual({
      request: ['uses.ts:12:1 call'],
      plain: ['uses.ts:11:1 call'],
      save: ['uses.ts:44:1 call', 'uses.ts:45:1 call'],
    });
  });

  it('marks calls through interfaces, unions and base classes as possible', () => {
    const inventory = scan(fixture);
    const sites = (name: string, container: string) => {
      const owner = inventory.symbols.find((symbol) => symbol.name === container)!;
      const member = inventory.symbols.find((symbol) => symbol.name === name && symbol.containerId === owner.id)!;
      return usages(inventory, member.id).references.map(
        ({ kind, dispatch, location }) => `${dispatch ?? 'certain'} ${kind} ${location.file}:${location.line}`,
      );
    };
    expect(sites('load', 'DatabaseStore')).toEqual(
      expect.arrayContaining(['possible call uses.ts:15', 'possible call uses.ts:18']),
    );
    expect(sites('speak', 'Dog')).toEqual(['possible call uses.ts:72']);
    expect(sites('run', 'Leaf')).toEqual(['possible call library.ts:33']);
    expect(sites('plain', 'App')).toContain('certain call uses.ts:8');
  });

  it('gives the same result from any working directory', () => {
    const script = `import { scan } from ${JSON.stringify(pathToFileURL(resolve(root, 'dist/index.js')).href)};
      process.stdout.write(JSON.stringify(scan(process.argv[1])));`;
    const dir = mkdtempSync(join(tmpdir(), 'inventory-cwd-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'node_modules/ambient-types'), { recursive: true });
    mkdirSync(join(dir, 'nested'));
    writeFileSync(
      join(dir, 'node_modules/ambient-types/package.json'),
      '{"name":"ambient-types","types":"index.d.ts"}',
    );
    writeFileSync(join(dir, 'node_modules/ambient-types/index.d.ts'), 'declare function ambient(): void;\n');
    writeFileSync(join(dir, 'tsconfig.json'), '{"files":[],"references":[{"path":"./nested"}]}');
    writeFileSync(
      join(dir, 'nested/tsconfig.json'),
      '{"compilerOptions":{"composite":true,"types":["ambient-types"]}}',
    );
    writeFileSync(join(dir, 'nested/app.ts'), 'export function start(): void { ambient(); }\n');
    const [inside, outside] = [dir, tmpdir()].map((cwd) =>
      execFileSync(process.execPath, ['--input-type=module', '-e', script, dir], { cwd, encoding: 'utf8' }),
    );
    expect(outside).toBe(inside);
  });

  it('leaves out members that only external types require from the findings', () => {
    const inventory = scan(fixture);
    const handler = inventory.symbols.find((symbol) => symbol.externalContract);
    expect(handler?.name).toBe('get');
    expect(findings(inventory).some((finding) => finding.symbolId === handler?.id)).toBe(false);
  });

  it(
    'finds every reference TypeScript finds in its own source, which has no module cycles',
    { timeout: 60_000 },
    () => {
      const inventory = scan(root, { projects: ['tsconfig.build.json'] });
      const result = compareWithLanguageService(root, inventory, { config: 'tsconfig.build.json' });
      expect(result.references).toBeGreaterThan(1500);
      expect(result.missing).toEqual([]);
      // The CLI calls this one through a destructured dynamic import, which TypeScript's search doesn't follow.
      expect(result.extra.map(({ symbol }) => symbol.split(' ')[1])).toEqual(['runMcpStdio']);
      expect(moduleCycles(inventory).cycles).toEqual([]);
    },
  );
});
