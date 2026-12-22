import { describe, it, expect, onTestFinished } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { createMcpServer, scan, usages, type McpServer } from '../src/index.ts';
import { MAX_RESPONSE_CHARS, toolText } from '../src/mcp-output.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const basic = resolve(import.meta.dirname, 'fixtures/basic');
const edge = resolve(import.meta.dirname, 'fixtures/edge');
const callGraphFixture = resolve(import.meta.dirname, 'fixtures/call-graph');
const entryExports = resolve(import.meta.dirname, 'fixtures/entry-exports');
const nextApp = resolve(import.meta.dirname, 'fixtures/next-app');
const reachabilityReads = resolve(import.meta.dirname, 'fixtures/reachability-reads');

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copyFixture(source: string, prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(source, dir, { recursive: true });
  return dir;
}

function send(server: McpServer, message: unknown) {
  const raw = server.handleMessage(JSON.stringify(message));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

function callTool(server: McpServer, name: string, args?: Record<string, unknown>, id: string | number = 1) {
  const response = send(server, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: args === undefined ? { name } : { name, arguments: args },
  }) as {
    jsonrpc: '2.0';
    id: string | number;
    result?: { content: { type: 'text'; text: string }[]; isError?: boolean };
    error?: { code: number; message: string };
  };
  return response;
}

function parseToolResult<T = Record<string, unknown>>(server: McpServer, name: string, args?: Record<string, unknown>) {
  const response = callTool(server, name, args);
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).toBeUndefined();
  expect(response.result?.content).toHaveLength(1);
  expect(response.result?.content[0]?.type).toBe('text');
  return JSON.parse(response.result!.content[0]!.text) as T;
}

describe('MCP server protocol (in-process)', () => {
  it('handles initialize, notifications, ping, tools/list, and JSON-RPC error codes', () => {
    const server = createMcpServer({ directory: basic });

    // Supported protocolVersion is echoed.
    const init = send(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(init).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'code-inventory', version: manifest.version },
      },
    });

    // Unsupported or missing protocolVersion falls back to 2025-03-26.
    const initFallback = send(server, {
      jsonrpc: '2.0',
      id: 'init-2',
      method: 'initialize',
      params: { protocolVersion: '2099-01-01' },
    }) as { result: { protocolVersion: string } };
    expect(initFallback.result.protocolVersion).toBe('2025-03-26');

    // Notifications return null (no response).
    expect(send(server, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(send(server, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).toBeNull();
    expect(server.handleMessage('   \r\n')).toBeNull();

    // ping returns {}.
    expect(send(server, { jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {},
    });

    // tools/list returns all 16 tools with valid JSON Schema objects.
    const listed = send(server, { jsonrpc: '2.0', id: 3, method: 'tools/list' }) as {
      result: { tools: { name: string; description: string; inputSchema: { type: string; properties?: object } }[] };
    };
    const names = listed.result.tools.map((tool) => tool.name);
    expect(names).toEqual([
      'scan_summary',
      'list_symbols',
      'symbol_usages',
      'list_findings',
      'callers',
      'callees',
      'reachability',
      'entry_path',
      'change_impact',
      'module_cycles',
      'check_boundaries',
      'dependency_audit',
      'module_graph',
      'diff_inventories',
      'list_diagnostics',
      'scaffold_config',
    ]);
    for (const tool of listed.result.tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.properties).toBeDefined();
    }

    // Parse error (-32700)
    const parseErr = JSON.parse(server.handleMessage('{not json')!) as {
      id: null;
      error: { code: number };
    };
    expect(parseErr.id).toBeNull();
    expect(parseErr.error.code).toBe(-32700);

    // Invalid request (-32600)
    expect(send(server, [1, 2])).toMatchObject([
      { id: null, error: { code: -32600 } },
      { id: null, error: { code: -32600 } },
    ]);
    expect(send(server, { jsonrpc: '1.0', id: 4, method: 'ping' })).toMatchObject({ id: 4, error: { code: -32600 } });

    // Unknown method (-32601)
    expect(send(server, { jsonrpc: '2.0', id: 5, method: 'resources/list' })).toMatchObject({
      id: 5,
      error: { code: -32601 },
    });

    // Unknown tool / invalid params (-32602)
    expect(callTool(server, 'does_not_exist', {}, 6)).toMatchObject({
      id: 6,
      error: { code: -32602 },
    });
    expect(
      send(server, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'scan_summary', arguments: [] } }),
    ).toMatchObject({ id: 7, error: { code: -32602 } });
  });
});

