#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import {
  workspaceEntries,
  nextRouteEntries,
  packageEntries,
  reachability,
  scan,
  markdown,
  summary,
  usages,
  usageText,
} from './index.ts';

import { changeImpact, changeImpactText } from './change-impact.ts';
import { reachabilityText } from './report.ts';

/** Run a read-only scan; output files must be new paths to avoid overwriting user work. */
function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'workspace-entries': { type: 'boolean' },
      'next-routes': { type: 'boolean' },
      'package-entries': { type: 'boolean' },
      'entry-glob': { type: 'string', multiple: true },
      'entry-symbol': { type: 'string', multiple: true },
      entry: { type: 'string', multiple: true },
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
      'Usage: code-inventory [directory] [--entry source-file] [--entry-glob glob] [--entry-symbol name-or-id] [--package-entries] [--workspace-entries] [--next-routes] [--project config] [--exclude glob] [--test glob] [--tooling glob] [--production glob] [--format summary|json|markdown] [--symbol name-or-id] [--changed-since revision] [--output new-file] [--strict]\n',
    );
    return;
  }
  if (positionals.length > 1) throw new Error('Provide at most one directory.');
  if (!['summary', 'json', 'markdown'].includes(values.format)) throw new Error(`Unknown format: ${values.format}`);
  const directory = positionals[0] ?? '.';
  const entryQuery =
    values.entry ||
    values['entry-glob'] ||
    values['entry-symbol'] ||
    values['package-entries'] ||
    values['workspace-entries'] ||
    values['next-routes'];
  if (values.symbol && entryQuery) throw new Error('Select either entry points or --symbol.');
  if (values.symbol && values.format === 'markdown') throw new Error('--symbol supports summary and json formats.');
  const base = values['changed-since'];
  if (base !== undefined && (entryQuery || values.symbol !== undefined || values.format === 'markdown'))
    throw new Error('--changed-since is summary and json formats as a standalone query.');
  const inventory = scan(directory, {
    projects: values.project ?? [],
    exclude: values.exclude ?? [],
    scopes: { test: values.test ?? [], tooling: values.tooling ?? [], production: values.production ?? [] },
  });
  let output: string;
  if (base !== undefined) {
    const report = changeImpact(directory, base, inventory);
    output = values.format === 'json' ? JSON.stringify(report, null, 2) + '\n' : changeImpactText(report, inventory);
  } else {
    const origins = values['workspace-entries'] ? workspaceEntries(directory, inventory) : [];
    const routes = values['next-routes'] ? nextRouteEntries(inventory) : { files: [], symbols: [] };
    const entries = [
      ...origins.map((origin) => origin.file),
      ...routes.files,
      ...(values.entry ?? []),
      ...(values['package-entries'] ? packageEntries(directory, inventory) : []),
    ];
    const paths = entryQuery
      ? reachability(inventory, entries, {
          entryGlobs: values['entry-glob'] ?? [],
          entrySymbols: [...(values['entry-symbol'] ?? []), ...routes.symbols],
        })
      : null;
    if (paths && origins.length) paths.entryOrigins = origins;
    const selected = values.symbol ? usages(inventory, values.symbol) : null;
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
            ? usageText(selected) + `Analysis: ${inventory.completeness}; ${inventory.diagnostics.length} diagnostics\n`
            : values.format === 'markdown'
              ? markdown(inventory)
              : summary(inventory);
  }
  if (values.output) writeFileSync(values.output, output, { flag: 'wx' });
  else process.stdout.write(output);
  if (values.strict && inventory.completeness === 'partial') process.exitCode = 2;
}

/**
 * Glob options use `path.matchesGlob`, which is stable from Node.js 22.20 and 24.8. Older supported versions print a
 * warning that it is experimental the first time it runs; keep the CLI's output free of that one warning.
 */
function hideGlobExperimentalWarning(): void {
  const emitWarning = process.emitWarning.bind(process) as (warning: string | Error, ...rest: unknown[]) => void;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const message = typeof warning === 'string' ? warning : warning.message;
    if (message.startsWith('glob is an experimental feature')) return;
    emitWarning(warning, ...rest);
  }) as typeof process.emitWarning;
}

hideGlobExperimentalWarning();
try {
  main();
} catch (error) {
  process.stderr.write(`code-inventory: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
