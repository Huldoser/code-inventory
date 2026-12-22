import { Ajv } from 'ajv';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { entryPath, packageEntries, reachability, scan, usages, type Reachability } from '../src/index.ts';
import { reachabilityText } from '../src/report.ts';

const root = resolve(import.meta.dirname, 'fixtures/reachability');
const inventory = scan(root);
const report = reachability(inventory, ['main.ts']);

it('traces an explicitly invoked route handler independently of loading the route file', () => {
  const directory = resolve(import.meta.dirname, 'fixtures/route');
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../dist/cli.js'), directory, ...args, '--format', 'json'],
      {
        encoding: 'utf8',
      },
    );
  const file = run('--entry-glob', 'app/**/route.ts');
  expect(JSON.parse(file.stdout).declarations.every((s: { status: string }) => s.status === 'no-known-path')).toBe(
    true,
  );
  const selected = run('--entry-symbol', 'GET');
  expect(selected.stderr).toBe('');
  expect(selected.status).toBe(0);
  const paths = JSON.parse(selected.stdout);
  const inventory = scan(directory);
  const get = usages(inventory, 'GET').symbol.id;
  const helper = usages(inventory, 'statusText').symbol.id;
  expect(paths.entrySymbols).toEqual([get]);
  expect(paths.entries).toEqual([]);
  expect(entryPath(paths, helper)).toEqual([
    { id: get, via: null },
    {
      id: helper,
      via: { from: get, kind: 'call', location: expect.objectContaining({ file: 'app/status/route.ts', line: 2 }) },
    },
  ]);
  expect(entryPath(paths, usages(inventory, 'POST').symbol.id)).toBeNull();
  expect(reachability(inventory, [], { entrySymbols: [get, 'GET'] })).toEqual(paths);
  expect(reachability(inventory, ['app/status/route.ts'], { entrySymbols: [get] }).entries).toEqual([
    'app/status/route.ts',
  ]);
});

it('traces calls, constructors and module initialization without rooting declarations solely by import', () => {
  expect(inventory.diagnostics).toEqual([]);
  expect(
    report.declarations
      .filter((s) => s.status === 'reachable')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['Worker', 'constructor', 'initialize', 'leaf', 'start']);
  for (const name of ['left', 'right']) {
    expect(usages(inventory, name).counts.directCallSites).toBe(1);
    expect(report.declarations.find((s) => s.name === name)?.status).toBe('no-known-path');
  }
  const start = usages(inventory, 'start').symbol.id;
  const leaf = usages(inventory, 'leaf').symbol.id;
  expect(report.reached.find((n) => n.id === leaf)?.via).toMatchObject({
    from: start,
    kind: 'call',
    location: { file: 'service.ts', line: 1 },
  });
  expect(report.reached.find((n) => n.id === start)?.via).toMatchObject({
    from: 'module:main.ts',
    location: { line: 4 },
  });
});

it('loads deferred modules only from reached callers and combines multiple roots deterministically', () => {
  expect(report.reached.map((n) => n.id)).not.toContain('module:late.ts');
  const both = reachability(inventory, ['alternate.ts', 'main.ts']);
  expect(both.declarations.find((s) => s.name === 'lateInit')?.status).toBe('reachable');
  expect(both.declarations.find((s) => s.name === 'typeModuleInit')?.status).toBe('no-known-path');
  expect(reachability(inventory, ['main.ts', './alternate.ts', 'main.ts'])).toEqual(both);
  const legacy = {
    ...inventory,
    modules: inventory.modules.map((module) => {
      const copy = { ...module };
      delete copy.callerId;
      return copy;
    }),
  };
  expect(reachability(legacy, ['main.ts'])).toEqual(report);
});

it('rejects missing entries and returns the library report from the compiled CLI', () => {
  expect(() => reachability(inventory, [])).toThrow('at least one');
  expect(() => reachability(inventory, ['missing.ts'])).toThrow('not analyzed');
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, root, ...args], { encoding: 'utf8', timeout: 10000 });
  expect(JSON.parse(run('--entry', 'main.ts', '--format', 'json').stdout)).toEqual(report);
  expect(run('--entry', 'main.ts', '--format', 'markdown').stdout).toContain('## Paths');
  expect(run('--entry', 'missing.ts').status).toBe(1);
});

