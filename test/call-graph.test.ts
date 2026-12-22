import { Ajv } from 'ajv';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callees, callers, callGraphText, scan, usages } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const callGraphFixture = resolve(import.meta.dirname, 'fixtures/call-graph');
const basicFixture = resolve(import.meta.dirname, 'fixtures/basic');
const edgeFixture = resolve(import.meta.dirname, 'fixtures/edge');
const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--max-old-space-size=2048', cli, ...args], { encoding: 'utf8', timeout: 10000 });
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('callers and callees (library)', () => {
  const inventory = scan(callGraphFixture);

  it('produces a clean snapshot for the call-graph fixture', () => {
    expect(inventory.completeness).toBe('complete');
    expect(inventory.diagnostics).toEqual([]);
  });

  it('traces transitive callers across calls, JSX elements, test callers, and terminal top-level module callers', () => {
    const report = callers(inventory, 'leaf');
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe('call-graph');
    expect(report.direction).toBe('callers');
    expect(report.snapshotId).toBe(inventory.snapshotId);
    expect(report.target.name).toBe('leaf');
    expect(report.maxDepth).toBeNull();
    expect(report.truncated).toBe(false);

    const byNameOrId = new Map(report.nodes.map((node) => [node.symbol?.name ?? node.id, node]));

    // Depth 1: testLeaf (test scope), Worker.run (production), pong (production)
    expect(byNameOrId.get('testLeaf')).toMatchObject({
      depth: 1,
      scope: 'test',
      via: { peer: report.target.id, kind: 'call' },
    });
    expect(byNameOrId.get('run')).toMatchObject({
      depth: 1,
      scope: 'production',
      via: { peer: report.target.id, kind: 'call' },
    });
    expect(byNameOrId.get('pong')).toMatchObject({
      depth: 1,
      scope: 'production',
      via: { peer: report.target.id, kind: 'call' },
    });

    // Depth 2: Widget calls Worker.run; ping calls pong
    expect(byNameOrId.get('Widget')).toMatchObject({
      depth: 2,
      scope: 'production',
      via: { peer: byNameOrId.get('run')!.id, kind: 'call' },
    });
    expect(byNameOrId.get('ping')).toMatchObject({
      depth: 2,
      scope: 'production',
      via: { peer: byNameOrId.get('pong')!.id, kind: 'call' },
    });

    // Depth 3: Screen renders <Widget /> via JSX
    expect(byNameOrId.get('Screen')).toMatchObject({
      depth: 3,
      scope: 'production',
      via: { peer: byNameOrId.get('Widget')!.id, kind: 'jsx' },
    });

    // Depth 4: module:entry.tsx renders <Screen /> at top-level (terminal caller node)
    expect(byNameOrId.get('module:entry.tsx')).toMatchObject({
      id: 'module:entry.tsx',
      depth: 4,
      symbol: null,
      scope: 'production',
      via: { peer: byNameOrId.get('Screen')!.id, kind: 'jsx' },
    });

    // Non-call references (read, type, import) must NOT be traversed
    expect(byNameOrId.has('readOnlyHolder')).toBe(false);
    // module:entry.tsx has `void leaf;` (a read) at depth 1, which must not shorten its depth from 4
    expect(byNameOrId.get('module:entry.tsx')!.depth).toBe(4);
    expect(report.nodes).toHaveLength(7);
  });

  it('traces transitive callers through constructor edges (new Worker())', () => {
    const report = callers(inventory, 'helper');
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    const names = report.nodes.map((node) => ({
      name: node.symbol?.name ?? node.id,
      depth: node.depth,
      kind: node.via.kind,
    }));
    expect(names).toEqual([
      { name: 'constructor', depth: 1, kind: 'call' },
      { name: 'Widget', depth: 2, kind: 'construct' },
      { name: 'Screen', depth: 3, kind: 'jsx' },
      { name: 'module:entry.tsx', depth: 4, kind: 'jsx' },
    ]);
  });

  it('traces transitive callees across JSX elements, constructors, and method/function calls', () => {
    const report = callees(inventory, 'Screen');
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe('call-graph');
    expect(report.direction).toBe('callees');
    expect(report.target.name).toBe('Screen');
    expect(report.maxDepth).toBeNull();
    expect(report.truncated).toBe(false);

    const byName = new Map(report.nodes.map((node) => [node.symbol!.name, node]));
    // Depth 1: Widget via jsx
    expect(byName.get('Widget')).toMatchObject({
      depth: 1,
      scope: 'production',
      via: { peer: report.target.id, kind: 'jsx' },
    });
    // Depth 2: Worker (construct), constructor (construct), run (call)
    expect(byName.get('Worker')).toMatchObject({
      depth: 2,
      via: { peer: byName.get('Widget')!.id, kind: 'construct' },
    });
    expect(byName.get('constructor')).toMatchObject({
      depth: 2,
      via: { peer: byName.get('Widget')!.id, kind: 'construct' },
    });
    expect(byName.get('run')).toMatchObject({
      depth: 2,
      via: { peer: byName.get('Widget')!.id, kind: 'call' },
    });
    // Depth 3: helper (call from constructor), leaf (call from run)
    expect(byName.get('helper')).toMatchObject({
      depth: 3,
      via: { peer: byName.get('constructor')!.id, kind: 'call' },
    });
    expect(byName.get('leaf')).toMatchObject({
      depth: 3,
      via: { peer: byName.get('run')!.id, kind: 'call' },
    });
    expect(report.nodes).toHaveLength(6);
  });

  it('does not traverse read, type, or import references as callees', () => {
    const report = callees(inventory, 'readOnlyHolder');
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.nodes).toEqual([]);
    expect(report.truncated).toBe(false);

    const atZero = callees(inventory, 'readOnlyHolder', { maxDepth: 0 });
    expect(atZero.nodes).toEqual([]);
    expect(atZero.maxDepth).toBe(0);
    expect(atZero.truncated).toBe(false);
  });

  it('enforces maxDepth accurately and reports truncated only when unvisited nodes remain', () => {
    const depth0 = callees(inventory, 'Screen', { maxDepth: 0 });
    expect(validate(depth0), JSON.stringify(validate.errors)).toBe(true);
    expect(depth0.maxDepth).toBe(0);
    expect(depth0.nodes).toEqual([]);
    expect(depth0.truncated).toBe(true);

    const depth1 = callees(inventory, 'Screen', { maxDepth: 1 });
    expect(validate(depth1), JSON.stringify(validate.errors)).toBe(true);
    expect(depth1.maxDepth).toBe(1);
    expect(depth1.nodes.map((node) => node.symbol?.name)).toEqual(['Widget']);
    expect(depth1.truncated).toBe(true);

    const depth2 = callees(inventory, 'Screen', { maxDepth: 2 });
    expect(validate(depth2), JSON.stringify(validate.errors)).toBe(true);
    expect(depth2.maxDepth).toBe(2);
    expect(depth2.nodes.every((node) => node.depth <= 2)).toBe(true);
    expect(depth2.nodes).toHaveLength(4);
    expect(depth2.truncated).toBe(true);

    const depth3 = callees(inventory, 'Screen', { maxDepth: 3 });
    expect(validate(depth3), JSON.stringify(validate.errors)).toBe(true);
    expect(depth3.maxDepth).toBe(3);
    expect(depth3.nodes).toHaveLength(6);
    expect(depth3.truncated).toBe(false);

    const callersDepth1 = callers(inventory, 'leaf', { maxDepth: 1 });
    expect(validate(callersDepth1), JSON.stringify(validate.errors)).toBe(true);
    expect(callersDepth1.maxDepth).toBe(1);
    expect(callersDepth1.nodes.every((node) => node.depth === 1)).toBe(true);
    expect(callersDepth1.nodes).toHaveLength(3);
    expect(callersDepth1.truncated).toBe(true);

    const callersDepth4 = callers(inventory, 'leaf', { maxDepth: 4 });
    expect(callersDepth4.nodes).toHaveLength(7);
    expect(callersDepth4.truncated).toBe(false);
  });

  it('terminates cleanly on self-recursion and mutual recursion without revisiting target or duplicating nodes', () => {
    const pingCallees = callees(inventory, 'ping');
    expect(validate(pingCallees), JSON.stringify(validate.errors)).toBe(true);
    expect(pingCallees.nodes.map((node) => ({ name: node.symbol?.name, depth: node.depth }))).toEqual([
      { name: 'pong', depth: 1 },
      { name: 'leaf', depth: 2 },
    ]);
    expect(pingCallees.truncated).toBe(false);

    const pingDepth1 = callees(inventory, 'ping', { maxDepth: 1 });
    expect(pingDepth1.nodes.map((node) => node.symbol?.name)).toEqual(['pong']);
    expect(pingDepth1.truncated).toBe(true);

    // Pure 2-cycle: at maxDepth 1, cycleB only calls cycleA (already visited), so truncated must be false
    const cycleCallees = callees(inventory, 'cycleA', { maxDepth: 1 });
    expect(validate(cycleCallees), JSON.stringify(validate.errors)).toBe(true);
    expect(cycleCallees.nodes.map((node) => node.symbol?.name)).toEqual(['cycleB']);
    expect(cycleCallees.truncated).toBe(false);

    const cycleCallers = callers(inventory, 'cycleA');
    expect(validate(cycleCallers), JSON.stringify(validate.errors)).toBe(true);
    expect(cycleCallers.nodes.map((node) => node.symbol?.name)).toEqual(['cycleB']);
    expect(cycleCallers.truncated).toBe(false);
  });

  it('rejects invalid maxDepth values and unknown or ambiguous selectors', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => callers(inventory, 'leaf', { maxDepth: bad })).toThrow('maxDepth must be a non-negative integer.');
      expect(() => callees(inventory, 'leaf', { maxDepth: bad })).toThrow('maxDepth must be a non-negative integer.');
    }

    expect(() => callers(inventory, 'doesNotExist')).toThrow('Symbol not found: doesNotExist');
    expect(() => callees(inventory, 'doesNotExist')).toThrow('Symbol not found: doesNotExist');

    const edgeInventory = scan(edgeFixture);
    expect(() => callers(edgeInventory, 'same')).toThrow('Ambiguous symbol same');
    expect(() => callees(edgeInventory, 'same')).toThrow('Ambiguous symbol same');
  });

  it('formats summary text with callGraphText with and without inventory', () => {
    const report = callers(inventory, 'leaf', { maxDepth: 2 });
    const withInventory = callGraphText(report, inventory);
    expect(withInventory).toContain(`leaf (${report.target.id})`);
    expect(withInventory).toContain('5 transitive callers (max depth 2; truncated)');
    expect(withInventory).toContain('  [1] Worker.run (');
    expect(withInventory).toContain('  [1] testLeaf (');
    expect(withInventory).toContain('[test] call at graph.test.ts:4:10');
    expect(withInventory).toContain('    [2] Widget (');
    expect(withInventory).toContain('Analysis: complete; 0 diagnostics');

    const withoutInventory = callGraphText(report);
    expect(withoutInventory).toContain(`leaf (${report.target.id})`);
    expect(withoutInventory).toContain('5 transitive callers (max depth 2; truncated)');
    expect(withoutInventory).toContain('  [1] run (');
    expect(withoutInventory).toContain('Analysis: complete; 0 diagnostics');

    const single = callees(inventory, 'cycleA');
    expect(callGraphText(single)).toContain('1 transitive callee\n');

    const withModule = callers(inventory, 'helper');
    expect(callGraphText(withModule, inventory)).toContain(
      '        [4] module:entry.tsx [production] jsx at entry.tsx:4:15',
    );
  });
});