describe('MCP tools', () => {
  it('serves scan_summary, list_symbols, symbol_usages, and list_findings', () => {
    const server = createMcpServer({ directory: basic });
    const inventory = scan(basic);

    const summary = parseToolResult<{
      snapshotId: string;
      completeness: string;
      analyzedFiles: number;
      excludedFiles: number;
      symbolCount: number;
      referenceCount: number;
      directCallSites: number;
      findings: { noReferencesFound: number; exportedWithoutLocalUsage: number };
      diagnosticsCount: number;
      diagnosticsByCode: Record<string, number>;
      limitations: string[];
    }>(server, 'scan_summary');
    expect(summary).toEqual({
      snapshotId: inventory.snapshotId,
      completeness: 'complete',
      analyzedFiles: 4,
      excludedFiles: 0,
      symbolCount: inventory.symbols.length,
      referenceCount: inventory.references.length,
      directCallSites: inventory.references.filter((ref) => ref.kind === 'call').length,
      findings: { noReferencesFound: 2, exportedWithoutLocalUsage: 2 },
      diagnosticsCount: 0,
      blockingDiagnosticsCount: 0,
      diagnosticsByCode: {},
      limitations: inventory.limitations,
    });

    // Partial scan diagnostics breakdown via directory override.
    const edgeSummary = parseToolResult<{
      completeness: string;
      diagnosticsCount: number;
      diagnosticsByCode: Record<string, number>;
    }>(server, 'scan_summary', { directory: edge });
    expect(edgeSummary.completeness).toBe('partial');
    expect(edgeSummary.diagnosticsCount).toBeGreaterThan(0);
    expect(Object.keys(edgeSummary.diagnosticsByCode).length).toBeGreaterThan(0);

    // list_symbols with filters and limit.
    const allSymbols = parseToolResult<{
      snapshotId: string;
      total: number;
      returned: number;
      symbols: { name: string; kind: string; scope: string; location: string; exportedAs: string[] }[];
    }>(server, 'list_symbols', {
      query: 'NORM',
      kind: 'function',
      file: 'definitions.ts',
      scope: 'production',
      exportedOnly: true,
    });
    expect(allSymbols.snapshotId).toBe(inventory.snapshotId);
    expect(allSymbols.total).toBe(1);
    expect(allSymbols.returned).toBe(1);
    expect(allSymbols.symbols[0]?.name).toBe('normalize');

    const limited = parseToolResult<{ total: number; returned: number; symbols: unknown[] }>(server, 'list_symbols', {
      limit: 2,
    });
    expect(limited.total).toBe(inventory.symbols.length);
    expect(limited.returned).toBe(2);
    expect(limited.symbols).toHaveLength(2);

    // symbol_usages
    const usageResult = parseToolResult<{
      snapshotId: string;
      completeness: string;
      diagnostics: unknown;
      symbol: { name: string; location: string };
      counts: ReturnType<typeof usages>['counts'];
      total: number;
      returned: number;
      references: { location: string; kind: string; callerId: string | null; scope: string }[];
    }>(server, 'symbol_usages', { symbol: 'normalize' });
    const expectedUsage = usages(inventory, 'normalize');
    expect(usageResult.snapshotId).toBe(inventory.snapshotId);
    expect(usageResult.diagnostics).toEqual({ total: 0, blocking: 0, byCode: {} });
    expect(usageResult.symbol).toMatchObject({ name: 'normalize', location: 'definitions.ts:1:1' });
    expect(usageResult.counts).toEqual(expectedUsage.counts);
    expect(usageResult.total).toBe(expectedUsage.references.length);
    expect(usageResult.references).toEqual(
      expectedUsage.references.map(({ kind, location, callerId, scope }) => ({
        location: `${location.file}:${location.line}:${location.column}`,
        kind,
        callerId,
        scope,
      })),
    );

    // Pages join up, and a scope filter leaves the counts alone.
    const pages = [0, 4, 8].flatMap(
      (offset) =>
        parseToolResult<{ references: unknown[] }>(server, 'symbol_usages', { symbol: 'normalize', limit: 4, offset })
          .references,
    );
    expect(pages).toEqual(usageResult.references);
    const testOnly = parseToolResult<{ total: number; counts: unknown; references: { scope: string }[] }>(
      server,
      'symbol_usages',
      { symbol: 'normalize', scope: 'test' },
    );
    expect(testOnly.total).toBe(expectedUsage.counts.test);
    expect(testOnly.references.every((reference) => reference.scope === 'test')).toBe(true);
    expect(testOnly.counts).toEqual(expectedUsage.counts);

    // list_findings unfiltered and filtered by kind
    const allFindings = parseToolResult<{
      snapshotId: string;
      total: number;
      returned: number;
      findings: {
        symbolId: string;
        kind: string;
        symbol: { name: string; kind: string; location: string; scope: string; exportedAs: string[] };
      }[];
    }>(server, 'list_findings');
    expect(allFindings.total).toBe(4);
    expect(allFindings.returned).toBe(4);
    expect(allFindings.findings[0]?.symbol).toMatchObject({
      name: expect.any(String),
      kind: expect.any(String),
      location: expect.stringMatching(/^.+:\d+:\d+$/),
      scope: expect.any(String),
      exportedAs: expect.any(Array),
    });

    const exportedOnlyFindings = parseToolResult<{ total: number; findings: { kind: string }[] }>(
      server,
      'list_findings',
      { kind: 'exported-without-local-usage', limit: 1 },
    );
    expect(exportedOnlyFindings.total).toBe(2);
    expect(exportedOnlyFindings.findings).toHaveLength(1);
    expect(exportedOnlyFindings.findings[0]?.kind).toBe('exported-without-local-usage');
  });

  it('serves callers and callees with optional maxDepth', () => {
    const server = createMcpServer({ directory: callGraphFixture });

    const callersAll = parseToolResult<{
      kind: string;
      direction: string;
      maxDepth: number | null;
      nodes: { id: string; depth: number; symbol: { name: string } | null }[];
      truncated: boolean;
    }>(server, 'callers', { symbol: 'leaf' });
    expect(callersAll.kind).toBe('call-graph');
    expect(callersAll.direction).toBe('callers');
    expect(callersAll.maxDepth).toBeNull();
    expect(callersAll.nodes.length).toBeGreaterThan(1);

    const callersDepth1 = parseToolResult<{ maxDepth: number; truncated: boolean; nodes: { depth: number }[] }>(
      server,
      'callers',
      { symbol: 'leaf', maxDepth: 1 },
    );
    expect(callersDepth1.maxDepth).toBe(1);
    expect(callersDepth1.truncated).toBe(true);
    expect(callersDepth1.nodes.every((node) => node.depth <= 1)).toBe(true);

    const calleesResult = parseToolResult<{
      kind: string;
      direction: string;
      nodes: { symbol: { name: string } | null }[];
    }>(server, 'callees', { symbol: 'Screen', maxDepth: 2 });
    expect(calleesResult.kind).toBe('call-graph');
    expect(calleesResult.direction).toBe('callees');
    expect(calleesResult.nodes.map((node) => node.symbol?.name)).toContain('Widget');
  });

  it('serves reachability and entry_path with explicit args, framework/package flags, and config fallback', () => {
    const server = createMcpServer({ directory: basic });

    const reach = parseToolResult<{
      entries: string[];
      counts: { reachable: number; noKnownPath: number };
      noKnownPath: { name: string }[];
    }>(server, 'reachability', { entries: ['app.ts'] });
    expect(reach.entries).toEqual(['app.ts']);
    expect(reach.counts.reachable).toBeGreaterThan(0);
    expect(reach.noKnownPath.map((item) => item.name)).toContain('unused');
    expect(reach.noKnownPath.map((item) => item.name)).not.toContain('normalize');

    const pathHit = parseToolResult<{
      kind: string;
      target: { name: string };
      path: { id: string }[] | null;
    }>(server, 'entry_path', { symbol: 'normalize', entries: ['app.ts'] });
    expect(pathHit.kind).toBe('entry-path');
    expect(pathHit.target.name).toBe('normalize');
    expect(pathHit.path?.[0]?.id).toBe('module:app.ts');

    const pathMiss = parseToolResult<{ path: unknown }>(server, 'entry_path', {
      symbol: 'unused',
      entries: ['app.ts'],
    });
    expect(pathMiss.path).toBeNull();

    // Package entries + entryExports
    const pkgReach = parseToolResult<{ entrySymbols?: string[] }>(server, 'reachability', {
      directory: entryExports,
      packageEntries: true,
      entryExports: true,
    });
    expect(pkgReach.entrySymbols?.length).toBeGreaterThan(0);

    // Next.js App Router entries
    const nextReach = parseToolResult<{ entries: string[] }>(server, 'reachability', {
      directory: nextApp,
      nextApp: true,
    });
    expect(nextReach.entries.length).toBeGreaterThan(0);

    // includeReads option
    const reads = { directory: reachabilityReads, entries: ['main.ts'] };
    const missingNames = (args: object) =>
      parseToolResult<{ noKnownPath: { name: string }[] }>(server, 'reachability', {
        ...reads,
        ...args,
      }).noKnownPath.map((item) => item.name);
    expect(missingNames({})).toContain('handleItem');
    expect(missingNames({ includeReads: true })).not.toContain('handleItem');

    // Fallback to code-inventory.json entry defaults when no entry args are passed
    const configuredDir = copyFixture(basic, 'mcp-config-');
    writeFileSync(join(configuredDir, 'code-inventory.json'), JSON.stringify({ entries: ['app.ts'] }));
    const configuredServer = createMcpServer({ directory: configuredDir });
    const configReach = parseToolResult<{ entries: string[] }>(configuredServer, 'reachability');
    expect(configReach.entries).toEqual(['app.ts']);
    const configPath = parseToolResult<{ entries: string[]; path: { id: string }[] | null }>(
      configuredServer,
      'entry_path',
      { symbol: 'normalize' },
    );
    expect(configPath.entries).toEqual(['app.ts']);
    expect(configPath.path).not.toBeNull();
  });

  it('caches snapshots in memory until refresh: true and defaults change_impact refresh to true', () => {
    const dir = copyFixture(basic, 'mcp-cache-');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('add', '--', '.');
    const base = git('write-tree');

    const server = createMcpServer({ directory: dir });
    const first = parseToolResult<{ snapshotId: string; symbolCount: number }>(server, 'scan_summary');

    // Edit file on disk without refresh -> cached snapshotId is reused.
    const definitions = join(dir, 'definitions.ts');
    writeFileSync(
      definitions,
      readFileSync(definitions, 'utf8').replace('value.trim()', 'value.trimEnd()') +
        '\nexport function addedLater(): number { return 42; }\n',
    );
    const cached = parseToolResult<{ snapshotId: string; symbolCount: number }>(server, 'scan_summary');
    expect(cached.snapshotId).toBe(first.snapshotId);
    expect(cached.symbolCount).toBe(first.symbolCount);

    // change_impact with explicit refresh: false uses the cached snapshot (does not yet see addedLater).
    const staleImpact = parseToolResult<{ snapshotId: string; changes: { symbol: { name: string } }[] }>(
      server,
      'change_impact',
      { base, refresh: false },
    );
    expect(staleImpact.snapshotId).toBe(first.snapshotId);

    // change_impact with default refresh (true) rescans and updates cache so new edits are seen immediately.
    const freshImpact = parseToolResult<{
      kind: string;
      snapshotId: string;
      changes: { symbol: { name: string } }[];
    }>(server, 'change_impact', { base });
    expect(freshImpact.kind).toBe('change-impact');
    expect(freshImpact.snapshotId).not.toBe(first.snapshotId);
    expect(freshImpact.changes.map((c) => c.symbol.name)).toContain('normalize');
    expect(freshImpact.changes.map((c) => c.symbol.name)).toContain('addedLater');

    // Subsequent scan_summary without refresh now sees the updated cached snapshot; refresh: true works too.
    const afterCache = parseToolResult<{ snapshotId: string; symbolCount: number }>(server, 'scan_summary');
    expect(afterCache.snapshotId).toBe(freshImpact.snapshotId);
    expect(afterCache.symbolCount).toBe(first.symbolCount + 1);

    writeFileSync(
      definitions,
      readFileSync(definitions, 'utf8') + 'export function anotherFn(): number { return 7; }\n',
    );
    const refreshed = parseToolResult<{ snapshotId: string; symbolCount: number }>(server, 'scan_summary', {
      refresh: true,
    });
    expect(refreshed.snapshotId).not.toBe(afterCache.snapshotId);
    expect(refreshed.symbolCount).toBe(first.symbolCount + 2);

    // Adding or updating code-inventory.json in the server root takes effect on refresh: true.
    writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ entries: ['app.ts'], exclude: ['spec.test.ts'] }));
    const refreshedConfig = parseToolResult<{ analyzedFiles: number; excludedFiles: number }>(server, 'scan_summary', {
      refresh: true,
    });
    expect(refreshedConfig.analyzedFiles).toBe(3);
    expect(refreshedConfig.excludedFiles).toBe(1);
    const configReachAfterRefresh = parseToolResult<{ entries: string[] }>(server, 'reachability');
    expect(configReachAfterRefresh.entries).toEqual(['app.ts']);
  });

  it('lists diagnostics by code, file and severity', () => {
    const server = createMcpServer({ directory: resolve(import.meta.dirname, 'fixtures/broken') });
    const list = (args: object) =>
      parseToolResult<{ total: number; diagnostics: { code: string; location: string }[] }>(
        server,
        'list_diagnostics',
        {
          ...args,
        },
      );
    expect(list({}).diagnostics.map((item) => item.code)).toEqual(['TS2307', 'unresolved-module', 'unresolved-call']);
    expect(list({ blockingOnly: true }).diagnostics).toMatchObject([
      { code: 'unresolved-module', location: 'app.ts:1:25' },
    ]);
    expect(list({ code: 'TS2307' }).total).toBe(1);
    expect(list({ file: 'other.ts' }).total).toBe(0);
  });

  it('keeps every response small enough for a model and says what it left out', () => {
    const dir = makeTempDir('mcp-size-');
    const count = 1500;
    writeFileSync(
      join(dir, 'many.ts'),
      'export function target() {}\n' +
        Array.from({ length: count }, (_, i) => `export function caller${i}() { target(); }`).join('\n'),
    );
    const server = createMcpServer({ directory: dir });
    for (const [name, args] of [
      ['callers', { symbol: 'target' }],
      ['symbol_usages', { symbol: 'target', limit: 500 }],
      ['list_symbols', { limit: 500 }],
      ['list_findings', { limit: 500 }],
    ] as const) {
      const text = callTool(server, name, args).result!.content[0]!.text;
      expect(text.length, name).toBeLessThanOrEqual(30_000);
      expect(text).not.toContain('\n');
      expect(JSON.parse(text).shortened.hint).toContain(name === 'callers' ? 'maxDepth' : 'offset');
    }

    // Reading on from what was returned misses nothing, even when a page is cut to fit.
    const seen: string[] = [];
    for (let offset = 0, total = 1; offset < total;) {
      const page = parseToolResult<{ total: number; returned: number; references: { location: string }[] }>(
        server,
        'symbol_usages',
        { symbol: 'target', limit: 500, offset },
      );
      expect(page.returned).toBe(page.references.length);
      seen.push(...page.references.map((reference) => reference.location));
      offset += page.returned;
      total = page.total;
    }
    expect(new Set(seen).size).toBe(count);
    const callersResult = parseToolResult<{
      nodes: unknown[];
      shortened: { lists: Record<string, { total: number; returned: number }> };
    }>(server, 'callers', { symbol: 'target' });
    expect(callersResult.shortened.lists.nodes).toEqual({ total: count, returned: callersResult.nodes.length });
  });

  it('returns isError: true for tool argument and execution errors', () => {
    const dir = makeTempDir('mcp-errors-');
    writeFileSync(join(dir, 'a.ts'), 'export function dup() { return 1; }\n');
    writeFileSync(join(dir, 'b.ts'), 'export function dup() { return 2; }\n');
    const server = createMcpServer({ directory: dir });

    // Unknown symbol
    const unknown = callTool(server, 'symbol_usages', { symbol: 'nonexistent' });
    expect(unknown.result?.isError).toBe(true);
    expect(unknown.result?.content[0]?.text).toContain('Symbol not found');

    // Ambiguous symbol
    const ambiguous = callTool(server, 'symbol_usages', { symbol: 'dup' });
    expect(ambiguous.result?.isError).toBe(true);
    expect(ambiguous.result?.content[0]?.text).toContain('Ambiguous symbol dup');

    // Missing required argument
    const missingSymbol = callTool(server, 'callers', {});
    expect(missingSymbol.result?.isError).toBe(true);
    expect(missingSymbol.result?.content[0]?.text).toContain('symbol');

    const missingBase = callTool(server, 'change_impact', {});
    expect(missingBase.result?.isError).toBe(true);
    expect(missingBase.result?.content[0]?.text).toContain('base');

    // Invalid option values
    const badKind = callTool(server, 'list_symbols', { kind: 'unknown' });
    expect(badKind.result?.isError).toBe(true);

    const badDepth = callTool(server, 'callers', { symbol: 'dup', maxDepth: -1 });
    expect(badDepth.result?.isError).toBe(true);

    // Reachability with no entries and no config
    const noEntries = callTool(server, 'reachability', {});
    expect(noEntries.result?.isError).toBe(true);
    expect(noEntries.result?.content[0]?.text).toContain('entry');
  });
});

