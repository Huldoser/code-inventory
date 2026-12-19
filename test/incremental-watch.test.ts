import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createMcpServer, createScanner, scan, type McpServer } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const basic = resolve(import.meta.dirname, 'fixtures/basic');

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'incremental-watch-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function callSummary(server: McpServer, args: Record<string, unknown> = {}) {
  const raw = server.handleMessage(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scan_summary', arguments: args } }),
  );
  const parsed = JSON.parse(raw!) as { result: { content: { text: string }[]; isError?: boolean } };
  expect(parsed.result.isError).toBeUndefined();
  return JSON.parse(parsed.result.content[0]!.text) as {
    snapshotId: string;
    symbolCount: number;
    analyzedFiles: number;
    excludedFiles: number;
  };
}

async function waitFor<T>(check: () => T | undefined, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result !== undefined) return result;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for watch update.`);
}

describe('incremental scanner (createScanner)', () => {
  it('reuses cached inventory when unchanged and matches cold scan() byte-for-byte across edits, adds, deletes, and config changes', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true } }),
      'src/util.ts': 'export function helper(x: number): number { return x + 1; }\n',
      'src/app.ts': "import { helper } from './util.js';\nexport function main(): number { return helper(1); }\n",
    });

    const scanner = createScanner(root);
    onTestFinished(() => scanner.close());
    const first = scanner.scan();
    expect(first).toEqual(scan(root));

    // Fast-path cache hit returns the exact same inventory instance when nothing changed.
    const unchanged = scanner.scan();
    expect(unchanged).toBe(first);

    // Edit one file: incremental scan must match cold scan() identically (including snapshotId).
    writeFileSync(
      join(root, 'src/util.ts'),
      'export function helper(x: number): number { return x + 2; }\nexport function extra(): number { return 3; }\n',
    );
    const afterEdit = scanner.scan();
    expect(afterEdit.snapshotId).not.toBe(first.snapshotId);
    expect(afterEdit).toEqual(scan(root));

    // Add a new file.
    writeFileSync(
      join(root, 'src/feature.ts'),
      "import { extra } from './util.js';\nexport function runFeature(): number { return extra(); }\n",
    );
    const afterAdd = scanner.scan();
    expect(afterAdd).toEqual(scan(root));
    expect(afterAdd.symbols.map((s) => s.name)).toContain('runFeature');

    // Delete a file.
    unlinkSync(join(root, 'src/feature.ts'));
    const afterDelete = scanner.scan();
    expect(afterDelete).toEqual(scan(root));
    expect(afterDelete.symbols.map((s) => s.name)).not.toContain('runFeature');

    // Update tsconfig.json (excluding src/app.ts).
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true },
        include: ['src/util.ts'],
      }),
    );
    const afterConfig = scanner.scan();
    expect(afterConfig).toEqual(scan(root));

    // Reset clears cached state and still produces identical output.
    scanner.reset();
    const afterReset = scanner.scan();
    expect(afterReset).not.toBe(afterConfig);
    expect(afterReset).toEqual(afterConfig);
  });

  it('preserves adjacent JavaScript declaration handling identically to cold scan()', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { allowJs: true, module: 'NodeNext', target: 'ES2022' } }),
      'src/codec.js': 'export function decode(x) { return x; }\n',
      'src/codec.d.ts': 'export declare function decode(x: string): string;\n',
      'src/main.js': "import { decode } from './codec.js';\nexport function run() { return decode('a'); }\n",
    });

    const scanner = createScanner(root);
    onTestFinished(() => scanner.close());
    const first = scanner.scan();
    expect(first).toEqual(scan(root));

    writeFileSync(
      join(root, 'src/main.js'),
      "import { decode } from './codec.js';\nexport function run() { return decode('b'); }\nexport function again() { return decode('c'); }\n",
    );
    const second = scanner.scan();
    expect(second).toEqual(scan(root));
  });

  it('invalidates cached SourceFiles when moduleDetection changes and detects resolveJsonModule JSON edits', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleDetection: 'auto',
          resolveJsonModule: true,
          strict: true,
        },
      }),
      'src/script.ts': 'const sharedGlobal = 1;\n',
      'src/consumer.ts': 'const value = sharedGlobal;\nvoid value;\n',
      'src/data.json': JSON.stringify({ count: 1 }),
      'src/reader.ts': "import data from './data.json' with { type: 'json' };\nexport const n: number = data.count;\n",
    });

    const scanner = createScanner(root);
    onTestFinished(() => scanner.close());
    expect(scanner.scan()).toEqual(scan(root));

    // Edit imported JSON file -> incremental scan must catch the new type diagnostic.
    writeFileSync(join(root, 'src/data.json'), JSON.stringify({ count: 'wrong' }));
    const afterJsonEdit = scanner.scan();
    expect(afterJsonEdit).toEqual(scan(root));
    expect(afterJsonEdit.diagnostics.length).toBeGreaterThan(0);

    // Change moduleDetection from auto -> force -> script.ts becomes a module and TS2304 appears.
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleDetection: 'force',
          resolveJsonModule: true,
          strict: true,
        },
      }),
    );
    const afterModuleDetection = scanner.scan();
    expect(afterModuleDetection).toEqual(scan(root));
    expect(afterModuleDetection.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
  });

  it('preserves resolvedJavaScript diagnostic programs across multi-project incremental scans', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './packages/a' }, { path: './packages/b' }],
      }),
      'packages/a/tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, allowJs: true, module: 'NodeNext', target: 'ES2022' },
        include: ['codec.js', 'codec.d.ts', 'main.js'],
      }),
      'packages/a/codec.js': 'export function decode(x) { return x; }\n',
      'packages/a/codec.d.ts': 'export declare function decode(x: string): string;\n',
      'packages/a/main.js': "import { decode } from './codec.js';\nexport const decoded = decode('ok');\n",
      'packages/b/tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, allowJs: true, module: 'NodeNext', target: 'ES2022', strict: true },
        include: ['other.ts'],
      }),
      'packages/b/other.ts': "import { decoded } from '../a/main.js';\nexport const bad: number = decoded;\n",
    });

    const scanner = createScanner(root);
    onTestFinished(() => scanner.close());
    const first = scanner.scan();
    expect(first).toEqual(scan(root));

    // Edit only packages/b/other.ts while packages/a/main.js stays cached via oldProgram.
    writeFileSync(
      join(root, 'packages/b/other.ts'),
      "import { decoded } from '../a/main.js';\nexport const bad: number = decoded;\nexport const extra = 1;\n",
    );
    const second = scanner.scan();
    expect(second).toEqual(scan(root));
  });

  it('supports explicit close() and Symbol.dispose disposal and rejects scans after close()', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true } }),
      'src/a.ts': 'export function alpha(): number { return 1; }\n',
    });

    const scanner = createScanner(root);
    const first = scanner.scan();
    expect(first.symbols.map((s) => s.name)).toEqual(['alpha']);

    scanner.close();
    // close() and reset() are idempotent / safe after close().
    scanner.close();
    scanner.reset();
    expect(() => scanner.scan()).toThrow('Scanner has been closed.');

    // Explicit Resource Management (`using`) disposes automatically on block exit.
    let disposedScanner: ReturnType<typeof createScanner>;
    {
      using scoped = createScanner(root);
      disposedScanner = scoped;
      expect(scoped.scan().snapshotId).toBe(first.snapshotId);
    }
    expect(() => disposedScanner.scan()).toThrow('Scanner has been closed.');
  });
});

describe('MCP watch mode (--watch / watch: true)', () => {
  it(
    'automatically marks cached snapshots dirty on file and config edits when watch: true',
    { timeout: 15000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'mcp-watch-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      cpSync(basic, dir, { recursive: true });

      const server = createMcpServer({ directory: dir, watch: true });
      onTestFinished(() => server.close());

      const initial = callSummary(server);

      // Edit a source file without passing refresh: true.
      const defs = join(dir, 'definitions.ts');
      writeFileSync(defs, readFileSync(defs, 'utf8') + '\nexport function watchedAdded(): number { return 99; }\n');

      const updated = await waitFor(() => {
        const next = callSummary(server);
        return next.snapshotId !== initial.snapshotId ? next : undefined;
      });
      expect(updated.symbolCount).toBe(initial.symbolCount + 1);

      // Add code-inventory.json in watch mode -> automatically reloaded on next query.
      writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ exclude: ['spec.test.ts'] }));
      const afterConfig = await waitFor(() => {
        const next = callSummary(server);
        return next.excludedFiles === 1 ? next : undefined;
      });
      expect(afterConfig.analyzedFiles).toBe(3);

      // close() is idempotent.
      server.close();
      server.close();
    },
  );

  it('supports CLI `code-inventory mcp --watch` and exits cleanly when stdin closes', async () => {
    const child = spawn(process.execPath, ['--max-old-space-size=2048', cli, 'mcp', basic, '--watch'], {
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

    child.stdin.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'scan_summary', arguments: {} },
      }) + '\n',
    );

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on('error', rejectExit);
      child.on('close', (code) => resolveExit(code));
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const response = JSON.parse(stdout.trim()) as { id: number; result: { content: { text: string }[] } };
    expect(response.id).toBe(1);
    const data = JSON.parse(response.result.content[0]!.text) as { analyzedFiles: number };
    expect(data.analyzedFiles).toBe(4);
  });

  it('does not advertise baselinePath on scan_summary and evicts superseded config sessions on revert', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-session-evict-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(basic, dir, { recursive: true });

    const server = createMcpServer({ directory: dir });
    onTestFinished(() => server.close());
    const listed = JSON.parse(
      server.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!,
    ) as { result: { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] } };
    const scanSummaryTool = listed.result.tools.find((tool) => tool.name === 'scan_summary');
    expect(scanSummaryTool?.inputSchema.properties).not.toHaveProperty('baselinePath');

    // Snapshot under config A (no exclude) -> switch to config B (exclude spec.test.ts) + edit file -> revert to config A.
    const first = callSummary(server);
    writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ exclude: ['spec.test.ts'] }));
    const defs = join(dir, 'definitions.ts');
    writeFileSync(defs, readFileSync(defs, 'utf8') + '\nexport function afterConfigSwap(): number { return 1; }\n');
    const underB = callSummary(server, { refresh: true });
    expect(underB.excludedFiles).toBe(1);

    // Revert config back to A (delete code-inventory.json) and refresh -> must NOT serve ancient session A.
    unlinkSync(join(dir, 'code-inventory.json'));
    const reverted = callSummary(server, { refresh: true });
    expect(reverted.excludedFiles).toBe(0);
    expect(reverted.snapshotId).not.toBe(first.snapshotId);
    expect(reverted.symbolCount).toBe(first.symbolCount + 1);
  });
});
