import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createMcpServer, reachability, scan } from '../src/index.ts';
import { reachabilityText } from '../src/report.ts';

const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'unreached-mcp-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('unreachedFiles summary and extra MCP tools (module_graph, diff_inventories)', () => {
  it('lists completely unreached analyzed files in reachability JSON, summary, and Markdown, and omits the field when empty', () => {
    const root = makeTempProject({
      'app.ts': "import { used } from './used.js';\nused();\n",
      'used.ts': 'export function used() { return 1; }\nexport function unusedInUsed() { return 2; }\n',
      'orphan.ts': 'export function lonely() { return 3; }\n',
    });

    const inventory = scan(root);
    const partialReach = reachability(inventory, ['app.ts']);
    expect(validate(partialReach), JSON.stringify(validate.errors)).toBe(true);
    expect(partialReach.unreachedFiles).toEqual(['orphan.ts']);

    const summary = reachabilityText(partialReach, false);
    expect(summary).toContain('Unreached files (1):');
    expect(summary).toContain('- orphan.ts');

    const md = reachabilityText(partialReach, true);
    expect(md).toContain('## Unreached files');
    expect(md).toContain('- orphan.ts');

    // When all analyzed files are reached, unreachedFiles is omitted.
    const fullReach = reachability(inventory, ['app.ts', 'orphan.ts']);
    expect(validate(fullReach), JSON.stringify(validate.errors)).toBe(true);
    expect(fullReach.unreachedFiles).toBeUndefined();
    expect(reachabilityText(fullReach, false)).not.toContain('Unreached files');
  });

  it('serves module_graph (json, mermaid, dot) and diff_inventories in code-inventory mcp', () => {
    const root = makeTempProject({
      'a.ts': "import { b } from './b.js';\nexport function a() { return b(); }\n",
      'b.ts': "import { a } from './a.js';\nexport function b() { return a(); }\n",
      'leaf.ts': 'export function leaf() { return 1; }\n',
    });

    const before = scan(root);
    const beforePath = join(root, 'before.json');
    writeFileSync(beforePath, JSON.stringify(before));

    writeFileSync(
      join(root, 'leaf.ts'),
      'export function leaf() { return 1; }\nexport function addedFn() { return 2; }\n',
    );

    const server = createMcpServer({ directory: root });
    const call = (name: string, args: Record<string, unknown>) => {
      const raw = server.handleMessage(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      );
      return JSON.parse(JSON.parse(raw!).result.content[0].text);
    };

    const jsonGraph = call('module_graph', {});
    expect(jsonGraph.nodes).toEqual(['a.ts', 'b.ts', 'leaf.ts']);
    expect(jsonGraph.edges).toHaveLength(2);
    expect(jsonGraph.cycles).toHaveLength(1);

    const cyclesOnlyGraph = call('module_graph', { cyclesOnly: true });
    expect(cyclesOnlyGraph.nodes).toEqual(['a.ts', 'b.ts']);

    const mermaidGraph = call('module_graph', { format: 'mermaid', cyclesOnly: true });
    expect(mermaidGraph.format).toBe('mermaid');
    expect(mermaidGraph.graph).toContain('flowchart LR');
    expect(mermaidGraph.graph).not.toContain('leaf.ts');

    const dotGraph = call('module_graph', { format: 'dot' });
    expect(dotGraph.format).toBe('dot');
    expect(dotGraph.graph).toContain('digraph "code-inventory"');

    // diff_inventories against live scan.
    const liveDiff = call('diff_inventories', { beforePath: 'before.json' });
    expect(liveDiff.kind).toBe('inventory-diff');
    expect(liveDiff.symbols.added.map((s: { name: string }) => s.name)).toEqual(['addedFn']);

    // diff_inventories against two saved files.
    const selfDiff = call('diff_inventories', { beforePath: 'before.json', afterPath: 'before.json' });
    expect(selfDiff.symbols.added).toEqual([]);
    expect(selfDiff.symbols.removed).toEqual([]);
  });
});