describe('CLI mcp subcommand (stdio end-to-end)', () => {
  it('speaks newline-delimited JSON-RPC over stdio with empty stderr', async () => {
    const child = spawn(process.execPath, ['--max-old-space-size=2048', cli, 'mcp', basic], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const requests = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'scan_summary', arguments: {} } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'symbol_usages', arguments: { symbol: 'normalize' } },
      }),
    ];

    // Send a mix of CRLF and chunked lines to exercise framing.
    const payload =
      requests[0] + '\r\n' + requests[1] + '\n' + requests[2] + '\n' + requests[3] + '\r\n' + requests[4] + '\n';
    const splitPoint = Math.floor(payload.length / 2);
    child.stdin.write(payload.slice(0, splitPoint));
    child.stdin.end(payload.slice(splitPoint));

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on('error', rejectExit);
      child.on('close', (code) => resolveExit(code));
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');

    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(4);
    const messages = lines.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(messages[0]?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'code-inventory', version: manifest.version },
    });
    expect((messages[1]?.result.tools as unknown[]).length).toBe(16);

    const summaryText = (messages[2]?.result.content as { text: string }[])[0]!.text;
    const summaryData = JSON.parse(summaryText) as { analyzedFiles: number; completeness: string };
    expect(summaryData.analyzedFiles).toBe(4);
    expect(summaryData.completeness).toBe('complete');

    const usageText = (messages[3]?.result.content as { text: string }[])[0]!.text;
    const usageData = JSON.parse(usageText) as { symbol: { name: string }; counts: { references: number } };
    expect(usageData.symbol.name).toBe('normalize');
    expect(usageData.counts.references).toBe(9);
  });

  it('prints help for mcp subcommand and main CLI, and scans ./mcp as a directory', () => {
    const mcpHelp = spawnSync(process.execPath, ['--max-old-space-size=2048', cli, 'mcp', '--help'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(mcpHelp.status).toBe(0);
    expect(mcpHelp.stderr).toBe('');
    expect(mcpHelp.stdout).toContain('Usage: code-inventory mcp');

    const mainHelp = spawnSync(process.execPath, ['--max-old-space-size=2048', cli, '--help'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(mainHelp.status).toBe(0);
    expect(mainHelp.stdout).toContain('code-inventory mcp');

    const parentDir = makeTempDir('mcp-dir-scan-');
    const mcpSubdir = join(parentDir, 'mcp');
    cpSync(basic, mcpSubdir, { recursive: true });
    const scanDir = spawnSync(process.execPath, ['--max-old-space-size=2048', cli, './mcp'], {
      cwd: parentDir,
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(scanDir.status).toBe(0);
    expect(scanDir.stdout).toContain('Code inventory: 4 analyzed files');
  });

  it('auto-discovers code-inventory.json in subdirectories when root has no config, unless --no-config is passed', async () => {
    const workspaceRoot = makeTempDir('mcp-subdir-config-');
    const pkgDir = join(workspaceRoot, 'packages', 'app');
    cpSync(basic, pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, 'code-inventory.json'),
      JSON.stringify({ entries: ['app.ts'], exclude: ['spec.test.ts'] }),
    );

    const runCliMcp = async (extraArgs: string[]) => {
      const child = spawn(process.execPath, ['--max-old-space-size=2048', cli, 'mcp', workspaceRoot, ...extraArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const payload =
        [
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'scan_summary', arguments: { directory: 'packages/app' } },
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'reachability', arguments: { directory: 'packages/app' } },
          }),
        ].join('\n') + '\n';
      child.stdin.end(payload);
      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        child.on('error', rejectExit);
        child.on('close', (code) => resolveExit(code));
      });
      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      return stdout
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              id: number;
              result: { content: { text: string }[]; isError?: boolean };
            },
        );
    };

    const withAuto = await runCliMcp([]);
    const autoSummary = JSON.parse(withAuto[0]!.result.content[0]!.text) as {
      analyzedFiles: number;
      excludedFiles: number;
    };
    expect(autoSummary.analyzedFiles).toBe(3);
    expect(autoSummary.excludedFiles).toBe(1);
    expect(withAuto[1]!.result.isError).toBeUndefined();
    const autoReach = JSON.parse(withAuto[1]!.result.content[0]!.text) as { entries: string[] };
    expect(autoReach.entries).toEqual(['app.ts']);

    const withNoConfig = await runCliMcp(['--no-config']);
    const noConfigSummary = JSON.parse(withNoConfig[0]!.result.content[0]!.text) as {
      analyzedFiles: number;
      excludedFiles: number;
    };
    expect(noConfigSummary.analyzedFiles).toBe(4);
    expect(noConfigSummary.excludedFiles).toBe(0);
    expect(withNoConfig[1]!.result.isError).toBe(true);
  });
});

