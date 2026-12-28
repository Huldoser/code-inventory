import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import {
  callers,
  checkBoundaries,
  diffInventories,
  filterBoundariesBaseline,
  filterCyclesBaseline,
  filterDepsBaseline,
  findings,
  loadBaselineReport,
  moduleCycles,
  reachability,
  usages,
  type Inventory,
} from '../src/index.ts';

function readJson(path: string) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

function fixturePath(path: string): string {
  return fileURLToPath(new URL(path, import.meta.url));
}

const validate = new Ajv({ strictTypes: false }).compile(readJson('../docs/report-schema.json'));

it.each([
  { version: '0.2.1', fixture: 'typed-js', symbol: 'encode', entries: ['consumer.test.js'], entrySymbols: [] },
  { version: '0.3.0', fixture: 'route', symbol: 'statusText', entries: [], entrySymbols: ['GET'] },
])('reads and replays the $fixture reports saved by $version', ({ version, symbol, entries, entrySymbols }) => {
  const directory = `./fixtures/saved-reports/${version}`;
  const inventory: Inventory = readJson(`${directory}/inventory.json`);
  const usage = readJson(`${directory}/usage.json`);
  const entry = readJson(`${directory}/entry.json`);
  for (const report of [inventory, usage, entry]) {
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  }
  expect(inventory.analyzer.version).toBe(version);
  expect(usages(inventory, symbol)).toEqual(usage.usage);
  expect(reachability(inventory, entries, { entrySymbols })).toEqual(entry);
});

it('reads, validates, and replays the full suite of reports saved by 0.8.0', () => {
  const directory = './fixtures/saved-reports/0.8.0';
  const inventory: Inventory = readJson(`${directory}/inventory.json`);
  const usage = readJson(`${directory}/usage.json`);
  const entry = readJson(`${directory}/entry.json`);
  const callGraph = readJson(`${directory}/call-graph.json`);
  const cycles = readJson(`${directory}/cycles.json`);
  const diff = readJson(`${directory}/diff.json`);
  for (const report of [inventory, usage, entry, callGraph, cycles, diff]) {
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  }
  expect(inventory.analyzer.version).toBe('0.8.0');
  expect(usages(inventory, 'normalize')).toEqual(usage.usage);
  expect(reachability(inventory, ['app.ts'])).toMatchObject(entry);
  expect(callers(inventory, 'normalize')).toEqual(callGraph);
  expect(moduleCycles(inventory)).toEqual(cycles);
  expect(diffInventories(inventory, inventory)).toEqual(diff);
});

