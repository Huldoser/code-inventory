#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  callees,
  callers,
  callGraphText,
  diffInventories,
  diffMarkdown,
  diffText,
  entryPath,
  workspaceEntries,
  nextAppEntries,
  nextRouteEntries,
  packageEntries,
  reachability,
  scan,
  markdown,
  summary,
  usages,
  usageText,
  type Inventory,
} from './index.ts';

import { changeImpact, changeImpactMarkdown, changeImpactText } from './change-impact.ts';
import { selectSymbol } from './query.ts';
import { entryPathText, reachabilityText } from './report.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read and validate a saved schemaVersion 1 full inventory snapshot. */
function loadInventory(filePath: string): Inventory {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `Could not read inventory file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(data)) {
    throw new Error(`${filePath} is not a code-inventory snapshot object.`);
  }
  if (typeof data.kind === 'string') {
    throw new Error(`${filePath} is a "${data.kind}" report, not a full inventory snapshot.`);
  }
  if ('usage' in data && !('files' in data)) {
    throw new Error(`${filePath} is a symbol usage report, not a full inventory snapshot.`);
  }
  if ('reached' in data && 'declarations' in data && !('files' in data)) {
    throw new Error(`${filePath} is an entry reachability report, not a full inventory snapshot.`);
  }
  if (data.schemaVersion !== 1) {
    throw new Error(
      data.schemaVersion === undefined
        ? `${filePath} is missing schemaVersion; expected a schemaVersion 1 full inventory.`
        : `Unsupported schemaVersion ${String(data.schemaVersion)} in ${filePath}; expected 1.`,
    );
  }
  if (!isRecord(data.analyzer) || data.analyzer.name !== 'code-inventory') {
    throw new Error(`${filePath} is not a full code-inventory snapshot (missing analyzer.name "code-inventory").`);
  }
  if (typeof data.snapshotId !== 'string') {
    throw new Error(`${filePath} is missing a valid snapshotId.`);
  }
  if (data.completeness !== 'complete' && data.completeness !== 'partial') {
    throw new Error(`${filePath} has an invalid completeness value.`);
  }
  if (!isRecord(data.config)) {
    throw new Error(`${filePath} is missing a valid config object.`);
  }
  for (const key of ['files', 'symbols', 'references', 'modules', 'exports', 'diagnostics', 'limitations'] as const) {
    if (!Array.isArray(data[key])) {
      throw new Error(`${filePath} is not a full inventory snapshot (missing "${key}" array).`);
    }
  }
  return data as unknown as Inventory;
}

/** Run a read-only scan; output files must be new paths to avoid overwriting user work. */
function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      diff: { type: 'string' },
      'workspace-entries': { type: 'boolean' },
      'next-routes': { type: 'boolean' },
      'next-app': { type: 'boolean' },
      'package-entries': { type: 'boolean' },
      'entry-exports': { type: 'boolean' },
      'include-reads': { type: 'boolean' },
      'entry-glob': { type: 'string', multiple: true },
      'entry-symbol': { type: 'string', multiple: true },
      entry: { type: 'string', multiple: true },
      path: { type: 'string' },
      callers: { type: 'string' },
      callees: { type: 'string' },
      depth: { type: 'string' },
      project: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      test: { type: 'string', multiple: true },
      tooling: { type: 'string', multiple: true },
      production: { type: 'string', multiple: true },
      format: { type: 'string', default: 'summary' },
      'changed-since': { type: 'string' },
      symbol: { type: 'string' },
      output: { type: 'string' },
      strict: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: code-inventory [directory] [--from inventory-json] [--diff before-inventory-json] [--entry source-file] [--entry-glob glob] [--entry-symbol name-or-id] [--entry-exports] [--package-entries] [--workspace-entries] [--next-routes] [--next-app] [--include-reads] [--path name-or-id] [--callers name-or-id] [--callees name-or-id] [--depth n] [--project config] [--exclude glob] [--test glob] [--tooling glob] [--production glob] [--format summary|json|markdown] [--symbol name-or-id] [--changed-since revision] [--output new-file] [--strict]\n',
    );
    return;
  }
  if (positionals.length > 1) throw new Error('Provide at most one directory.');
  if (!['summary', 'json', 'markdown'].includes(values.format)) throw new Error(`Unknown format: ${values.format}`);
  const scanOptions = values.project || values.exclude || values.test || values.tooling || values.production;
  if (values.from !== undefined && scanOptions) {
    throw new Error(
      '--from cannot be combined with scan options (--project, --exclude, --test, --tooling, --production).',
    );
  }
  const directory = positionals[0] ?? '.';
  const fileEntryQuery =
    values.entry ||
    values['entry-glob'] ||
    values['package-entries'] ||
    values['workspace-entries'] ||
    values['next-routes'] ||
    values['next-app'];
  const entryQuery = fileEntryQuery || values['entry-symbol'] || values['entry-exports'];
  const base = values['changed-since'];
  const callGraphQuery = values.callers !== undefined || values.callees !== undefined;
  if (
    values.diff !== undefined &&
    (entryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      callGraphQuery ||
      values.depth !== undefined ||
      base !== undefined)
  ) {
    throw new Error(
      '--diff cannot be combined with entry options, --include-reads, --symbol, --path, --callers, --callees, --depth, or --changed-since.',
    );
  }
  if (values.path !== undefined && values.symbol !== undefined) {
    throw new Error('Select either --path or --symbol.');
  }
  if (values.symbol !== undefined && entryQuery) throw new Error('Select either entry points or --symbol.');
  if (values.symbol !== undefined && values['include-reads']) {
    throw new Error('--include-reads cannot be combined with --symbol.');
  }
  if (values.symbol !== undefined && values.format === 'markdown') {
    throw new Error('--symbol supports summary and json formats.');
  }
  if (values.callers !== undefined && values.callees !== undefined) {
    throw new Error('Select either --callers or --callees.');
  }
  if (values.depth !== undefined && !callGraphQuery) {
    throw new Error('--depth requires --callers or --callees.');
  }
  let maxDepth: number | undefined;
  if (values.depth !== undefined) {
    if (!/^\d+$/.test(values.depth)) {
      throw new Error(`Invalid --depth value: ${values.depth}. Expected a non-negative integer.`);
    }
    maxDepth = Number(values.depth);
    if (!Number.isSafeInteger(maxDepth)) {
      throw new Error(`Invalid --depth value: ${values.depth}. Expected a non-negative integer.`);
    }
  }
  if (
    callGraphQuery &&
    (entryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      base !== undefined)
  ) {
    throw new Error(
      '--callers and --callees cannot be combined with entry options, --include-reads, --symbol, --path, or --changed-since.',
    );
  }
  if (callGraphQuery && values.format === 'markdown') {
    throw new Error('--callers and --callees support summary and json formats.');
  }
  if (
    base !== undefined &&
    (entryQuery || values['include-reads'] || values.symbol !== undefined || values.path !== undefined)
  ) {
    throw new Error('--changed-since cannot be combined with entry options, --include-reads, --symbol, or --path.');
  }
  if (values.path !== undefined && !entryQuery) {
    throw new Error('Select at least one entry point when using --path.');
  }
  if (values['include-reads'] && !entryQuery) {
    throw new Error('Select at least one entry point when using --include-reads.');
  }
  if (values.path !== undefined && values.format === 'markdown') {
    throw new Error('--path supports summary and json formats.');
  }
  if (values['entry-exports'] && !fileEntryQuery)
    throw new Error('Select at least one entry file when using --entry-exports.');
  const beforeInventory = values.diff !== undefined ? loadInventory(values.diff) : null;
  const inventory =
    values.from !== undefined
      ? loadInventory(values.from)
      : scan(directory, {
          projects: values.project ?? [],
          exclude: values.exclude ?? [],
          scopes: { test: values.test ?? [], tooling: values.tooling ?? [], production: values.production ?? [] },
        });
  let output: string;
  if (beforeInventory !== null) {
    const report = diffInventories(beforeInventory, inventory);
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'markdown'
          ? diffMarkdown(report)
          : diffText(report);
  } else if (base !== undefined) {
    const report = changeImpact(directory, base, inventory);
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'markdown'
          ? changeImpactMarkdown(report, inventory)
          : changeImpactText(report, inventory);
  } else if (callGraphQuery) {
    const options = maxDepth !== undefined ? { maxDepth } : {};
    const report =
      values.callers !== undefined
        ? callers(inventory, values.callers, options)
        : callees(inventory, values.callees!, options);
    output = values.format === 'json' ? JSON.stringify(report, null, 2) + '\n' : callGraphText(report, inventory);
  } else {
    const origins = values['workspace-entries'] ? workspaceEntries(directory, inventory) : [];
    const routes = values['next-routes'] ? nextRouteEntries(inventory) : { files: [], symbols: [] };
    const nextApp = values['next-app'] ? nextAppEntries(inventory) : { files: [], symbols: [] };
    const entries = [
      ...origins.map((origin) => origin.file),
      ...routes.files,
      ...nextApp.files,
      ...(values.entry ?? []),
      ...(values['package-entries'] ? packageEntries(directory, inventory) : []),
    ];
    const paths = entryQuery
      ? reachability(inventory, entries, {
          entryGlobs: values['entry-glob'] ?? [],
          entrySymbols: [...(values['entry-symbol'] ?? []), ...routes.symbols, ...nextApp.symbols],
          entryExports: Boolean(values['entry-exports']),
          includeReads: Boolean(values['include-reads']),
        })
      : null;
    if (paths && origins.length) paths.entryOrigins = origins;
    if (values.path !== undefined && paths) {
      const target = selectSymbol(inventory, values.path);
      const found = entryPath(paths, target.id);
      output =
        values.format === 'json'
          ? JSON.stringify(
              {
                schemaVersion: inventory.schemaVersion,
                kind: 'entry-path',
                snapshotId: paths.snapshotId,
                completeness: paths.completeness,
                diagnostics: paths.diagnostics,
                entries: paths.entries,
                ...(paths.entrySymbols?.length ? { entrySymbols: paths.entrySymbols } : {}),
                ...(paths.entryOrigins?.length ? { entryOrigins: paths.entryOrigins } : {}),
                target,
                path: found,
              },
              null,
              2,
            ) + '\n'
          : entryPathText(paths, target, found);
    } else {
      const selected = values.symbol !== undefined ? usages(inventory, values.symbol) : null;
      output =
        values.format === 'json'
          ? JSON.stringify(
              selected
                ? {
                    schemaVersion: inventory.schemaVersion,
                    snapshotId: inventory.snapshotId,
                    completeness: inventory.completeness,
                    diagnostics: inventory.diagnostics,
                    usage: selected,
                  }
                : (paths ?? inventory),
              null,
              2,
            ) + '\n'
          : paths
            ? reachabilityText(paths, values.format === 'markdown')
            : selected
              ? usageText(selected) +
                `Analysis: ${inventory.completeness}; ${inventory.diagnostics.length} diagnostics\n`
              : values.format === 'markdown'
                ? markdown(inventory)
                : summary(inventory);
    }
  }
  if (values.output) writeFileSync(values.output, output, { flag: 'wx' });
  else process.stdout.write(output);
  if (values.strict && inventory.completeness === 'partial') process.exitCode = 2;
}

try {
  main();
} catch (error) {
  process.stderr.write(`code-inventory: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
