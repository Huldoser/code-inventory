import { Ajv } from 'ajv';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { diffInventories, diffMarkdown, diffText, scan, type Inventory, type InventoryDiff } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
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

describe('diffInventories (library)', () => {
  it('returns empty diff arrays and "No differences." for identical snapshots', () => {
    const inventory = scan(basicFixture);
    const diff = diffInventories(inventory, inventory);

    expect(validate(diff), JSON.stringify(validate.errors)).toBe(true);
    expect(diff.schemaVersion).toBe(1);
    expect(diff.kind).toBe('inventory-diff');
    expect(diff.before).toEqual({
      snapshotId: inventory.snapshotId,
      completeness: inventory.completeness,
      diagnostics: inventory.diagnostics.length,
    });
    expect(diff.after).toEqual(diff.before);
    expect(diff.files).toEqual({ added: [], removed: [], modified: [] });
    expect(diff.symbols).toEqual({ added: [], removed: [] });
    expect(diff.exports).toEqual({ added: [], removed: [] });
    expect(diff.findings).toEqual({ added: [], removed: [] });
    expect(diff.diagnostics).toEqual([]);

    const text = diffText(diff);
    expect(text).toContain('Inventory diff');
    expect(text).toContain(`Before: ${inventory.snapshotId}`);
    expect(text).toContain(`After: ${inventory.snapshotId}`);
    expect(text).toContain('No differences.');

    const md = diffMarkdown(diff);
    expect(md).toContain('# Inventory diff');
    expect(md).toContain('No file changes.');
    expect(md).toContain('No symbol changes.');
    expect(md).toContain('No export changes.');
    expect(md).toContain('No finding changes.');
    expect(md).toContain('No diagnostic changes.');
  });

  it('matches shifted declarations and anonymous callbacks stably across line insertions', () => {
    const dir = makeTempDir('inventory-diff-shift-');
    const sourceFile = join(dir, 'service.ts');
    const original = [
      'export class Client {',
      '  send(items: number[]) {',
      '    function innerHelper(x: number) {',
      '      return x + 1;',
      '    }',
      '    return items.map((n) => innerHelper(n)).filter((n) => n > 0);',
      '  }',
      '}',
      'export function run() {',
      '  return new Client().send([1, 2]);',
      '}',
    ].join('\n');
    writeFileSync(sourceFile, original);
    const before = scan(dir);

    // Insert comments and blank lines above declarations so every UTF-16 offset and line number shifts.
    const shifted = ['// Header comment line 1', '// Header comment line 2', '', '', '', original].join('\n');
    writeFileSync(sourceFile, shifted);
    const after = scan(dir);

    expect(after.snapshotId).not.toBe(before.snapshotId);
    // Confirm offsets genuinely shifted for every symbol including anonymous callbacks.
    expect(after.symbols.map((s) => s.id)).not.toEqual(before.symbols.map((s) => s.id));
    expect(before.symbols.some((s) => s.name.startsWith('<anonymous@'))).toBe(true);

    const diff = diffInventories(before, after);
    expect(validate(diff), JSON.stringify(validate.errors)).toBe(true);
    expect(diff.files).toEqual({ added: [], removed: [], modified: ['service.ts'] });
    expect(diff.symbols).toEqual({ added: [], removed: [] });
    expect(diff.exports).toEqual({ added: [], removed: [] });
    expect(diff.findings).toEqual({ added: [], removed: [] });
    expect(diff.diagnostics).toEqual([]);
  });

  it('pairs duplicate anonymous callbacks in true source order when one is added or removed', () => {
    const dir = makeTempDir('inventory-diff-anon-');
    const file = join(dir, 'callbacks.ts');
    // Place the first callback at offset < 100 and the second at offset > 100 so string-sorted IDs invert order.
    const padding = ' '.repeat(110);
    writeFileSync(
      file,
      `const first = [1].map((a) => a + 1);\n${padding}\nconst second = [2].map((b) => b + 2);\nvoid [first, second];\n`,
    );
    const before = scan(dir);

    writeFileSync(
      file,
      `const first = [1].map((a) => a + 1);\n${padding}\nconst second = [2].map((b) => b + 2);\nconst third = [3].map((c) => c + 3);\nvoid [first, second, third];\n`,
    );
    const after = scan(dir);

    const addedDiff = diffInventories(before, after);
    expect(addedDiff.symbols.added).toHaveLength(1);
    expect(addedDiff.symbols.added[0]!.location.line).toBe(4);
    expect(addedDiff.symbols.removed).toEqual([]);

    const removedDiff = diffInventories(after, before);
    expect(removedDiff.symbols.removed).toHaveLength(1);
    expect(removedDiff.symbols.removed[0]!.location.line).toBe(4);
    expect(removedDiff.symbols.added).toEqual([]);
  });

  it('reports added/removed files, nested symbols, exports, findings, and diagnostic deltas', () => {
    const dir = makeTempDir('inventory-diff-changes-');
    writeFileSync(join(dir, 'legacy.ts'), 'export function legacyUnused() {\n  return 1;\n}\n');
    writeFileSync(
      join(dir, 'app.ts'),
      [
        "import missingA from './missing-a';",
        "import missingB from './missing-b';",
        'void missingA;',
        'void missingB;',
        'export class Client {',
        '  send() {',
        '    return keptUsed();',
        '  }',
        '  deprecated() {',
        '    return 0;',
        '  }',
        '}',
        'function oldUnused() {',
        '  return 2;',
        '}',
        'function keptUsed() {',
        '  return 3;',
        '}',
        'export function becameUsed() {',
        '  return 4;',
        '}',
        'function becameUnused() {',
        '  return 5;',
        '}',
        'export function entry() {',
        '  return new Client().send() + becameUnused();',
        '}',
      ].join('\n'),
    );
    const before = scan(dir);

    unlinkSync(join(dir, 'legacy.ts'));
    writeFileSync(
      join(dir, 'extra.ts'),
      ['export function freshExport() {', '  return 10;', '}', 'function freshPrivate() {', '  return 20;', '}'].join(
        '\n',
      ),
    );
    writeFileSync(
      join(dir, 'app.ts'),
      [
        "import missingA from './missing-a';",
        'void missingA;',
        'export class Client {',
        '  send() {',
        '    return keptUsed();',
        '  }',
        '  close() {',
        '    return 0;',
        '  }',
        '}',
        'function keptUsed() {',
        '  return 3;',
        '}',
        'export function becameUsed() {',
        '  return 4;',
        '}',
        'function becameUnused() {',
        '  return 5;',
        '}',
        'export function entry() {',
        '  return new Client().send() + becameUsed();',
        '}',
        'let mutableFn = () => 1;',
        'mutableFn = () => 2;',
        'mutableFn();',
      ].join('\n'),
    );
    const after = scan(dir);

    const diff = diffInventories(before, after);
    expect(validate(diff), JSON.stringify(validate.errors)).toBe(true);

    expect(diff.files).toEqual({
      added: ['extra.ts'],
      removed: ['legacy.ts'],
      modified: ['app.ts'],
    });

    expect(diff.symbols.added.map((s) => `${s.location.file}:${s.kind}:${s.name}`)).toEqual([
      'app.ts:method:close',
      'app.ts:function:mutableFn',
      'app.ts:function:<anonymous@24:13>',
      'extra.ts:function:freshExport',
      'extra.ts:function:freshPrivate',
    ]);
    expect(diff.symbols.removed.map((s) => `${s.location.file}:${s.kind}:${s.name}`)).toEqual([
      'app.ts:method:deprecated',
      'app.ts:function:oldUnused',
      'legacy.ts:function:legacyUnused',
    ]);

    expect(diff.exports).toEqual({
      added: ['extra.ts#freshExport'],
      removed: ['legacy.ts#legacyUnused'],
    });

    expect(diff.findings.added.map((f) => `${f.kind}:${f.symbol.name}`)).toEqual([
      'no-references-found:close',
      'no-references-found:becameUnused',
      'exported-without-local-usage:freshExport',
      'no-references-found:freshPrivate',
    ]);
    expect(diff.findings.removed.map((f) => `${f.kind}:${f.symbol.name}`)).toEqual([
      'no-references-found:deprecated',
      'no-references-found:oldUnused',
      'exported-without-local-usage:becameUsed',
      'exported-without-local-usage:legacyUnused',
    ]);

    // unresolved-module went 2 -> 1 (-1), mutable-binding went 0 -> 1 (+1)
    const diagByCode = new Map(diff.diagnostics.map((d) => [d.code, d]));
    expect(diagByCode.get('mutable-binding')).toEqual({ code: 'mutable-binding', before: 0, after: 1, delta: 1 });
    expect(diagByCode.get('unresolved-module')).toEqual({
      code: 'unresolved-module',
      before: 2,
      after: 1,
      delta: -1,
    });
    // Ensure sorted by code and every delta is non-zero
    expect(diff.diagnostics.map((d) => d.code)).toEqual([...diff.diagnostics.map((d) => d.code)].sort());
    expect(diff.diagnostics.every((d) => d.delta !== 0)).toBe(true);

    const text = diffText(diff);
    expect(text).toContain('Files: +1 -1 ~1');
    expect(text).toContain('  + extra.ts');
    expect(text).toContain('  - legacy.ts');
    expect(text).toContain('  ~ app.ts');
    expect(text).toContain('  + method close (app.ts:7)');
    expect(text).toContain('  - method deprecated (app.ts:9)');
    expect(text).toContain('  + extra.ts#freshExport');
    expect(text).toContain('  - legacy.ts#legacyUnused');
    expect(text).toContain('  mutable-binding: 0 → 1 (+1)');
    expect(text).toContain('  unresolved-module: 2 → 1 (-1)');

    const md = diffMarkdown(diff);
    expect(md).toContain('# Inventory diff');
    expect(md).toContain('| Files | 1 | 1 | 1 |');
    expect(md).toContain('- Added: extra.ts');
    expect(md).toContain('- Removed: legacy.ts');
    expect(md).toContain('- Modified: app.ts');
    expect(md).toContain('- Added: method close (app.ts:7)');
    expect(md).toContain('- Resolved (exported-without-local-usage): becameUsed');
    expect(md).toContain('| mutable-binding | 0 | 1 | +1 |');
    expect(md).toContain('| unresolved-module | 2 | 1 | -1 |');
  });

  it('escapes Markdown-sensitive characters in diffMarkdown()', () => {
    const sym = {
      id: 'dir/a|b<c>&`d`.ts:0:function',
      name: 'fn<T>|`x`&y>',
      kind: 'function' as const,
      location: { file: 'dir/a|b<c>&`d`.ts', start: 0, end: 10, line: 1, column: 1 },
      containerId: null,
      scope: 'production' as const,
      exportedAs: [],
    };
    const crafted: InventoryDiff = {
      schemaVersion: 1,
      kind: 'inventory-diff',
      before: { snapshotId: 'snap<1>&|', completeness: 'complete', diagnostics: 0 },
      after: { snapshotId: 'snap`2`>', completeness: 'partial', diagnostics: 1 },
      files: { added: ['a|b<c>&`d`.ts'], removed: [], modified: [] },
      symbols: { added: [sym], removed: [] },
      exports: { added: ['a|b<c>&`d`.ts#fn<T>|`x`&y>'], removed: [] },
      findings: {
        added: [{ symbol: sym, kind: 'no-references-found', message: 'msg <x> & | `y`', uncertainty: true }],
        removed: [],
      },
      diagnostics: [{ code: 'code|<>&`', before: 0, after: 1, delta: 1 }],
    };

    const md = diffMarkdown(crafted);
    expect(md).toContain('snap&lt;1&gt;&amp;&#124;');
    expect(md).toContain('snap&#96;2&#96;&gt;');
    expect(md).toContain('a&#124;b&lt;c&gt;&amp;&#96;d&#96;.ts');
    expect(md).toContain('fn&lt;T&gt;&#124;&#96;x&#96;&amp;y&gt;');
    expect(md).toContain('msg &lt;x&gt; &amp; &#124; &#96;y&#96;');
    expect(md).toContain('| code&#124;&lt;&gt;&amp;&#96; | 0 | 1 | +1 |');
    expect(md).not.toContain('`d`');
    expect(md).not.toContain('<c>');
    expect(md).not.toContain('fn<T>');
  });
});

