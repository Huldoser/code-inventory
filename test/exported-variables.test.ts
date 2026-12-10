import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import { changeImpact, createMcpServer, diffInventories, findings, reachability, scan, usages } from '../src/index.ts';

const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'exported-vars-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('exported non-function constants/values (SymbolKind variable)', () => {
  it('inventories exported const schemas, configs, tokens, and default/re-exported consts without duplicating functions, classes, aliases, or local consts', () => {
    const root = makeTempProject({
      'defs.ts': [
        'export function makeSchema() { return { parse(x: string) { return x; } }; }',
        'export const UserSchema = makeSchema();',
        'export const CONFIG = { timeout: 5000, build: () => 1 };',
        'const DI_TOKEN = Symbol("di");',
        'export { DI_TOKEN };',
        'const DEFAULT_SETTINGS = { retries: 3 };',
        'export default DEFAULT_SETTINGS;',
        'export const UNUSED_CONST = "unused";',
        'const LOCAL_ONLY = 42;',
        'export let MUTABLE = 0;',
        'export const fnArrow = () => LOCAL_ONLY;',
        'export const fnAlias = makeSchema;',
        'export const MyClass = class { run() { return 1; } };',
        '',
      ].join('\n'),
      'app.ts': [
        "import DEFAULT_SETTINGS, { UserSchema, CONFIG, DI_TOKEN, fnAlias } from './defs.js';",
        'export function run() {',
        '  const local = CONFIG.timeout;',
        '  fnAlias();',
        '  return [UserSchema.parse("ok"), local, DI_TOKEN, DEFAULT_SETTINGS.retries];',
        '}',
        'run();',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);
    expect(validate(inventory), JSON.stringify(validate.errors)).toBe(true);
    expect(inventory.diagnostics).toEqual([]);

    const variables = inventory.symbols.filter((s) => s.kind === 'variable').map((s) => s.name);
    expect(variables.sort()).toEqual(['CONFIG', 'DEFAULT_SETTINGS', 'DI_TOKEN', 'UNUSED_CONST', 'UserSchema']);

    // Local consts, mutable exports, function/class expressions, and function aliases are not inventoried as variables.
    expect(inventory.symbols.find((s) => s.name === 'LOCAL_ONLY')).toBeUndefined();
    expect(inventory.symbols.find((s) => s.name === 'MUTABLE')).toBeUndefined();
    expect(inventory.symbols.find((s) => s.name === 'fnArrow')?.kind).toBe('function');
    expect(inventory.symbols.find((s) => s.name === 'MyClass')?.kind).toBe('class');
    expect(inventory.symbols.find((s) => s.name === 'fnAlias')).toBeUndefined();

    // Alias resolution to makeSchema stays intact.
    const makeSchemaUsage = usages(inventory, 'makeSchema');
    expect(makeSchemaUsage.symbol.exportedAs).toContain('defs.ts#fnAlias');
    expect(makeSchemaUsage.counts.directCallSites).toBe(2);

    // References to exported variables are tracked accurately.
    const schemaUsage = usages(inventory, 'UserSchema');
    expect(schemaUsage.symbol.kind).toBe('variable');
    expect(schemaUsage.symbol.exportedAs).toEqual(['defs.ts#UserSchema']);
    expect(schemaUsage.references.filter((r) => r.kind === 'read')).toHaveLength(1);
    expect(schemaUsage.references.filter((r) => r.kind === 'import')).toHaveLength(1);

    const configUsage = usages(inventory, 'CONFIG');
    expect(configUsage.references.filter((r) => r.kind === 'read')).toHaveLength(1);

    // Nested arrow inside CONFIG gets CONFIG as its containerId.
    const buildSym = inventory.symbols.find((s) => s.name === 'build');
    expect(buildSym?.containerId).toBe(configUsage.symbol.id);

    // Unused exported variable produces exported-without-local-usage finding; used ones do not.
    const allFindings = findings(inventory);
    const findingByName = new Map(
      allFindings.map((f) => [inventory.symbols.find((s) => s.id === f.symbolId)?.name, f.kind]),
    );
    expect(findingByName.get('UNUSED_CONST')).toBe('exported-without-local-usage');
    expect(findingByName.has('UserSchema')).toBe(false);
    expect(findingByName.has('CONFIG')).toBe(false);
    expect(findingByName.has('DI_TOKEN')).toBe(false);

    // Reachability still traces module-init calls inside exported variable initializers (defs.ts -> makeSchema)
    // and keeps variable declarations out of callable reachability declarations.
    const paths = reachability(inventory, ['app.ts']);
    expect(paths.declarations.find((d) => d.name === 'makeSchema')?.status).toBe('reachable');
    expect(paths.declarations.find((d) => d.name === 'UserSchema')).toBeUndefined();
  });

  it('tracks edits to exported const values in changeImpact, diffInventories, and MCP list_symbols', () => {
    const root = makeTempProject({
      'schema.ts': 'export const UserSchema = { min: 1 };\n',
      'app.ts':
        "import { UserSchema } from './schema.js';\nexport function check() { return UserSchema.min; }\ncheck();\n",
    });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('add', '.');
    const base = git('write-tree');

    const before = scan(root);
    writeFileSync(join(root, 'schema.ts'), 'export const UserSchema = { min: 2 };\nexport const EXTRA = true;\n');
    const after = scan(root);

    // changeImpact attributes the edit directly to variable UserSchema instead of Outside a declaration.
    const impact = changeImpact(root, base, after);
    expect(validate(impact), JSON.stringify(validate.errors)).toBe(true);
    expect(impact.changes.map((c) => [c.symbol.name, c.symbol.kind])).toEqual([
      ['UserSchema', 'variable'],
      ['EXTRA', 'variable'],
    ]);
    expect(impact.notes.some((n) => n.kind === 'outside-declaration')).toBe(false);

    // diffInventories tracks newly added exported variables.
    const diff = diffInventories(before, after);
    expect(diff.symbols.added.map((s) => [s.name, s.kind])).toEqual([['EXTRA', 'variable']]);

    // MCP list_symbols filters by kind: 'variable'.
    const server = createMcpServer({ directory: root });
    const raw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_symbols', arguments: { kind: 'variable' } },
      }),
    );
    const listed = JSON.parse(JSON.parse(raw!).result.content[0].text);
    expect(listed.symbols.map((s: { name: string }) => s.name).sort()).toEqual(['EXTRA', 'UserSchema']);
  });
});