describe('MCP response limits', () => {
  it('shortens long text as well as long lists, and names only parameters the tool has', () => {
    const files = Array.from({ length: 900 }, (_, i) => `src/feature/module${i}.ts`);
    const text = toolText({ violations: [{ files, message: `Circular: ${files.join(' → ')}` }] }, ['cyclesOnly']);
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const { shortened, violations } = JSON.parse(text) as {
      shortened: { lists: Record<string, object>; characters: Record<string, object>; hint: string };
      violations: { files: string[]; message: string }[];
    };
    expect(shortened.characters).toHaveProperty(['violations[0].message']);
    expect(violations[0]!.message).toMatch(/^Circular: .*…$/);
    expect(violations[0]!.files.length).toBeGreaterThan(100);
    expect(shortened.hint).toMatch(/^Narrow the query with cyclesOnly, or run the CLI/);
  });

  it('refuses a diagram that does not fit instead of returning part of one', () => {
    const dir = makeTempDir('inventory-mcp-graph-');
    const count = 600;
    for (let i = 0; i < count; i++) {
      writeFileSync(
        join(dir, `a-module-with-a-long-name-${i}.ts`),
        i ? `import './a-module-with-a-long-name-${i - 1}.ts';\n` : 'export {};\n',
      );
    }
    using server = createMcpServer({ directory: dir });
    const { result } = callTool(server, 'module_graph', { format: 'dot' });
    expect(result?.isError).toBe(true);
    expect(result?.content[0]!.text).toContain('too many for one response');
    expect(parseToolResult(server, 'module_graph', { format: 'dot', cyclesOnly: true })).toHaveProperty('graph');
  });

  it('cuts the list of matches for an ambiguous name', () => {
    const dir = makeTempDir('inventory-mcp-ambiguous-');
    writeFileSync(
      join(dir, 'many.ts'),
      Array.from({ length: 400 }, (_, i) => `export namespace N${i} { export function get() {} }`).join('\n'),
    );
    using server = createMcpServer({ directory: dir });
    const { result } = callTool(server, 'symbol_usages', { symbol: 'get' });
    expect(result?.isError).toBe(true);
    expect(result!.content[0]!.text.length).toBeLessThan(4_200);
    expect(result!.content[0]!.text).toMatch(/\n… and \d+ more\. /);
  });

  it('answers a batch of messages with one array', () => {
    using server = createMcpServer({ directory: basic });
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
    expect(send(server, [ping, notification, { ...ping, id: 2 }])).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: {} },
    ]);
    expect(send(server, [notification])).toBeNull();
    expect(send(server, [])).toMatchObject({ error: { code: -32600 } });
  });

  it('says how many unreached declarations are anonymous', () => {
    using server = createMcpServer({ directory: reachabilityReads });
    const { counts, noKnownPath } = parseToolResult<{
      counts: { noKnownPath: number; anonymousWithNoKnownPath: number };
      noKnownPath: unknown[];
    }>(server, 'reachability', { entries: ['main.ts'] });
    expect(noKnownPath).toHaveLength(counts.noKnownPath - counts.anonymousWithNoKnownPath);
  });
});