it('uses package exports and bins as roots and reconstructs a shortest declaration path', () => {
  const roots = packageEntries(root, inventory);
  expect(roots).toEqual(['alternate.ts', 'main.ts']);
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const result = spawnSync(process.execPath, [cli, root, '--package-entries', '--format', 'json'], {
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(reachability(inventory, roots));
  const leaf = usages(inventory, 'leaf').symbol.id;
  expect(entryPath(report, leaf)?.map((n) => n.id)).toEqual([
    'module:main.ts',
    usages(inventory, 'start').symbol.id,
    leaf,
  ]);
  expect(entryPath(report, usages(inventory, 'left').symbol.id)).toBeNull();
});

it('expands package patterns against source and compiler outputs, honoring private and remapped subpaths', () => {
  const dir = resolve(import.meta.dirname, 'fixtures/export-patterns');
  const result = spawnSync(
    process.execPath,
    [
      resolve(import.meta.dirname, '../dist/cli.js'),
      dir,
      '--project',
      'tsconfig.json',
      '--project',
      'jsconfig.json',
      '--package-entries',
      '--format',
      'json',
    ],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).entries).toEqual([
    'src/group/public.ts',
    'src/nested/open.ts',
    'src/visible.ts',
    'variants/red/red.cjs',
  ]);
});

it('combines entry globs with explicit and package roots and rejects a glob matching only excluded files', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve(import.meta.dirname, '../dist/cli.js'), root, ...args], { encoding: 'utf8' });
  const selected = run(
    '--entry-glob',
    './{init,main}.ts',
    '--entry',
    'init.ts',
    '--entry-glob',
    'alt*.ts',
    '--package-entries',
    '--format',
    'json',
  );
  expect(selected.status).toBe(0);
  expect(JSON.parse(selected.stdout)).toEqual(reachability(inventory, ['alternate.ts', 'main.ts', 'init.ts']));
  const excluded = run('--entry', 'main.ts', '--entry-glob', 'late*.ts', '--exclude', 'late.ts');
  expect(excluded.status).toBe(1);
  expect(excluded.stderr).toContain('No analyzed entry files match: late*.ts');
  expect(run('--entry-glob', '*.ts', '--symbol', 'leaf').status).toBe(1);
});

it('traces JSX components across self-closing, open/close, member and class tags and keeps unused components unreached', () => {
  const jsxRoot = resolve(import.meta.dirname, 'fixtures/jsx-reachability');
  const jsxInventory = scan(jsxRoot);
  expect(jsxInventory.diagnostics).toEqual([]);
  const jsxReport = reachability(jsxInventory, ['main.tsx']);
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );
  expect(validate(jsxReport), JSON.stringify(validate.errors)).toBe(true);

  expect(
    jsxReport.declarations
      .filter((s) => s.status === 'reachable')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['App', 'Badge', 'Card', 'Modal', 'Tag', 'formatLabel']);
  expect(jsxReport.declarations.find((s) => s.name === 'UnusedComponent')?.status).toBe('no-known-path');
  expect(jsxReport.declarations.find((s) => s.name === 'unusedHelper')?.status).toBe('no-known-path');

  const app = usages(jsxInventory, 'App').symbol.id;
  const card = usages(jsxInventory, 'Card').symbol.id;
  const badge = usages(jsxInventory, 'Badge').symbol.id;
  const tag = usages(jsxInventory, 'Tag').symbol.id;
  const modal = usages(jsxInventory, 'Modal').symbol.id;
  const formatLabel = usages(jsxInventory, 'formatLabel').symbol.id;
  const unusedComponent = usages(jsxInventory, 'UnusedComponent').symbol.id;

  expect(entryPath(jsxReport, formatLabel)).toEqual([
    { id: 'module:main.tsx', via: null },
    {
      id: app,
      via: { from: 'module:main.tsx', kind: 'jsx', location: expect.objectContaining({ file: 'main.tsx', line: 3 }) },
    },
    {
      id: card,
      via: { from: app, kind: 'jsx', location: expect.objectContaining({ file: 'app.tsx', line: 6 }) },
    },
    {
      id: formatLabel,
      via: { from: card, kind: 'call', location: expect.objectContaining({ file: 'components.tsx', line: 14 }) },
    },
  ]);
  expect(entryPath(jsxReport, badge)?.at(-1)).toEqual({
    id: badge,
    via: { from: card, kind: 'jsx', location: expect.objectContaining({ file: 'components.tsx', line: 15 }) },
  });
  expect(entryPath(jsxReport, tag)?.at(-1)).toEqual({
    id: tag,
    via: { from: app, kind: 'jsx', location: expect.objectContaining({ file: 'app.tsx', line: 7 }) },
  });
  expect(entryPath(jsxReport, modal)?.at(-1)).toEqual({
    id: modal,
    via: { from: app, kind: 'jsx', location: expect.objectContaining({ file: 'app.tsx', line: 8 }) },
  });
  expect(entryPath(jsxReport, unusedComponent)).toBeNull();

  const fromSymbol = reachability(jsxInventory, [], { entrySymbols: ['App'] });
  expect(validate(fromSymbol), JSON.stringify(validate.errors)).toBe(true);
  expect(entryPath(fromSymbol, formatLabel)?.map((n) => n.id)).toEqual([app, card, formatLabel]);
});

