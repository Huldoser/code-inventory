import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { reachability, usages, type Inventory } from '../src/index.ts';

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
