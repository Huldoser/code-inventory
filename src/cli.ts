#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { filterBoundariesBaseline, filterCyclesBaseline, filterDepsBaseline, loadBaselineReport } from './baseline.ts';
import { boundariesMarkdown, boundariesText, checkBoundaries } from './boundaries.ts';
import { callees, callers } from './call-graph.ts';
import { changeImpact, changeImpactMarkdown, changeImpactText } from './change-impact.ts';
import { scan } from './compiler.ts';
import { loadConfig } from './config.ts';
import {
  callGraphDot,
  callGraphMermaid,
  cyclesMarkdown,
  cyclesText,
  moduleCycles,
  moduleGraphDot,
  moduleGraphMermaid,
  reachabilityDot,
  reachabilityMermaid,
} from './cycles.ts';
import { dependencyAudit, depsMarkdown, depsText } from './deps.ts';
import { analysisLine, blockingDiagnostics } from './diagnostics.ts';
import { diffInventories, diffMarkdown, diffText } from './diff.ts';
import type { Inventory } from './model.ts';
import { frameworkEntries } from './framework-entries.ts';
import { scaffoldConfig, withoutUnmatchedEntries } from './init.ts';
import { nextAppEntries, nextRouteEntries } from './next-routes.ts';
import { packageEntries, workspaceEntries } from './package-entries.ts';
import type { ScanOptions } from './projects.ts';
import { selectSymbol, usages } from './query.ts';
import { entryPath, reachability } from './reachability.ts';
import { callGraphText, entryPathText, markdown, reachabilityText, summary, usageText } from './report.ts';
import { boundariesSarif, cyclesSarif, depsSarif, inventorySarif } from './sarif.ts';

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

/** Start the read-only MCP stdio server for `code-inventory mcp [directory] [...]`. */
async function runMcpCli(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'no-config': { type: 'boolean' },
      project: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      test: { type: 'string', multiple: true },
      tooling: { type: 'string', multiple: true },
      production: { type: 'string', multiple: true },
      'skip-typecheck': { type: 'boolean' },
      watch: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: code-inventory mcp [directory] [--config file] [--no-config] [--project config] [--exclude glob] [--test glob] [--tooling glob] [--production glob] [--skip-typecheck] [--watch]\n' +
        'Start a read-only Model Context Protocol (MCP) server over stdio.\n',
    );
    return;
  }
  if (positionals.length > 1) throw new Error('Provide at most one directory.');
  if (values.config !== undefined && values['no-config']) {
    throw new Error('--config cannot be combined with --no-config.');
  }
  const directory = positionals[0] ?? '.';
  const scanOptions: ScanOptions = {};
  if (values.project !== undefined) scanOptions.projects = values.project;
  if (values.exclude !== undefined) scanOptions.exclude = values.exclude;
  if (values.test !== undefined || values.tooling !== undefined || values.production !== undefined) {
    scanOptions.scopes = {
      ...(values.test !== undefined ? { test: values.test } : {}),
      ...(values.tooling !== undefined ? { tooling: values.tooling } : {}),
      ...(values.production !== undefined ? { production: values.production } : {}),
    };
  }
  if (values['skip-typecheck']) scanOptions.skipTypecheck = true;
  const { runMcpStdio } = await import('./mcp.ts');
  runMcpStdio({
    directory,
    ...(values.config !== undefined ? { configPath: values.config } : {}),
    ...(values['no-config'] ? { noConfig: true } : {}),
    ...(values.watch ? { watch: true } : {}),
    scanOptions,
  });
}