it('traces callable exports and re-exports from selected entry files when entryExports is enabled', () => {
  const pkgRoot = resolve(import.meta.dirname, 'fixtures/entry-exports');
  const pkgInventory = scan(pkgRoot);
  expect(pkgInventory.diagnostics).toEqual([]);

  const withoutExports = reachability(pkgInventory, ['index.ts']);
  expect(withoutExports.declarations.every((s) => s.status === 'no-known-path')).toBe(true);

  const withExports = reachability(pkgInventory, ['index.ts'], { entryExports: true });
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );
  expect(validate(withExports), JSON.stringify(validate.errors)).toBe(true);

  expect(
    withExports.declarations
      .filter((s) => s.status === 'reachable')
      .map((s) => s.name)
      .sort(),
  ).toEqual([
    'Client',
    'constructor',
    'directEntry',
    'directHelper',
    'formatValue',
    'initClient',
    'publicApi',
    'run',
    'runHelper',
  ]);
  expect(
    withExports.declarations
      .filter((s) => s.status === 'no-known-path')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['extraHelper', 'internalExportOnly', 'unusedApiHelper', 'unusedInEntry', 'unusedInternal']);

  const publicApi = usages(pkgInventory, 'publicApi').symbol.id;
  const formatValue = usages(pkgInventory, 'formatValue').symbol.id;
  const client = usages(pkgInventory, 'Client').symbol.id;
  const ctor = usages(pkgInventory, 'constructor').symbol.id;
  const runMethod = usages(pkgInventory, 'run').symbol.id;
  const initClient = usages(pkgInventory, 'initClient').symbol.id;
  const runHelper = usages(pkgInventory, 'runHelper').symbol.id;
  const directEntry = usages(pkgInventory, 'directEntry').symbol.id;
  const internalExportOnly = usages(pkgInventory, 'internalExportOnly').symbol.id;

  expect(withExports.entrySymbols).toEqual([client, ctor, directEntry, publicApi, runMethod].sort());
  expect(entryPath(withExports, formatValue)?.map((n) => n.id)).toEqual([publicApi, formatValue]);
  expect(entryPath(withExports, initClient)?.map((n) => n.id)).toEqual([ctor, initClient]);
  expect(entryPath(withExports, runHelper)?.map((n) => n.id)).toEqual([runMethod, runHelper]);

  const combined = reachability(pkgInventory, ['index.ts'], {
    entryExports: true,
    entrySymbols: ['publicApi', 'internalExportOnly'],
  });
  expect(validate(combined), JSON.stringify(validate.errors)).toBe(true);
  expect(combined.entrySymbols).toEqual([client, ctor, directEntry, internalExportOnly, publicApi, runMethod].sort());
  expect(combined.declarations.find((s) => s.name === 'extraHelper')?.status).toBe('reachable');

  expect(() => reachability(pkgInventory, [], { entryExports: true })).toThrow('Select at least one entry file');
  expect(() => reachability(pkgInventory, [], { entryExports: true, entrySymbols: ['publicApi'] })).toThrow(
    'Select at least one entry file',
  );
});

