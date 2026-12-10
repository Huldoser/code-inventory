import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  callGraphDot,
  callGraphMermaid,
  callees,
  callers,
  createMcpServer,
  cyclesMarkdown,
  cyclesText,
  moduleCycles,
  moduleGraphDot,
  moduleGraphMermaid,
  reachability,
  reachabilityDot,
  reachabilityMermaid,
  scan,
} from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const basic = resolve(import.meta.dirname, 'fixtures/basic');
const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'cycles-graph-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('module dependency cycle detection and Mermaid/DOT graph export', () => {
  it('detects multi-file SCCs, self-loops, ignores type-only cycles by default, and validates against report-schema.json', () => {
    const root = makeTempProject({
      'a.ts': "import { b } from './b.ts';\nexport function a() { return b(); }\n",
      'b.ts': "import { c } from './c.ts';\nexport function b() { return c(); }\n",
      'c.ts':
        "import { a } from './a.ts';\nimport { leaf } from './leaf.ts';\nexport function c() { return a() + leaf(); }\n",
      'leaf.ts': 'export function leaf() { return 1; }\n',
      'self.ts': "import { selfFn } from './self.ts';\nexport function selfFn() { return selfFn; }\n",
      'typeA.ts': "import type { TypeB } from './typeB.ts';\nexport interface TypeA { b?: TypeB }\n",
      'typeB.ts': "import type { TypeA } from './typeA.ts';\nexport interface TypeB { a?: TypeA }\n",
    });

    const inventory = scan(root);
    const report = moduleCycles(inventory);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.kind).toBe('module-cycles');
    expect(report.cycles).toHaveLength(2);
    expect(report.cycles[0]).toMatchObject({
      files: ['a.ts', 'b.ts', 'c.ts'],
      path: ['a.ts', 'b.ts', 'c.ts', 'a.ts'],
    });
    expect(report.cycles[1]).toMatchObject({
      files: ['self.ts'],
      path: ['self.ts', 'self.ts'],
    });

    // Determinism across repeated calls.
    expect(moduleCycles(inventory)).toEqual(report);

    // Type-only cycles are included when requested.
    const withTypes = moduleCycles(inventory, { includeTypeOnly: true });
    expect(validate(withTypes), JSON.stringify(validate.errors)).toBe(true);
    expect(withTypes.cycles).toHaveLength(3);
    expect(withTypes.cycles[2]).toMatchObject({
      files: ['typeA.ts', 'typeB.ts'],
      path: ['typeA.ts', 'typeB.ts', 'typeA.ts'],
    });

    // Summary and Markdown render cleanly.
    const text = cyclesText(report);
    expect(text).toContain('2 module dependency cycles found');
    expect(text).toContain('Cycle 1 (3 files): a.ts → b.ts → c.ts → a.ts');
    expect(text).toContain('Cycle 2 (1 file): self.ts → self.ts');

    const md = cyclesMarkdown(report);
    expect(md).toContain('# Module dependency cycles');
    expect(md).toContain('a.ts → b.ts → c.ts → a.ts');
  });

  it('reports zero cycles on an acyclic project', () => {
    const inventory = scan(basic);
    const report = moduleCycles(inventory);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.cycles).toEqual([]);
    expect(cyclesText(report)).toContain('No module dependency cycles found.');
    expect(cyclesMarkdown(report)).toContain('No module dependency cycles found.');
    expect(moduleGraphMermaid(inventory, { cyclesOnly: true })).toContain('%% No module dependency cycles found.');
    expect(moduleGraphDot(inventory, { cyclesOnly: true })).toContain('// No module dependency cycles found.');
  });

  it('exports deterministic Mermaid and Graphviz DOT graphs for modules, cycles, call graphs, and reachability', () => {
    const root = makeTempProject({
      'a.ts': "import { b } from './b.ts';\nexport function a() { return b(); }\n",
      'b.ts': "import { a } from './a.ts';\nexport function b() { return a(); }\n",
      'entry.ts': "import { a } from './a.ts';\nexport function main() { return a(); }\nmain();\n",
    });
    const inventory = scan(root);

    const modMermaid = moduleGraphMermaid(inventory);
    expect(modMermaid).toContain('flowchart LR');
    expect(modMermaid).toContain('["a.ts"]');
    expect(modMermaid).toContain('["b.ts"]');
    expect(modMermaid).toContain('["entry.ts"]');
    expect(modMermaid).toContain('classDef cycle');

    const cycMermaid = moduleGraphMermaid(inventory, { cyclesOnly: true });
    expect(cycMermaid).toContain('["a.ts"]');
    expect(cycMermaid).toContain('["b.ts"]');
    expect(cycMermaid).not.toContain('["entry.ts"]');

    const modDot = moduleGraphDot(inventory);
    expect(modDot).toContain('digraph "code-inventory"');
    expect(modDot).toContain('rankdir=LR;');
    expect(modDot).toContain('label="a.ts"');
    expect(modDot).toContain('color="#c62828"');

    const callersReport = callers(inventory, 'b');
    expect(callGraphMermaid(callersReport, inventory)).toContain('-->|call|');
    expect(callGraphDot(callersReport, inventory)).toContain('label="call"');

    const calleesReport = callees(inventory, 'main');
    expect(callGraphMermaid(calleesReport, inventory)).toContain('flowchart LR');
    expect(callGraphDot(calleesReport, inventory)).toContain('digraph "code-inventory"');

    const reachReport = reachability(inventory, ['entry.ts']);
    expect(reachabilityMermaid(reachReport, inventory)).toContain('classDef entry');
    expect(reachabilityDot(reachReport, inventory)).toContain('label="module:entry.ts"');
  });

  it('supports CLI --cycles, --format mermaid|dot, --from, MCP module_cycles, and rejects invalid combinations', () => {
    const root = makeTempProject({
      'a.ts': "import { b } from './b.ts';\nexport function a() { return b(); }\n",
      'b.ts': "import { a } from './a.ts';\nexport function b() { return a(); }\n",
    });

    const snapRes = spawnSync(process.execPath, [cli, root, '--format', 'json'], { encoding: 'utf8' });
    expect(snapRes.status).toBe(0);
    const snapPath = join(root, 'snapshot.json');
    writeFileSync(snapPath, snapRes.stdout);

    const cycJson = spawnSync(process.execPath, [cli, '--from', snapPath, '--cycles', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(cycJson.status).toBe(0);
    const parsed = JSON.parse(cycJson.stdout);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(parsed.cycles).toHaveLength(1);

    const cycMermaid = spawnSync(process.execPath, [cli, '--from', snapPath, '--cycles', '--format', 'mermaid'], {
      encoding: 'utf8',
    });
    expect(cycMermaid.status).toBe(0);
    expect(cycMermaid.stdout).toContain('flowchart LR');

    const defaultDot = spawnSync(process.execPath, [cli, '--from', snapPath, '--format', 'dot'], {
      encoding: 'utf8',
    });
    expect(defaultDot.status).toBe(0);
    expect(defaultDot.stdout).toContain('digraph "code-inventory"');

    const callersMermaid = spawnSync(
      process.execPath,
      [cli, '--from', snapPath, '--callers', 'a', '--format', 'mermaid'],
      { encoding: 'utf8' },
    );
    expect(callersMermaid.status).toBe(0);
    expect(callersMermaid.stdout).toContain('flowchart LR');

    const entryDot = spawnSync(process.execPath, [cli, '--from', snapPath, '--entry', 'a.ts', '--format', 'dot'], {
      encoding: 'utf8',
    });
    expect(entryDot.status).toBe(0);
    expect(entryDot.stdout).toContain('digraph "code-inventory"');

    // Invalid combinations fail cleanly.
    const badCombo = spawnSync(process.execPath, [cli, '--from', snapPath, '--cycles', '--symbol', 'a'], {
      encoding: 'utf8',
    });
    expect(badCombo.status).toBe(1);
    expect(badCombo.stderr).toContain('--cycles cannot be combined');

    const badFormat = spawnSync(process.execPath, [cli, '--from', snapPath, '--symbol', 'a', '--format', 'mermaid'], {
      encoding: 'utf8',
    });
    expect(badFormat.status).toBe(1);
    expect(badFormat.stderr).toContain('--symbol supports summary and json formats.');

    // MCP module_cycles tool.
    const server = createMcpServer({ directory: root });
    const mcpRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'module_cycles', arguments: {} },
      }),
    );
    const mcpPayload = JSON.parse(JSON.parse(mcpRaw!).result.content[0].text);
    expect(mcpPayload.kind).toBe('module-cycles');
    expect(mcpPayload.cycles).toHaveLength(1);
  });
});
