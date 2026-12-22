import { Ajv } from 'ajv';
import { describe, it, expect, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { entryPath, reachability, scan, usages } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const basic = resolve(import.meta.dirname, 'fixtures/basic');
const edge = resolve(import.meta.dirname, 'fixtures/edge');
const broken = resolve(import.meta.dirname, 'fixtures/broken');
const entryExports = resolve(import.meta.dirname, 'fixtures/entry-exports');
const saved021 = resolve(import.meta.dirname, 'fixtures/saved-reports/0.2.1');
const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

/** Exercise the compiled entry point rather than the command's internal implementation. */
function run(...args: string[]) {
  return spawnSync(process.execPath, ['--max-old-space-size=2048', cli, ...args], { encoding: 'utf8', timeout: 10000 });
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('CLI', () => {
  it('prints help without scanning a source directory', () => {
    const result = run('/EXAMPLE/nonexistent', '--help');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: code-inventory');
  });

  it('produces the same JSON snapshot as the library', () => {
    const result = run(basic, '--format', 'json');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(scan(basic));
    expect(result.stderr).toBe('');
  });

  it('produces the same selected usages and snapshot identity as the library', () => {
    const result = run(basic, '--symbol', 'normalize', '--format', 'json');
    const inventory = scan(basic);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      snapshotId: inventory.snapshotId,
      usage: usages(inventory, 'normalize'),
    });
  });

  it('returns partial results with a distinct strict-mode exit code when the scan is broken', () => {
    const result = run(broken, '--strict', '--format', 'json');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).completeness).toBe('partial');
    expect(run(broken).stdout).toContain('Analysis: partial; 3 diagnostics (1 fail --strict)');
  });

  it('passes --strict when only ordinary dynamic code is unresolved', () => {
    const result = run(edge, '--strict', '--format', 'json');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).completeness).toBe('partial');
  });

  it('fails --strict on cycles and undeclared dependencies without a baseline', () => {
    const dir = makeTempDir('inventory-strict-findings-');
    mkdirSync(join(dir, 'node_modules/left'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/left/package.json'), '{"name":"left","version":"1.0.0","main":"index.js"}');
    writeFileSync(join(dir, 'node_modules/left/index.js'), 'module.exports = { left() {} };\n');
    writeFileSync(join(dir, 'node_modules/left/index.d.ts'), 'export declare function left(): void;\n');
    writeFileSync(join(dir, 'package.json'), '{"name":"app","type":"module"}');
    writeFileSync(
      join(dir, 'tsconfig.json'),
      '{"compilerOptions":{"module":"NodeNext","allowImportingTsExtensions":true,"noEmit":true}}',
    );
    writeFileSync(join(dir, 'a.ts'), "import { b } from './b.ts';\nexport const a = (): void => b();\n");
    writeFileSync(
      join(dir, 'b.ts'),
      "import { left } from 'left';\nimport { a } from './a.ts';\nexport const b = (): void => { left(); a(); };\n",
    );

    expect(run(dir, '--strict').status).toBe(0);
    for (const mode of ['--cycles', '--deps']) {
      expect(run(dir, mode).status).toBe(0);
      expect(run(dir, mode, '--strict').status).toBe(2);
    }
  });

  it('rejects unknown options and invalid output formats', () => {
    expect(run(basic, '--format', 'wrong').status).toBe(1);
    expect(run(basic, '--unknown').status).toBe(1);
    expect(run(basic, '--symbol', 'normalize', '--format', 'markdown').status).toBe(1);
  });

  it('refuses to overwrite an existing source file', () => {
    const before = scan(basic).snapshotId;
    const result = run(basic, '--output', resolve(basic, 'app.ts'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('EEXIST');
    expect(scan(basic).snapshotId).toBe(before);
  });

  it('renders a standalone Markdown report', () => {
    const result = run(basic, '--format', 'markdown');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('## Symbols');
    expect(result.stdout).toContain('## Analysis boundaries');
  });

  it('traces exported entry callables with --package-entries --entry-exports and rejects invalid combinations', () => {
    const result = run(entryExports, '--package-entries', '--entry-exports', '--format', 'json');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(reachability(scan(entryExports), ['index.ts'], { entryExports: true }));

    const alone = run(entryExports, '--entry-exports');
    expect(alone.status).toBe(1);
    expect(alone.stderr).toContain('Select at least one entry file');

    const withSymbolOnly = run(entryExports, '--entry-exports', '--entry-symbol', 'publicApi');
    expect(withSymbolOnly.status).toBe(1);
    expect(withSymbolOnly.stderr).toContain('Select at least one entry file');

    const withSymbolQuery = run(entryExports, '--package-entries', '--entry-exports', '--symbol', 'publicApi');
    expect(withSymbolQuery.status).toBe(1);
    expect(withSymbolQuery.stderr).toContain('Select either entry points or --symbol.');

    const withChangedSince = run(entryExports, '--package-entries', '--entry-exports', '--changed-since', 'HEAD');
    expect(withChangedSince.status).toBe(1);
    expect(withChangedSince.stderr).toContain('--changed-since');
  });

  it('queries a saved inventory snapshot via --from without rescanning the workspace', () => {
    const dir = makeTempDir('inventory-from-');
    const saved = join(dir, 'inventory.json');
    const writeResult = run(basic, '--format', 'json', '--output', saved);
    expect(writeResult.status).toBe(0);
    expect(writeResult.stderr).toBe('');

    const liveSymbol = run(basic, '--symbol', 'normalize', '--format', 'json');
    const fromSymbol = spawnSync(
      process.execPath,
      ['--max-old-space-size=2048', cli, '--from', saved, '--symbol', 'normalize', '--format', 'json'],
      { encoding: 'utf8', timeout: 10000, cwd: dir },
    );
    expect(fromSymbol.status).toBe(0);
    expect(fromSymbol.stderr).toBe('');
    expect(JSON.parse(fromSymbol.stdout)).toEqual(JSON.parse(liveSymbol.stdout));

    const liveEntry = run(basic, '--entry', 'app.ts', '--format', 'json');
    const fromEntry = spawnSync(
      process.execPath,
      ['--max-old-space-size=2048', cli, '--from', saved, '--entry', 'app.ts', '--format', 'json'],
      { encoding: 'utf8', timeout: 10000, cwd: dir },
    );
    expect(fromEntry.status).toBe(0);
    expect(fromEntry.stderr).toBe('');
    expect(JSON.parse(fromEntry.stdout)).toEqual(JSON.parse(liveEntry.stdout));

    const historical = run('--from', join(saved021, 'inventory.json'), '--symbol', 'encode', '--format', 'json');
    expect(historical.status).toBe(0);
    expect(historical.stderr).toBe('');
    expect(JSON.parse(historical.stdout)).toEqual(JSON.parse(readFileSync(join(saved021, 'usage.json'), 'utf8')));
  });

  it('preserves --strict exit code 2 when loading a snapshot of a broken scan with --from', () => {
    const dir = makeTempDir('inventory-from-strict-');
    const saved = join(dir, 'partial.json');
    const writeResult = run(broken, '--format', 'json', '--output', saved);
    expect(writeResult.status).toBe(0);

    const strictResult = run('--from', saved, '--strict', '--format', 'json');
    expect(strictResult.status).toBe(2);
    expect(strictResult.stderr).toBe('');
    expect(JSON.parse(strictResult.stdout).completeness).toBe('partial');
  });

  it('computes and formats one shortest entry path with --path in summary and json formats', () => {
    const dir = makeTempDir('inventory-path-');
    const saved = join(dir, 'inventory.json');
    expect(run(basic, '--format', 'json', '--output', saved).status).toBe(0);

    const inventory = scan(basic);
    const paths = reachability(inventory, ['app.ts']);
    const target = usages(inventory, 'normalize').symbol;
    const expectedPath = entryPath(paths, target.id);
    expect(expectedPath).not.toBeNull();

    const jsonResult = run('--from', saved, '--entry', 'app.ts', '--path', 'normalize', '--format', 'json');
    expect(jsonResult.status).toBe(0);
    expect(jsonResult.stderr).toBe('');
    const parsed = JSON.parse(jsonResult.stdout);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(parsed).toEqual({
      schemaVersion: 1,
      kind: 'entry-path',
      snapshotId: paths.snapshotId,
      completeness: paths.completeness,
      diagnostics: paths.diagnostics,
      entries: ['app.ts'],
      target,
      path: expectedPath,
    });
    expect(parsed.path.map((node: { id: string }) => node.id)).toEqual([
      'module:app.ts',
      usages(inventory, 'main').symbol.id,
      target.id,
    ]);

    const summaryResult = run('--from', saved, '--entry', 'app.ts', '--path', 'normalize', '--format', 'summary');
    expect(summaryResult.status).toBe(0);
    expect(summaryResult.stderr).toBe('');
    expect(summaryResult.stdout).toContain(`normalize (${target.id})`);
    expect(summaryResult.stdout).toContain('Entry module:app.ts');
    expect(summaryResult.stdout).toContain(`→ ${usages(inventory, 'main').symbol.id} (call at app.ts:21:1)`);
    expect(summaryResult.stdout).toContain(`→ ${target.id} (call at app.ts:6:3)`);
    expect(summaryResult.stdout).toContain('Analysis: complete; 0 diagnostics');

    const unreachedJson = run('--from', saved, '--entry', 'app.ts', '--path', 'unused', '--format', 'json');
    expect(unreachedJson.status).toBe(0);
    const unreachedParsed = JSON.parse(unreachedJson.stdout);
    expect(validate(unreachedParsed), JSON.stringify(validate.errors)).toBe(true);
    expect(unreachedParsed.path).toBeNull();
    expect(unreachedParsed.target.name).toBe('unused');

    const unreachedSummary = run('--from', saved, '--entry', 'app.ts', '--path', 'unused', '--format', 'summary');
    expect(unreachedSummary.status).toBe(0);
    expect(unreachedSummary.stdout).toContain('unused (');
    expect(unreachedSummary.stdout).toContain('No known path from the selected entries.');
    expect(unreachedSummary.stdout).toContain('Analysis: complete; 0 diagnostics');

    const rootSymbolJson = run(
      '--from',
      saved,
      '--entry-symbol',
      'normalize',
      '--path',
      'normalize',
      '--format',
      'json',
    );
    expect(rootSymbolJson.status).toBe(0);
    const rootSymbolParsed = JSON.parse(rootSymbolJson.stdout);
    expect(validate(rootSymbolParsed), JSON.stringify(validate.errors)).toBe(true);
    expect(rootSymbolParsed.entrySymbols).toEqual([target.id]);
    expect(rootSymbolParsed.path).toEqual([{ id: target.id, via: null }]);
  });

  it('rejects invalid --from inputs', () => {
    const dir = makeTempDir('inventory-from-errors-');
    const basicInventory = scan(basic);
    const invalidJson = join(dir, 'broken.json');
    const symbolReport = join(dir, 'symbol.json');
    const entryReport = join(dir, 'entry.json');
    const pathReport = join(dir, 'path.json');
    const badVersion = join(dir, 'v2.json');

    writeFileSync(
      symbolReport,
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: basicInventory.snapshotId,
        completeness: basicInventory.completeness,
        diagnostics: basicInventory.diagnostics,
        usage: usages(basicInventory, 'normalize'),
      }),
    );
    writeFileSync(entryReport, JSON.stringify(reachability(basicInventory, ['app.ts'])));
    writeFileSync(
      pathReport,
      JSON.stringify({
        schemaVersion: 1,
        kind: 'entry-path',
        snapshotId: basicInventory.snapshotId,
        completeness: basicInventory.completeness,
        diagnostics: basicInventory.diagnostics,
        entries: ['app.ts'],
        target: usages(basicInventory, 'normalize').symbol,
        path: null,
      }),
    );
    writeFileSync(invalidJson, '{not json');
    writeFileSync(badVersion, JSON.stringify({ ...basicInventory, schemaVersion: 2 }));

    const badJsonRes = run('--from', invalidJson);
    expect(badJsonRes.status).toBe(1);
    expect(badJsonRes.stderr).toContain('Invalid JSON');

    const missingFileRes = run('--from', join(dir, 'missing.json'));
    expect(missingFileRes.status).toBe(1);
    expect(missingFileRes.stderr).toContain('Could not read');

    const symRepRes = run('--from', symbolReport);
    expect(symRepRes.status).toBe(1);
    expect(symRepRes.stderr).toContain('symbol usage report');

    const entryRepRes = run('--from', entryReport);
    expect(entryRepRes.status).toBe(1);
    expect(entryRepRes.stderr).toContain('entry reachability report');

    const pathRepRes = run('--from', pathReport);
    expect(pathRepRes.status).toBe(1);
    expect(pathRepRes.stderr).toContain('entry-path');

    const badVerRes = run('--from', badVersion);
    expect(badVerRes.status).toBe(1);
    expect(badVerRes.stderr).toContain('Unsupported schemaVersion');
  });

  it('rejects --from combined with scan-time options', () => {
    const dir = makeTempDir('inventory-from-scan-options-');
    const valid = join(dir, 'inventory.json');
    writeFileSync(valid, JSON.stringify(scan(basic)));

    for (const scanFlag of [
      ['--project', 'tsconfig.json'],
      ['--exclude', '**/spec.*'],
      ['--test', '**/spec.*'],
      ['--tooling', 'scripts/**'],
      ['--production', 'src/**'],
    ]) {
      const res = run('--from', valid, ...scanFlag);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('--from cannot be combined with scan options');
    }
  });

  it('rejects invalid --path option combinations and handles unknown or ambiguous targets', () => {
    const dir = makeTempDir('inventory-path-errors-');
    const savedBasic = join(dir, 'basic.json');
    const savedEdge = join(dir, 'edge.json');
    const edgeInventory = scan(edge);
    writeFileSync(savedBasic, JSON.stringify(scan(basic)));
    writeFileSync(savedEdge, JSON.stringify(edgeInventory));

    const pathNoEntry = run('--from', savedBasic, '--path', 'normalize');
    expect(pathNoEntry.status).toBe(1);
    expect(pathNoEntry.stderr).toContain('Select at least one entry point');

    const pathWithSymbol = run(
      '--from',
      savedBasic,
      '--entry',
      'app.ts',
      '--path',
      'normalize',
      '--symbol',
      'normalize',
    );
    expect(pathWithSymbol.status).toBe(1);
    expect(pathWithSymbol.stderr).toContain('Select either --path or --symbol.');

    const pathWithChangedSince = run(
      '--from',
      savedBasic,
      '--entry',
      'app.ts',
      '--path',
      'normalize',
      '--changed-since',
      'HEAD',
    );
    expect(pathWithChangedSince.status).toBe(1);
    expect(pathWithChangedSince.stderr).toContain('--changed-since');

    const pathMarkdown = run('--from', savedBasic, '--entry', 'app.ts', '--path', 'normalize', '--format', 'markdown');
    expect(pathMarkdown.status).toBe(1);
    expect(pathMarkdown.stderr).toContain('--path supports summary and json formats.');

    const pathUnknown = run('--from', savedBasic, '--entry', 'app.ts', '--path', 'doesNotExist');
    expect(pathUnknown.status).toBe(1);
    expect(pathUnknown.stderr).toContain('Symbol not found: doesNotExist');

    const pathAmbiguous = run('--from', savedEdge, '--entry', 'code.tsx', '--path', 'same');
    expect(pathAmbiguous.status).toBe(1);
    expect(pathAmbiguous.stderr).toContain('Ambiguous symbol same');

    const exactSame = edgeInventory.symbols.find((s) => s.name === 'same')!;
    const pathExact = run('--from', savedEdge, '--entry', 'code.tsx', '--path', exactSame.id, '--format', 'json');
    expect(pathExact.status).toBe(0);
    const parsedExact = JSON.parse(pathExact.stdout);
    expect(validate(parsedExact), JSON.stringify(validate.errors)).toBe(true);
    expect(parsedExact.target.id).toBe(exactSame.id);
  });

  it('suppresses TypeScript debug and trace compiler options so CLI JSON output stays clean', () => {
    const dir = makeTempDir('trace-resolution-');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          traceResolution: true,
          listFiles: true,
          listEmittedFiles: true,
          diagnostics: true,
          extendedDiagnostics: true,
          explainFiles: true,
        },
        include: ['src'],
      }),
    );
    writeFileSync(join(dir, 'src/dep.ts'), 'export function helper() { return 1; }\n');
    writeFileSync(
      join(dir, 'src/index.ts'),
      "import { helper } from './dep.js';\nexport function main() { return helper(); }\n",
    );

    const result = run(dir, '--format', 'json');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain('Resolving module');
    const parsed = JSON.parse(result.stdout);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(parsed).toEqual(scan(dir));
  });
});