it('reports declarations read from reached code and optionally traverses read edges with includeReads', () => {
  const readsRoot = resolve(import.meta.dirname, 'fixtures/reachability-reads');
  const readsInventory = scan(readsRoot);
  expect(readsInventory.diagnostics).toEqual([]);
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );

  const runId = usages(readsInventory, 'run').symbol.id;
  const handleItemId = usages(readsInventory, 'handleItem').symbol.id;
  const helperId = usages(readsInventory, 'helper').symbol.id;
  const onReadyId = usages(readsInventory, 'onReady').symbol.id;

  const defaultReport = reachability(readsInventory, ['main.ts']);
  expect(validate(defaultReport), JSON.stringify(validate.errors)).toBe(true);
  expect(defaultReport.declarations.filter((s) => s.status === 'reachable').map((s) => s.name)).toEqual(['run']);
  expect(
    defaultReport.declarations
      .filter((s) => s.status === 'no-known-path')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['deadFn', 'handleItem', 'helper', 'onReady', 'onlyReadFromDead', 'unreachedReader']);
  expect(defaultReport.indirectlyReferenced).toEqual([
    {
      id: onReadyId,
      name: 'onReady',
      location: expect.objectContaining({ file: 'handlers.ts', line: 9 }),
      references: [{ from: 'module:main.ts', location: expect.objectContaining({ file: 'main.ts', line: 3 }) }],
    },
    {
      id: handleItemId,
      name: 'handleItem',
      location: expect.objectContaining({ file: 'handlers.ts', line: 5 }),
      references: [{ from: runId, location: expect.objectContaining({ file: 'main.ts', line: 6 }) }],
    },
  ]);

  const withReads = reachability(readsInventory, ['main.ts'], { includeReads: true });
  expect(validate(withReads), JSON.stringify(validate.errors)).toBe(true);
  expect('indirectlyReferenced' in withReads).toBe(false);
  expect(
    withReads.declarations
      .filter((s) => s.status === 'reachable')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['handleItem', 'helper', 'onReady', 'run']);
  expect(
    withReads.declarations
      .filter((s) => s.status === 'no-known-path')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['deadFn', 'onlyReadFromDead', 'unreachedReader']);
  expect(entryPath(withReads, helperId)).toEqual([
    { id: 'module:main.ts', via: null },
    {
      id: runId,
      via: { from: 'module:main.ts', kind: 'call', location: expect.objectContaining({ file: 'main.ts', line: 9 }) },
    },
    {
      id: handleItemId,
      via: { from: runId, kind: 'read', location: expect.objectContaining({ file: 'main.ts', line: 6 }) },
    },
    {
      id: helperId,
      via: { from: handleItemId, kind: 'call', location: expect.objectContaining({ file: 'handlers.ts', line: 6 }) },
    },
  ]);
  expect(entryPath(withReads, onReadyId)).toEqual([
    { id: 'module:main.ts', via: null },
    {
      id: onReadyId,
      via: { from: 'module:main.ts', kind: 'read', location: expect.objectContaining({ file: 'main.ts', line: 3 }) },
    },
  ]);

  const basicInventory = scan(resolve(import.meta.dirname, 'fixtures/basic'));
  const basicDefault = reachability(basicInventory, ['app.ts']);
  expect('indirectlyReferenced' in basicDefault).toBe(false);
  const basicWithReads = reachability(basicInventory, ['app.ts'], { includeReads: true });
  expect(basicWithReads.reached.find((n) => n.id === usages(basicInventory, 'normalize').symbol.id)?.via?.kind).toBe(
    'call',
  );
});

