import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createMcpServer, loadConfig, reachability, scan, usages } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const reportSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8'));
const configSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/config-schema.json'), 'utf8'));
const validateReport = new Ajv({ strictTypes: false }).compile(reportSchema);
const validateConfig = new Ajv({ strictTypes: false }).compile(configSchema);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'skip-typecheck-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('--skip-typecheck / skipTypecheck', () => {
  it('omits semantic diagnostics, marks completeness partial with typecheck-skipped, and preserves call/reachability graphs', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext' } }),
      'lib.ts': 'export function helper(n: number): number { return n + 1; }\n',
      'app.ts': [
        "import { helper } from './lib.ts';",
        'export function main() {',
        '  const wrong: number = "not a number";',
        '  return helper(1) + Number(wrong);',
        '}',
        'main();',
        '',
      ].join('\n'),
    });

    const full = scan(root);
    expect(full.completeness).toBe('partial');
    expect(full.diagnostics.some((d) => d.code === 'TS2322')).toBe(true);
    expect(full.diagnostics.some((d) => d.code === 'typecheck-skipped')).toBe(false);

    const fast = scan(root, { skipTypecheck: true });
    expect(validateReport(fast), JSON.stringify(validateReport.errors)).toBe(true);
    expect(fast.completeness).toBe('partial');
    expect(fast.diagnostics.some((d) => d.code === 'TS2322')).toBe(false);
    expect(fast.diagnostics.filter((d) => d.code === 'typecheck-skipped')).toEqual([
      {
        code: 'typecheck-skipped',
        message: 'Semantic type checking was skipped (--skip-typecheck); compiler type diagnostics are omitted.',
        location: null,
      },
    ]);
    expect(fast.snapshotId).not.toBe(full.snapshotId);
    expect(usages(fast, 'helper').counts.directCallSites).toBe(1);
    const paths = reachability(fast, ['app.ts']);
    expect(paths.declarations.find((d) => d.name === 'helper')?.status).toBe('reachable');
  });

  it('still reports syntactic diagnostics and marks clean projects partial', () => {
    const cleanRoot = makeTempProject({
      'app.ts': 'export function ok() { return 1; }\nok();\n',
    });
    expect(scan(cleanRoot).completeness).toBe('complete');
    const cleanFast = scan(cleanRoot, { skipTypecheck: true });
    expect(cleanFast.completeness).toBe('partial');
    expect(cleanFast.diagnostics.map((d) => d.code)).toEqual(['typecheck-skipped']);

    const syntaxRoot = makeTempProject({
      'broken.ts': 'export function broken( { return 1; }\n',
    });
    const syntaxFast = scan(syntaxRoot, { skipTypecheck: true });
    expect(syntaxFast.completeness).toBe('partial');
    expect(syntaxFast.diagnostics.some((d) => d.code === 'typecheck-skipped')).toBe(true);
    expect(syntaxFast.diagnostics.some((d) => d.code.startsWith('TS'))).toBe(true);
  });

  it('supports CLI --skip-typecheck, --strict exit code 2, and rejects combining with --from', () => {
    const root = makeTempProject({
      'app.ts': 'export function run() { const n: number = "bad"; return n; }\nrun();\n',
    });
    const result = spawnSync(process.execPath, [cli, root, '--skip-typecheck', '--format', 'json', '--strict'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    expect(report.completeness).toBe('partial');
    expect(report.diagnostics.map((d: { code: string }) => d.code)).toEqual(['typecheck-skipped']);

    const snapPath = join(root, 'snap.json');
    writeFileSync(snapPath, result.stdout);
    const conflict = spawnSync(process.execPath, [cli, '--from', snapPath, '--skip-typecheck'], {
      encoding: 'utf8',
    });
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain('--from cannot be combined with scan options');
  });

  it('supports skipTypecheck in code-inventory.json and MCP server', () => {
    const root = makeTempProject({
      'code-inventory.json': JSON.stringify({ skipTypecheck: true }),
      'app.ts': 'export function run() { const n: number = "bad"; return n; }\nrun();\n',
    });
    const loaded = loadConfig(root);
    expect(loaded?.config.skipTypecheck).toBe(true);
    expect(validateConfig({ skipTypecheck: true }), JSON.stringify(validateConfig.errors)).toBe(true);

    const cliRes = spawnSync(process.execPath, [cli, root, '--format', 'json'], { encoding: 'utf8' });
    expect(cliRes.status).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.completeness).toBe('partial');
    expect(parsed.diagnostics.map((d: { code: string }) => d.code)).toEqual(['typecheck-skipped']);

    const snapPath = join(root, 'snap.json');
    writeFileSync(snapPath, cliRes.stdout);
    const fromConfigConflict = spawnSync(
      process.execPath,
      [cli, '--from', snapPath, '--config', join(root, 'code-inventory.json')],
      { encoding: 'utf8' },
    );
    expect(fromConfigConflict.status).toBe(1);
    expect(fromConfigConflict.stderr).toContain('skipTypecheck');

    const server = createMcpServer({ directory: root });
    const raw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'scan_summary', arguments: {} },
      }),
    );
    const summaryPayload = JSON.parse(JSON.parse(raw!).result.content[0].text);
    expect(summaryPayload.completeness).toBe('partial');
    expect(summaryPayload.diagnosticsByCode).toEqual({ 'typecheck-skipped': 1 });
  });
});