describe('CLI --callers, --callees, and --depth', () => {
  const basicInventory = scan(basicFixture);
  let sharedDir = '';
  let savedBasic = '';

  beforeAll(() => {
    sharedDir = mkdtempSync(join(tmpdir(), 'inventory-call-graph-cli-'));
    savedBasic = join(sharedDir, 'basic.json');
    writeFileSync(savedBasic, JSON.stringify(basicInventory));
  });

  afterAll(() => {
    rmSync(sharedDir, { recursive: true, force: true });
  });

  it('prints help listing --callers, --callees, and --depth', () => {
    const result = run('--help');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--callers name-or-id');
    expect(result.stdout).toContain('--callees name-or-id');
    expect(result.stdout).toContain('--depth n');
  });

  it('runs --callers in json and summary formats matching the library', () => {
    const inventory = scan(callGraphFixture);

    const callersJson = run(callGraphFixture, '--callers', 'leaf', '--format', 'json');
    expect(callersJson.status).toBe(0);
    expect(callersJson.stderr).toBe('');
    const parsedCallers = JSON.parse(callersJson.stdout);
    expect(validate(parsedCallers), JSON.stringify(validate.errors)).toBe(true);
    expect(parsedCallers).toEqual(callers(inventory, 'leaf'));

    const callersSummary = run(callGraphFixture, '--callers', 'leaf', '--depth', '1');
    expect(callersSummary.status).toBe(0);
    expect(callersSummary.stderr).toBe('');
    expect(callersSummary.stdout).toBe(callGraphText(callers(inventory, 'leaf', { maxDepth: 1 }), inventory));
  });

  it('runs --callees with --depth in json format matching the library', () => {
    const inventory = scan(callGraphFixture);

    const calleesJson = run(callGraphFixture, '--callees', 'Screen', '--depth', '2', '--format', 'json');
    expect(calleesJson.status).toBe(0);
    expect(calleesJson.stderr).toBe('');
    const parsedCallees = JSON.parse(calleesJson.stdout);
    expect(validate(parsedCallees), JSON.stringify(validate.errors)).toBe(true);
    expect(parsedCallees).toEqual(callees(inventory, 'Screen', { maxDepth: 2 }));

    const depthZero = run(callGraphFixture, '--callees', 'Screen', '--depth', '0', '--format', 'json');
    expect(depthZero.status).toBe(0);
    const parsedZero = JSON.parse(depthZero.stdout);
    expect(validate(parsedZero), JSON.stringify(validate.errors)).toBe(true);
    expect(parsedZero.nodes).toEqual([]);
    expect(parsedZero.maxDepth).toBe(0);
    expect(parsedZero.truncated).toBe(true);
  });

  it('works with --from and --output and rejects saved call-graph reports in --from', () => {
    const dir = makeTempDir('inventory-call-graph-');
    const saved = join(dir, 'inventory.json');
    const outReport = join(dir, 'callers.json');

    expect(run(basicFixture, '--format', 'json', '--output', saved).status).toBe(0);
    const fromCallers = run('--from', saved, '--callers', 'normalize', '--format', 'json', '--output', outReport);
    expect(fromCallers.status).toBe(0);
    expect(fromCallers.stderr).toBe('');
    const written = JSON.parse(readFileSync(outReport, 'utf8'));
    expect(validate(written), JSON.stringify(validate.errors)).toBe(true);
    expect(written).toEqual(callers(basicInventory, 'normalize'));

    // Passing a call-graph report back into --from is rejected cleanly
    const badFrom = run('--from', outReport, '--callers', 'normalize');
    expect(badFrom.status).toBe(1);
    expect(badFrom.stderr).toContain('"call-graph" report');
  });

  it('preserves --strict exit code 2 when querying a snapshot of a broken scan', () => {
    const dir = makeTempDir('inventory-call-graph-strict-');
    const saved = join(dir, 'broken.json');
    const inventory = scan(resolve(import.meta.dirname, 'fixtures/broken'));
    writeFileSync(saved, JSON.stringify(inventory));
    const target = inventory.symbols.find((symbol) => symbol.name === 'start')!;

    const strictResult = run('--from', saved, '--callers', target.id, '--strict', '--format', 'json');
    expect(strictResult.status).toBe(2);
    expect(strictResult.stderr).toBe('');
    const parsedStrict = JSON.parse(strictResult.stdout);
    expect(validate(parsedStrict), JSON.stringify(validate.errors)).toBe(true);
    expect(parsedStrict.completeness).toBe('partial');
    expect(parsedStrict.target.id).toBe(target.id);
  });

  it('rejects duplicate directions, standalone --depth, and markdown format', () => {
    const targetId = usages(basicInventory, 'normalize').symbol.id;

    const both = run('--from', savedBasic, '--callers', 'normalize', '--callees', 'normalize');
    expect(both.status).toBe(1);
    expect(both.stderr).toContain('Select either --callers or --callees.');

    const depthAlone = run('--from', savedBasic, '--depth', '2');
    expect(depthAlone.status).toBe(1);
    expect(depthAlone.stderr).toContain('--depth requires --callers or --callees.');

    const mdCallers = run('--from', savedBasic, '--callers', 'normalize', '--format', 'markdown');
    expect(mdCallers.status).toBe(1);
    expect(mdCallers.stderr).toContain('--callers and --callees support summary, json, mermaid, and dot formats.');

    const mdCallees = run('--from', savedBasic, '--callees', targetId, '--format', 'markdown');
    expect(mdCallees.status).toBe(1);
    expect(mdCallees.stderr).toContain('--callers and --callees support summary, json, mermaid, and dot formats.');
  });

  it.each([
    { label: '--depth=-1', args: ['--depth=-1'], expectedError: 'Invalid --depth value' },
    { label: '--depth=1.5', args: ['--depth=1.5'], expectedError: 'Invalid --depth value' },
    { label: '--depth=abc', args: ['--depth=abc'], expectedError: 'Invalid --depth value' },
    { label: '--depth=', args: ['--depth='], expectedError: 'Invalid --depth value' },
    { label: '--depth=2a', args: ['--depth=2a'], expectedError: 'Invalid --depth value' },
    { label: '--depth=+1', args: ['--depth=+1'], expectedError: 'Invalid --depth value' },
    { label: '--depth -1', args: ['--depth', '-1'], expectedError: '--depth' },
  ])('rejects malformed depth option $label', ({ args, expectedError }) => {
    const res = run('--from', savedBasic, '--callers', 'normalize', ...args);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(expectedError);
  });

  it.each([
    { name: '--symbol', flags: ['--symbol', 'normalize'] },
    { name: '--changed-since', flags: ['--changed-since', 'HEAD'] },
    { name: '--path', flags: ['--path', 'normalize'] },
    { name: '--entry', flags: ['--entry', 'app.ts'] },
    { name: '--entry-glob', flags: ['--entry-glob', '*.ts'] },
    { name: '--entry-symbol', flags: ['--entry-symbol', 'main'] },
    { name: '--entry-exports', flags: ['--entry-exports'] },
    { name: '--package-entries', flags: ['--package-entries'] },
    { name: '--workspace-entries', flags: ['--workspace-entries'] },
    { name: '--next-routes', flags: ['--next-routes'] },
  ])('rejects combining --callers or --callees with $name', ({ flags }) => {
    const withCallers = run('--from', savedBasic, '--callers', 'normalize', ...flags);
    expect(withCallers.status).toBe(1);
    expect(withCallers.stderr).toContain('--callers and --callees cannot be combined');

    const withCallees = run('--from', savedBasic, '--callees', 'main', ...flags);
    expect(withCallees.status).toBe(1);
    expect(withCallees.stderr).toContain('--callers and --callees cannot be combined');
  });
});