it('formats indirectly referenced declarations in summary and escaped Markdown reports', () => {
  const readsRoot = resolve(import.meta.dirname, 'fixtures/reachability-reads');
  const readsInventory = scan(readsRoot);
  const runId = usages(readsInventory, 'run').symbol.id;
  const defaultReport = reachability(readsInventory, ['main.ts']);
  const withReads = reachability(readsInventory, ['main.ts'], { includeReads: true });

  const summaryDefault = reachabilityText(defaultReport, false);
  expect(summaryDefault).toContain(
    '1 reachable declarations, 6 with no known path (2 referenced via read from reached code)',
  );
  expect(summaryDefault).toContain('Referenced via read from reached code:');
  expect(summaryDefault).toContain(`- handleItem at handlers.ts:5 (read from ${runId} at main.ts:6)`);
  expect(summaryDefault).toContain('- onReady at handlers.ts:9 (read from module:main.ts at main.ts:3)');
  expect(summaryDefault).toContain('No known path:');
  const [, remainingSummary] = summaryDefault.split('No known path:');
  expect(remainingSummary).toContain('- deadFn at handlers.ts:13');
  expect(remainingSummary).not.toContain('handleItem');
  expect(remainingSummary).not.toContain('onReady');

  const mdDefault = reachabilityText(defaultReport, true);
  expect(mdDefault).toContain('## Referenced via read from reached code');
  expect(mdDefault).toContain(`- handleItem at handlers.ts:5 (read from ${runId} at main.ts:6)`);
  const [, remainingMd] = mdDefault.split('## Declarations with no known path');
  expect(remainingMd).toContain('- deadFn at handlers.ts:13');
  expect(remainingMd).not.toContain('handleItem');

  const summaryWithReads = reachabilityText(withReads, false);
  expect(summaryWithReads).toContain('4 reachable declarations, 3 with no known path\n');
  expect(summaryWithReads).not.toContain('Referenced via read from reached code');
  const mdWithReads = reachabilityText(withReads, true);
  expect(mdWithReads).toContain('(read at main.ts:6)');
  expect(mdWithReads).not.toContain('## Referenced via read from reached code');

  const synthetic: Reachability = {
    snapshotId: 'test',
    entries: ['entry.ts'],
    completeness: 'complete',
    diagnostics: [],
    reached: [{ id: 'module:entry.ts', via: null }],
    declarations: [
      {
        id: 'a|b.ts:0:function',
        name: 'cb<x>`&|',
        location: { file: 'a|b.ts', start: 0, end: 10, line: 1, column: 1 },
        status: 'no-known-path',
      },
    ],
    indirectlyReferenced: [
      {
        id: 'a|b.ts:0:function',
        name: 'cb<x>`&|',
        location: { file: 'a|b.ts', start: 0, end: 10, line: 1, column: 1 },
        references: [
          {
            from: 'module:src/<e>|`&.ts',
            location: { file: 'src/<e>|`&.ts', start: 0, end: 5, line: 2, column: 1 },
          },
        ],
      },
    ],
    limitations: [],
  };
  const escaped = reachabilityText(synthetic, true);
  expect(escaped).toContain(
    '- cb&lt;x&gt;&#96;&amp;&#124; at a&#124;b.ts:1 (read from module:src/&lt;e&gt;&#124;&#96;&amp;.ts at src/&lt;e&gt;&#124;&#96;&amp;.ts:2)',
  );
  expect(escaped).not.toContain('cb<x>');
});