it('reads, validates, and replays the full suite of reports and baselines saved by 0.9.0', () => {
  const directory = './fixtures/saved-reports/0.9.0';
  const inventory: Inventory = readJson(`${directory}/inventory.json`);
  const entry = readJson(`${directory}/entry.json`);
  const boundaries = readJson(`${directory}/boundaries.json`);
  const boundariesBaseline = readJson(`${directory}/boundaries-baseline.json`);
  const cyclesBaseline = readJson(`${directory}/cycles-baseline.json`);
  const deps = readJson(`${directory}/deps.json`);
  for (const report of [inventory, entry, boundaries, boundariesBaseline, cyclesBaseline, deps]) {
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  }

  expect(inventory.analyzer.version).toBe('0.9.0');
  expect(usages(inventory, 'Format').symbol.kind).toBe('namespace');
  expect(usages(inventory, 'DEFAULT_CONFIG').symbol.kind).toBe('variable');
  expect(usages(inventory, 'PREFIX').symbol.kind).toBe('variable');
  expect(usages(inventory, 'PREFIX').counts.references).toBeGreaterThan(0);
  expect(usages(inventory, 'label').counts.directCallSites).toBe(1);

  expect(reachability(inventory, ['src/app.ts'])).toEqual(entry);
  expect(entry.unreachedFiles).toEqual(['src/orphan.ts']);
  expect(entry.indirectlyReferenced?.map((item: { name: string }) => item.name)).toEqual(['onReady']);

  const replayedBoundaries = checkBoundaries(inventory, {
    rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
    noCycles: true,
  });
  expect(replayedBoundaries).toEqual(boundaries);

  const loadedBoundaries = loadBaselineReport(fixturePath(`${directory}/boundaries.json`), 'boundary-report');
  expect(loadedBoundaries).toEqual(boundaries);
  const filteredBoundaries = filterBoundariesBaseline(replayedBoundaries, loadedBoundaries);
  expect(validate(filteredBoundaries), JSON.stringify(validate.errors)).toBe(true);
  expect(filteredBoundaries).toEqual(boundariesBaseline);

  const loadedBoundariesBaseline = loadBaselineReport(
    fixturePath(`${directory}/boundaries-baseline.json`),
    'boundary-report',
  );
  const againstEmptyBoundaries = filterBoundariesBaseline(replayedBoundaries, loadedBoundariesBaseline);
  expect(againstEmptyBoundaries.violations).toHaveLength(2);
  expect(againstEmptyBoundaries.baseline).toEqual({ snapshotId: boundariesBaseline.snapshotId, suppressed: 0 });

  const replayedCycles = moduleCycles(inventory);
  expect(replayedCycles.cycles).toHaveLength(1);
  const filteredCycles = filterCyclesBaseline(replayedCycles, replayedCycles);
  expect(validate(filteredCycles), JSON.stringify(validate.errors)).toBe(true);
  expect(filteredCycles).toEqual(cyclesBaseline);

  const loadedCyclesBaseline = loadBaselineReport(fixturePath(`${directory}/cycles-baseline.json`), 'module-cycles');
  const againstEmptyCycles = filterCyclesBaseline(replayedCycles, loadedCyclesBaseline);
  expect(againstEmptyCycles.cycles).toHaveLength(1);
  expect(againstEmptyCycles.baseline).toEqual({ snapshotId: cyclesBaseline.snapshotId, suppressed: 0 });

  const loadedDeps = loadBaselineReport(fixturePath(`${directory}/deps.json`), 'dependency-audit');
  expect(loadedDeps).toEqual(deps);
  expect(loadedDeps.packages[0]?.referencedOutsideImports?.map((item) => item.name)).toEqual([
    '@changesets/changelog-github',
    'eslint',
    'prettier',
  ]);
  const filteredDeps = filterDepsBaseline(loadedDeps, loadedDeps);
  expect(validate(filteredDeps), JSON.stringify(validate.errors)).toBe(true);
  expect(filteredDeps.baseline).toEqual({ snapshotId: loadedDeps.snapshotId, suppressed: 4 });
  expect(filteredDeps.packages[0]?.unlisted).toEqual([]);
  expect(filteredDeps.packages[0]?.devInProduction).toEqual([]);
  expect(filteredDeps.packages[0]?.noStaticImports).toEqual([]);
  expect(filteredDeps.packages[0]?.referencedOutsideImports).toEqual(loadedDeps.packages[0]?.referencedOutsideImports);
});

it('reads, validates, and replays the reports saved by 0.11.0', () => {
  const directory = './fixtures/saved-reports/0.11.0';
  const inventory: Inventory = readJson(`${directory}/inventory.json`);
  const usage = readJson(`${directory}/usage.json`);
  const entry = readJson(`${directory}/entry.json`);
  const callGraph = readJson(`${directory}/call-graph.json`);
  for (const report of [inventory, usage, entry, callGraph]) {
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  }

  expect(inventory.analyzer.version).toBe('0.11.0');
  expect(inventory.analyzer.compilerVersion).toBe('7.1.2');
  expect(inventory.files.map((file) => file.path)).toEqual(['src/App.vue', 'src/greeter.ts', 'src/legacy.cjs']);
  expect(usages(inventory, 'src/greeter.ts:111:method')).toEqual(usage.usage);
  expect(usage.usage.counts.directCallSites).toBe(0);
  expect(usage.usage.counts.possibleCallSites).toBe(1);
  expect(callers(inventory, 'src/greeter.ts:111:method')).toEqual(callGraph);
  expect(reachability(inventory, ['src/App.vue'], { entryExports: true })).toEqual(entry);
  expect(entry.unreachedFiles).toEqual(['src/legacy.cjs']);

  const badge = usages(inventory, 'formatBadge');
  expect(badge.symbol.exportedAs).toEqual(['src/legacy.cjs#export=']);

  const reportFindings = findings(inventory);
  expect(reportFindings.some((item) => item.symbolId === 'src/greeter.ts:176:method')).toBe(false);
});
