import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { callers, diffInventories, moduleCycles, reachability, usages, type Inventory } from '../src/index.ts';

function readJson(path: string) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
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