/** Scaffold a static `code-inventory.json` config for `code-inventory init [directory] [...]`. */
function runInitCli(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      output: { type: 'string' },
      stdout: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: code-inventory init [directory] [--output new-file] [--stdout]\n' +
        'Generate a static code-inventory.json configuration from manifests and project files without executing code.\n',
    );
    return;
  }
  if (positionals.length > 1) throw new Error('Provide at most one directory.');
  if (values.stdout && values.output !== undefined) {
    throw new Error('--stdout cannot be combined with --output.');
  }
  if (values.output !== undefined && values.output.trim() === '') {
    throw new Error('Output path must not be empty.');
  }
  const directory = positionals[0] ?? '.';
  const result = withoutUnmatchedEntries(directory, scaffoldConfig(directory));
  const json = JSON.stringify(result.config, null, 2) + '\n';
  if (values.stdout) {
    process.stdout.write(json);
    return;
  }
  const displayPath = values.output !== undefined ? values.output : join(directory, 'code-inventory.json');
  const targetPath = values.output !== undefined ? resolve(values.output) : resolve(directory, 'code-inventory.json');
  try {
    writeFileSync(targetPath, json, { flag: 'wx' });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw new Error(
        `Config file already exists: ${displayPath} (EEXIST). Refusing to overwrite; pass --output <new-file> or --stdout.`,
      );
    }
    throw error;
  }
  const lines = [`Wrote ${displayPath}`];
  if (result.reasons.length === 0) {
    lines.push('- No workspace, package entry, or framework presets detected; wrote minimal configuration.');
  } else {
    for (const reason of result.reasons) {
      lines.push(`- ${reason}`);
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
}

/** Run a read-only scan; output files must be new paths to avoid overwriting user work. */
async function main(): Promise<void> {
  if (process.argv[2] === 'mcp') {
    await runMcpCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'init') {
    runInitCli(process.argv.slice(3));
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'no-config': { type: 'boolean' },
      from: { type: 'string' },
      diff: { type: 'string' },
      cycles: { type: 'boolean' },
      'check-boundaries': { type: 'boolean' },
      deps: { type: 'boolean' },
      baseline: { type: 'string' },
      'workspace-entries': { type: 'boolean' },
      'next-routes': { type: 'boolean' },
      'next-app': { type: 'boolean' },
      preset: { type: 'string', multiple: true },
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
      'skip-typecheck': { type: 'boolean' },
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
      'Usage: code-inventory [directory] [--config file] [--no-config] [--from inventory-json] [--diff before-inventory-json] [--cycles] [--check-boundaries] [--deps] [--baseline report-json] [--entry source-file] [--entry-glob glob] [--entry-symbol name-or-id] [--entry-exports] [--package-entries] [--workspace-entries] [--next-routes] [--next-app] [--preset name] [--include-reads] [--path name-or-id] [--callers name-or-id] [--callees name-or-id] [--depth n] [--project config] [--exclude glob] [--test glob] [--tooling glob] [--production glob] [--skip-typecheck] [--format summary|json|markdown|mermaid|dot|sarif] [--symbol name-or-id] [--changed-since revision] [--output new-file] [--strict]\n' +
        '       code-inventory init [directory] [--output new-file] [--stdout]\n' +
        '       code-inventory mcp [directory] [--config file] [--no-config] [--project config] [--exclude glob] [--test glob] [--tooling glob] [--production glob] [--skip-typecheck] [--watch]\n',
    );
    return;
  }
  if (positionals.length > 1) throw new Error('Provide at most one directory.');
  if (!['summary', 'json', 'markdown', 'mermaid', 'dot', 'sarif'].includes(values.format))
    throw new Error(`Unknown format: ${values.format}`);
  if (values.config !== undefined && values['no-config']) {
    throw new Error('--config cannot be combined with --no-config.');
  }
  const scanOptions =
    values.project || values.exclude || values.test || values.tooling || values.production || values['skip-typecheck'];
  if (values.from !== undefined && scanOptions) {
    throw new Error(
      '--from cannot be combined with scan options (--project, --exclude, --test, --tooling, --production, --skip-typecheck).',
    );
  }
  const directory = positionals[0] ?? '.';
  const loadedConfig = values['no-config']
    ? null
    : values.config !== undefined
      ? (loadConfig(directory, values.config)?.config ?? null)
      : values.from !== undefined
        ? null
        : (loadConfig(directory)?.config ?? null);
  const configHasScanOptions =
    loadedConfig !== null &&
    (loadedConfig.projects !== undefined ||
      loadedConfig.exclude !== undefined ||
      loadedConfig.scopes !== undefined ||
      loadedConfig.skipTypecheck !== undefined);
  if (values.from !== undefined && configHasScanOptions) {
    throw new Error(
      '--from cannot be combined with scan options in --config (projects, exclude, scopes, skipTypecheck).',
    );
  }
  const cliFileEntryQuery = Boolean(
    values.entry ||
    values['entry-glob'] ||
    values['package-entries'] ||
    values['workspace-entries'] ||
    values['next-routes'] ||
    values['next-app'] ||
    values.preset?.length,
  );
  const cliEntrySelecting = cliFileEntryQuery || Boolean(values['entry-symbol']);
  const cliEntryQuery = cliEntrySelecting || Boolean(values['entry-exports']);
  const base = values['changed-since'];
  const callGraphQuery = values.callers !== undefined || values.callees !== undefined;
  const cyclesQuery = Boolean(values.cycles);
  const boundariesQuery = Boolean(values['check-boundaries']);
  const depsQuery = Boolean(values.deps);
  const standaloneNonEntryQuery =
    values.diff !== undefined ||
    cyclesQuery ||
    boundariesQuery ||
    depsQuery ||
    base !== undefined ||
    callGraphQuery ||
    values.symbol !== undefined;
  const graphFormat = values.format === 'mermaid' || values.format === 'dot';
  const sarifFormat = values.format === 'sarif';
  if (
    values.diff !== undefined &&
    (cliEntryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      callGraphQuery ||
      values.depth !== undefined ||
      base !== undefined ||
      cyclesQuery ||
      boundariesQuery ||
      depsQuery)
  ) {
    throw new Error(
      '--diff cannot be combined with entry options, --include-reads, --symbol, --path, --callers, --callees, --depth, --cycles, --check-boundaries, --deps, or --changed-since.',
    );
  }
  if (values.diff !== undefined && (graphFormat || sarifFormat)) {
    throw new Error('--diff supports summary, markdown, and json formats.');
  }
  if (
    cyclesQuery &&
    (cliEntryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      callGraphQuery ||
      values.depth !== undefined ||
      base !== undefined ||
      boundariesQuery ||
      depsQuery)
  ) {
    throw new Error(
      '--cycles cannot be combined with entry options, --include-reads, --symbol, --path, --callers, --callees, --depth, --check-boundaries, --deps, or --changed-since.',
    );
  }
  if (
    boundariesQuery &&
    (cliEntryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      callGraphQuery ||
      values.depth !== undefined ||
      base !== undefined ||
      depsQuery)
  ) {
    throw new Error(
      '--check-boundaries cannot be combined with entry options, --include-reads, --symbol, --path, --callers, --callees, --depth, --deps, or --changed-since.',
    );
  }
  if (boundariesQuery && graphFormat) {
    throw new Error('--check-boundaries supports summary, markdown, json, and sarif formats.');
  }
  if (
    depsQuery &&
    (cliEntryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      callGraphQuery ||
      values.depth !== undefined ||
      base !== undefined)
  ) {
    throw new Error(
      '--deps cannot be combined with entry options, --include-reads, --symbol, --path, --callers, --callees, --depth, or --changed-since.',
    );
  }
  if (depsQuery && graphFormat) {
    throw new Error('--deps supports summary, markdown, json, and sarif formats.');
  }
  if (values.baseline !== undefined && !boundariesQuery && !cyclesQuery && !depsQuery) {
    throw new Error('--baseline requires --check-boundaries, --cycles, or --deps.');
  }
  if (values.path !== undefined && values.symbol !== undefined) {
    throw new Error('Select either --path or --symbol.');
  }
  if (values.symbol !== undefined && cliEntryQuery) throw new Error('Select either entry points or --symbol.');
  if (values.symbol !== undefined && values['include-reads']) {
    throw new Error('--include-reads cannot be combined with --symbol.');
  }
  if (values.symbol !== undefined && (values.format === 'markdown' || graphFormat || sarifFormat)) {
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
    (cliEntryQuery ||
      values['include-reads'] ||
      values.symbol !== undefined ||
      values.path !== undefined ||
      base !== undefined)
  ) {
    throw new Error(
      '--callers and --callees cannot be combined with entry options, --include-reads, --symbol, --path, or --changed-since.',
    );
  }
  if (callGraphQuery && (values.format === 'markdown' || sarifFormat)) {
    throw new Error('--callers and --callees support summary, json, mermaid, and dot formats.');
  }
  if (
    base !== undefined &&
    (cliEntryQuery || values['include-reads'] || values.symbol !== undefined || values.path !== undefined)
  ) {
    throw new Error('--changed-since cannot be combined with entry options, --include-reads, --symbol, or --path.');
  }
  if (base !== undefined && (graphFormat || sarifFormat)) {
    throw new Error('--changed-since supports summary, markdown, and json formats.');
  }
  if (values.path !== undefined && (values.format === 'markdown' || graphFormat || sarifFormat)) {
    throw new Error('--path supports summary and json formats.');
  }
  const effectiveEntries = standaloneNonEntryQuery
    ? []
    : cliEntrySelecting
      ? (values.entry ?? [])
      : (loadedConfig?.entries ?? []);
  const effectiveEntryGlobs = standaloneNonEntryQuery
    ? []
    : cliEntrySelecting
      ? (values['entry-glob'] ?? [])
      : (loadedConfig?.entryGlobs ?? []);
  const effectiveEntrySymbols = standaloneNonEntryQuery
    ? []
    : cliEntrySelecting
      ? (values['entry-symbol'] ?? [])
      : (loadedConfig?.entrySymbols ?? []);
  const usePackageEntries =
    !standaloneNonEntryQuery &&
    (cliEntrySelecting ? Boolean(values['package-entries']) : Boolean(loadedConfig?.packageEntries));
  const useWorkspaceEntries =
    !standaloneNonEntryQuery &&
    (cliEntrySelecting ? Boolean(values['workspace-entries']) : Boolean(loadedConfig?.workspaceEntries));
  const useNextRoutes =
    !standaloneNonEntryQuery &&
    (cliEntrySelecting ? Boolean(values['next-routes']) : Boolean(loadedConfig?.nextRoutes));
  const useNextApp =
    !standaloneNonEntryQuery && (cliEntrySelecting ? Boolean(values['next-app']) : Boolean(loadedConfig?.nextApp));
  const effectivePresets = standaloneNonEntryQuery
    ? []
    : cliEntrySelecting
      ? (values.preset ?? [])
      : (loadedConfig?.presets ?? []);
  const effectiveFileEntryQuery =
    effectiveEntries.length > 0 ||
    effectiveEntryGlobs.length > 0 ||
    usePackageEntries ||
    useWorkspaceEntries ||
    useNextRoutes ||
    useNextApp ||
    effectivePresets.length > 0;
  const useEntryExports =
    !standaloneNonEntryQuery &&
    (cliEntrySelecting
      ? Boolean(values['entry-exports']) || (cliFileEntryQuery && Boolean(loadedConfig?.entryExports))
      : Boolean(values['entry-exports'] || loadedConfig?.entryExports));
  const useIncludeReads = !standaloneNonEntryQuery && Boolean(values['include-reads'] || loadedConfig?.includeReads);
  const effectiveEntryQuery = effectiveFileEntryQuery || effectiveEntrySymbols.length > 0 || useEntryExports;
  if (values.path !== undefined && !effectiveEntryQuery) {
    throw new Error('Select at least one entry point when using --path.');
  }
  if (useIncludeReads && !effectiveEntryQuery) {
    throw new Error('Select at least one entry point when using --include-reads.');
  }
  if (useEntryExports && !effectiveFileEntryQuery) {
    throw new Error('Select at least one entry file when using --entry-exports.');
  }
  if (effectiveEntryQuery && sarifFormat) {
    throw new Error('Entry reachability supports summary, markdown, json, mermaid, and dot formats.');
  }
  const boundaryConfig = boundariesQuery ? loadedConfig?.boundaries : undefined;
  if (boundariesQuery && (!boundaryConfig || (!boundaryConfig.rules?.length && !boundaryConfig.noCycles))) {
    throw new Error(
      'No boundary rules configured. Add a "boundaries" section to code-inventory.json or pass --config.',
    );
  }
  const beforeInventory = values.diff !== undefined ? loadInventory(values.diff) : null;
  const effectiveScopes = {
    test: [...(loadedConfig?.scopes?.test ?? []), ...(values.test ?? [])],
    tooling: [...(loadedConfig?.scopes?.tooling ?? []), ...(values.tooling ?? [])],
    production: [...(loadedConfig?.scopes?.production ?? []), ...(values.production ?? [])],
  };
  const inventory =
    values.from !== undefined
      ? loadInventory(values.from)
      : scan(directory, {
          projects: values.project ?? loadedConfig?.projects ?? [],
          exclude: [...(loadedConfig?.exclude ?? []), ...(values.exclude ?? [])],
          scopes: effectiveScopes,
          skipTypecheck: Boolean(values['skip-typecheck'] || loadedConfig?.skipTypecheck),
        });
  let output: string;
  let strictFailure = blockingDiagnostics(inventory.diagnostics).length > 0;
  if (beforeInventory !== null) {
    const report = diffInventories(beforeInventory, inventory);
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'markdown'
          ? diffMarkdown(report)
          : diffText(report);
  } else if (boundariesQuery) {
    const rawReport = checkBoundaries(inventory, boundaryConfig!);
    const report =
      values.baseline !== undefined
        ? filterBoundariesBaseline(rawReport, loadBaselineReport(values.baseline, 'boundary-report'))
        : rawReport;
    if (report.violations.length > 0) strictFailure = true;
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'sarif'
          ? JSON.stringify(boundariesSarif(report), null, 2) + '\n'
          : values.format === 'markdown'
            ? boundariesMarkdown(report)
            : boundariesText(report);
  } else if (depsQuery) {
    const rawReport = dependencyAudit(directory, inventory, { scopes: effectiveScopes });
    const report =
      values.baseline !== undefined
        ? filterDepsBaseline(rawReport, loadBaselineReport(values.baseline, 'dependency-audit'))
        : rawReport;
    if (report.packages.some((pkg) => pkg.unlisted.length > 0 || pkg.devInProduction.length > 0)) strictFailure = true;
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'sarif'
          ? JSON.stringify(depsSarif(report), null, 2) + '\n'
          : values.format === 'markdown'
            ? depsMarkdown(report)
            : depsText(report);
  } else if (cyclesQuery) {
    const rawReport = moduleCycles(inventory);
    const report =
      values.baseline !== undefined
        ? filterCyclesBaseline(rawReport, loadBaselineReport(values.baseline, 'module-cycles'))
        : rawReport;
    if (report.cycles.length > 0) strictFailure = true;
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'sarif'
          ? JSON.stringify(cyclesSarif(report), null, 2) + '\n'
          : values.format === 'markdown'
            ? cyclesMarkdown(report)
            : values.format === 'mermaid'
              ? moduleGraphMermaid(inventory, { cyclesOnly: true, cyclesReport: report })
              : values.format === 'dot'
                ? moduleGraphDot(inventory, { cyclesOnly: true, cyclesReport: report })
                : cyclesText(report);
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
    output =
      values.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : values.format === 'mermaid'
          ? callGraphMermaid(report, inventory)
          : values.format === 'dot'
            ? callGraphDot(report, inventory)
            : callGraphText(report, inventory);
  } else {
    const origins = useWorkspaceEntries ? workspaceEntries(directory, inventory) : [];
    const routes = useNextRoutes ? nextRouteEntries(inventory) : { files: [], symbols: [] };
    const nextApp = useNextApp ? nextAppEntries(inventory) : { files: [], symbols: [] };
    const presetEntries = effectivePresets.length
      ? frameworkEntries(directory, inventory, effectivePresets)
      : { files: [], symbols: [] };
    const entries = [
      ...origins.map((origin) => origin.file),
      ...routes.files,
      ...nextApp.files,
      ...presetEntries.files,
      ...effectiveEntries,
      ...(usePackageEntries ? packageEntries(directory, inventory) : []),
    ];
    const paths = effectiveEntryQuery
      ? reachability(inventory, entries, {
          entryGlobs: effectiveEntryGlobs,
          entrySymbols: [...effectiveEntrySymbols, ...routes.symbols, ...nextApp.symbols, ...presetEntries.symbols],
          entryExports: useEntryExports,
          includeReads: useIncludeReads,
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
            ? values.format === 'mermaid'
              ? reachabilityMermaid(paths, inventory)
              : values.format === 'dot'
                ? reachabilityDot(paths, inventory)
                : reachabilityText(paths, values.format === 'markdown')
            : selected
              ? usageText(selected) + analysisLine(inventory) + '\n'
              : values.format === 'sarif'
                ? JSON.stringify(inventorySarif(inventory), null, 2) + '\n'
                : values.format === 'mermaid'
                  ? moduleGraphMermaid(inventory)
                  : values.format === 'dot'
                    ? moduleGraphDot(inventory)
                    : values.format === 'markdown'
                      ? markdown(inventory)
                      : summary(inventory);
    }
  }
  if (values.output) writeFileSync(values.output, output, { flag: 'wx' });
  else {
    // A reader such as `head` can close the pipe before the whole report is written.
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
      process.exit();
    });
    process.stdout.write(output);
  }
  if ((values.strict || loadedConfig?.strict) && strictFailure) process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`code-inventory: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
