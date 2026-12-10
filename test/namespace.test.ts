import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createMcpServer, reachability, scan, usages } from '../src/index.ts';

const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'ts-namespace-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('TypeScript namespace coverage', () => {
  it('inventories namespaces and their exported functions, constants, and nested namespaces', () => {
    const root = makeTempProject({
      'ns.ts': [
        'export namespace Utils {',
        '  export const VERSION = "1.0";',
        '  const PRIVATE_CONST = 42;',
        '  export function format(x: string): string { return x + VERSION + String(PRIVATE_CONST); }',
        '  export namespace Nested {',
        '    export const FLAG = true;',
        '    export function ping(): boolean { return FLAG; }',
        '  }',
        '}',
        'declare namespace AmbientOnly {',
        '  export const IGNORED: number;',
        '}',
        '',
      ].join('\n'),
      'app.ts': [
        "import { Utils } from './ns.js';",
        'export function main() {',
        '  return [Utils.VERSION, Utils.format("a"), Utils.Nested.FLAG, Utils.Nested.ping()];',
        '}',
        'main();',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);
    expect(validate(inventory), JSON.stringify(validate.errors)).toBe(true);
    expect(inventory.diagnostics).toEqual([]);

    const utilsNs = inventory.symbols.find((s) => s.name === 'Utils');
    const nestedNs = inventory.symbols.find((s) => s.name === 'Nested');
    expect(utilsNs?.kind).toBe('namespace');
    expect(nestedNs?.kind).toBe('namespace');
    expect(nestedNs?.containerId).toBe(utilsNs?.id);

    // Ambient `declare namespace` is omitted.
    expect(inventory.symbols.find((s) => s.name === 'AmbientOnly')).toBeUndefined();
    expect(inventory.symbols.find((s) => s.name === 'PRIVATE_CONST')).toBeUndefined();

    // Exported consts and functions inside namespaces are inventoried with the namespace as containerId.
    const versionSym = inventory.symbols.find((s) => s.name === 'VERSION');
    expect(versionSym?.kind).toBe('variable');
    expect(versionSym?.containerId).toBe(utilsNs?.id);
    expect(usages(inventory, 'VERSION').references.filter((r) => r.kind === 'read').length).toBeGreaterThanOrEqual(2);

    const flagSym = inventory.symbols.find((s) => s.name === 'FLAG');
    expect(flagSym?.kind).toBe('variable');
    expect(flagSym?.containerId).toBe(nestedNs?.id);

    expect(usages(inventory, 'format').counts.directCallSites).toBe(1);
    expect(usages(inventory, 'ping').counts.directCallSites).toBe(1);

    const paths = reachability(inventory, ['app.ts']);
    expect(paths.declarations.find((d) => d.name === 'format')?.status).toBe('reachable');
    expect(paths.declarations.find((d) => d.name === 'ping')?.status).toBe('reachable');

    // MCP list_symbols filters by kind: 'namespace'.
    const server = createMcpServer({ directory: root });
    const raw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_symbols', arguments: { kind: 'namespace' } },
      }),
    );
    const listed = JSON.parse(JSON.parse(raw!).result.content[0].text);
    expect(listed.symbols.map((s: { name: string }) => s.name).sort()).toEqual(['Nested', 'Utils']);
  });
});