it('supports --include-reads in the CLI with --entry, --path, and --from', () => {
  const readsRoot = resolve(import.meta.dirname, 'fixtures/reachability-reads');
  const readsInventory = scan(readsRoot);
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const dir = mkdtempSync(join(tmpdir(), 'inventory-reads-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const saved = join(dir, 'inventory.json');
  writeFileSync(saved, JSON.stringify(readsInventory));
  const validate = new Ajv({ strictTypes: false }).compile(
    JSON.parse(readFileSync(new URL('../docs/report-schema.json', import.meta.url), 'utf8')),
  );

  const jsonRes = spawnSync(
    process.execPath,
    [cli, readsRoot, '--entry', 'main.ts', '--include-reads', '--format', 'json'],
    { encoding: 'utf8', timeout: 10000 },
  );
  expect(jsonRes.status).toBe(0);
  expect(jsonRes.stderr).toBe('');
  const parsed = JSON.parse(jsonRes.stdout);
  expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
  expect(parsed).toEqual(reachability(readsInventory, ['main.ts'], { includeReads: true }));

  const pathRes = spawnSync(
    process.execPath,
    [cli, '--from', saved, '--entry', 'main.ts', '--include-reads', '--path', 'helper', '--format', 'json'],
    { encoding: 'utf8', timeout: 10000 },
  );
  expect(pathRes.status).toBe(0);
  expect(pathRes.stderr).toBe('');
  const parsedPath = JSON.parse(pathRes.stdout);
  expect(validate(parsedPath), JSON.stringify(validate.errors)).toBe(true);
  expect(parsedPath.path.map((n: { via: { kind: string } | null }) => n.via?.kind ?? null)).toEqual([
    null,
    'call',
    'read',
    'call',
  ]);

  const summaryRes = spawnSync(process.execPath, [cli, '--from', saved, '--entry', 'main.ts', '--format', 'summary'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  expect(summaryRes.status).toBe(0);
  expect(summaryRes.stdout).toContain('2 referenced via read from reached code');
});

it.each([
  { label: 'without an entry option', args: ['--include-reads'], expected: 'Select at least one entry point' },
  {
    label: 'with --symbol',
    args: ['--entry', 'main.ts', '--include-reads', '--symbol', 'run'],
    expected: 'Select either entry points or --symbol.',
  },
  {
    label: 'with --symbol and no entry',
    args: ['--include-reads', '--symbol', 'run'],
    expected: '--include-reads cannot be combined with --symbol.',
  },
  {
    label: 'with --changed-since',
    args: ['--entry', 'main.ts', '--include-reads', '--changed-since', 'HEAD'],
    expected: '--changed-since cannot be combined',
  },
  {
    label: 'with --callers',
    args: ['--include-reads', '--callers', 'run'],
    expected: '--callers and --callees cannot be combined',
  },
  {
    label: 'with --callees',
    args: ['--include-reads', '--callees', 'run'],
    expected: '--callers and --callees cannot be combined',
  },
  {
    label: 'with --diff',
    args: ['--include-reads', '--diff', 'before.json'],
    expected: '--diff cannot be combined',
  },
])('rejects --include-reads $label', ({ args, expected }) => {
  const readsRoot = resolve(import.meta.dirname, 'fixtures/reachability-reads');
  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const result = spawnSync(process.execPath, [cli, readsRoot, ...args], { encoding: 'utf8', timeout: 10000 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(expected);
});

it('normalizes Windows backslash separators in entry file paths', () => {
  const routeRoot = resolve(import.meta.dirname, 'fixtures/route');
  const routeInventory = scan(routeRoot);
  const expected = reachability(routeInventory, ['app/status/route.ts'], { entryExports: true });
  expect(reachability(routeInventory, ['app\\status\\route.ts'], { entryExports: true })).toEqual(expected);
  expect(reachability(routeInventory, ['.\\app\\status\\route.ts'], { entryExports: true })).toEqual(expected);

  const cli = resolve(import.meta.dirname, '../dist/cli.js');
  const cliRes = spawnSync(
    process.execPath,
    [cli, routeRoot, '--entry', 'app\\status\\route.ts', '--entry-exports', '--format', 'json'],
    { encoding: 'utf8', timeout: 10000 },
  );
  expect(cliRes.status).toBe(0);
  expect(cliRes.stderr).toBe('');
  expect(JSON.parse(cliRes.stdout)).toEqual(expected);
});

it('starts --entry-exports from the function a CommonJS module exports', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reachability-commonjs-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'package.json'), '{"name":"lib","main":"index.js"}');
  writeFileSync(
    join(directory, 'index.js'),
    "const { help } = require('./help');\nfunction create() { return help(); }\nmodule.exports = create;\n",
  );
  writeFileSync(
    join(directory, 'help.js'),
    'function help() { return 1; }\nfunction idle() {}\nmodule.exports = { help, idle };\n',
  );
  const paths = reachability(scan(directory), ['index.js'], { entryExports: true });
  const reached = paths.declarations.filter((item) => item.status === 'reachable').map((item) => item.name);
  expect(reached.toSorted()).toEqual(['create', 'help']);
});
