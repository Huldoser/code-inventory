import { existsSync, readdirSync, readFileSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { dirname, resolve } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { filterBoundariesBaseline, filterCyclesBaseline, filterDepsBaseline, loadBaselineReport } from './baseline.ts';
import { checkBoundaries, type BoundariesConfig, type BoundaryRule } from './boundaries.ts';
import { callees, callers } from './call-graph.ts';
import { changeImpact } from './change-impact.ts';
import { createScanner, type Scanner } from './compiler.ts';
import { loadConfig, type ProjectConfig } from './config.ts';
import { moduleCycles, moduleGraphDot, moduleGraphMermaid } from './cycles.ts';
import { dependencyAudit } from './deps.ts';
import { blockingDiagnostics, diagnosticCounts, isBlockingDiagnostic } from './diagnostics.ts';
import { diffInventories } from './diff.ts';
import { compare } from './discovery.ts';
import type { Finding, Inventory, Scope, SymbolKind } from './model.ts';
import { FRAMEWORK_PRESETS, frameworkEntries } from './framework-entries.ts';
import { scaffoldConfig, withoutUnmatchedEntries } from './init.ts';
import { diagnosticSummary, errorText, MAX_RESPONSE_CHARS, toolText } from './mcp-output.ts';
import { nextAppEntries, nextRouteEntries } from './next-routes.ts';
import { packageEntries, workspaceEntries } from './package-entries.ts';
import type { ScanOptions } from './projects.ts';
import { findings, isAnonymous, selectSymbol, usages } from './query.ts';
import { entryPath, reachability } from './reachability.ts';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const SYMBOL_KINDS = new Set<SymbolKind>([
  'function',
  'method',
  'constructor',
  'class',
  'interface',
  'type',
  'enum',
  'variable',
  'namespace',
]);
const SCOPES = new Set<Scope>(['production', 'test', 'tooling']);
const FINDING_KINDS = new Set<Finding['kind']>(['no-references-found', 'exported-without-local-usage']);

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_CACHED_SESSIONS = 16;

export interface McpServerOptions {
  directory?: string;
  scanOptions?: ScanOptions;
  config?: ProjectConfig | null;
  configPath?: string;
  noConfig?: boolean;
  /** Watch analyzed directories for file changes and mark cached snapshots dirty for automatic incremental refresh. */
  watch?: boolean;
}

export interface McpServer {
  handleMessage(rawLine: string): string | null;
  /** Release all active incremental scanners and filesystem watchers. Idempotent. */
  close(): void;
  /** Dispose the server via `using server = createMcpServer(...)`. */
  [Symbol.dispose](): void;
}

interface JsonSchema {
  type: string;
  description?: string;
  enum?: readonly string[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: true;
  };
}

const COMMON_SCAN_PROPERTIES: Record<string, JsonSchema> = {
  directory: {
    type: 'string',
    description: 'Directory to analyze (defaults to the server root directory).',
  },
  refresh: {
    type: 'boolean',
    description: 'Force a fresh scan instead of reusing the in-memory cached snapshot.',
  },
};

const LIMIT_PROPERTY: JsonSchema = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_LIMIT,
  description: `Maximum number of items to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
};

const OFFSET_PROPERTY: JsonSchema = {
  type: 'integer',
  minimum: 0,
  description: 'Number of items to skip, for reading the next page (default 0).',
};

const ENTRY_PROPERTIES: Record<string, JsonSchema> = {
  entries: {
    type: 'array',
    items: { type: 'string' },
    description: 'Entry source files relative to the scan root.',
  },
  entryGlobs: {
    type: 'array',
    items: { type: 'string' },
    description: 'Root-relative glob patterns selecting entry source files.',
  },
  entrySymbols: {
    type: 'array',
    items: { type: 'string' },
    description: 'Function, method, or constructor names or snapshot IDs assumed to be invoked.',
  },
  entryExports: {
    type: 'boolean',
    description: 'Assume callable exports from selected entry files may be invoked externally.',
  },
  includeReads: {
    type: 'boolean',
    description: 'Also follow resolved read edges (such as callbacks or handler registrations).',
  },
  packageEntries: {
    type: 'boolean',
    description: 'Select runtime entry files from the root package.json.',
  },
  workspaceEntries: {
    type: 'boolean',
    description: 'Select runtime entry files across npm or pnpm workspaces.',
  },
  nextRoutes: {
    type: 'boolean',
    description: 'Select Next.js App Router route files and exported HTTP handlers.',
  },
  nextApp: {
    type: 'boolean',
    description: 'Select Next.js App Router convention files and callable framework exports.',
  },
  presets: {
    type: 'array',
    items: { type: 'string', enum: FRAMEWORK_PRESETS },
    description:
      'Named framework entry presets (vite, vitest, vue, react-router, sveltekit, astro, next-pages, next-app).',
  },
};

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'scan_summary',
    description:
      'Return counts, findings totals, diagnostics breakdown, completeness, and limitations for the scanned project.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_symbols',
    description:
      'List and filter analyzed declarations (functions, methods, classes, types, interfaces, enums, namespaces, and exported variables).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_SCAN_PROPERTIES,
        query: {
          type: 'string',
          description: 'Case-insensitive substring match on declaration name.',
        },
        kind: {
          type: 'string',
          enum: ['function', 'method', 'constructor', 'class', 'interface', 'type', 'enum', 'variable', 'namespace'],
          description: 'Exact declaration kind filter.',
        },
        file: {
          type: 'string',
          description: 'Exact or substring match on root-relative file path.',
        },
        scope: {
          type: 'string',
          enum: ['production', 'test', 'tooling'],
          description: 'Exact scope filter.',
        },
        exportedOnly: {
          type: 'boolean',
          description: 'Return only declarations exported from a module.',
        },
        limit: LIMIT_PROPERTY,
        offset: OFFSET_PROPERTY,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'symbol_usages',
    description:
      'Find where one symbol is used, by unique name or ID: reference sites with their callers, and call counts. References with dispatch "possible" go through an interface, base class or union.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Exact unique symbol name or snapshot ID.',
        },
        scope: {
          type: 'string',
          enum: ['production', 'test', 'tooling'],
          description: 'Return only references from this scope. Counts always cover every scope.',
        },
        limit: LIMIT_PROPERTY,
        offset: OFFSET_PROPERTY,
        ...COMMON_SCAN_PROPERTIES,
      },
      required: ['symbol'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_findings',
    description:
      'List declarations with no local references found or exports without local usage. Anonymous functions and members called by outside code are left out.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_SCAN_PROPERTIES,
        kind: {
          type: 'string',
          enum: ['no-references-found', 'exported-without-local-usage'],
          description: 'Filter findings by kind.',
        },
        limit: LIMIT_PROPERTY,
        offset: OFFSET_PROPERTY,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'callers',
    description: 'Traverse transitive incoming calls, constructions, and JSX references to a symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Exact unique symbol name or snapshot ID.',
        },
        maxDepth: {
          type: 'integer',
          minimum: 0,
          description: 'Optional maximum traversal depth (non-negative integer).',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
      required: ['symbol'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'callees',
    description: 'Traverse transitive outgoing calls, constructions, and JSX references from a symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Exact unique symbol name or snapshot ID.',
        },
        maxDepth: {
          type: 'integer',
          minimum: 0,
          description: 'Optional maximum traversal depth (non-negative integer).',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
      required: ['symbol'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'reachability',
    description:
      'Count the declarations reachable from entry files or symbols and list the ones with no known path (falling back to code-inventory.json entry defaults). Use entry_path to see how one symbol is reached.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ENTRY_PROPERTIES,
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'entry_path',
    description: 'Find one shortest reachability path from selected entries to a target declaration.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Target declaration name or snapshot ID.',
        },
        ...ENTRY_PROPERTIES,
        ...COMMON_SCAN_PROPERTIES,
      },
      required: ['symbol'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'change_impact',
    description:
      'Compare a Git revision against the tracked working tree, or a base..head / base...head commit range, to list touched declarations, references, diff notes (including renames), and candidate test paths.',
    inputSchema: {
      type: 'object',
      properties: {
        base: {
          type: 'string',
          description: 'Git revision (e.g. HEAD or main) or commit range (e.g. main..HEAD or main...HEAD) to diff.',
        },
        directory: COMMON_SCAN_PROPERTIES.directory!,
        refresh: {
          type: 'boolean',
          description: 'Force a fresh scan before computing change impact (defaults to true).',
        },
      },
      required: ['base'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'module_cycles',
    description:
      'Detect strongly connected module dependency cycles among analyzed files (excluding type-only edges by default).',
    inputSchema: {
      type: 'object',
      properties: {
        includeTypeOnly: {
          type: 'boolean',
          description: 'Include explicit type-only module imports and re-exports when detecting cycles.',
        },
        baselinePath: {
          type: 'string',
          description:
            'Optional path to a saved schemaVersion 1 module-cycles JSON report to suppress existing cycles.',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'check_boundaries',
    description:
      'Check declarative module import boundary rules and optional cycle prohibitions (using inline arguments or code-inventory.json boundaries config).',
    inputSchema: {
      type: 'object',
      properties: {
        rules: {
          type: 'array',
          description: 'Optional forbidden import rules overriding code-inventory.json boundaries.rules.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              from: { type: 'array', items: { type: 'string' } },
              disallow: { type: 'array', items: { type: 'string' } },
              allowTypeOnly: { type: 'boolean' },
              message: { type: 'string' },
            },
            required: ['name', 'from', 'disallow'],
          },
        },
        noCycles: {
          type: 'boolean',
          description: 'Report module dependency cycles as boundary violations.',
        },
        includeTypeOnlyCycles: {
          type: 'boolean',
          description: 'Include explicit type-only edges when checking noCycles.',
        },
        baselinePath: {
          type: 'string',
          description:
            'Optional path to a saved schemaVersion 1 boundary-report JSON report to suppress existing violations.',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dependency_audit',
    description:
      'Audit external package imports against root and workspace package.json manifests (unlisted imports, devDependencies imported in production, declared packages with no static imports found, and script/config references in referencedOutsideImports).',
    inputSchema: {
      type: 'object',
      properties: {
        baselinePath: {
          type: 'string',
          description:
            'Optional path to a saved schemaVersion 1 dependency-audit JSON report to suppress existing findings.',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'module_graph',
    description:
      'Return the module dependency graph among analyzed files as structured JSON (nodes, edges, cycles) or Mermaid/DOT diagram text.',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['json', 'mermaid', 'dot'],
          description: 'Output representation (default "json").',
        },
        cyclesOnly: {
          type: 'boolean',
          description: 'Restrict the graph to files and edges participating in module dependency cycles.',
        },
        includeTypeOnly: {
          type: 'boolean',
          description: 'Include explicit type-only module imports and re-exports.',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'diff_inventories',
    description:
      'Compare a saved schemaVersion 1 inventory JSON snapshot (beforePath) against either a live scan of directory or a second saved snapshot (afterPath).',
    inputSchema: {
      type: 'object',
      properties: {
        beforePath: {
          type: 'string',
          description: 'Path to the baseline saved schemaVersion 1 inventory JSON file.',
        },
        afterPath: {
          type: 'string',
          description: 'Optional path to a second saved inventory JSON file (defaults to scanning directory).',
        },
        ...COMMON_SCAN_PROPERTIES,
      },
      required: ['beforePath'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_diagnostics',
    description:
      'List what the scan could not resolve, such as missing modules, type errors, and calls with no known target. Other tools return only the counts.',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'Exact diagnostic code, such as unresolved-module or TS2307.',
        },
        file: {
          type: 'string',
          description: 'Exact or substring match on root-relative file path.',
        },
        blockingOnly: {
          type: 'boolean',
          description: 'Return only diagnostics that mean the scan is broken, which fail --strict.',
        },
        limit: LIMIT_PROPERTY,
        offset: OFFSET_PROPERTY,
        ...COMMON_SCAN_PROPERTIES,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'scaffold_config',
    description:
      'Inspect manifests and project files without executing code to generate a recommended code-inventory.json configuration and human-readable detection reasons.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Directory to inspect (defaults to the server root directory).',
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

/** The parameters of each tool, by tool name. */
const TOOL_PARAMETERS = new Map(
  TOOL_DEFINITIONS.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]),
);

/** Refuse a diagram that is too large for a response, because part of one doesn't draw. */
function fittingGraph(graph: string, format: string): string {
  if (JSON.stringify(graph).length > MAX_RESPONSE_CHARS - 200) {
    throw new Error(
      `The ${format} graph has ${graph.length} characters, which is too many for one response. Use cyclesOnly or format "json", or run the CLI with --format ${format} --output <file>.`,
    );
  }
  return graph;
}

type JsonRpcId = string | number | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadSavedInventory(filePath: string): Inventory {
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
  if (
    !isRecord(data) ||
    data.schemaVersion !== 1 ||
    !isRecord(data.analyzer) ||
    data.analyzer.name !== 'code-inventory'
  ) {
    throw new Error(`${filePath} is not a schemaVersion 1 full code-inventory snapshot.`);
  }
  for (const key of ['files', 'symbols', 'references', 'modules', 'exports', 'diagnostics', 'limitations'] as const) {
    if (!Array.isArray(data[key])) {
      throw new Error(`${filePath} is not a full inventory snapshot (missing "${key}" array).`);
    }
  }
  return data as unknown as Inventory;
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number' || value === null;
}

function serializeResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function serializeError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Invalid argument "${key}": expected a string.`);
  return value;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing or invalid required argument "${key}": expected a non-empty string.`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`Invalid argument "${key}": expected a boolean.`);
  return value;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid argument "${key}": expected an array of strings.`);
  }
  return value;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid argument "${key}": expected a non-negative integer.`);
  }
  return value;
}

function optionalLimit(args: Record<string, unknown>): number {
  const value = args.limit;
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('Invalid argument "limit": expected a positive integer.');
  }
  return Math.min(value, MAX_LIMIT);
}

function optionalScope(args: Record<string, unknown>): Scope | undefined {
  const scope = optionalString(args, 'scope');
  if (scope !== undefined && !SCOPES.has(scope as Scope)) throw new Error(`Invalid argument "scope": ${scope}`);
  return scope as Scope | undefined;
}

/** Take the requested page, or throw for an invalid limit or offset. */
function page<T>(args: Record<string, unknown>, items: T[]): { total: number; returned: number; items: T[] } {
  const limit = optionalLimit(args);
  const offset = optionalNonNegativeInt(args, 'offset') ?? 0;
  const selected = items.slice(offset, offset + limit);
  return { total: items.length, returned: selected.length, items: selected };
}

function mergeScanOptions(config: ProjectConfig | null, overrides?: ScanOptions): ScanOptions {
  const skipTypecheck =
    overrides?.skipTypecheck !== undefined ? overrides.skipTypecheck : Boolean(config?.skipTypecheck);
  return {
    projects: overrides?.projects !== undefined ? [...overrides.projects] : [...(config?.projects ?? [])],
    exclude: [...(config?.exclude ?? []), ...(overrides?.exclude ?? [])],
    scopes: {
      test: [...(config?.scopes?.test ?? []), ...(overrides?.scopes?.test ?? [])],
      tooling: [...(config?.scopes?.tooling ?? []), ...(overrides?.scopes?.tooling ?? [])],
      production: [...(config?.scopes?.production ?? []), ...(overrides?.scopes?.production ?? [])],
    },
    ...(skipTypecheck ? { skipTypecheck: true } : {}),
  };
}

function runReachabilityQuery(
  directory: string,
  inventory: Inventory,
  config: ProjectConfig | null,
  args: Record<string, unknown>,
) {
  const entriesArg = optionalStringArray(args, 'entries');
  const entryGlobsArg = optionalStringArray(args, 'entryGlobs');
  const entrySymbolsArg = optionalStringArray(args, 'entrySymbols');
  const entryExportsArg = optionalBoolean(args, 'entryExports');
  const includeReadsArg = optionalBoolean(args, 'includeReads');
  const packageEntriesArg = optionalBoolean(args, 'packageEntries');
  const workspaceEntriesArg = optionalBoolean(args, 'workspaceEntries');
  const nextRoutesArg = optionalBoolean(args, 'nextRoutes');
  const nextAppArg = optionalBoolean(args, 'nextApp');
  const presetsArg = optionalStringArray(args, 'presets');

  const hasFileEntryArg = Boolean(
    (entriesArg && entriesArg.length > 0) ||
    (entryGlobsArg && entryGlobsArg.length > 0) ||
    packageEntriesArg ||
    workspaceEntriesArg ||
    nextRoutesArg ||
    nextAppArg ||
    (presetsArg && presetsArg.length > 0),
  );
  const hasEntrySelectingArg = hasFileEntryArg || Boolean(entrySymbolsArg && entrySymbolsArg.length > 0);

  const effectiveEntries = hasEntrySelectingArg ? (entriesArg ?? []) : (config?.entries ?? []);
  const effectiveEntryGlobs = hasEntrySelectingArg ? (entryGlobsArg ?? []) : (config?.entryGlobs ?? []);
  const effectiveEntrySymbols = hasEntrySelectingArg ? (entrySymbolsArg ?? []) : (config?.entrySymbols ?? []);
  const usePackageEntries = hasEntrySelectingArg ? Boolean(packageEntriesArg) : Boolean(config?.packageEntries);
  const useWorkspaceEntries = hasEntrySelectingArg ? Boolean(workspaceEntriesArg) : Boolean(config?.workspaceEntries);
  const useNextRoutes = hasEntrySelectingArg ? Boolean(nextRoutesArg) : Boolean(config?.nextRoutes);
  const useNextApp = hasEntrySelectingArg ? Boolean(nextAppArg) : Boolean(config?.nextApp);
  const effectivePresets = hasEntrySelectingArg ? (presetsArg ?? []) : (config?.presets ?? []);
  const useEntryExports =
    entryExportsArg !== undefined
      ? entryExportsArg
      : hasEntrySelectingArg
        ? hasFileEntryArg && Boolean(config?.entryExports)
        : Boolean(config?.entryExports);
  const useIncludeReads = includeReadsArg !== undefined ? includeReadsArg : Boolean(config?.includeReads);

  const origins = useWorkspaceEntries ? workspaceEntries(directory, inventory) : [];
  const routes = useNextRoutes ? nextRouteEntries(inventory) : { files: [], symbols: [] };
  const nextApp = useNextApp ? nextAppEntries(inventory) : { files: [], symbols: [] };
  const presetEntries = effectivePresets.length
    ? frameworkEntries(directory, inventory, effectivePresets)
    : { files: [], symbols: [] };
  const allEntries = [
    ...origins.map((origin) => origin.file),
    ...routes.files,
    ...nextApp.files,
    ...presetEntries.files,
    ...effectiveEntries,
    ...(usePackageEntries ? packageEntries(directory, inventory) : []),
  ];
  const report = reachability(inventory, allEntries, {
    entryGlobs: effectiveEntryGlobs,
    entrySymbols: [...effectiveEntrySymbols, ...routes.symbols, ...nextApp.symbols, ...presetEntries.symbols],
    entryExports: useEntryExports,
    includeReads: useIncludeReads,
  });
  if (origins.length) report.entryOrigins = origins;
  return report;
}

const WATCH_EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.nuxt', '.output']);

function isIgnoredWatchPath(filename: string | Buffer | null | undefined): boolean {
  if (!filename) return false;
  const normalized = String(filename).replaceAll('\\', '/');
  return normalized.split('/').some((segment) => WATCH_EXCLUDED_DIRS.has(segment));
}

function attachDirectoryWatchers(directory: string, onChange: (filename: string | null) => void): FSWatcher[] {
  const watchers: FSWatcher[] = [];
  const handle = (_eventType: string, filename: string | Buffer | null) => {
    if (isIgnoredWatchPath(filename)) return;
    onChange(filename ? String(filename).replaceAll('\\', '/') : null);
  };
  try {
    const watcher = fsWatch(directory, { recursive: true, persistent: false }, handle);
    watcher.on('error', () => {
      // Ignore transient watcher errors (e.g. deleted directory during shutdown).
    });
    watchers.push(watcher);
    return watchers;
  } catch {
    // Fallback for platforms without recursive fs.watch: watch each non-excluded directory directly.
  }
  const watchedDirs = new Set<string>();
  const watchSubtree = (rootDir: string) => {
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (watchedDirs.has(current)) continue;
      try {
        const watcher = fsWatch(current, { persistent: false }, (eventType, filename) => {
          if (isIgnoredWatchPath(filename)) return;
          if (filename) {
            const candidate = resolve(current, String(filename));
            if (!watchedDirs.has(candidate) && existsSync(candidate)) {
              try {
                // Attach watchers to newly created subdirectories when using non-recursive fallback.
                readdirSync(candidate);
                watchSubtree(candidate);
              } catch {
                // Not a directory or unreadable.
              }
            }
          }
          handle(eventType, filename);
        });
        watcher.on('error', () => {
          // Ignore transient watcher errors.
        });
        watchedDirs.add(current);
        watchers.push(watcher);
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          if (entry.isDirectory() && !WATCH_EXCLUDED_DIRS.has(entry.name)) {
            stack.push(resolve(current, entry.name));
          }
        }
      } catch {
        // Ignore unreadable directories.
      }
    }
  };
  watchSubtree(directory);
  return watchers;
}

/** Replace a report's diagnostics with their counts. */
function summarized<T extends Pick<Inventory, 'diagnostics'>>(report: T) {
  return { ...report, diagnostics: diagnosticSummary(report.diagnostics) };
}

/** Create an in-process read-only MCP JSON-RPC 2.0 server with incremental snapshot caching and optional file watching. */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const defaultRoot = resolve(options.directory ?? '.');
  const explicitConfigPath =
    options.configPath !== undefined && options.configPath.trim() !== ''
      ? resolve(options.configPath)
      : options.configPath;
  const skipAutoConfig = options.noConfig === true || options.config === null;
  const loadDefaultConfig = (): ProjectConfig | null =>
    options.config !== undefined
      ? options.config
      : options.noConfig
        ? null
        : explicitConfigPath !== undefined
          ? (loadConfig(defaultRoot, explicitConfigPath)?.config ?? null)
          : (loadConfig(defaultRoot)?.config ?? null);
  let defaultConfig: ProjectConfig | null = loadDefaultConfig();
  let defaultConfigDirty = false;

  interface CachedSession {
    directory: string;
    scanner: Scanner;
    inventory: Inventory;
    dirty: boolean;
  }

  const sessions = new Map<string, CachedSession>();
  const watchersByDir = new Map<string, FSWatcher[]>();
  let explicitConfigWatcher: FSWatcher | null = null;
  let closed = false;

  function markDirectoryDirty(directory: string): void {
    for (const session of sessions.values()) {
      if (session.directory === directory) session.dirty = true;
    }
    if (directory === defaultRoot) {
      defaultConfigDirty = true;
    }
  }

  function ensureWatched(directory: string): void {
    if (!options.watch || closed || watchersByDir.has(directory)) return;
    if (!existsSync(directory)) return;
    const watchers = attachDirectoryWatchers(directory, () => {
      markDirectoryDirty(directory);
    });
    watchersByDir.set(directory, watchers);
  }

  if (options.watch) {
    ensureWatched(defaultRoot);
    if (explicitConfigPath && existsSync(dirname(explicitConfigPath))) {
      try {
        explicitConfigWatcher = fsWatch(dirname(explicitConfigPath), { persistent: false }, (_event, filename) => {
          if (!filename || resolve(dirname(explicitConfigPath), String(filename)) === explicitConfigPath) {
            markDirectoryDirty(defaultRoot);
          }
        });
        explicitConfigWatcher.on('error', () => {
          // Ignore transient watcher errors.
        });
      } catch {
        // Ignore if explicit config parent directory cannot be watched.
      }
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const session of sessions.values()) {
      session.scanner.close();
    }
    sessions.clear();
    for (const watchers of watchersByDir.values()) {
      for (const watcher of watchers) watcher.close();
    }
    watchersByDir.clear();
    if (explicitConfigWatcher) {
      explicitConfigWatcher.close();
      explicitConfigWatcher = null;
    }
  }

  function getSnapshot(directoryArg?: string, refresh = false) {
    const targetDir = directoryArg !== undefined ? resolve(defaultRoot, directoryArg) : defaultRoot;
    ensureWatched(targetDir);
    let config: ProjectConfig | null;
    if (targetDir === defaultRoot) {
      if ((refresh || defaultConfigDirty) && options.config === undefined && !options.noConfig) {
        defaultConfig = loadDefaultConfig();
        defaultConfigDirty = false;
      }
      config = defaultConfig;
    } else {
      config = skipAutoConfig ? null : (loadConfig(targetDir)?.config ?? null);
    }
    const effectiveScanOptions = mergeScanOptions(config, options.scanOptions);
    const cacheKey = `${targetDir}\0${JSON.stringify(effectiveScanOptions)}`;
    const existing = sessions.get(cacheKey);
    if (existing && !refresh && !existing.dirty) {
      sessions.delete(cacheKey);
      sessions.set(cacheKey, existing);
      return { directory: targetDir, config, inventory: existing.inventory };
    }
    // Evict superseded scan-option sessions for the same directory to prevent stale reverts and resource leaks.
    for (const [key, session] of sessions) {
      if (key !== cacheKey && session.directory === targetDir) {
        session.scanner.close();
        sessions.delete(key);
      }
    }
    const scanner = existing?.scanner ?? createScanner(targetDir, effectiveScanOptions);
    let inventory: Inventory;
    try {
      inventory = scanner.scan({ force: refresh });
    } catch (error) {
      // Without a session to keep it, nothing else would stop the scanner's compiler process.
      if (!existing) scanner.close();
      throw error;
    }
    sessions.delete(cacheKey);
    sessions.set(cacheKey, { directory: targetDir, scanner, inventory, dirty: false });
    while (sessions.size > MAX_CACHED_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = sessions.get(oldestKey);
      oldest?.scanner.close();
      sessions.delete(oldestKey);
    }
    return { directory: targetDir, config, inventory };
  }

  function executeTool(name: string, args: Record<string, unknown>): unknown {
    const directoryArg = optionalString(args, 'directory');

    switch (name) {
      case 'scan_summary': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        const analyzedFiles = inventory.files.filter((file) => file.status === 'analyzed').length;
        const excludedFiles = inventory.files.length - analyzedFiles;
        const directCallSites = inventory.references.filter((ref) => ref.kind === 'call' && !ref.dispatch).length;
        const allFindings = findings(inventory);
        const noReferencesFound = allFindings.filter((item) => item.kind === 'no-references-found').length;
        const exportedWithoutLocalUsage = allFindings.filter(
          (item) => item.kind === 'exported-without-local-usage',
        ).length;
        return {
          snapshotId: inventory.snapshotId,
          completeness: inventory.completeness,
          analyzedFiles,
          excludedFiles,
          symbolCount: inventory.symbols.length,
          referenceCount: inventory.references.length,
          directCallSites,
          findings: {
            noReferencesFound,
            exportedWithoutLocalUsage,
          },
          diagnosticsCount: inventory.diagnostics.length,
          blockingDiagnosticsCount: blockingDiagnostics(inventory.diagnostics).length,
          diagnosticsByCode: diagnosticCounts(inventory.diagnostics),
          limitations: inventory.limitations,
        };
      }

      case 'list_symbols': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const query = optionalString(args, 'query');
        const kind = optionalString(args, 'kind');
        const file = optionalString(args, 'file');
        const scope = optionalScope(args);
        const exportedOnly = optionalBoolean(args, 'exportedOnly') ?? false;

        if (kind !== undefined && !SYMBOL_KINDS.has(kind as SymbolKind)) {
          throw new Error(`Invalid argument "kind": ${kind}`);
        }

        const { inventory } = getSnapshot(directoryArg, refresh);
        const normalizedQuery = query?.toLowerCase();
        const matched = inventory.symbols.filter((symbol) => {
          if (normalizedQuery !== undefined && !symbol.name.toLowerCase().includes(normalizedQuery)) return false;
          if (kind !== undefined && symbol.kind !== kind) return false;
          if (file !== undefined && !symbol.location.file.includes(file)) return false;
          if (scope !== undefined && symbol.scope !== scope) return false;
          if (exportedOnly && symbol.exportedAs.length === 0) return false;
          return true;
        });
        const { total, returned, items } = page(args, matched);
        return { snapshotId: inventory.snapshotId, total, returned, symbols: items };
      }

      case 'symbol_usages': {
        const symbol = requiredString(args, 'symbol');
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        const scope = optionalScope(args);
        const usage = usages(inventory, symbol);
        const { total, returned, items } = page(
          args,
          usage.references.filter((reference) => scope === undefined || reference.scope === scope),
        );
        return {
          snapshotId: inventory.snapshotId,
          completeness: inventory.completeness,
          diagnostics: diagnosticSummary(inventory.diagnostics),
          symbol: usage.symbol,
          counts: usage.counts,
          total,
          returned,
          references: items.map(({ kind, location, callerId, scope: from, dispatch }) => ({
            location,
            kind,
            callerId,
            scope: from,
            ...(dispatch ? { dispatch } : {}),
          })),
        };
      }

      case 'list_findings': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const kind = optionalString(args, 'kind');
        if (kind !== undefined && !FINDING_KINDS.has(kind as Finding['kind'])) {
          throw new Error(`Invalid argument "kind": ${kind}`);
        }

        const { inventory } = getSnapshot(directoryArg, refresh);
        const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
        const matched = findings(inventory)
          .filter((item) => kind === undefined || item.kind === kind)
          .map((item) => {
            const symbol = byId.get(item.symbolId);
            return {
              symbolId: item.symbolId,
              kind: item.kind,
              symbol: symbol
                ? {
                    name: symbol.name,
                    kind: symbol.kind,
                    location: symbol.location,
                    scope: symbol.scope,
                    exportedAs: symbol.exportedAs,
                  }
                : null,
            };
          });
        const { total, returned, items } = page(args, matched);
        return {
          snapshotId: inventory.snapshotId,
          completeness: inventory.completeness,
          total,
          returned,
          findings: items,
        };
      }

      case 'callers': {
        const symbol = requiredString(args, 'symbol');
        const maxDepth = optionalNonNegativeInt(args, 'maxDepth');
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        return summarized(callers(inventory, symbol, maxDepth !== undefined ? { maxDepth } : {}));
      }

      case 'callees': {
        const symbol = requiredString(args, 'symbol');
        const maxDepth = optionalNonNegativeInt(args, 'maxDepth');
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        return summarized(callees(inventory, symbol, maxDepth !== undefined ? { maxDepth } : {}));
      }

      case 'reachability': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { directory, config, inventory } = getSnapshot(directoryArg, refresh);
        const paths = runReachabilityQuery(directory, inventory, config, args);
        const missing = paths.declarations.filter((item) => item.status === 'no-known-path');
        const readFrom = new Map(paths.indirectlyReferenced?.map((item) => [item.id, item.references]));
        return {
          snapshotId: paths.snapshotId,
          completeness: paths.completeness,
          diagnostics: diagnosticSummary(paths.diagnostics),
          entries: paths.entries,
          ...(paths.entrySymbols?.length ? { entrySymbols: paths.entrySymbols } : {}),
          ...(paths.entryOrigins?.length ? { entryOrigins: paths.entryOrigins } : {}),
          counts: {
            reachable: paths.declarations.length - missing.length,
            noKnownPath: missing.length,
            anonymousWithNoKnownPath: missing.filter(isAnonymous).length,
            readFromReachedCode: readFrom.size,
          },
          noKnownPath: missing
            .filter((item) => !isAnonymous(item))
            .map(({ id, name, location }) => ({
              id,
              name,
              location,
              ...(readFrom.has(id) ? { readFrom: readFrom.get(id) } : {}),
            })),
          ...(paths.unreachedFiles?.length ? { unreachedFiles: paths.unreachedFiles } : {}),
        };
      }

      case 'entry_path': {
        const symbol = requiredString(args, 'symbol');
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { directory, config, inventory } = getSnapshot(directoryArg, refresh);
        const paths = runReachabilityQuery(directory, inventory, config, args);
        const target = selectSymbol(inventory, symbol);
        const found = entryPath(paths, target.id);
        return {
          schemaVersion: inventory.schemaVersion,
          kind: 'entry-path' as const,
          snapshotId: paths.snapshotId,
          completeness: paths.completeness,
          diagnostics: diagnosticSummary(paths.diagnostics),
          entries: paths.entries,
          ...(paths.entrySymbols?.length ? { entrySymbols: paths.entrySymbols } : {}),
          ...(paths.entryOrigins?.length ? { entryOrigins: paths.entryOrigins } : {}),
          target,
          path: found,
        };
      }

      case 'change_impact': {
        const base = requiredString(args, 'base');
        const refresh = optionalBoolean(args, 'refresh') ?? true;
        const { directory, inventory } = getSnapshot(directoryArg, refresh);
        return summarized(changeImpact(directory, base, inventory));
      }

      case 'module_cycles': {
        const includeTypeOnly = optionalBoolean(args, 'includeTypeOnly') ?? false;
        const baselinePathArg = optionalString(args, 'baselinePath');
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { directory, inventory } = getSnapshot(directoryArg, refresh);
        const report = moduleCycles(inventory, { includeTypeOnly });
        return summarized(
          baselinePathArg !== undefined
            ? filterCyclesBaseline(report, loadBaselineReport(resolve(directory, baselinePathArg), 'module-cycles'))
            : report,
        );
      }

      case 'check_boundaries': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const baselinePathArg = optionalString(args, 'baselinePath');
        const { directory, config, inventory } = getSnapshot(directoryArg, refresh);
        const noCyclesArg = optionalBoolean(args, 'noCycles');
        const includeTypeOnlyCyclesArg = optionalBoolean(args, 'includeTypeOnlyCycles');
        let rulesArg: BoundaryRule[] | undefined;
        if (args.rules !== undefined) {
          if (!Array.isArray(args.rules)) throw new Error('Invalid argument "rules": expected an array.');
          rulesArg = args.rules.map((raw, i) => {
            if (!isRecord(raw)) throw new Error(`Invalid argument "rules[${i}]": expected an object.`);
            const ruleName = requiredString(raw, 'name');
            const from = optionalStringArray(raw, 'from');
            const disallow = optionalStringArray(raw, 'disallow');
            if (!from?.length)
              throw new Error(`Invalid argument "rules[${i}].from": expected a non-empty string array.`);
            if (!disallow?.length)
              throw new Error(`Invalid argument "rules[${i}].disallow": expected a non-empty string array.`);
            const allowTypeOnly = optionalBoolean(raw, 'allowTypeOnly');
            const message = optionalString(raw, 'message');
            return {
              name: ruleName,
              from,
              disallow,
              ...(allowTypeOnly !== undefined ? { allowTypeOnly } : {}),
              ...(message !== undefined ? { message } : {}),
            };
          });
        }
        const effective: BoundariesConfig = {
          ...(rulesArg !== undefined
            ? { rules: rulesArg }
            : config?.boundaries?.rules
              ? { rules: config.boundaries.rules }
              : {}),
          ...(noCyclesArg !== undefined
            ? { noCycles: noCyclesArg }
            : config?.boundaries?.noCycles !== undefined
              ? { noCycles: config.boundaries.noCycles }
              : {}),
          ...(includeTypeOnlyCyclesArg !== undefined
            ? { includeTypeOnlyCycles: includeTypeOnlyCyclesArg }
            : config?.boundaries?.includeTypeOnlyCycles !== undefined
              ? { includeTypeOnlyCycles: config.boundaries.includeTypeOnlyCycles }
              : {}),
        };
        if (!effective.rules?.length && !effective.noCycles) {
          throw new Error('No boundary rules provided or configured in code-inventory.json.');
        }
        const report = checkBoundaries(inventory, effective);
        return summarized(
          baselinePathArg !== undefined
            ? filterBoundariesBaseline(
                report,
                loadBaselineReport(resolve(directory, baselinePathArg), 'boundary-report'),
              )
            : report,
        );
      }

      case 'dependency_audit': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const baselinePathArg = optionalString(args, 'baselinePath');
        const { directory, config, inventory } = getSnapshot(directoryArg, refresh);
        const effectiveScan = mergeScanOptions(config, options.scanOptions);
        const report = dependencyAudit(directory, inventory, { scopes: effectiveScan.scopes });
        return summarized(
          baselinePathArg !== undefined
            ? filterDepsBaseline(report, loadBaselineReport(resolve(directory, baselinePathArg), 'dependency-audit'))
            : report,
        );
      }

      case 'module_graph': {
        const format = optionalString(args, 'format') ?? 'json';
        if (format !== 'json' && format !== 'mermaid' && format !== 'dot') {
          throw new Error(`Invalid argument "format": expected "json", "mermaid", or "dot".`);
        }
        const cyclesOnly = optionalBoolean(args, 'cyclesOnly') ?? false;
        const includeTypeOnly = optionalBoolean(args, 'includeTypeOnly') ?? false;
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        if (format === 'mermaid') {
          return {
            snapshotId: inventory.snapshotId,
            format,
            graph: fittingGraph(moduleGraphMermaid(inventory, { cyclesOnly, includeTypeOnly }), format),
          };
        }
        if (format === 'dot') {
          return {
            snapshotId: inventory.snapshotId,
            format,
            graph: fittingGraph(moduleGraphDot(inventory, { cyclesOnly, includeTypeOnly }), format),
          };
        }
        const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
        const cycleReport = moduleCycles(inventory, { includeTypeOnly });
        const cyclicFiles = new Set<string>();
        const cyclicPairs = new Set<string>();
        for (const cycle of cycleReport.cycles) {
          for (const file of cycle.files) cyclicFiles.add(file);
          for (const edge of cycle.edges) cyclicPairs.add(`${edge.from}\0${edge.to}`);
        }
        const nodes = (cyclesOnly ? [...cyclicFiles] : [...analyzed]).sort(compare);
        const edges = inventory.modules
          .filter((dep) => {
            if (!includeTypeOnly && dep.typeOnly) return false;
            if (!dep.resolvedFile || !analyzed.has(dep.location.file) || !analyzed.has(dep.resolvedFile)) return false;
            if (cyclesOnly && !cyclicPairs.has(`${dep.location.file}\0${dep.resolvedFile}`)) return false;
            return true;
          })
          .map((dep) => ({
            from: dep.location.file,
            to: dep.resolvedFile!,
            kind: dep.kind,
            specifier: dep.specifier,
            typeOnly: dep.typeOnly,
            location: dep.location,
          }))
          .sort(
            (a, b) =>
              compare(a.from, b.from) ||
              compare(a.to, b.to) ||
              a.location.start - b.location.start ||
              compare(a.kind, b.kind),
          );
        return {
          snapshotId: inventory.snapshotId,
          completeness: inventory.completeness,
          nodes,
          edges,
          cycles: cycleReport.cycles,
        };
      }

      case 'diff_inventories': {
        const beforePathArg = requiredString(args, 'beforePath');
        const afterPathArg = optionalString(args, 'afterPath');
        const baseDir = directoryArg !== undefined ? resolve(defaultRoot, directoryArg) : defaultRoot;
        const before = loadSavedInventory(resolve(baseDir, beforePathArg));
        const after =
          afterPathArg !== undefined
            ? loadSavedInventory(resolve(baseDir, afterPathArg))
            : getSnapshot(directoryArg, optionalBoolean(args, 'refresh') ?? false).inventory;
        return diffInventories(before, after);
      }

      case 'list_diagnostics': {
        const refresh = optionalBoolean(args, 'refresh') ?? false;
        const code = optionalString(args, 'code');
        const file = optionalString(args, 'file');
        const blockingOnly = optionalBoolean(args, 'blockingOnly') ?? false;
        const { inventory } = getSnapshot(directoryArg, refresh);
        const matched = inventory.diagnostics.filter(
          (item) =>
            (code === undefined || item.code === code) &&
            (file === undefined || !!item.location?.file.includes(file)) &&
            (!blockingOnly || isBlockingDiagnostic(item.code)),
        );
        const { total, returned, items } = page(args, matched);
        return {
          snapshotId: inventory.snapshotId,
          completeness: inventory.completeness,
          total,
          returned,
          diagnostics: items,
        };
      }

      case 'scaffold_config': {
        const target = directoryArg !== undefined ? resolve(defaultRoot, directoryArg) : defaultRoot;
        return withoutUnmatchedEntries(target, scaffoldConfig(target));
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  function handleMessage(rawLine: string): string | null {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return null;

    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return serializeError(null, -32700, 'Parse error: invalid JSON.');
    }

    // Protocol version 2025-03-26 lets a client send several messages at once.
    if (Array.isArray(message) && message.length) {
      const responses = message.map(respond).filter((response) => response !== null);
      return responses.length ? `[${responses.join(',')}]` : null;
    }
    return respond(message);
  }

  function respond(message: unknown): string | null {
    if (!isRecord(message)) {
      return serializeError(null, -32600, 'Invalid Request: expected a JSON object.');
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    if (hasId && !isValidId(message.id)) {
      return serializeError(null, -32600, 'Invalid Request: invalid "id" field.');
    }
    const id: JsonRpcId = hasId ? (message.id as JsonRpcId) : null;

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method.length === 0) {
      return serializeError(id, -32600, 'Invalid Request: expected JSON-RPC 2.0 request with a method.');
    }

    // Notifications omit "id" and must not receive a response.
    if (!hasId) {
      return null;
    }

    const params = message.params;
    if (params !== undefined && !isRecord(params)) {
      return serializeError(id, -32602, 'Invalid params: expected an object.');
    }

    switch (message.method) {
      case 'initialize': {
        const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
        const protocolVersion =
          requestedVersion !== undefined && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : DEFAULT_PROTOCOL_VERSION;
        return serializeResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'code-inventory',
            version: manifest.version,
          },
        });
      }

      case 'ping':
        return serializeResult(id, {});

      case 'tools/list':
        return serializeResult(id, { tools: TOOL_DEFINITIONS });

      case 'tools/call': {
        if (!params || typeof params.name !== 'string' || params.name.length === 0) {
          return serializeError(id, -32602, 'Invalid params: expected a tool name.');
        }
        if (!TOOL_PARAMETERS.has(params.name)) {
          return serializeError(id, -32602, `Unknown tool: ${params.name}`);
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
          return serializeError(id, -32602, 'Invalid params: "arguments" must be an object.');
        }
        const toolArgs = params.arguments ?? {};
        try {
          const result = executeTool(params.name, toolArgs);
          return serializeResult(id, {
            content: [{ type: 'text', text: toolText(result, TOOL_PARAMETERS.get(params.name)) }],
          });
        } catch (error) {
          return serializeResult(id, {
            content: [{ type: 'text', text: errorText(error instanceof Error ? error.message : String(error)) }],
            isError: true,
          });
        }
      }

      default:
        return serializeError(id, -32601, `Method not found: ${message.method}`);
    }
  }

  return {
    handleMessage,
    close,
    [Symbol.dispose](): void {
      close();
    },
  };
}

/** Attach an MCP server to process.stdin / process.stdout using newline-delimited JSON-RPC 2.0. */
export function runMcpStdio(options: McpServerOptions = {}): void {
  const server = createMcpServer(options);
  let buffer = '';

  const emit = (line: string): void => {
    const response = server.handleMessage(line);
    if (response !== null) {
      process.stdout.write(response + '\n');
    }
  };

  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') {
      server.close();
      return;
    }
    throw error;
  });

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      emit(line);
      newlineIndex = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    const trailing = buffer.replace(/\r$/, '');
    if (trailing.trim().length > 0) {
      emit(trailing);
    }
    server.close();
  });
  process.stdin.on('close', () => {
    server.close();
  });
  process.stdin.resume();
}