describe('CLI --diff', () => {
  let sharedDir: string;
  let basicJson: string;
  let edgeJson: string;
  let diffJsonPath: string;
  let basicInventory: Inventory;
  let edgeInventory: Inventory;

  beforeAll(() => {
    sharedDir = mkdtempSync(join(tmpdir(), 'inventory-diff-cli-'));
    basicInventory = scan(basicFixture);
    edgeInventory = scan(edgeFixture);
    basicJson = join(sharedDir, 'basic.json');
    edgeJson = join(sharedDir, 'edge.json');
    diffJsonPath = join(sharedDir, 'diff.json');
    writeFileSync(basicJson, JSON.stringify(basicInventory));
    writeFileSync(edgeJson, JSON.stringify(edgeInventory));
    writeFileSync(diffJsonPath, JSON.stringify(diffInventories(basicInventory, edgeInventory)));
  });

  afterAll(() => {
    rmSync(sharedDir, { recursive: true, force: true });
  });

  it('diffs two saved snapshots via --diff and --from in summary, markdown, and json formats', () => {
    const outFile = join(makeTempDir('inventory-diff-out-'), 'report.json');

    const jsonRes = run('--diff', basicJson, '--from', edgeJson, '--format', 'json', '--output', outFile);
    expect(jsonRes.status).toBe(0);
    expect(jsonRes.stderr).toBe('');
    expect(jsonRes.stdout).toBe('');
    const parsed = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(parsed).toEqual(diffInventories(basicInventory, edgeInventory));

    const summaryRes = run('--diff', basicJson, '--from', edgeJson);
    expect(summaryRes.status).toBe(0);
    expect(summaryRes.stdout).toBe(diffText(diffInventories(basicInventory, edgeInventory)));

    const mdRes = run('--diff', basicJson, '--from', edgeJson, '--format', 'markdown');
    expect(mdRes.status).toBe(0);
    expect(mdRes.stdout).toBe(diffMarkdown(diffInventories(basicInventory, edgeInventory)));
  });

  it('diffs a saved snapshot against a live directory scan without --from', () => {
    const workDir = makeTempDir('inventory-diff-live-');
    writeFileSync(join(workDir, 'index.ts'), 'export function greet() { return "hi"; }\n');
    const beforePath = join(workDir, 'before.json');
    writeFileSync(beforePath, JSON.stringify(scan(workDir)));

    writeFileSync(
      join(workDir, 'index.ts'),
      'export function greet() { return "hi"; }\nexport function wave() { return greet(); }\n',
    );
    const liveRes = run(workDir, '--diff', beforePath, '--format', 'json');
    expect(liveRes.status).toBe(0);
    expect(liveRes.stderr).toBe('');
    const parsed = JSON.parse(liveRes.stdout);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(parsed.files.modified).toEqual(['index.ts']);
    expect(parsed.symbols.added.map((s: { name: string }) => s.name)).toEqual(['wave']);
    expect(parsed.exports.added).toEqual(['index.ts#wave']);
  });

  it('sets --strict exit code 2 when the after snapshot is a broken scan', () => {
    const brokenJson = join(sharedDir, 'broken-scan.json');
    writeFileSync(brokenJson, JSON.stringify(scan(resolve(import.meta.dirname, 'fixtures/broken'))));
    const brokenAfter = run('--diff', basicJson, '--from', brokenJson, '--strict', '--format', 'json');
    expect(brokenAfter.status).toBe(2);
    expect(brokenAfter.stderr).toBe('');
    expect(JSON.parse(brokenAfter.stdout).after.completeness).toBe('partial');

    const brokenBefore = run('--diff', brokenJson, '--from', basicJson, '--strict', '--format', 'json');
    expect(brokenBefore.status).toBe(0);
    expect(brokenBefore.stderr).toBe('');

    // Unresolved dynamic calls make a scan partial, not broken.
    const partialAfter = run('--diff', basicJson, '--from', edgeJson, '--strict', '--format', 'json');
    expect(partialAfter.status).toBe(0);
    expect(JSON.parse(partialAfter.stdout).after.completeness).toBe('partial');
  });

  it('rejects inventory-diff reports and malformed or missing files in --from or --diff', () => {
    const brokenPath = join(sharedDir, 'broken.json');
    writeFileSync(brokenPath, '{not json');

    const fromDiff = run('--from', diffJsonPath);
    expect(fromDiff.status).toBe(1);
    expect(fromDiff.stderr).toContain('"inventory-diff" report');

    const diffOfDiff = run('--diff', diffJsonPath, '--from', basicJson);
    expect(diffOfDiff.status).toBe(1);
    expect(diffOfDiff.stderr).toContain('"inventory-diff" report');

    const badJson = run('--diff', brokenPath, '--from', basicJson);
    expect(badJson.status).toBe(1);
    expect(badJson.stderr).toContain('Invalid JSON');

    const missingFile = run('--diff', join(sharedDir, 'missing.json'), '--from', basicJson);
    expect(missingFile.status).toBe(1);
    expect(missingFile.stderr).toContain('Could not read');
  });

  it.each([
    { label: '--symbol', extra: ['--symbol', 'normalize'] },
    { label: '--path', extra: ['--path', 'normalize'] },
    { label: '--callers', extra: ['--callers', 'normalize'] },
    { label: '--callees', extra: ['--callees', 'main'] },
    { label: '--depth', extra: ['--depth', '1'] },
    { label: '--changed-since', extra: ['--changed-since', 'HEAD'] },
    { label: '--entry', extra: ['--entry', 'app.ts'] },
    { label: '--entry-glob', extra: ['--entry-glob', '*.ts'] },
    { label: '--entry-symbol', extra: ['--entry-symbol', 'main'] },
    { label: '--entry-exports', extra: ['--entry-exports'] },
    { label: '--package-entries', extra: ['--package-entries'] },
    { label: '--workspace-entries', extra: ['--workspace-entries'] },
    { label: '--next-routes', extra: ['--next-routes'] },
  ])('rejects combining --diff with $label', ({ extra }) => {
    const res = run('--diff', basicJson, '--from', edgeJson, ...extra);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--diff cannot be combined');
  });

  it.each([
    { label: '--project', extra: ['--project', 'tsconfig.json'] },
    { label: '--exclude', extra: ['--exclude', '**/spec.*'] },
    { label: '--test', extra: ['--test', '**/spec.*'] },
    { label: '--tooling', extra: ['--tooling', 'scripts/**'] },
    { label: '--production', extra: ['--production', 'src/**'] },
  ])('rejects combining --diff --from with scan option $label', ({ extra }) => {
    const res = run('--diff', basicJson, '--from', edgeJson, ...extra);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--from cannot be combined with scan options');
  });
});
