import { version as tsVersion } from 'typescript';
import {
  API,
  IndexKind,
  ModuleKind,
  SymbolFlags,
  TypeFlags,
  flattenDiagnosticMessage,
  type AnyAPIRequestGenerator,
  type Checker,
  type CompilerOptions,
  type CreateSnapshotProgramParams,
  type Diagnostic as TSDiagnostic,
  type FileNotifications,
  type GeneratorReturn,
  type ModuleResolver,
  type Program,
  type ReconfigureSnapshotProgramParams,
  type ResolvedModule,
  type ResolutionMode,
  type Signature,
  type Snapshot,
  type Symbol as TSSymbol,
  type SyntheticProjectId,
  type Type,
} from 'typescript/sync';
import {
  NodeFlags,
  SyntaxKind,
  type BindingElement,
  type ClassLikeDeclaration,
  type Declaration,
  type BinaryExpression,
  type ElementAccessExpression,
  type Expression,
  type HeritageClause,
  type InterfaceDeclaration,
  type ModuleBody,
  type ModuleDeclaration,
  type Node,
  type NodeArray,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type PropertyAccessExpression,
  type ShorthandPropertyAssignment,
  type SourceFile,
  type Statement,
  type StringLiteralLikeNode,
  type __String,
} from 'typescript/ast';
import {
  canHaveModifiers,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAssignmentOperator,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isClassDeclaration,
  isClassExpression,
  isComputedPropertyName,
  isConditionalExpression,
  isConstructorDeclaration,
  isElementAccessExpression,
  isEnumDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isExpressionStatement,
  isExpressionWithTypeArguments,
  isExternalModuleReference,
  isForInStatement,
  isForOfStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportSpecifier,
  isImportTypeNode,
  isInterfaceDeclaration,
  isJsxAttribute,
  isJsxClosingElement,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isModuleBlock,
  isModuleDeclaration,
  isNamedImports,
  isNewExpression,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPrivateIdentifier,
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isQualifiedName,
  isReturnStatement,
  isSatisfiesExpression,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isSourceFile,
  isSpreadAssignment,
  isSpreadElement,
  isStatement,
  isStringLiteral,
  isTypeAliasDeclaration,
  isTypeAssertion,
  isTypeNode,
  isTypeQueryNode,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
} from 'typescript/ast/is';
import { createFileSystemLayer } from 'typescript/fs';
import { isBuiltin } from 'node:module';
import manifest from '../package.json' with { type: 'json' };
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { assignSfcOwners, loadProjects, projectOwners, fileRules } from './projects.ts';
import type { Project, ScanOptions } from './projects.ts';
import { compare, discover, hash, hashFile, normalizePath, portablePath, sourceExtension } from './discovery.ts';
import type { CodeSymbol, Diagnostic, Inventory, Location, ReferenceKind, SymbolKind } from './model.ts';
import { extractSfc, isSfcFile, SFC_VIRTUAL_TOKEN, stripVirtualSfcSuffixes, type ExtractedSfc } from './sfc.ts';

const SYNTHETIC_SFC_IMPORT_DIAGNOSTICS = new Set([1192, 2306, 2613]);

const limitations = [
  'References describe source occurrences, not execution counts or reachability.',
  'Public exports may have consumers outside the scanned root.',
  'Reflection, framework conventions, mutable aliases and runtime dispatch may hide usages.',
  'Default discovery omits dependency/build directories and does not follow symlinks.',
  'Each source file is counted in one project context; configuration-dependent alternatives may differ.',
  'Symbol IDs are snapshot-local and may change when source locations change.',
];

const javascriptDeclarations = new Map<string, string>([
  ['.js', '.d.ts'],
  ['.jsx', '.d.ts'],
  ['.mjs', '.d.mts'],
  ['.cjs', '.d.cts'],
]);

const BATCH_CHUNK_SIZE = 4096;

const aliasDeclarationKinds = new Set<SyntaxKind>([
  SyntaxKind.VariableDeclaration,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.ShorthandPropertyAssignment,
  SyntaxKind.BinaryExpression,
]);

/** Members that JavaScript itself calls, such as when a value is converted to a string or iterated. */
const runtimeMember = /^(?:\[Symbol\.\w+\]|(['"]?)(?:toString|toLocaleString|valueOf|toJSON)\1)$/;

const assignableKinds = new Set<SyntaxKind>([
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.ShorthandPropertyAssignment,
  SyntaxKind.MethodDeclaration,
]);

/** Writing to a member of an interface can also replace the member of whatever implements it. */
const writableKinds = new Set<SyntaxKind>([
  ...assignableKinds,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodSignature,
]);

/**
 * Most possible references to record for one interface member. Each call through it has one for every implementation, so
 * a common interface in a large project would otherwise need millions.
 */
const MAX_POSSIBLE_REFERENCES = 20_000;

const callableKinds = new Set<SymbolKind>(['function', 'method', 'constructor', 'class']);

type Access = 'read' | 'write' | 'readwrite';

interface Target {
  symbol: CodeSymbol;
  possible: boolean;
  accessor: boolean;
  /** The ID of the class whose member overrides or implements the one that the code names. */
  owner?: string | undefined;
}

function isStringLiteralLike(node: Node): node is StringLiteralLikeNode {
  return isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node);
}

function isGlobalAugmentation(node: Node): boolean {
  if (!isModuleDeclaration(node) || !isIdentifier(node.name) || node.name.text !== 'global') return false;
  if (node.keyword === SyntaxKind.NamespaceKeyword) return false;
  return !node.getChildren().some((child) => child.kind === SyntaxKind.ModuleKeyword);
}

function isCommonJsModuleExportsProperty(node: Node): boolean {
  const parent = node.parent;
  if (!parent || !isObjectLiteralExpression(parent)) return false;
  const assign = parent.parent;
  if (!assign || !isBinaryExpression(assign) || assign.operatorToken.kind !== SyntaxKind.EqualsToken) return false;
  if (assign.right !== parent) return false;
  const left = assign.left;
  return (
    isPropertyAccessExpression(left) &&
    isIdentifier(left.expression) &&
    left.expression.text === 'module' &&
    left.name.text === 'exports'
  );
}

function runBatch<G extends AnyAPIRequestGenerator>(api: API, generators: readonly G[]): GeneratorReturn<G>[] {
  if (!generators.length) return [];
  if (generators.length <= BATCH_CHUNK_SIZE) {
    return api.batch(...generators) as GeneratorReturn<G>[];
  }
  const results: GeneratorReturn<G>[] = [];
  for (let i = 0; i < generators.length; i += BATCH_CHUNK_SIZE) {
    const chunk = generators.slice(i, i + BATCH_CHUNK_SIZE);
    results.push(...(api.batch(...chunk) as GeneratorReturn<G>[]));
  }
  return results;
}

export interface Scanner {
  /** Run an incremental scan, reusing unchanged TypeScript ASTs and programs across calls. */
  scan(options?: { force?: boolean }): Inventory;
  /** Clear all cached snapshots, parsed source files, and TypeScript programs. */
  reset(): void;
  /** Release the underlying TypeScript compiler process and all cached resources. Idempotent. */
  close(): void;
  /** Dispose the scanner via `using scanner = createScanner(...)`. */
  [Symbol.dispose](): void;
}

interface IncrementalState {
  api: API | null;
  snapshot: Snapshot | null;
  programIds: Map<string, SyntheticProjectId>;
  resolvers: ModuleResolver[];
  resolvedJavaScriptProjects: Set<string>;
  projectConfigHashes: Map<string, string>;
  lastFileHashes: Map<string, string>;
  lastSfcVirtualPaths: Map<string, string>;
  lastSfcVirtualHashes: Map<string, string>;
  lastAuxSignature: string | null;
  lastInputSignature: string | null;
  lastInventory: Inventory | null;
  closed: boolean;
}

function createIncrementalState(): IncrementalState {
  return {
    api: null,
    snapshot: null,
    programIds: new Map(),
    resolvers: [],
    resolvedJavaScriptProjects: new Set(),
    projectConfigHashes: new Map(),
    lastFileHashes: new Map(),
    lastSfcVirtualPaths: new Map(),
    lastSfcVirtualHashes: new Map(),
    lastAuxSignature: null,
    lastInputSignature: null,
    lastInventory: null,
    closed: false,
  };
}

function closeApi(state: IncrementalState): void {
  try {
    state.api?.close();
  } catch {
    // Ignore errors while closing the API.
  }
  state.api = null;
}

function disposeIncrementalResources(state: IncrementalState): void {
  if (state.snapshot) {
    try {
      state.snapshot.dispose();
    } catch {
      // Ignore already-disposed snapshot errors.
    }
    state.snapshot = null;
  }
  for (const resolver of state.resolvers) {
    try {
      resolver.dispose();
    } catch {
      // Ignore already-disposed resolver errors.
    }
  }
  state.resolvers = [];
  state.programIds.clear();
  state.resolvedJavaScriptProjects.clear();
  state.projectConfigHashes.clear();
  state.lastFileHashes.clear();
  state.lastSfcVirtualPaths.clear();
  state.lastSfcVirtualHashes.clear();
  state.lastAuxSignature = null;
  state.lastInputSignature = null;
  state.lastInventory = null;
}

function auxiliarySignature(root: string, projects: readonly Project[], discoveredSet: Set<string>): string {
  const entries: string[] = [];
  const auxFiles = discover(root, (name) => name.endsWith('.json') || name === 'pnpm-workspace.yaml');
  for (const file of auxFiles) {
    try {
      entries.push(`a:${portablePath(root, file)}:${hashFile(file)}`);
    } catch {
      // Ignore files deleted mid-scan.
    }
  }
  const externalFiles = new Set<string>();
  for (const project of projects) {
    for (const file of project.files) {
      if (!discoveredSet.has(file)) externalFiles.add(file);
    }
  }
  for (const file of [...externalFiles].sort(compare)) {
    try {
      entries.push(`x:${portablePath(root, file)}:${hashFile(file)}`);
    } catch {
      entries.push(`x:${portablePath(root, file)}:missing`);
    }
  }
  for (const extra of ['node_modules', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    const target = resolve(root, extra);
    if (!existsSync(target)) continue;
    try {
      const stat = statSync(target);
      entries.push(`e:${extra}:${stat.mtimeMs}:${stat.size}`);
    } catch {
      // Ignore stat errors.
    }
  }
  return entries.join('\n');
}

/**
 * Create a reusable incremental scanner session for repeated scans of the same directory and options.
 * Reuses cached snapshots when no source, config, or manifest inputs changed, and reuses the native
 * TypeScript 7 compiler process and incremental Snapshot state when files are edited.
 * Call `close()` (or use `using scanner = createScanner(...)`) when finished.
 */
export function createScanner(rootDirectory: string, settings: ScanOptions = {}): Scanner {
  const state = createIncrementalState();

  function close(): void {
    if (state.closed) return;
    state.closed = true;
    disposeIncrementalResources(state);
    closeApi(state);
  }

  return {
    scan(scanOptions?: { force?: boolean }): Inventory {
      if (state.closed) throw new Error('Scanner has been closed.');
      const api = (state.api ??= openApi(rootDirectory));
      try {
        return runScan(rootDirectory, settings, api, state, Boolean(scanOptions?.force));
      } catch (error) {
        // The compiler process can be gone or hold half an update, so the next scan starts a new one.
        disposeIncrementalResources(state);
        closeApi(state);
        throw error;
      }
    },
    reset(): void {
      if (state.closed) return;
      disposeIncrementalResources(state);
    },
    close,
    [Symbol.dispose](): void {
      close();
    },
  };
}

/** The compiler looks up type packages from its working directory too, so tie that to the project, not the caller. */
function openApi(rootDirectory: string): API {
  return new API({ cwd: realpathSync(rootDirectory) });
}

/** Scan a project using the compiler API without emitting or executing project code. */
export function scan(rootDirectory: string, settings: ScanOptions = {}): Inventory {
  using api = openApi(rootDirectory);
  return runScan(rootDirectory, settings, api);
}

function resolveSfcModuleName(
  moduleName: string,
  containingDirectory: string,
  options: CompilerOptions,
  project: Project,
  root: string,
  sfcByRealPath: ReadonlyMap<string, ExtractedSfc>,
): { resolvedFileName: string } | undefined {
  if (!isSfcFile(moduleName)) return undefined;
  if (/^\.{1,2}\//.test(moduleName)) {
    const candidate = normalizePath(resolve(containingDirectory, moduleName));
    const found = sfcByRealPath.get(candidate);
    if (found) return { resolvedFileName: found.virtualPath };
    return undefined;
  }
  if (moduleName.startsWith('/')) {
    const candidate = normalizePath(moduleName);
    const found = sfcByRealPath.get(candidate);
    if (found) return { resolvedFileName: found.virtualPath };
    return undefined;
  }

  for (const candidate of aliasedPaths(moduleName, options, project, root)) {
    const found = sfcByRealPath.get(candidate);
    if (found) return { resolvedFileName: found.virtualPath };
  }
  return undefined;
}

/** The files that a module name can stand for according to `paths` in the project's configuration, best match first. */
function* aliasedPaths(
  moduleName: string,
  options: CompilerOptions,
  project: Project,
  root: string,
): Generator<string, void> {
  const paths = options.paths ?? {};
  const { pathsBasePath } = options as CompilerOptions & { pathsBasePath?: string };
  const base = pathsBasePath ?? (project.path ? dirname(project.path) : root);
  for (const target of paths[moduleName] ?? []) yield normalizePath(resolve(base, target));
  const wildcardKeys = Object.keys(paths)
    .filter((key) => key.split('*').length === 2)
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || compare(a, b));
  for (const key of wildcardKeys) {
    const [prefix, suffix] = key.split('*') as [string, string];
    if (
      moduleName.length < prefix.length + suffix.length ||
      !moduleName.startsWith(prefix) ||
      !moduleName.endsWith(suffix)
    )
      continue;
    const matched = moduleName.slice(prefix.length, moduleName.length - suffix.length);
    for (const target of paths[key] ?? []) {
      if (target.split('*').length <= 2)
        yield normalizePath(
          resolve(
            base,
            target.replaceAll('*', () => matched),
          ),
        );
    }
  }
}

/** TypeScript 7 removed `baseUrl`, which projects on older versions still use. `paths` can say the same. */
function withoutBaseUrl(options: CompilerOptions): CompilerOptions {
  const { baseUrl, ...rest } = options as CompilerOptions & { baseUrl?: string };
  if (!baseUrl) return options;
  const paths = Object.fromEntries(
    Object.entries(options.paths ?? {}).map(([key, targets]) => [
      key,
      targets.map((target) => normalizePath(resolve(baseUrl, target))),
    ]),
  );
  return { ...rest, paths: { ...paths, '*': [...(paths['*'] ?? []), `${normalizePath(baseUrl)}/*`] } };
}

interface PreparedProject {
  project: Project;
  projectKey: string;
  rootNames: string[];
  options: CompilerOptions;
  resolver: ModuleResolver | undefined;
  resolvedJsFlag: { value: boolean };
}

function lineAndColumnFromText(fileName: string, offset: number): { line: number; column: number } {
  try {
    const text = readFileSync(fileName, 'utf8');
    let line = 1;
    let lastLineStart = 0;
    const limit = Math.min(offset, text.length);
    for (let i = 0; i < limit; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) {
        line++;
        lastLineStart = i + 1;
      } else if (ch === 13) {
        line++;
        if (i + 1 < limit && text.charCodeAt(i + 1) === 10) i++;
        lastLineStart = i + 1;
      }
    }
    return { line, column: limit - lastLineStart + 1 };
  } catch {
    return { line: 1, column: 1 };
  }
}

function runScan(
  rootDirectory: string,
  settings: ScanOptions,
  api: API,
  state?: IncrementalState,
  force = false,
): Inventory {
  const rawRoot = realpathSync(rootDirectory);
  const root = normalizePath(rawRoot);
  const discovered = discover(root);
  const discoveredSet = new Set(discovered);
  const rules = fileRules(settings);
  const projects = loadProjects(root, settings.projects, api);
  const fileRecords = discovered.map((path) => ({
    path: portablePath(root, path),
    hash: hashFile(path),
    status: 'excluded' as const,
    reason: rules.excluded(portablePath(root, path))
      ? ('scan-exclude' as const)
      : /\.d\.[cm]?ts$/.test(path)
        ? ('declaration-file' as const)
        : ('project-config' as const),
  }));
  const auxSig = state ? auxiliarySignature(root, projects.ordered, discoveredSet) : null;
  const inputSignature = state
    ? hash(
        JSON.stringify({
          files: fileRecords,
          entries: projects.entries.map((path) => portablePath(root, path)),
          projects: projects.ordered.flatMap((project) => (project.path ? [portablePath(root, project.path)] : [])),
          inputs: projects.inputs,
          aux: auxSig,
          skipTypecheck: Boolean(settings.skipTypecheck),
        }),
      )
    : null;
  if (
    state &&
    !force &&
    inputSignature !== null &&
    state.lastInputSignature === inputSignature &&
    state.lastInventory
  ) {
    return state.lastInventory;
  }
  const owners = projectOwners(projects.ordered);
  const diagnostics: Diagnostic[] = [];
  const configPath = projects.entries[0];
  const symbols: CodeSymbol[] = [];
  const eligible = new Set(
    discovered.filter((path) => !rules.excluded(portablePath(root, path)) && !/\.d\.[cm]?ts$/.test(path)),
  );
  const analyzed = new Set<string>();
  const inventory: Inventory = {
    schemaVersion: 1,
    analyzer: { name: 'code-inventory', version: manifest.version, compilerVersion: tsVersion },
    snapshotId: '',
    config: {
      path: configPath ? portablePath(root, configPath) : null,
      hash: configPath ? hashFile(configPath) : null,
      entries: projects.entries.map((path) => portablePath(root, path)),
      projects: projects.ordered.flatMap((project) => (project.path ? [portablePath(root, project.path)] : [])),
      inputs: projects.inputs,
    },
    completeness: 'complete',
    files: fileRecords,
    symbols,
    references: [],
    modules: [],
    exports: [],
    diagnostics,
    limitations,
  };

  const skipTypecheck = Boolean(settings.skipTypecheck);
  const configInputsHash = state ? hash(JSON.stringify(projects.inputs)) : '';
  const sfcByRealPath = new Map<string, ExtractedSfc>();
  const sfcRealByVirtualPath = new Map<string, string>();
  const toRealPath = (fileName: string): string => {
    const normalized = normalizePath(fileName);
    return sfcRealByVirtualPath.get(normalized) ?? normalized;
  };
  const toPortableRealPath = (fileName: string): string => portablePath(root, toRealPath(fileName));

  for (const diagnostic of projects.diagnostics) addCompilerDiagnostic(diagnostic);

  // Identify analyzed JS files that have a sibling .d.ts/.d.mts/.d.cts declaration file.
  const jsWithAdjacentDeclaration = new Set<string>();
  const jsByDeclaration = new Map<string, string>();
  const eligibleSfcFiles: string[] = [];
  for (const file of eligible) {
    if (isSfcFile(file)) {
      eligibleSfcFiles.push(file);
      continue;
    }
    const ext = extname(file).toLowerCase();
    const declExt = javascriptDeclarations.get(ext);
    if (!declExt) continue;
    const declPath = file.slice(0, -ext.length) + declExt;
    if (!existsSync(declPath)) continue;
    jsWithAdjacentDeclaration.add(file);
    if (!jsByDeclaration.has(declPath)) jsByDeclaration.set(declPath, file);
  }

  // Extract script blocks from eligible SFC files only when SFC files are present (zero overhead otherwise).
  const sfcByProject = eligibleSfcFiles.length
    ? assignSfcOwners(projects.ordered, eligibleSfcFiles, owners)
    : new Map<Project, string[]>();
  const currentSfcVirtualPaths = new Map<string, string>();
  const currentSfcVirtualHashes = new Map<string, string>();
  if (eligibleSfcFiles.length > 0) {
    for (const file of eligibleSfcFiles) {
      const extracted = extractSfc(file, readFileSync(file, 'utf8'));
      sfcByRealPath.set(file, extracted);
      sfcRealByVirtualPath.set(extracted.virtualPath, file);
      currentSfcVirtualPaths.set(file, extracted.virtualPath);
      if (state) currentSfcVirtualHashes.set(extracted.virtualPath, hash(extracted.virtualText));
    }
  }

  const prepared: PreparedProject[] = [];
  const newResolvers: ModuleResolver[] = [];
  const activeProjectKeys = new Set<string>();
  let anyConfigChanged = false;

  for (const project of projects.ordered) {
    const baseFiles = project.path
      ? [...project.files].filter((path) => eligible.has(path) || /\.d\.[cm]?ts$/.test(path))
      : [...eligible].filter((path) => !isSfcFile(path));
    const ownedSfcs = sfcByProject.get(project) ?? [];
    const rootNames = [...baseFiles, ...ownedSfcs.map((sfcFile) => sfcByRealPath.get(sfcFile)!.virtualPath)];
    if (!rootNames.length) continue;
    const projectKey = project.path ?? '<default>';
    activeProjectKeys.add(projectKey);
    if (state) {
      if (state.projectConfigHashes.get(projectKey) !== configInputsHash) {
        anyConfigChanged = true;
        state.resolvedJavaScriptProjects.delete(projectKey);
      }
      state.projectConfigHashes.set(projectKey, configInputsHash);
    }
    const options: CompilerOptions = {
      ...withoutBaseUrl(project.options),
      noEmit: true,
      allowJs: true,
      checkJs: false,
      skipLibCheck: true,
      types: project.options.types ?? [],
      traceResolution: false,
    };
    const projectHasJsDecl =
      jsWithAdjacentDeclaration.size > 0 &&
      baseFiles.some((file) => jsWithAdjacentDeclaration.has(file) || jsByDeclaration.has(file));
    const resolvedJsFlag = {
      value: Boolean(state && projectHasJsDecl && state.resolvedJavaScriptProjects.has(projectKey)),
    };
    let resolver: ModuleResolver | undefined;
    if (projectHasJsDecl || sfcByRealPath.size > 0) {
      const baseResolver = api.createModuleResolver(options);
      newResolvers.push(baseResolver);
      let cachedSnapshot: unknown;
      const baseResolutionCache = new Map<string, ReturnType<ModuleResolver['resolveModuleName']>['resolvedModule']>();
      resolver = api.createModuleResolver(options, {
        resolveModuleName(moduleName, containingDirectory, resolutionMode, cbOptions) {
          if (sfcByRealPath.size > 0 && isSfcFile(moduleName)) {
            const sfcMatch = resolveSfcModuleName(
              moduleName,
              containingDirectory,
              options,
              project,
              root,
              sfcByRealPath,
            );
            if (sfcMatch) return sfcMatch;
          }
          if (projectHasJsDecl && /^\.{1,2}\//.test(moduleName)) {
            const ext = extname(moduleName).toLowerCase();
            if (javascriptDeclarations.has(ext)) {
              const candidate = normalizePath(resolve(containingDirectory, moduleName));
              if (jsWithAdjacentDeclaration.has(candidate)) {
                resolvedJsFlag.value = true;
                return { resolvedFileName: candidate };
              }
            }
          }
          if (cbOptions.snapshot !== cachedSnapshot) {
            cachedSnapshot = cbOptions.snapshot;
            baseResolutionCache.clear();
          }
          const cacheKey = `${resolutionMode ?? ''}\0${containingDirectory}\0${moduleName}`;
          let resolved: ReturnType<ModuleResolver['resolveModuleName']>['resolvedModule'];
          if (baseResolutionCache.has(cacheKey)) {
            resolved = baseResolutionCache.get(cacheKey);
          } else {
            resolved = baseResolver.resolveModuleName(
              moduleName,
              containingDirectory,
              resolutionMode,
              cbOptions,
            ).resolvedModule;
            baseResolutionCache.set(cacheKey, resolved);
          }
          if (!resolved) return undefined;
          return {
            resolvedFileName: resolved.resolvedFileName,
            ...(resolved.originalPath ? { originalPath: resolved.originalPath } : {}),
            ...(resolved.packageId ? { packageId: resolved.packageId } : {}),
          };
        },
      });
      newResolvers.push(resolver);
    }
    prepared.push({ project, projectKey, rootNames, options, resolver, resolvedJsFlag });
  }

  // Build current file hash map for incremental FileNotifications.
  const currentFileHashes = new Map<string, string>();
  if (state) {
    for (let i = 0; i < discovered.length; i++) {
      currentFileHashes.set(discovered[i]!, fileRecords[i]!.hash);
    }
  }

  const typeExports: Inventory['exports'] = [];
  let snapshot: Snapshot | null = null;
  let oldResolversToDispose: ModuleResolver[] = [];

  try {
    if (prepared.length > 0) {
      if (state && state.snapshot) {
        const reconfigurePrograms: ReconfigureSnapshotProgramParams[] = [];
        const createPrograms: CreateSnapshotProgramParams[] = [];
        const createdKeys: string[] = [];
        const removePrograms: SyntheticProjectId[] = [];

        for (const [key, id] of state.programIds) {
          if (!activeProjectKeys.has(key)) {
            removePrograms.push(id);
            state.programIds.delete(key);
            state.resolvedJavaScriptProjects.delete(key);
            state.projectConfigHashes.delete(key);
          }
        }

        for (const item of prepared) {
          const existingId = state.programIds.get(item.projectKey);
          const programOpts = {
            ...(item.project.references.length ? { projectReferences: item.project.references } : {}),
            ...(item.resolver ? { moduleResolver: item.resolver } : {}),
          };
          if (existingId) {
            reconfigurePrograms.push({
              id: existingId,
              rootFiles: item.rootNames,
              compilerOptions: item.options,
              options: programOpts,
            });
          } else {
            createPrograms.push({
              rootFiles: item.rootNames,
              compilerOptions: item.options,
              options: programOpts,
            });
            createdKeys.push(item.projectKey);
          }
        }

        let fileNotifications: FileNotifications | undefined;
        const fullInvalidation = force || anyConfigChanged || state.lastAuxSignature !== auxSig;
        if (fullInvalidation) {
          fileNotifications = { invalidateAll: true };
        } else {
          const created: string[] = [];
          const changed: string[] = [];
          const deleted: string[] = [];
          for (const [file, fileHash] of currentFileHashes) {
            if (isSfcFile(file)) continue;
            const prev = state.lastFileHashes.get(file);
            if (prev === undefined) created.push(file);
            else if (prev !== fileHash) changed.push(file);
          }
          for (const file of state.lastFileHashes.keys()) {
            if (isSfcFile(file)) continue;
            if (!currentFileHashes.has(file)) deleted.push(file);
          }
          if (created.length || changed.length || deleted.length) {
            fileNotifications = {
              ...(created.length ? { created } : {}),
              ...(changed.length ? { changed } : {}),
              ...(deleted.length ? { deleted } : {}),
            };
          }
        }

        let sfcFileSystem: ReturnType<typeof createFileSystemLayer> | undefined;
        if (sfcByRealPath.size > 0 || state.lastSfcVirtualPaths.size > 0) {
          const updatedEntries: [string, string][] = [];
          const removedPaths: string[] = [];
          const activeVirtuals = new Set(currentSfcVirtualPaths.values());

          for (const prevVirtual of state.lastSfcVirtualPaths.values()) {
            if (!activeVirtuals.has(prevVirtual)) removedPaths.push(prevVirtual);
          }
          for (const extracted of sfcByRealPath.values()) {
            const nextHash = currentSfcVirtualHashes.get(extracted.virtualPath);
            if (fullInvalidation || state.lastSfcVirtualHashes.get(extracted.virtualPath) !== nextHash) {
              updatedEntries.push([extracted.virtualPath, extracted.virtualText]);
            }
          }
          if (updatedEntries.length > 0 || removedPaths.length > 0) {
            sfcFileSystem = createFileSystemLayer(updatedEntries, removedPaths.length ? { removedPaths } : undefined);
          }
        }

        // The compiler crashes when one update both creates and removes programs.
        if (createPrograms.length && removePrograms.length) {
          const removed = state.snapshot.update({ removePrograms });
          state.snapshot.dispose();
          state.snapshot = removed;
          removePrograms.length = 0;
        }
        const prevSnapshot = state.snapshot;
        const nextSnapshot = prevSnapshot.update({
          ...(fileNotifications ? { fileNotifications } : {}),
          ...(sfcFileSystem ? { fileSystem: sfcFileSystem } : {}),
          ...(reconfigurePrograms.length ? { reconfigurePrograms } : {}),
          ...(createPrograms.length ? { createPrograms } : {}),
          ...(removePrograms.length ? { removePrograms } : {}),
        });
        prevSnapshot.dispose();
        state.snapshot = nextSnapshot;
        snapshot = nextSnapshot;

        const newlyCreated = nextSnapshot.operation.createdPrograms ?? [];
        for (let i = 0; i < createdKeys.length; i++) {
          const prog = newlyCreated[i];
          if (prog) state.programIds.set(createdKeys[i]!, prog.id);
        }
        oldResolversToDispose = state.resolvers;
        state.resolvers = newResolvers;
      } else {
        const createPrograms: CreateSnapshotProgramParams[] = prepared.map((item) => ({
          rootFiles: item.rootNames,
          compilerOptions: item.options,
          options: {
            ...(item.project.references.length ? { projectReferences: item.project.references } : {}),
            ...(item.resolver ? { moduleResolver: item.resolver } : {}),
          },
        }));
        const sfcFileSystem =
          sfcByRealPath.size > 0
            ? createFileSystemLayer(
                [...sfcByRealPath.values()].map((extracted) => [extracted.virtualPath, extracted.virtualText] as const),
              )
            : undefined;
        snapshot = api.createSnapshot({
          ...(sfcFileSystem ? { fileSystem: sfcFileSystem } : {}),
          createPrograms,
        });
        const createdPrograms = snapshot.operation.createdPrograms ?? [];
        if (state) {
          state.snapshot = snapshot;
          for (let i = 0; i < prepared.length; i++) {
            const item = prepared[i]!;
            state.programIds.set(item.projectKey, createdPrograms[i]!.id);
          }
          state.resolvers = newResolvers;
        }
      }

      // Dispose superseded resolvers from the previous snapshot now that prevSnapshot is disposed.
      for (const oldResolver of oldResolversToDispose) {
        try {
          oldResolver.dispose();
        } catch {
          // Ignore disposal errors.
        }
      }
      oldResolversToDispose = [];

      // Collect declarations from every project first, because a package can implement another package's interface.
      const shared: SharedMembers = {
        implementations: new Map(),
        reassigned: new Set(),
        external: new Set(),
        bases: new Map(),
        superclasses: new Map(),
        unknownBases: new Set(),
        relatives: new Map(),
        augmentations: new Map(),
        accessors: new Map(),
        recorded: new Map(),
        linked: new Set(),
      };
      const link: (() => void)[] = [];
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i]!;
        const program = state
          ? snapshot.getProgram(state.programIds.get(item.projectKey)!)!
          : snapshot.operation.createdPrograms![i]!;
        const linkReferences = analyze(item, program, snapshot, {
          api,
          root,
          owners,
          eligible,
          sfcByRealPath,
          toRealPath,
          toPortableRealPath,
          jsWithAdjacentDeclaration,
          jsByDeclaration,
          analyzed,
          rules,
          skipTypecheck,
          inventory,
          shared,
          typeExports,
          addCompilerDiagnostic,
        });
        link.push(() => {
          linkReferences();
          if (!state) return;
          if (item.resolvedJsFlag.value) state.resolvedJavaScriptProjects.add(item.projectKey);
          else state.resolvedJavaScriptProjects.delete(item.projectKey);
        });
      }
      for (const symbol of symbols) if (shared.external.has(symbol.id)) symbol.externalContract = true;
      // Assigning to a member of an interface or base class can replace every implementation of it.
      for (const key of shared.reassigned) {
        for (const derived of shared.implementations.get(key)?.keys() ?? []) shared.reassigned.add(derived);
      }
      for (const linkProject of link) linkProject();
    } else if (state && state.snapshot) {
      disposeIncrementalResources(state);
    }
  } finally {
    if (!state) {
      if (snapshot) {
        try {
          snapshot.dispose();
        } catch {
          // Ignore disposal errors.
        }
      }
      for (const resolver of newResolvers) {
        try {
          resolver.dispose();
        } catch {
          // Ignore disposal errors.
        }
      }
    } else {
      for (const oldResolver of oldResolversToDispose) {
        try {
          oldResolver.dispose();
        } catch {
          // Ignore disposal errors.
        }
      }
    }
  }

  if (skipTypecheck) {
    diagnostics.push({
      code: 'typecheck-skipped',
      message: 'Semantic type checking was skipped (--skip-typecheck); compiler type diagnostics are omitted.',
      location: null,
    });
  }
  const byId = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  for (const entry of [...inventory.exports, ...typeExports]) {
    if (entry.targetId) byId.get(entry.targetId)?.exportedAs.push(entry.file + '#' + entry.name);
  }
  for (const file of inventory.files) {
    if (analyzed.has(file.path)) {
      file.status = 'analyzed';
      file.reason = null;
      const owner = owners.get(normalizePath(resolve(root, file.path)))?.path;
      if (owner) file.project = portablePath(root, owner);
    }
  }
  symbols.sort((a, b) => compare(a.id, b.id));
  for (const symbol of symbols) symbol.exportedAs.sort(compare);
  inventory.references.sort(
    (a, b) =>
      compare(a.location.file, b.location.file) ||
      a.location.start - b.location.start ||
      compare(a.kind, b.kind) ||
      compare(a.targetId, b.targetId),
  );
  inventory.exports.sort((a, b) => compare(`${a.file}:${a.name}`, `${b.file}:${b.name}`));
  diagnostics.sort(
    (a, b) =>
      compare(a.location?.file ?? '', b.location?.file ?? '') ||
      (a.location?.start ?? 0) - (b.location?.start ?? 0) ||
      compare(a.code, b.code),
  );
  inventory.completeness = diagnostics.length ? 'partial' : 'complete';
  inventory.snapshotId = hash(JSON.stringify(inventory));
  if (state) {
    state.lastFileHashes = currentFileHashes;
    state.lastSfcVirtualPaths = currentSfcVirtualPaths;
    state.lastSfcVirtualHashes = currentSfcVirtualHashes;
    state.lastAuxSignature = auxSig;
    state.lastInputSignature = inputSignature;
    state.lastInventory = inventory;
  }
  return inventory;

  function addCompilerDiagnostic(diagnostic: TSDiagnostic): void {
    const rawMessage = flattenDiagnosticMessage(diagnostic, '\n');
    if (SYNTHETIC_SFC_IMPORT_DIAGNOSTICS.has(diagnostic.code) && rawMessage.includes(SFC_VIRTUAL_TOKEN)) {
      return;
    }
    let at: Location | null = null;
    if (diagnostic.fileName) {
      const realFileName = toRealPath(diagnostic.fileName);
      // Astro frontmatter can return a response from its top level.
      if (diagnostic.code === 1108 && realFileName.endsWith('.astro')) return;
      const pos = diagnostic.startPosition
        ? { line: diagnostic.startPosition.line + 1, column: diagnostic.startPosition.character + 1 }
        : lineAndColumnFromText(realFileName, diagnostic.pos);
      at = {
        file: portablePath(root, realFileName),
        start: diagnostic.pos,
        end: diagnostic.end,
        line: pos.line,
        column: pos.column,
      };
    }
    let message = rawMessage.replaceAll(root, '.');
    if (rawRoot !== root) message = message.replaceAll(rawRoot, '.');
    message = stripVirtualSfcSuffixes(message);
    diagnostics.push({
      code: `TS${diagnostic.code}`,
      message,
      location: at,
    });
  }
}

/**
 * What a class or object member runs when it is read (or called) and when it is written. Both are undefined for members
 * without code of their own, such as abstract methods, which still link an interface to the subclasses below them.
 */
interface Member {
  read: CodeSymbol | undefined;
  write: CodeSymbol | undefined;
  /** The ID of the class that declares the member. */
  owner: string | undefined;
}

/**
 * Visit a tree in source order. `visit` returns the context for the node's children. The walk keeps its own stack, because
 * generated code can nest deeper than the call stack allows.
 */
function walk<Context>(root: Node, context: Context, visit: (node: Node, context: Context) => Context): void {
  const stack = [{ node: root, context }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const inner = visit(next.node, next.context);
    const children: typeof stack = [];
    next.node.forEachChild((node) => {
      children.push({ node, context: inner });
    });
    while (children.length) stack.push(children.pop()!);
  }
}

/** An object literal and a type that the code around it asks for. */
interface Expected {
  literal: ObjectLiteralExpression;
  type: Type;
}

/** What the declarations of one project say about members of another, with members identified by file and position. */
interface SharedMembers {
  /** For each interface or base-class member, the members that implement or override it. */
  implementations: Map<string, Map<string, Member>>;
  /** Properties that code outside the tests assigns after they are declared. */
  reassigned: Set<string>;
  /** IDs of members that code outside the analyzed source calls, found by any project. */
  external: Set<string>;
  /** The classes and interfaces that each class or interface extends or implements, by ID. */
  bases: Map<string, Set<string>>;
  /** The class that each class extends, by ID. */
  superclasses: Map<string, string>;
  /** IDs of classes and interfaces with a base that can't be tied to a declaration, such as `extends Mixin(Base)`. */
  unknownBases: Set<string>;
  /** For each class, those that one of its instances can also belong to. */
  relatives: Map<string, Set<string>>;
  /** Interfaces that another project merges into the interface with this ID, as in a module augmentation. */
  augmentations: Map<string, CodeSymbol[]>;
  /** Getters and setters by symbol ID. */
  accessors: Map<string, 'get' | 'set'>;
  /** Recorded possible references for each first target, to keep their number in check. */
  recorded: Map<string, number>;
  /** Possible targets that have a reference already. A call is never cut short before all of its targets do. */
  linked: Set<string>;
}

interface AnalysisContext {
  api: API;
  root: string;
  owners: Map<string, Project>;
  eligible: Set<string>;
  sfcByRealPath: ReadonlyMap<string, ExtractedSfc>;
  toRealPath(fileName: string): string;
  toPortableRealPath(fileName: string): string;
  jsWithAdjacentDeclaration: Set<string>;
  /** The JavaScript file that each of those declaration files describes. */
  jsByDeclaration: Map<string, string>;
  analyzed: Set<string>;
  rules: ReturnType<typeof fileRules>;
  skipTypecheck: boolean;
  inventory: Inventory;
  shared: SharedMembers;
  /** Export names of types that merge with an exported class, function or variable. */
  typeExports: Inventory['exports'];
  addCompilerDiagnostic(diagnostic: TSDiagnostic): void;
}

/** Collect a project's declarations. The returned function links references to them and reports diagnostics. */
function analyze(
  prepared: PreparedProject,
  program: Program<SyntheticProjectId>,
  snapshot: Snapshot,
  {
    api,
    root,
    owners,
    eligible,
    sfcByRealPath,
    toRealPath,
    toPortableRealPath,
    jsWithAdjacentDeclaration,
    jsByDeclaration,
    analyzed,
    rules,
    skipTypecheck,
    inventory,
    shared,
    typeExports,
    addCompilerDiagnostic,
  }: AnalysisContext,
): () => void {
  const { project, rootNames, options, resolvedJsFlag } = prepared;
  const { symbols, diagnostics } = inventory;
  const checker: Checker = program.getProject().checker;

  // Phase 1: Batch-fetch all eligible SourceFiles.
  const eligibleFileNames = program
    .getSourceFileNames()
    .filter((fileName) => eligible.has(toRealPath(fileName)))
    .sort((a, b) => compare(toRealPath(a), toRealPath(b)));

  const fetchedFiles = runBatch(
    api,
    eligibleFileNames.map((fileName) => program.getSourceFile.gen(fileName)),
  );
  const sources = fetchedFiles.filter((sf): sf is SourceFile => sf !== undefined);
  const sourcePathKeys = new Set(sources.map((source) => source.path));
  const constructors = new Map<string, CodeSymbol>();
  const classNodes = new Map<string, ClassLikeDeclaration>();
  const byNode = new Map<Node, CodeSymbol>();
  const bySymbol = new Map<TSSymbol, CodeSymbol>();
  const owned = sources.filter((source) => {
    const fileName = toRealPath(source.fileName);
    if (!owners.has(fileName)) owners.set(fileName, project);
    return owners.get(fileName) === project;
  });

  const ownedSources = new Set(owned);

  // Per-program batched lookup caches.
  const symbolAtLocationCache = new Map<Node, TSSymbol | undefined>();
  const shorthandValueCache = new Map<Node, TSSymbol | undefined>();
  const canonicalCache = new Map<TSSymbol, TSSymbol | undefined>();
  const elementPropertyCache = new Map<ElementAccessExpression, TSSymbol | undefined>();
  const bindingPropertyCache = new Map<BindingElement, TSSymbol | undefined>();
  const resolvedSignatureCache = new Map<Node, Signature>();
  const resolvedModuleCache = new Map<StringLiteralLikeNode, ResolvedModule | undefined>();
  const ambientModules = new Set<StringLiteralLikeNode>();

  function getCachedSymbolAtLocation(node: Node): TSSymbol | undefined {
    if (symbolAtLocationCache.has(node)) return symbolAtLocationCache.get(node);
    const sym = checker.getSymbolAtLocation(node);
    symbolAtLocationCache.set(node, sym);
    return sym;
  }

  function batchSymbolsAtLocations(nodes: readonly Node[]): void {
    const missing: Node[] = [];
    const seen = new Set<Node>();
    for (const node of nodes) {
      if (!symbolAtLocationCache.has(node) && !seen.has(node)) {
        seen.add(node);
        missing.push(node);
      }
    }
    if (!missing.length) return;
    const results = checker.getSymbolAtLocation(missing);
    for (let i = 0; i < missing.length; i++) {
      symbolAtLocationCache.set(missing[i]!, results[i]);
    }
  }

  function batchCanonical(syms: Iterable<TSSymbol | undefined>): void {
    const aliases: TSSymbol[] = [];
    const seen = new Set<TSSymbol>();
    for (const sym of syms) {
      if (!sym || !(sym.flags & SymbolFlags.Alias) || canonicalCache.has(sym) || seen.has(sym)) continue;
      seen.add(sym);
      aliases.push(sym);
    }
    if (!aliases.length) return;
    const aliasedResults = runBatch(
      api,
      aliases.map((sym) => checker.getAliasedSymbol.gen(sym)),
    );
    for (let i = 0; i < aliases.length; i++) {
      const target = aliasedResults[i]!;
      canonicalCache.set(aliases[i]!, checker.isUnknownSymbol(target) ? undefined : target);
    }
  }

  /** What a declaration in `codec.d.ts` stands for in the `codec.js` next to it. */
  const describedSymbols = new Map<TSSymbol, TSSymbol>();
  /** The same for members of interfaces, which other objects can implement too. */
  const describedMembers: { property: TSSymbol; member: TSSymbol }[] = [];

  /** The symbol behind imports and other aliases, in JavaScript code rather than in its declaration file. */
  function canonical(symbol: TSSymbol | undefined): TSSymbol | undefined {
    const actual = withoutAlias(symbol);
    return actual && (describedSymbols.get(actual) ?? actual);
  }

  function withoutAlias(symbol: TSSymbol | undefined): TSSymbol | undefined {
    if (!symbol) return undefined;
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol;
    if (canonicalCache.has(symbol)) return canonicalCache.get(symbol);
    const aliased = checker.getAliasedSymbol(symbol);
    const resolved = checker.isUnknownSymbol(aliased) ? undefined : aliased;
    canonicalCache.set(symbol, resolved);
    return resolved;
  }

  /**
   * Match the exports of `codec.d.ts`, and the members of its classes, to those of `codec.js` by name. Imports find the
   * declaration file, which has the better types, but the code that runs is in the JavaScript file.
   */
  function matchDeclarationFiles(): void {
    if (!jsByDeclaration.size) return;
    const files = new Map(program.getSourceFileNames().map((fileName) => [toRealPath(fileName), fileName]));
    const pairs = [...jsByDeclaration].flatMap(([declarationPath, jsPath]) => {
      const declaration = files.get(declarationPath);
      const js = files.get(jsPath);
      return declaration && js ? [{ declaration, js }] : [];
    });
    if (!pairs.length) return;
    const modules = checker.getSymbolOfSourceFile(pairs.flatMap(({ declaration, js }) => [declaration, js]));
    const exported = runBatch(
      api,
      modules.flatMap((symbol) => (symbol ? [symbol.getExports.gen()] : [])),
    );
    const tables = modules.map((symbol) => (symbol ? exported.shift()! : undefined));
    batchCanonical(tables.flatMap((table) => [...(table?.values() ?? [])]));
    const matched: { described: TSSymbol; actual: TSSymbol }[] = [];
    for (let i = 0; i < pairs.length; i++) {
      const described = tables[2 * i];
      const actual = tables[2 * i + 1];
      if (!described || !actual) continue;
      for (const [name, symbol] of described) {
        // `export default create` can describe `module.exports = create`.
        const other = actual.get(name) ?? (name === 'default' ? actual.get('export=' as __String) : undefined);
        const from = withoutAlias(symbol);
        const to = withoutAlias(other);
        if (!from || !to || from === to || describedSymbols.has(from)) continue;
        if (from.declarations.some((handle) => sourcePathKeys.has(handle.path))) continue;
        describedSymbols.set(from, to);
        matched.push({ described: from, actual: to });
      }
    }
    matchMembers(matched);
  }

  function matchMembers(matched: readonly { described: TSSymbol; actual: TSSymbol }[]): void {
    if (!matched.length) return;
    const types = checker.getTypeOfSymbol(matched.flatMap(({ described, actual }) => [described, actual]));
    const prototypes = runBatch(
      api,
      types.map((type) => checker.getPropertyOfType.gen(type, 'prototype')),
    );
    const instances = types.flatMap((_, i) => {
      const prototype = prototypes[i % 2 ? i - 1 : i] && prototypes[i % 2 ? i : i + 1] ? prototypes[i] : undefined;
      return prototype ? [prototype] : [];
    });
    const all = [...types, ...(instances.length ? checker.getTypeOfSymbol(instances) : [])];
    const properties = runBatch(
      api,
      all.map((type) => checker.getPropertiesOfType.gen(type)),
    );
    for (let i = 0; i < all.length; i += 2) {
      const actual = new Map(properties[i + 1]!.map((property) => [property.name, property]));
      for (const property of properties[i]!) {
        const member = actual.get(property.name);
        if (!member || member === property || property.name === 'prototype' || describedSymbols.has(property)) continue;
        if (!property.declarations.length || property.declarations.some((handle) => sourcePathKeys.has(handle.path)))
          continue;
        if (!member.declarations.some((handle) => sourcePathKeys.has(handle.path))) continue;
        const shareable = property.declarations.some(
          ({ kind }) => kind === SyntaxKind.PropertySignature || kind === SyntaxKind.MethodSignature,
        );
        if (shareable) describedMembers.push({ property, member });
        else describedSymbols.set(property, member);
      }
    }
  }

  function location(node: Node): Location {
    const source = node.getSourceFile();
    const start = node.getStart(source);
    const { line, character } = source.getLineAndCharacterOfPosition(start);
    return {
      file: toPortableRealPath(source.fileName),
      start,
      end: node.getEnd(),
      line: line + 1,
      column: character + 1,
    };
  }

  function hasModifier(node: Node, kind: SyntaxKind): boolean {
    return canHaveModifiers(node) && !!node.getModifiers()?.some((modifier) => modifier.kind === kind);
  }

  function isAmbient(node: Node): boolean {
    for (let current: Node | undefined = node; current; current = current.parent) {
      if (hasModifier(current, SyntaxKind.DeclareKeyword)) return true;
    }
    return false;
  }

  function hasExportModifier(node: Node): boolean {
    return hasModifier(node, SyntaxKind.ExportKeyword);
  }

  function hasDefaultModifier(node: Node): boolean {
    return hasModifier(node, SyntaxKind.DefaultKeyword);
  }

  function kindOf(node: Node): SymbolKind | null {
    if (isFunctionDeclaration(node)) return node.body ? 'function' : null;
    if (isFunctionExpression(node) || isArrowFunction(node)) return 'function';
    if (isMethodDeclaration(node) || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node))
      return node.body ? 'method' : null;
    if (isConstructorDeclaration(node)) return node.body ? 'constructor' : null;
    if (isClassDeclaration(node) || isClassExpression(node)) return 'class';
    if (isInterfaceDeclaration(node)) return 'interface';
    if (isTypeAliasDeclaration(node)) return 'type';
    if (isEnumDeclaration(node)) return 'enum';
    if (
      isModuleDeclaration(node) &&
      isIdentifier(node.name) &&
      node.body &&
      !isGlobalAugmentation(node) &&
      !isAmbient(node)
    )
      return 'namespace';
    return null;
  }

  /** Tell whether a declaration is a method, an accessor or a function-valued property. */
  function isMember(node: Node): boolean {
    const declaration = isArrowFunction(node) || isFunctionExpression(node) ? node.parent : node;
    return (
      isMethodDeclaration(declaration) ||
      isGetAccessorDeclaration(declaration) ||
      isSetAccessorDeclaration(declaration) ||
      isPropertyDeclaration(declaration) ||
      isPropertyAssignment(declaration)
    );
  }

  /** Tell whether a declaration is a value but not also a type, as classes and enums are. */
  function isPlainValue(symbol: CodeSymbol): boolean {
    return (
      symbol.kind === 'variable' ||
      symbol.kind === 'namespace' ||
      (callableKinds.has(symbol.kind) && symbol.kind !== 'class')
    );
  }

  function isTypeOnly(symbol: CodeSymbol): boolean {
    return symbol.kind === 'interface' || symbol.kind === 'type';
  }

  /** Tell whether an expression is the value of a variable, property or default export that names it. */
  function isNamedValue(node: Node): boolean {
    const { parent } = node;
    return (
      isVariableDeclaration(parent) ||
      isPropertyAssignment(parent) ||
      isPropertyDeclaration(parent) ||
      isExportAssignment(parent) ||
      isBinaryExpression(parent)
    );
  }

  function nameNode(node: Node): Node | undefined {
    const named = node as Declaration & { name?: Node };
    if (named.name) return named.name;
    const parent = node.parent;
    if (parent && (isVariableDeclaration(parent) || isPropertyAssignment(parent) || isPropertyDeclaration(parent)))
      return parent.name;
    return undefined;
  }

  matchDeclarationFiles();

  // Phase 2: Local AST Pass 1 — Collect Declarations, then batch-resolve declaration symbols.
  const pendingDeclBindings: { node: Node; symbol: CodeSymbol; isNamespace: boolean }[] = [];
  const mutableFunctions: { name: Node; source: SourceFile; location: Location; ownedHere: boolean }[] = [];
  // Classes and interfaces with heritage, and object literals with function members, can implement members of other types.
  const heritageNodes: Node[] = [];
  const functionLiterals: Expression[] = [];

  function collectDeclaration(node: Node, containerId: string | null): string | null {
    const kind = kindOf(node);
    if (kind) {
      const named = nameNode(node);
      const at = location(node);
      const name =
        kind === 'constructor'
          ? 'constructor'
          : (named?.getText() ?? (hasDefaultModifier(node) ? 'default' : `<anonymous@${at.line}:${at.column}>`));
      const symbol: CodeSymbol = {
        id: `${at.file}:${at.start}:${kind}`,
        name,
        kind,
        location: at,
        containerId,
        scope: rules.scope(at.file),
        exportedAs: [],
        ...((isFunctionExpression(node) || isClassExpression(node)) && node.name && !isNamedValue(node)
          ? { inline: true as const }
          : {}),
        ...(isMember(node) && runtimeMember.test(name) ? { externalContract: true as const } : {}),
      };
      const ownedHere = owners.get(toRealPath(node.getSourceFile().fileName)) === project;
      if (ownedHere) symbols.push(symbol);
      if (kind === 'constructor' && containerId) constructors.set(containerId, symbol);
      byNode.set(node, symbol);
      if (isClassDeclaration(node) || isClassExpression(node)) classNodes.set(symbol.id, node);
      if (isGetAccessorDeclaration(node)) shared.accessors.set(symbol.id, 'get');
      if (isSetAccessorDeclaration(node)) shared.accessors.set(symbol.id, 'set');
      if (
        (isArrowFunction(node) || isFunctionExpression(node) || isClassExpression(node)) &&
        isVariableDeclaration(node.parent) &&
        isVariableDeclarationList(node.parent.parent) &&
        !(node.parent.parent.flags & NodeFlags.Const)
      ) {
        mutableFunctions.push({ name: node.parent.name, source: node.getSourceFile(), location: at, ownedHere });
      }
      if (named) {
        pendingDeclBindings.push({ node: named, symbol, isNamespace: kind === 'namespace' });
      }
      // Named expressions have both an inner name and an outer variable binding.
      if ((isFunctionExpression(node) || isClassExpression(node)) && isVariableDeclaration(node.parent)) {
        pendingDeclBindings.push({ node: node.parent.name, symbol, isNamespace: false });
      }
      containerId = symbol.id;
    }
    if (!ownedSources.has(node.getSourceFile())) {
      // The project that owns the file collects these.
    } else if (isClassDeclaration(node) || isClassExpression(node) || isInterfaceDeclaration(node)) {
      for (const clause of node.heritageClauses ?? []) heritageNodes.push(...clause.types);
    } else if (isObjectLiteralExpression(node) && node.properties.some(canHoldFunction)) {
      functionLiterals.push(node);
    }
    return containerId;
  }

  for (const source of sources) walk(source, null, collectDeclaration);
  batchSymbolsAtLocations(pendingDeclBindings.map((entry) => entry.node));
  for (const entry of pendingDeclBindings) {
    const compilerSymbol = getCachedSymbolAtLocation(entry.node);
    if (!compilerSymbol) continue;
    if (entry.symbol.kind === 'interface') {
      if (owned.length < sources.length) collectAugmentation(compilerSymbol, entry.symbol);
      if (extendsOutsideType(entry.node, compilerSymbol)) entry.symbol.externalContract = true;
    }
    // Preserve merged primary declarations (function, class, enum) when a namespace merges with them.
    const primary = bySymbol.get(compilerSymbol);
    if (entry.isNamespace && primary && !isTypeOnly(primary)) continue;
    // `new` and calls run the class or function, never an interface that merges with it.
    if (primary && !isTypeOnly(primary) && isTypeOnly(entry.symbol)) continue;
    bySymbol.set(compilerSymbol, entry.symbol);
  }
  const reassigned = collectReassignedFunctions();

  /** Tell whether an interface adds members to one that a package or the platform declares, such as `Window`. */
  function extendsOutsideType(name: Node, symbol: TSSymbol): boolean {
    if (symbol.declarations.some((handle) => !sourcePathKeys.has(handle.path))) return true;
    // Without the package, nothing says whether `declare module 'package'` adds to an interface or declares one.
    return symbol.declarations.length === 1 && isInPackageModule(name);
  }

  /** Tell whether a node is inside `declare module 'package'`, or a namespace such as `NodeJS` in `declare global`. */
  function isInPackageModule(node: Node): boolean {
    let inNamespace = false;
    for (let current: Node | undefined = node; current; current = current.parent) {
      if (!isModuleDeclaration(current)) continue;
      if (isStringLiteral(current.name)) return !/^\.{0,2}\//.test(current.name.text);
      if (isGlobalAugmentation(current)) return inNamespace;
      inNamespace = true;
    }
    return false;
  }

  /** Remember an interface that merges with one another project owns, which doesn't see it. */
  function collectAugmentation(symbol: TSSymbol, augmentation: CodeSymbol): void {
    if (symbol.declarations.length < 2 || !isOwned(augmentation)) return;
    for (const base of declaredTypes(symbol)) {
      if (isOwned(base)) continue;
      shared.augmentations.set(base.id, [...(shared.augmentations.get(base.id) ?? []), augmentation]);
    }
  }

  function isOwned(symbol: CodeSymbol): boolean {
    return owners.get(normalizePath(resolve(root, symbol.location.file))) === project;
  }

  /** Find `let` and `var` function bindings that a later assignment can replace. The others behave like `const`. */
  function collectReassignedFunctions(): Set<TSSymbol> {
    const found = new Set<TSSymbol>();
    if (!mutableFunctions.length) return found;
    const names = new Set(mutableFunctions.map((entry) => entry.name.getText()));
    const writes: Node[] = [];
    const findWrites = (node: Node): void => {
      if (isIdentifier(node) && names.has(node.text) && accessOf(node) !== 'read') writes.push(node);
    };
    for (const source of new Set(mutableFunctions.map((entry) => entry.source))) walk(source, undefined, findWrites);
    batchSymbolsAtLocations(writes);
    for (const node of writes) {
      // In `({ load } = other)`, the name stands for both the property and the variable.
      const symbol = isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : getCachedSymbolAtLocation(node);
      if (symbol) found.add(symbol);
    }
    for (const { name, location: at, ownedHere } of mutableFunctions) {
      const symbol = getCachedSymbolAtLocation(name);
      if (ownedHere && symbol && found.has(symbol)) {
        diagnostics.push({
          code: 'mutable-binding',
          message: 'Binding is reassigned; its initializer is only a possible target of its calls.',
          location: at,
        });
      }
    }
    return found;
  }

  /** Tell whether a member of an object literal is a function, or names something that can be one. */
  function canHoldFunction(node: Node): boolean {
    if (isPropertyAssignment(node)) {
      const value = unwrap(node.initializer);
      return (
        isArrowFunction(value) ||
        isFunctionExpression(value) ||
        isIdentifier(value) ||
        isPropertyAccessExpression(value)
      );
    }
    return (
      isMethodDeclaration(node) ||
      isGetAccessorDeclaration(node) ||
      isSetAccessorDeclaration(node) ||
      isShorthandPropertyAssignment(node)
    );
  }

  /** Tell reading from writing, which decides whether a getter, a setter or both run. */
  function accessOf(node: Node): Access {
    let current = node;
    if (
      (isPropertyAccessExpression(current.parent) && current.parent.name === current) ||
      (isElementAccessExpression(current.parent) && current.parent.argumentExpression === current)
    )
      current = current.parent;
    // Climb out of wrappers and destructuring targets such as `[box.value] = list` and `({ a: box.value } = data)`.
    let destructured = false;
    for (let parent = current.parent; parent; current = parent, parent = parent.parent) {
      if (
        isParenthesizedExpression(parent) ||
        isAsExpression(parent) ||
        isTypeAssertion(parent) ||
        isNonNullExpression(parent) ||
        isSatisfiesExpression(parent)
      )
        continue;
      if (isBinaryExpression(parent) && parent.left === current) {
        const operator = parent.operatorToken.kind;
        if (operator === SyntaxKind.EqualsToken) return 'write';
        return !destructured && isAssignmentOperator(operator) ? 'readwrite' : 'read';
      }
      if (isForOfStatement(parent) || isForInStatement(parent))
        return parent.initializer === current ? 'write' : 'read';
      if (!destructured && (isPrefixUnaryExpression(parent) || isPostfixUnaryExpression(parent))) {
        return parent.operator === SyntaxKind.PlusPlusToken || parent.operator === SyntaxKind.MinusMinusToken
          ? 'readwrite'
          : 'read';
      }
      if (
        isArrayLiteralExpression(parent) ||
        isSpreadElement(parent) ||
        isSpreadAssignment(parent) ||
        isObjectLiteralExpression(parent) ||
        (isPropertyAssignment(parent) && parent.initializer === current) ||
        (isShorthandPropertyAssignment(parent) && parent.name === current)
      ) {
        destructured = true;
        continue;
      }
      return 'read';
    }
    return 'read';
  }

  function unwrap(node: Expression): Expression {
    while (
      isParenthesizedExpression(node) ||
      isAsExpression(node) ||
      isTypeAssertion(node) ||
      isNonNullExpression(node) ||
      isSatisfiesExpression(node)
    )
      node = node.expression;
    return node;
  }

  /** Find the declaration a symbol stands for. `trace` records whether a property on the way there is assigned again. */
  function resolveSymbol(
    symbol: TSSymbol | undefined,
    seen = new Set<TSSymbol>(),
    trace?: { reassigned: boolean },
  ): CodeSymbol | undefined {
    const actual = canonical(symbol);
    if (!actual || seen.has(actual)) return undefined;
    if (actual.flags & SymbolFlags.Accessor) return undefined;
    const direct = bySymbol.get(actual);
    const varHandles = actual.declarations.filter(
      (handle) =>
        handle.kind === SyntaxKind.VariableDeclaration &&
        (sourcePathKeys.has(handle.path) || !/\.d\.[cm]?ts$/i.test(handle.path)),
    );
    if (varHandles.length) {
      for (const handle of varHandles) {
        const declaration = handle.resolve();
        if (
          declaration &&
          isVariableDeclaration(declaration) &&
          isVariableDeclarationList(declaration.parent) &&
          !(declaration.parent.flags & NodeFlags.Const) &&
          (!direct || reassigned.has(actual))
        ) {
          return undefined;
        }
      }
    }
    if (trace && isReassignedProperty(actual)) trace.reassigned = true;
    if (direct && isValueOf(direct, actual)) return direct;
    seen.add(actual);
    for (const handle of actual.declarations) {
      if (!sourcePathKeys.has(handle.path) && /\.d\.[cm]?ts$/i.test(handle.path)) continue;
      const declaration = handle.resolve();
      if (!declaration) continue;
      const stored = byNode.get(declaration);
      if (stored && isValueOf(stored, actual)) return stored;
      if (
        isVariableDeclaration(declaration) &&
        declaration.initializer &&
        isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & NodeFlags.Const
      ) {
        const expression = unwrap(declaration.initializer);
        if (isIdentifier(expression) || isPropertyAccessExpression(expression)) {
          const target = resolveSymbol(getCachedSymbolAtLocation(expression), seen, trace);
          if (target) return target;
        }
      }
      const member = memberTarget(declaration, 'read');
      if (member) return member;
      const alias = memberAlias(declaration);
      if (alias) {
        const target = resolveSymbol(alias, seen, trace);
        if (target && callableKinds.has(target.kind)) return target;
      }
      if (isCommonJsModuleExportsProperty(declaration)) {
        if (isShorthandPropertyAssignment(declaration)) {
          const valueSym = shorthandValueCache.has(declaration)
            ? shorthandValueCache.get(declaration)
            : checker.getShorthandAssignmentValueSymbol(declaration);
          const target = resolveSymbol(valueSym, seen, trace);
          if (target) return target;
        } else if (isPropertyAssignment(declaration)) {
          const target = resolveExpression(declaration.initializer);
          if (target) return target;
        }
      }
    }
    return undefined;
  }

  /** Tell whether a declaration is what `symbol` stands for, not just a type or namespace next to a variable. */
  function isValueOf(declaration: CodeSymbol, symbol: TSSymbol): boolean {
    if (!(symbol.flags & SymbolFlags.Variable)) return true;
    return !isTypeOnly(declaration) && declaration.kind !== 'namespace';
  }

  /** The value that declares a property in JavaScript, as in `module.exports = function () {}` or `parse.sync = parseSync`. */
  function assignedValue(declaration: Node): Expression | undefined {
    if (!isBinaryExpression(declaration) || declaration.operatorToken.kind !== SyntaxKind.EqualsToken) return undefined;
    let value = unwrap(declaration.right);
    // `exports = module.exports = create`
    while (isBinaryExpression(value) && value.operatorToken.kind === SyntaxKind.EqualsToken)
      value = unwrap(value.right);
    return value;
  }

  /** The function, method or accessor that a class or object member runs for this kind of access. */
  function memberTarget(declaration: Node, access: Access): CodeSymbol | undefined {
    if (isGetAccessorDeclaration(declaration)) return access === 'write' ? undefined : byNode.get(declaration);
    if (isSetAccessorDeclaration(declaration)) return access === 'read' ? undefined : byNode.get(declaration);
    if (isMethodDeclaration(declaration)) return byNode.get(declaration);
    if ((isPropertyDeclaration(declaration) || isPropertyAssignment(declaration)) && declaration.initializer)
      return byNode.get(unwrap(declaration.initializer));
    const assigned = assignedValue(declaration);
    return assigned && byNode.get(assigned);
  }

  /** The symbol a member takes its value from, as in `{ save }`, `{ save: saveUser }` or `const { save } = api`. */
  function memberAlias(declaration: Node): TSSymbol | undefined {
    if (isShorthandPropertyAssignment(declaration)) {
      if (!shorthandValueCache.has(declaration))
        shorthandValueCache.set(declaration, checker.getShorthandAssignmentValueSymbol(declaration));
      return shorthandValueCache.get(declaration);
    }
    if ((isPropertyDeclaration(declaration) || isPropertyAssignment(declaration)) && declaration.initializer) {
      const value = unwrap(declaration.initializer);
      return isIdentifier(value) || isPropertyAccessExpression(value) ? getCachedSymbolAtLocation(value) : undefined;
    }
    const assigned = assignedValue(declaration);
    if (assigned) {
      return isIdentifier(assigned) || isPropertyAccessExpression(assigned)
        ? getCachedSymbolAtLocation(assigned)
        : undefined;
    }
    return isBindingElement(declaration) ? bindingProperty(declaration) : undefined;
  }

  /** The property that a destructured name reads, unless the binding can later hold another value. */
  function bindingProperty(element: BindingElement): TSSymbol | undefined {
    if (element.dotDotDotToken || !isObjectBindingPattern(element.parent)) return undefined;
    let owner: Node = element.parent.parent;
    while (isBindingElement(owner)) owner = owner.parent.parent;
    const constant =
      isParameterDeclaration(owner) ||
      (isVariableDeclarationList(owner.parent) && !!(owner.parent.flags & NodeFlags.Const));
    return constant ? propertyOfBinding(element) : undefined;
  }

  function propertyOfBinding(element: BindingElement): TSSymbol | undefined {
    if (element.propertyName) {
      return isIdentifier(element.propertyName) ? getCachedSymbolAtLocation(element.propertyName) : undefined;
    }
    if (!element.name || !isIdentifier(element.name)) return undefined;
    if (!bindingPropertyCache.has(element)) {
      bindingPropertyCache.set(element, checker.getTypeAtLocation(element.parent).getProperty(element.name.text));
    }
    return bindingPropertyCache.get(element);
  }

  /** Identify a member across projects, whose programs each parse the file on their own. */
  function memberKey(member: Node): string {
    return `${toPortableRealPath(member.getSourceFile().fileName)}:${member.pos}`;
  }

  /** Tell whether a symbol is declared in one of the project's own `.d.ts` files, which are read but not inventoried. */
  function isOwnDeclarationFile(path: string): boolean {
    return (
      /\.d\.[cm]?ts$/i.test(path) &&
      !path.includes('/node_modules/') &&
      path.toLowerCase().startsWith(`${normalizePath(root).toLowerCase()}/`)
    );
  }

  /** Members of literals whose type makes up its properties, as `Record<'open' | 'close', Handler>` does. */
  const undeclared = new Map<TSSymbol, Member[]>();

  /** Link a member to the one it implements. Returns false when `property` is only the member itself. */
  function addImplementation(property: TSSymbol | undefined, member: Node): boolean {
    if (!property) return true;
    const alias = memberAlias(member);
    const named = alias && resolveSymbol(alias);
    const held = named && callableKinds.has(named.kind) ? named : undefined;
    const read = memberTarget(member, 'read') ?? held;
    const write = memberTarget(member, 'write') ?? held;
    const { parent } = member;
    const owner = isClassDeclaration(parent) || isClassExpression(parent) ? byNode.get(parent)?.id : undefined;
    if (!property.declarations.length) {
      undeclared.set(property, [...(undeclared.get(property) ?? []), { read, write, owner }]);
      return true;
    }
    let linked = false;
    for (const handle of property.declarations) {
      const inSource = sourcePathKeys.has(handle.path);
      if (!inSource) {
        linked = true;
        for (const target of [read, write]) if (target && target !== held) shared.external.add(target.id);
        if (!isOwnDeclarationFile(handle.path)) continue;
      }
      const base = handle.resolve();
      if (!base || base === member) continue;
      linked = true;
      const key = memberKey(base);
      const members = shared.implementations.get(key) ?? new Map<string, Member>();
      shared.implementations.set(key, members.set(memberKey(member), { read, write, owner }));
    }
    return linked;
  }

  /**
   * Find the parts of a union that an object literal can be. `Plugin | false`, and the `Plugin | Promise<Plugin>` that an
   * async function returns, have no members in common, so each part needs its own look.
   */
  function withUnionParts(expected: readonly Expected[]): Expected[] {
    const unions = expected.flatMap(({ literal, type }) => (type.isUnionType() ? [{ literal, type }] : []));
    if (!unions.length) return [...expected];
    const parts = runBatch(
      api,
      unions.map(({ type }) => type.getTypes.gen()),
    );
    // A literal's own type rejects types that lack one of its properties. The widened type doesn't.
    const literalTypes = runBatch(
      api,
      checker.getTypeAtLocation(unions.map(({ literal }) => literal)).map((type) => checker.getWidenedType.gen(type)),
    );
    const pairs = parts.flatMap((types, i) => types.map((part) => ({ part, i })));
    const fits = runBatch(
      api,
      pairs.map(({ part, i }) => checker.isTypeAssignableTo.gen(literalTypes[i]!, part)),
    );
    const fitting = unions.map((): Type[] => []);
    pairs.forEach(({ part, i }, k) => {
      if (fits[k]) fitting[i]!.push(part);
    });
    // Nothing fits when the types are generic or the code has type errors.
    return expected
      .filter(({ type }) => !type.isUnionType())
      .concat(
        unions.flatMap(({ literal }, i) =>
          (fitting[i]!.length ? fitting[i]! : parts[i]!).map((type) => ({ literal, type })),
        ),
      );
  }

  const branches = new Map<Type, Type[]>();

  /**
   * List a type and the ones that several `extends` hide behind it. `interface Duplex extends Readable, Writable` has one
   * `close`, declared by `Readable`, yet a class that implements it can be used as a `Writable` too.
   */
  function withBranches(type: Type): Type[] {
    const known = branches.get(type);
    if (known) return known;
    const result = [type];
    branches.set(type, result);
    const target = type.isTypeReference() ? type.getTarget() : type;
    if (!target.isClassOrInterface()) return result;
    const bases = checker.getBaseTypes(target);
    for (const base of bases) result.push(...withBranches(base).slice(bases.length > 1 ? 0 : 1));
    return result;
  }

  /** The type itself, the parts of a union, and their type arguments, such as the `Step` of `Promise<Step> | Step[]`. */
  function contentsOf(type: Type): Type[] {
    return (type.isUnionType() ? type.getTypes() : [type]).flatMap((part) => [
      part,
      ...(part.isTypeReference() ? checker.getTypeArguments(part) : []),
    ]);
  }

  /**
   * Find the types a literal is expected to have where a generic call only repeats the literal's own type. In
   * `const step: Step = freeze(defineStep({ … }))` they come from what the calls around it are expected to return, and
   * from constraints such as `T extends Step`.
   */
  function expectedTypes(node: Node): Type[] {
    const { parent } = node;
    if (isParenthesizedExpression(parent) || isConditionalExpression(parent)) return expectedTypes(parent);
    if (isPropertyAssignment(parent)) {
      const name = nameOf(parent);
      return expectedTypes(parent.parent).flatMap((type) => {
        const inner =
          (name === undefined ? undefined : checker.getTypeOfPropertyOfType(type, name)) ??
          checker.getIndexTypeOfType(type, IndexKind.String);
        return inner ? [inner] : [];
      });
    }
    if (isArrayLiteralExpression(parent)) return expectedTypes(parent).flatMap(contentsOf);
    if (isReturnStatement(parent) || (isArrowFunction(parent) && parent.body === node)) {
      let owner: Node = parent;
      while (!isFunctionLikeDeclaration(owner) && owner.parent) owner = owner.parent;
      const call = owner.parent;
      return isCallExpression(call) || isNewExpression(call) ? returnedTypes(call) : [];
    }
    if (!isCallExpression(parent) && !isNewExpression(parent)) return [];
    const index = parent.arguments?.findIndex((argument) => argument === node) ?? -1;
    if (index < 0) return [];
    const declaration = checker.getResolvedSignature(parent).declaration?.resolve();
    const parameters = (declaration as { parameters?: NodeArray<ParameterDeclaration> } | undefined)?.parameters;
    const parameter = parameters?.[Math.min(index, parameters.length - 1)];
    const declared = parameter?.type && checker.getTypeFromTypeNode(parameter.type);
    const constraint = declared && (checker.getBaseConstraintOfType(declared) ?? declared);
    return [
      ...(constraint ? (parameter.dotDotDotToken ? contentsOf(constraint) : [constraint]) : []),
      ...returnedTypes(parent),
    ];
  }

  function returnedTypes(call: Expression): Type[] {
    const context = checker.getContextualType(call);
    return [...(context ? [context] : []), ...expectedTypes(call)].flatMap(contentsOf);
  }

  /** The name a member is looked up by, or undefined for private and computed names. */
  function nameOf(member: Node): string | undefined {
    const name = (member as Declaration & { name?: Node }).name;
    const literal = name && isComputedPropertyName(name) ? name.expression : name;
    if (!literal) return undefined;
    if (isStringLiteralLike(literal) || (isIdentifier(literal) && literal === name)) return literal.text;
    return undefined;
  }

  /** Link members to the ones they implement in `type`. Returns the members whose property is only themselves. */
  function linkMembers(queries: readonly { type: Type; name: string; member: Node }[]): Set<Node> {
    const expanded = queries.flatMap(({ type, name, member }) =>
      withBranches(type).map((branch) => ({ type: branch, name, member })),
    );
    const properties = runBatch(
      api,
      expanded.map(({ type, name }) => checker.getPropertyOfType.gen(type, name)),
    );
    const alone = new Set<Node>();
    for (let i = 0; i < expanded.length; i++) {
      const { member } = expanded[i]!;
      if (!addImplementation(properties[i], member)) alone.add(member);
    }
    return alone;
  }

  function linkLiterals(expected: readonly Expected[]): Set<Node> {
    return linkMembers(
      withUnionParts(expected).flatMap(({ literal, type }) =>
        literal.properties.flatMap((member) => {
          const name = canHoldFunction(member) ? nameOf(member) : undefined;
          return name === undefined ? [] : [{ type, name, member }];
        }),
      ),
    );
  }

  function collectImplementations(): void {
    const queries: { type: Type; name: string; member: Node }[] = [];
    const heritageTypes = heritageNodes.length ? checker.getTypeAtLocation(heritageNodes) : [];
    const inherited: { base: Node; type: Type; own: Set<string> }[] = [];
    const optional: { node: Node; members: readonly Node[] }[] = [];
    for (let i = 0; i < heritageNodes.length; i++) {
      const heritage = heritageNodes[i]!;
      const type = heritageTypes[i]!;
      const clause = heritage.parent as HeritageClause;
      const { parent } = clause;
      if (!isClassDeclaration(parent) && !isClassExpression(parent) && !isInterfaceDeclaration(parent)) continue;
      // The class in `class Db { … } interface Db extends Store {}` implements `Store`.
      const owners = isInterfaceDeclaration(parent) ? [parent, ...mergedClasses(parent)] : [parent];
      for (const owner of owners) {
        addBases(byNode.get(owner)?.id, type, owner === parent && clause.token === SyntaxKind.ExtendsKeyword);
        const own = new Set<string>();
        for (const member of owner.members) {
          const name = nameOf(member);
          if (name === undefined) continue;
          if (!hasModifier(member, SyntaxKind.StaticKeyword)) {
            own.add(name);
            queries.push({ type, name, member });
          } else if (clause.token === SyntaxKind.ExtendsKeyword && isExpressionWithTypeArguments(heritage)) {
            queries.push({ type: checker.getTypeAtLocation(heritage.expression), name, member });
          }
        }
        // In `class A extends Base implements I`, members of `Base` can implement `I`.
        const base = isInterfaceDeclaration(owner) ? undefined : baseTypeNode(owner);
        if (base && base !== heritage) inherited.push({ base, type, own });
        // In `class A extends Base`, members of `A` can implement optional ones of an interface that `Base` implements.
        if (base && base === heritage && !isInterfaceDeclaration(owner)) {
          for (const node of implementedAbove(owner)) {
            const members = owner.members.filter((member) => !hasModifier(member, SyntaxKind.StaticKeyword));
            optional.push({ node, members });
          }
        }
      }
    }
    if (optional.length) {
      const types = checker.getTypeAtLocation(optional.map(({ node }) => node));
      optional.forEach(({ members }, i) => {
        for (const member of members) {
          const name = nameOf(member);
          if (name !== undefined) queries.push({ type: types[i]!, name, member });
        }
      });
    }
    linkMembers(queries);
    for (const { property, member } of describedMembers) {
      for (const handle of member.declarations) {
        const declaration = sourcePathKeys.has(handle.path) ? handle.resolve() : undefined;
        if (declaration) addImplementation(property, declaration);
      }
    }

    const literals = functionLiterals.filter((node) => isObjectLiteralExpression(node));
    const contexts = runBatch(
      api,
      literals.map((literal) => checker.getContextualType.gen(literal)),
    );
    const alone = linkLiterals(literals.flatMap((literal, i) => (contexts[i] ? [{ literal, type: contexts[i] }] : [])));
    linkLiterals(
      literals
        .filter((literal) => literal.properties.some((member) => alone.has(member)))
        .flatMap((literal) => [...new Set(expectedTypes(literal))].map((type) => ({ literal, type }))),
    );

    for (const { base, type, own } of inherited) {
      const baseType = checker.getTypeAtLocation(base);
      const required = runBatch(
        api,
        withBranches(type).map((branch) => checker.getPropertiesOfType.gen(branch)),
      );
      const missing = required.flat().filter((property) => !own.has(property.name));
      const found = runBatch(
        api,
        missing.map((property) => checker.getPropertyOfType.gen(baseType, property.name)),
      );
      for (let k = 0; k < missing.length; k++) {
        for (const handle of found[k]?.declarations ?? []) {
          const member = sourcePathKeys.has(handle.path) ? handle.resolve() : undefined;
          if (member) addImplementation(missing[k], member);
        }
      }
    }
  }

  /** The types that the classes above `node` say they implement. */
  function implementedAbove(node: ClassLikeDeclaration): Node[] {
    const found: Node[] = [];
    const seen = new Set<string>();
    for (let base = baseClass(node); base && !seen.has(base.id);) {
      seen.add(base.id);
      const above = classNodes.get(base.id);
      if (!above) break;
      for (const clause of above.heritageClauses ?? []) {
        if (clause.token === SyntaxKind.ImplementsKeyword) found.push(...clause.types);
      }
      base = baseClass(above);
    }
    return found;
  }

  /** Remember that the class or interface with this ID extends or implements `type`. */
  function addBases(id: string | undefined, type: Type, extending: boolean): void {
    if (!id) return;
    const symbol = type.getSymbol();
    if (!symbol || !(symbol.flags & (SymbolFlags.Class | SymbolFlags.Interface))) {
      shared.unknownBases.add(id);
      return;
    }
    const bases = shared.bases.get(id) ?? new Set<string>();
    shared.bases.set(id, bases);
    for (const handle of symbol.declarations) {
      const declaration = sourcePathKeys.has(handle.path) ? handle.resolve() : undefined;
      const base = declaration && byNode.get(declaration);
      if (base) {
        bases.add(base.id);
        if (extending && base.kind === 'class') shared.superclasses.set(id, base.id);
      } else if (isOwnDeclarationFile(handle.path)) shared.unknownBases.add(id);
    }
  }

  function mergedClasses(node: InterfaceDeclaration): ClassLikeDeclaration[] {
    const symbol = getCachedSymbolAtLocation(node.name);
    if (!symbol || !(symbol.flags & SymbolFlags.Class)) return [];
    return symbol.declarations.flatMap((handle) => {
      const declaration = sourcePathKeys.has(handle.path) ? handle.resolve() : undefined;
      return declaration && isClassDeclaration(declaration) ? [declaration] : [];
    });
  }

  const targetCaches = new Map<string, Map<TSSymbol, Target[]>>();

  /** Calls to one member share its list of targets, which can be long. */
  function cachedTargetsOf(symbol: TSSymbol | undefined, access: Access, dynamic: boolean): Target[] {
    if (!symbol) return [];
    const key = `${access} ${dynamic}`;
    const cache = targetCaches.get(key) ?? new Map<TSSymbol, Target[]>();
    targetCaches.set(key, cache);
    const targets = cache.get(symbol) ?? targetsOf(symbol, access, dynamic);
    cache.set(symbol, targets);
    return targets;
  }

  /** Every declaration that a use of `symbol` can run, marking those that depend on the value at run time. */
  function targetsOf(
    symbol: TSSymbol | undefined,
    access: Access,
    dynamic: boolean,
    seenBindings = new Set<TSSymbol>(),
  ): Target[] {
    const actual = canonical(symbol);
    // Modules can destructure each other's exports in a circle.
    if (!actual || seenBindings.has(actual)) return [];
    seenBindings.add(actual);
    // Targets by ID, because every project makes its own objects for the declarations it reads.
    const certain = new Map<string, CodeSymbol>();
    const possible = new Map<string, CodeSymbol>();
    const ownersById = new Map<string, string | undefined>();
    const add = (targets: Map<string, CodeSymbol>, target: CodeSymbol | undefined): void => {
      if (target && !certain.has(target.id)) targets.set(target.id, target);
    };
    const members: Node[] = [];
    const interfaces: CodeSymbol[] = [];
    let bound: Target[] = [];
    // A union can also hold a value whose member is declared by an interface or outside the analyzed source.
    let elsewhere = false;
    for (const handle of actual.declarations) {
      const inSource = sourcePathKeys.has(handle.path);
      if (!inSource || handle.kind === SyntaxKind.MethodSignature || handle.kind === SyntaxKind.PropertySignature)
        elsewhere = true;
      if (!inSource && !isOwnDeclarationFile(handle.path)) continue;
      const declaration = handle.resolve();
      if (!declaration) continue;
      if (isBindingElement(declaration)) {
        // The destructured name holds a value that was already read, so using it runs no accessor.
        const property = bindingProperty(declaration);
        bound = targetsOf(property, access, dynamic, seenBindings).filter((target) => !target.accessor);
      } else if (
        isMethodDeclaration(declaration) ||
        isMethodSignatureDeclaration(declaration) ||
        isPropertyDeclaration(declaration) ||
        isPropertySignatureDeclaration(declaration) ||
        isPropertyAssignment(declaration) ||
        isGetAccessorDeclaration(declaration) ||
        isSetAccessorDeclaration(declaration)
      )
        members.push(declaration);
      else if (isInterfaceDeclaration(declaration)) {
        const target = byNode.get(declaration);
        if (target) interfaces.push(target);
      }
    }
    if (bound.length) return bound;
    for (const member of members) add(isReassignedMember(member) ? possible : certain, memberTarget(member, access));
    if (actual.declarations.length > 1 || isInstanceProperty(actual)) {
      for (const target of assignedTargets(actual)) add(possible, target);
    }
    for (const { read, write } of undeclared.get(actual) ?? []) {
      if (access !== 'write') add(possible, read);
      if (access !== 'read') add(possible, write);
    }
    // Every declaration of a merged interface contributes to the type a reference names.
    if (interfaces.length > 1 && interfaces.length === actual.declarations.length) {
      for (const declaration of interfaces) add(certain, declaration);
    }
    if (!certain.size && !possible.size) {
      const trace = { reassigned: false };
      const target = resolveSymbol(actual, undefined, trace);
      if (target) add(trace.reassigned ? possible : certain, target);
      else if (reassigned.has(actual)) add(possible, bySymbol.get(actual));
    }
    if (dynamic) {
      const seen = new Set(members.map(memberKey));
      for (const key of seen) {
        for (const [derivedKey, derived] of shared.implementations.get(key) ?? []) {
          if (seen.has(derivedKey)) continue;
          seen.add(derivedKey);
          for (const target of [access !== 'write' && derived.read, access !== 'read' && derived.write]) {
            if (!target) continue;
            add(possible, target);
            ownersById.set(target.id, derived.owner);
          }
        }
      }
    }
    // A property of a union type has one declaration per member type, and only one of them runs.
    const ambiguous = (target: CodeSymbol): boolean => {
      if (target.kind === 'interface') return false;
      if (elsewhere && members.length) return true;
      for (const other of certain.values()) if (other !== target && isSetter(other) === isSetter(target)) return true;
      return false;
    };
    return [
      ...Array.from(certain.values(), (target) => ({ symbol: target, possible: ambiguous(target) })),
      ...Array.from(possible.values(), (target) => ({
        symbol: target,
        possible: true,
        owner: ownersById.get(target.id),
      })),
    ].map((target) => ({ ...target, accessor: shared.accessors.has(target.symbol.id) }));
  }

  /** Every function that JavaScript code assigns to a property, as in `exports.load = a` followed by `exports.load = b`. */
  function assignedTargets(symbol: TSSymbol): CodeSymbol[] {
    return symbol.declarations.flatMap((handle) => {
      if (handle.kind !== SyntaxKind.BinaryExpression || !sourcePathKeys.has(handle.path)) return [];
      const value = assignedValue(handle.resolve()!);
      const target = value && resolveExpression(value);
      return target && callableKinds.has(target.kind) ? [target] : [];
    });
  }

  /** Tell whether JavaScript code declares a property as `this.load = …`, which a subclass can assign too. */
  function isInstanceProperty(symbol: TSSymbol): boolean {
    return symbol.declarations.some((handle) => {
      if (handle.kind !== SyntaxKind.BinaryExpression || !sourcePathKeys.has(handle.path)) return false;
      const { left } = handle.resolve() as BinaryExpression;
      return isPropertyAccessExpression(left) && left.expression.kind === SyntaxKind.ThisKeyword;
    });
  }

  const receivers = new Map<Node, string[]>();

  /**
   * Find the classes that the objects in `box.open()` can belong to, where an override of `open` could run. Only some
   * overrides can: a `Lid` that inherits `open` from `Part` never runs the one of `Handle`, another subclass of `Part`.
   */
  function collectReceivers(): void {
    const accesses = memberAccesses.filter((node) => {
      if (hasFixedReceiver(node)) return false;
      const name = isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      const symbol = isPropertyAccessExpression(node) ? getCachedSymbolAtLocation(node.name) : symbolOfExpression(node);
      return cachedTargetsOf(symbol, accessOf(name), true).some((target) => target.owner);
    });
    if (!accesses.length) return;
    const types = checker.getTypeAtLocation(accesses.map((node) => node.expression));
    // The type of `this` is a type parameter that the class constrains.
    const constraints = runBatch(
      api,
      types.map((type) => checker.getBaseConstraintOfType.gen(type)),
    );
    accesses.forEach((node, i) => {
      const type = constraints[i] ?? types[i]!;
      const ids: string[] = [];
      for (const part of type.isUnionType() ? type.getTypes() : [type]) {
        if (part.flags & (TypeFlags.Undefined | TypeFlags.Null)) continue;
        const symbol = part.getSymbol();
        const found = declarationsOf(symbol, SymbolFlags.Class).find((target) => target.kind === 'class');
        if (!found) return;
        ids.push(found.id);
      }
      if (ids.length) receivers.set(node, ids);
    });
  }

  const reachable = new Map<string, Map<Target[], Target[]>>();

  /** Leave out the overrides that the object in a member access can't have. */
  function withReceiver(targets: Target[], access: Node): Target[] {
    const classes = receivers.get(access);
    if (!classes) return targets;
    const key = classes.join(' ');
    const lists = reachable.get(key) ?? new Map<Target[], Target[]>();
    reachable.set(key, lists);
    const known = lists.get(targets);
    if (known) return known;
    const result = targets.filter(({ owner }) => !owner || classes.some((id) => canRun(id, owner)));
    lists.set(targets, result);
    return result;
  }

  /**
   * Tell whether an object typed as class `id` can run a member of class `owner`. Only two branches of one class tree
   * rule each other out. A class from elsewhere can stand in for `id` when its members fit.
   */
  function canRun(id: string, owner: string): boolean {
    if (relativesOf(id).has(owner) || rootOf(id) !== rootOf(owner)) return true;
    return [...basesOf(owner)].some((base) => shared.unknownBases.has(base));
  }

  /** The class at the top of the tree that a class extends, by ID. */
  function rootOf(id: string): string {
    const seen = new Set<string>();
    for (let next: string | undefined = id; next && !seen.has(next); next = shared.superclasses.get(next)) {
      seen.add(next);
      id = next;
    }
    return id;
  }

  const basesById = new Map<string, Set<string>>();

  /** A class or interface and everything it extends or implements, by ID. */
  function basesOf(id: string): Set<string> {
    const known = basesById.get(id);
    if (known) return known;
    const found = new Set([id]);
    for (const next of found) for (const base of shared.bases.get(next) ?? []) found.add(base);
    basesById.set(id, found);
    return found;
  }

  /** The classes that an instance of this class or of a subclass also belongs to, by ID. */
  function relativesOf(id: string): Set<string> {
    const known = shared.relatives.get(id);
    if (known) return known;
    const found = new Set(basesOf(id));
    for (const derived of shared.bases.keys()) {
      const bases = basesOf(derived);
      if (bases.has(id)) for (const base of bases) found.add(base);
    }
    shared.relatives.set(id, found);
    return found;
  }

  /** The interfaces and type aliases among a symbol's declarations, which can merge with a class, function or const. */
  function declaredTypes(symbol: TSSymbol | undefined): CodeSymbol[] {
    return declarationsOf(symbol, SymbolFlags.Interface | SymbolFlags.TypeAlias).filter(isTypeOnly);
  }

  /** The declarations of a symbol that has any of `flags`. */
  function declarationsOf(symbol: TSSymbol | undefined, flags: SymbolFlags): CodeSymbol[] {
    const actual = canonical(symbol);
    if (!actual || !(actual.flags & flags)) return [];
    return actual.declarations.flatMap((handle) => {
      const declaration = sourcePathKeys.has(handle.path) ? handle.resolve() : undefined;
      const target = declaration && byNode.get(declaration);
      return target ? [target] : [];
    });
  }

  function isReassignedMember(member: Node): boolean {
    // Assigning to a class method patches one instance. The others keep the method.
    const replaceable =
      isPropertyDeclaration(member) || (!isGetAccessorDeclaration(member) && isObjectLiteralExpression(member.parent));
    return replaceable && shared.reassigned.has(memberKey(member));
  }

  /** Tell whether a symbol is a property that is assigned again after its declaration. */
  function isReassignedProperty(symbol: TSSymbol): boolean {
    if (!shared.reassigned.size) return false;
    return symbol.declarations.some((handle) => {
      if (!assignableKinds.has(handle.kind) || !sourcePathKeys.has(handle.path)) return false;
      const member = handle.resolve();
      return !!member && isReassignedMember(member);
    });
  }

  /** Tell whether an assignment only binds the function it replaces, as in `this.onClick = this.onClick.bind(this)`. */
  function isRebinding(target: Expression, symbol: TSSymbol | undefined): boolean {
    if (!isBinaryExpression(target.parent) || target.parent.left !== target) return false;
    const value = unwrap(target.parent.right);
    const callee = isCallExpression(value) ? unwrap(value.expression) : undefined;
    return (
      !!callee &&
      isPropertyAccessExpression(callee) &&
      callee.name.text === 'bind' &&
      canonical(symbolOfExpression(unwrap(callee.expression))) === symbol
    );
  }

  /** Find properties that hold a function and are assigned again, such as `onDone = noop` followed by `job.onDone = f`. */
  function collectReassignedMembers(): void {
    for (const node of memberWrites) {
      const symbol = canonical(symbolOfExpression(node));
      if (isRebinding(node, symbol)) continue;
      const inTest = rules.scope(toPortableRealPath(node.getSourceFile().fileName)) === 'test';
      for (const handle of symbol?.declarations ?? []) {
        if (!sourcePathKeys.has(handle.path) || !writableKinds.has(handle.kind)) continue;
        const member = handle.resolve();
        // A test that replaces a property says nothing about the code it tests.
        if (!member || (inTest && rules.scope(toPortableRealPath(member.getSourceFile().fileName)) !== 'test'))
          continue;
        shared.reassigned.add(memberKey(member));
      }
    }
  }

  function isSetter(symbol: CodeSymbol): boolean {
    return shared.accessors.get(symbol.id) === 'set';
  }

  function symbolOfExpression(node: Expression): TSSymbol | undefined {
    if (isIdentifier(node) || isPropertyAccessExpression(node)) return getCachedSymbolAtLocation(node);
    if (isElementAccessExpression(node) && isStringLiteralLike(node.argumentExpression)) {
      if (!elementPropertyCache.has(node)) {
        elementPropertyCache.set(
          node,
          checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text),
        );
      }
      return elementPropertyCache.get(node);
    }
    return undefined;
  }

  /** Tell whether `node` reads a member of `super` or of a class by name, which no override can replace. */
  function hasFixedReceiver(node: Node): boolean {
    if (!isPropertyAccessExpression(node) && !isElementAccessExpression(node)) return false;
    const receiver = node.expression;
    if (receiver.kind === SyntaxKind.SuperKeyword) return true;
    return (
      isIdentifier(receiver) && !!((canonical(getCachedSymbolAtLocation(receiver))?.flags ?? 0) & SymbolFlags.Class)
    );
  }

  const callTargetCache = new Map<Node, Target[]>();

  /** Declarations a call or `new` expression can invoke. A getter that returns the function is not one of them. */
  function callTargets(callee: Expression): Target[] {
    let targets = callTargetCache.get(callee);
    if (!targets) {
      const literal = byNode.get(callee);
      targets = literal
        ? [{ symbol: literal, possible: false, accessor: false }]
        : callee.kind === SyntaxKind.SuperKeyword
          ? superConstructor(callee)
          : withReceiver(cachedTargetsOf(symbolOfExpression(callee), 'read', !hasFixedReceiver(callee)), callee);
      if (targets.some((target) => target.accessor)) targets = targets.filter((target) => !target.accessor);
      callTargetCache.set(callee, targets);
    }
    return targets;
  }

  function superConstructor(node: Node): Target[] {
    let owner: Node | undefined = node;
    while (owner && !isClassDeclaration(owner) && !isClassExpression(owner)) owner = owner.parent;
    const constructor = owner && constructorOf(baseClass(owner));
    return constructor ? [{ symbol: constructor, possible: false, accessor: false }] : [];
  }

  /** Tell whether `super()` calls a project class that declares no constructor, so there is nothing to reference. */
  function isImplicitSuper(callee: Expression): boolean {
    if (callee.kind !== SyntaxKind.SuperKeyword) return false;
    let owner: Node | undefined = callee;
    while (owner && !isClassDeclaration(owner) && !isClassExpression(owner)) owner = owner.parent;
    return !!owner && baseClass(owner)?.kind === 'class';
  }

  function baseTypeNode(node: ClassLikeDeclaration): Node | undefined {
    return node.heritageClauses?.find((clause) => clause.token === SyntaxKind.ExtendsKeyword)?.types[0];
  }

  function baseClass(node: ClassLikeDeclaration): CodeSymbol | undefined {
    const base = baseTypeNode(node);
    return base && isExpressionWithTypeArguments(base) ? resolveExpression(base.expression) : undefined;
  }

  /** The constructor that runs for a class, which is inherited when the class declares none. */
  function constructorOf(target: CodeSymbol | undefined): CodeSymbol | undefined {
    const seen = new Set<string>();
    while (target?.kind === 'class' && !seen.has(target.id)) {
      const constructor = constructors.get(target.id);
      if (constructor) return constructor;
      seen.add(target.id);
      const node = classNodes.get(target.id);
      target = node && baseClass(node);
    }
    return undefined;
  }

  function resolveExpression(node: Expression): CodeSymbol | undefined {
    const expression = unwrap(node);
    const direct = byNode.get(expression);
    if (direct) return direct;
    return resolveSymbol(symbolOfExpression(expression));
  }

  // Phase 3: Batch module symbols & exports for collectExportedVariables() and collectExports().
  const moduleSymbols = sources.length ? checker.getSymbolOfSourceFile(sources.map((s) => s.fileName)) : [];
  const moduleSymbolBySource = new Map<SourceFile, TSSymbol>();
  const validModuleSymbols: TSSymbol[] = [];
  for (let i = 0; i < sources.length; i++) {
    const sym = moduleSymbols[i];
    if (sym) {
      moduleSymbolBySource.set(sources[i]!, sym);
      validModuleSymbols.push(sym);
    }
  }
  const exportsByModuleSymbol = new Map<TSSymbol, readonly TSSymbol[]>();
  /** What `module.exports = …` and `export = …` assign, by module. */
  const exportEqualsByModuleSymbol = new Map<TSSymbol, TSSymbol>();
  if (validModuleSymbols.length) {
    const exportLists = runBatch(
      api,
      validModuleSymbols.map((sym) => checker.getExportsOfModule.gen(sym)),
    );
    const allExported: TSSymbol[] = [];
    const singleExportModules: TSSymbol[] = [];
    for (let i = 0; i < validModuleSymbols.length; i++) {
      const sym = validModuleSymbols[i]!;
      const list = exportLists[i] ?? [];
      exportsByModuleSymbol.set(sym, list);
      allExported.push(...list);
    }
    for (const source of sources) {
      const sym = moduleSymbolBySource.get(source);
      const single = source.statements.some((node) => isExportAssignment(node) && node.isExportEquals);
      if (sym && (single || source.commonJsModuleIndicator)) singleExportModules.push(sym);
    }
    if (singleExportModules.length) {
      const exportMaps = runBatch(
        api,
        singleExportModules.map((sym) => sym.getExports.gen()),
      );
      const exportEqualsEntries: { sym: TSSymbol; exportEquals: TSSymbol }[] = [];
      for (let i = 0; i < singleExportModules.length; i++) {
        const sym = singleExportModules[i]!;
        const expEq = exportMaps[i]?.get('export=' as __String);
        if (!expEq) continue;
        exportEqualsByModuleSymbol.set(sym, expEq);
        allExported.push(expEq);
        if (!exportsByModuleSymbol.get(sym)?.length) exportEqualsEntries.push({ sym, exportEquals: expEq });
      }
      if (exportEqualsEntries.length) {
        const expEqTypes = checker.getTypeOfSymbol(exportEqualsEntries.map((e) => e.exportEquals));
        const propLists = runBatch(
          api,
          expEqTypes.map((type) => type.getProperties.gen()),
        );
        for (let i = 0; i < exportEqualsEntries.length; i++) {
          const props = propLists[i] ?? [];
          if (props.length) {
            exportsByModuleSymbol.set(exportEqualsEntries[i]!.sym, props);
            allExported.push(...props);
          }
        }
      }
    }
    batchCanonical(allExported);
  }

  function collectExportedVariables(): void {
    const exportedSymbols = new Set<TSSymbol>();
    const exportAssignmentExprs: Expression[] = [];

    for (const source of sources) {
      const moduleSymbol = moduleSymbolBySource.get(source);
      if (!moduleSymbol) continue;
      for (const exported of exportsByModuleSymbol.get(moduleSymbol) ?? []) {
        const target = canonical(exported);
        if (target) exportedSymbols.add(target);
        for (const declHandle of target?.declarations ?? []) {
          if (declHandle.kind !== SyntaxKind.ExportAssignment) continue;
          const declaration = declHandle.resolve();
          if (declaration && isExportAssignment(declaration)) {
            const expression = unwrap(declaration.expression);
            if (isIdentifier(expression)) exportAssignmentExprs.push(expression);
          }
        }
      }
    }

    if (exportAssignmentExprs.length) {
      batchSymbolsAtLocations(exportAssignmentExprs);
      batchCanonical(exportAssignmentExprs.map((expr) => getCachedSymbolAtLocation(expr)));
      for (const expr of exportAssignmentExprs) {
        const exprSymbol = canonical(getCachedSymbolAtLocation(expr));
        if (exprSymbol) exportedSymbols.add(exprSymbol);
      }
    }

    // Pre-collect candidate const variable declarations and batch their symbol lookups.
    const varNameNodes: Node[] = [];
    const varInitNodes: Node[] = [];

    function scanConstStatements(statements: NodeArray<Statement>): void {
      for (const statement of statements) {
        if (isModuleDeclaration(statement) && statement.body) {
          if (!isIdentifier(statement.name) || isAmbient(statement) || isGlobalAugmentation(statement)) {
            continue;
          }
          let current: ModuleDeclaration | ModuleBody = statement;
          while (isModuleDeclaration(current) && current.body) current = current.body;
          if (isModuleBlock(current)) scanConstStatements(current.statements);
          continue;
        }
        if (!isVariableStatement(statement)) continue;
        if (!(statement.declarationList.flags & NodeFlags.Const)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (!isIdentifier(declaration.name)) continue;
          varNameNodes.push(declaration.name);
          if (declaration.initializer) {
            const init = unwrap(declaration.initializer);
            if (isIdentifier(init) || isPropertyAccessExpression(init)) varInitNodes.push(init);
          }
        }
      }
    }

    for (const source of sources) scanConstStatements(source.statements);
    batchSymbolsAtLocations([...varNameNodes, ...varInitNodes]);
    batchCanonical(varInitNodes.map((n) => getCachedSymbolAtLocation(n)));

    // `export const a = b` is another name for `b` when `b` is a declaration, so decide on `b` first, whatever the order.
    const pending = new Map<TSSymbol, () => void>();
    const settle = (symbol: TSSymbol | undefined): void => {
      const register = symbol && pending.get(symbol);
      if (!register) return;
      pending.delete(symbol);
      register();
    };

    function visitStatements(
      ownedHere: boolean,
      statements: NodeArray<Statement>,
      containerId: string | null,
      insideNamespace: boolean,
    ): void {
      for (const statement of statements) {
        if (isModuleDeclaration(statement) && statement.body) {
          if (!isIdentifier(statement.name) || isAmbient(statement) || isGlobalAugmentation(statement)) {
            continue;
          }
          let current: ModuleDeclaration | ModuleBody = statement;
          let nsContainer = containerId;
          while (isModuleDeclaration(current) && current.body) {
            nsContainer = byNode.get(current)?.id ?? nsContainer;
            current = current.body;
          }
          if (isModuleBlock(current)) {
            visitStatements(ownedHere, current.statements, nsContainer, true);
          }
          continue;
        }
        if (!isVariableStatement(statement)) continue;
        if (!(statement.declarationList.flags & NodeFlags.Const)) continue;
        const statementExported = hasExportModifier(statement);
        for (const declaration of statement.declarationList.declarations) {
          if (!isIdentifier(declaration.name)) continue;
          const name = declaration.name.text;
          const compilerSymbol = getCachedSymbolAtLocation(declaration.name);
          const isExported = insideNamespace
            ? statementExported
            : statementExported || (!!compilerSymbol && exportedSymbols.has(compilerSymbol));
          if (!isExported) continue;
          const register = (): void => {
            // A type with the same name, as in `const User = …; type User = …`, doesn't stand for the constant.
            const declared = compilerSymbol && bySymbol.get(compilerSymbol);
            if (declared && isValueOf(declared, compilerSymbol)) return;
            if (declaration.initializer) {
              const init = unwrap(declaration.initializer);
              if (isArrowFunction(init) || isFunctionExpression(init) || isClassExpression(init)) return;
              if (isIdentifier(init) || isPropertyAccessExpression(init)) {
                for (let part: Expression = init; ; part = part.expression) {
                  settle(canonical(getCachedSymbolAtLocation(part)));
                  if (!isPropertyAccessExpression(part)) break;
                }
                if (resolveExpression(init)) return;
              }
            }
            const at = location(declaration);
            const symbol: CodeSymbol = {
              id: `${at.file}:${at.start}:variable`,
              name,
              kind: 'variable',
              location: at,
              containerId,
              scope: rules.scope(at.file),
              exportedAs: [],
            };
            if (ownedHere) {
              for (const existing of symbols) {
                if (
                  existing.containerId === containerId &&
                  existing.location.file === at.file &&
                  existing.location.start >= at.start &&
                  existing.location.end <= at.end
                ) {
                  existing.containerId = symbol.id;
                }
              }
              symbols.push(symbol);
            }
            byNode.set(declaration, symbol);
            if (compilerSymbol) bySymbol.set(compilerSymbol, symbol);
          };
          if (compilerSymbol) pending.set(compilerSymbol, register);
          else register();
        }
      }
    }

    for (const source of sources) {
      visitStatements(owners.get(toRealPath(source.fileName)) === project, source.statements, null, false);
    }
    for (const symbol of [...pending.keys()]) settle(symbol);
  }

  collectExportedVariables();

  function collectExports(source: SourceFile): void {
    const moduleSymbol = moduleSymbolBySource.get(source);
    if (!moduleSymbol) return;
    const file = toPortableRealPath(source.fileName);
    for (const exported of exportsByModuleSymbol.get(moduleSymbol) ?? []) {
      let target = resolveSymbol(exported);
      if (!target) {
        for (const declHandle of canonical(exported)?.declarations ?? []) {
          if (declHandle.kind !== SyntaxKind.ExportAssignment) continue;
          const declaration = declHandle.resolve();
          if (declaration && isExportAssignment(declaration)) target = resolveExpression(declaration.expression);
        }
      }
      const types = declaredTypes(exported);
      target ??= types[0];
      inventory.exports.push({ file, name: exported.name, targetId: target?.id ?? null });
      for (const type of types) {
        if (type !== target) typeExports.push({ file, name: exported.name, targetId: type.id });
      }
    }
    // `module.exports = create` exports the function itself, under no name.
    const whole = resolveSymbol(exportEqualsByModuleSymbol.get(moduleSymbol));
    if (whole) inventory.exports.push({ file, name: 'export=', targetId: whole.id });
  }

  function declarationName(node: Node): boolean {
    const parent = node.parent;
    return (
      !!parent &&
      (parent as Declaration & { name?: Node }).name === node &&
      !isPropertyAccessExpression(parent) &&
      !isShorthandPropertyAssignment(parent) &&
      !isJsxAttribute(parent)
    );
  }

  /** Tell whether a node uses the symbol it names. In `import { a as b }` only `b` does, and declaring a name is no use. */
  function isUse(node: Node): boolean {
    if (!isName(node)) return false;
    const { parent } = node;
    if ((isImportSpecifier(parent) || isExportSpecifier(parent)) && parent.propertyName === node) return false;
    if (!declarationName(node)) return true;
    const kind = contextKind(node);
    return kind === 'import' || kind === 'reexport';
  }

  /** Tell whether a node can name a symbol. `#key in value` only tests for the member. */
  function isName(node: Node): boolean {
    if (isPrivateIdentifier(node)) return !isBinaryExpression(node.parent);
    return isIdentifier(node) || (isStringLiteralLike(node) && isElementAccessExpression(node.parent));
  }

  /** Tell whether a name inside a type refers to a value, as in `typeof name` and `{ [name]: string }`. */
  function namesValue(node: Node): boolean {
    let current = node.parent;
    while (isQualifiedName(current) || isPropertyAccessExpression(current)) current = current.parent;
    return (
      isTypeQueryNode(current) || isComputedPropertyName(current) || (isImportTypeNode(current) && current.isTypeOf)
    );
  }

  function contextKind(node: Node): ReferenceKind {
    for (let parent: Node | undefined = node.parent; parent; parent = parent.parent) {
      if (isImportDeclaration(parent) || isImportEqualsDeclaration(parent)) return 'import';
      if (isExportDeclaration(parent)) return 'reexport';
      if (isJsxOpeningElement(parent) || isJsxSelfClosingElement(parent) || isJsxClosingElement(parent)) {
        if (node === parent.tagName || node.parent === parent.tagName) return 'jsx';
      }
      if (isTypeNode(parent)) return 'type';
      if (isExpressionStatement(parent) || isStatement(parent)) break;
    }
    return 'read';
  }

  /** Tell whether a node is `box['size']` in a place that writes to it. */
  function isWrittenElement(node: Node): boolean {
    return (
      isElementAccessExpression(node) &&
      isStringLiteralLike(node.argumentExpression) &&
      accessOf(node.argumentExpression) !== 'read'
    );
  }

  /** `const { size } = box` reads `box.size` without naming the property anywhere else. */
  function isShorthandBinding(node: Node): node is BindingElement {
    return (
      isBindingElement(node) &&
      !node.propertyName &&
      !node.dotDotDotToken &&
      !!node.name &&
      isIdentifier(node.name) &&
      isObjectBindingPattern(node.parent)
    );
  }

  function isCommonJsRequire(expression: Expression): boolean {
    if (!isIdentifier(expression) || expression.text !== 'require') return false;
    const binding = getCachedSymbolAtLocation(expression);
    return (
      !binding?.declarations.length ||
      binding.declarations.every((declHandle) => {
        if (declHandle.kind !== SyntaxKind.VariableDeclaration) return false;
        if (!/\.d\.[cm]?ts$/i.test(declHandle.path)) return false;
        const decl = declHandle.resolve();
        if (!decl || !isVariableDeclaration(decl)) return false;
        return (
          decl.getSourceFile().isDeclarationFile &&
          !!decl.parent.parent.parent &&
          (isSourceFile(decl.parent.parent.parent) ||
            (isModuleBlock(decl.parent.parent.parent) && isGlobalAugmentation(decl.parent.parent.parent.parent)))
        );
      })
    );
  }

  // Phase 4: Local AST pre-walk over owned files to collect ALL reference/call/module queries, then batch them!
  const symbolQueryNodes = new Set<Node>();
  const shorthandQueryNodes = new Set<Node>();
  const elementAccessQueryNodes = new Set<ElementAccessExpression>();
  const moduleSpecQueries: {
    specifier: StringLiteralLikeNode;
    sourceFile: SourceFile;
    kind: 'import' | 'export' | 'dynamic-import' | 'require';
  }[] = [];
  const callOrNewNodes: (Node & { expression: Expression })[] = [];
  const bindingQueryNodes: BindingElement[] = [];
  const memberWrites: Expression[] = [];
  const memberAccesses: (PropertyAccessExpression | ElementAccessExpression)[] = [];

  function preCollect(node: Node): void {
    if (isImportDeclaration(node)) {
      if (isStringLiteralLike(node.moduleSpecifier)) {
        moduleSpecQueries.push({
          specifier: node.moduleSpecifier,
          sourceFile: node.getSourceFile(),
          kind: 'import',
        });
      }
    } else if (isExportDeclaration(node) && node.moduleSpecifier) {
      if (isStringLiteralLike(node.moduleSpecifier)) {
        moduleSpecQueries.push({
          specifier: node.moduleSpecifier,
          sourceFile: node.getSourceFile(),
          kind: 'export',
        });
      }
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      if (isStringLiteralLike(node.moduleReference.expression)) {
        moduleSpecQueries.push({
          specifier: node.moduleReference.expression,
          sourceFile: node.getSourceFile(),
          kind: 'require',
        });
      }
    } else if (isCallExpression(node) || isNewExpression(node)) {
      const expr = unwrap(node.expression);
      if (expr.kind === SyntaxKind.ImportKeyword) {
        const arg = node.arguments?.[0];
        if (arg && isStringLiteralLike(arg)) {
          moduleSpecQueries.push({
            specifier: arg,
            sourceFile: node.getSourceFile(),
            kind: 'dynamic-import',
          });
        }
      } else {
        if (isIdentifier(expr) && expr.text === 'require') {
          symbolQueryNodes.add(expr);
          const arg = node.arguments?.[0];
          if (arg && isStringLiteralLike(arg)) {
            moduleSpecQueries.push({
              specifier: arg,
              sourceFile: node.getSourceFile(),
              kind: 'require',
            });
          }
        }
        if (isIdentifier(expr) || isPropertyAccessExpression(expr)) {
          symbolQueryNodes.add(expr);
        } else if (isElementAccessExpression(expr) && isStringLiteralLike(expr.argumentExpression)) {
          elementAccessQueryNodes.add(expr);
        }
        callOrNewNodes.push(node);
      }
    }

    if (isShorthandBinding(node)) bindingQueryNodes.push(node);
    if (isPropertyAccessExpression(node) ? accessOf(node.name) !== 'read' : isWrittenElement(node)) {
      memberWrites.push(node as Expression);
    }
    if (
      isPropertyAccessExpression(node) ||
      (isElementAccessExpression(node) && isStringLiteralLike(node.argumentExpression))
    )
      memberAccesses.push(node);

    if (isUse(node)) {
      if (isShorthandPropertyAssignment(node.parent)) {
        shorthandQueryNodes.add(node.parent);
      } else if (isStringLiteralLike(node) && isElementAccessExpression(node.parent)) {
        elementAccessQueryNodes.add(node.parent);
      } else {
        symbolQueryNodes.add(node);
      }
    }
  }

  for (const source of owned) walk(source, undefined, preCollect);

  // Wave A: Batch symbolAtLocation (array overload), shorthand values, element-access types, and module resolutions.
  batchSymbolsAtLocations([...symbolQueryNodes]);

  const shorthandList = [...shorthandQueryNodes];
  const elementAccessList = [...elementAccessQueryNodes];
  const uniqueElementBaseExprs: Expression[] = [];
  const elementBaseIndex = new Map<Expression, number>();
  for (const ea of elementAccessList) {
    if (!elementBaseIndex.has(ea.expression)) {
      elementBaseIndex.set(ea.expression, uniqueElementBaseExprs.length);
      uniqueElementBaseExprs.push(ea.expression);
    }
  }

  if (shorthandList.length) {
    const shorthandResults = runBatch(
      api,
      shorthandList.map((n) => checker.getShorthandAssignmentValueSymbol.gen(n)),
    );
    for (let i = 0; i < shorthandList.length; i++) {
      shorthandValueCache.set(shorthandList[i]!, shorthandResults[i]);
    }
  }

  if (uniqueElementBaseExprs.length) {
    const baseTypes: Type[] = checker.getTypeAtLocation(uniqueElementBaseExprs);
    const propResults = runBatch(
      api,
      elementAccessList.map((ea) => {
        const baseType = baseTypes[elementBaseIndex.get(ea.expression)!]!;
        const propName = (ea.argumentExpression as StringLiteralLikeNode).text;
        return baseType.getProperty.gen(propName);
      }),
    );
    for (let i = 0; i < elementAccessList.length; i++) {
      elementPropertyCache.set(elementAccessList[i]!, propResults[i]);
    }
  }

  if (bindingQueryNodes.length) {
    const patterns = [...new Set(bindingQueryNodes.map((element) => element.parent))];
    const types = checker.getTypeAtLocation(patterns);
    const typeByPattern = new Map<Node, Type>(patterns.map((pattern, i) => [pattern, types[i]!]));
    const properties = runBatch(
      api,
      bindingQueryNodes.map((element) =>
        checker.getPropertyOfType.gen(typeByPattern.get(element.parent)!, element.name!.getText()),
      ),
    );
    for (let i = 0; i < bindingQueryNodes.length; i++) bindingPropertyCache.set(bindingQueryNodes[i]!, properties[i]);
  }

  if (moduleSpecQueries.length) {
    const resolvedList = runBatch(
      api,
      moduleSpecQueries.map((entry) =>
        program.getResolvedModuleFromModuleSpecifier.gen(entry.specifier, entry.sourceFile.fileName),
      ),
    );
    const unresolvedEntries: typeof moduleSpecQueries = [];
    for (let i = 0; i < moduleSpecQueries.length; i++) {
      const entry = moduleSpecQueries[i]!;
      const resolved = resolvedList[i];
      if (resolved) {
        resolvedModuleCache.set(entry.specifier, resolved);
      } else {
        unresolvedEntries.push(entry);
      }
    }

    // Wave D: Fallback module resolution for specifiers not pre-resolved by the program (e.g. dynamic require).
    if (unresolvedEntries.length) {
      const modeQueries = unresolvedEntries.filter((e) => e.kind === 'import' || e.kind === 'export');
      const resolvedModes = new Map<StringLiteralLikeNode, ResolutionMode>();
      if (modeQueries.length) {
        const modes = runBatch(
          api,
          modeQueries.map((e) => program.getModeForUsageLocation.gen(e.sourceFile.fileName, e.specifier)),
        );
        for (let i = 0; i < modeQueries.length; i++) {
          const m = modes[i]!;
          resolvedModes.set(
            modeQueries[i]!.specifier,
            m === ModuleKind.CommonJS || m === ModuleKind.ESNext ? m : ModuleKind.None,
          );
        }
      }
      let ownedFallbackResolver: ModuleResolver | undefined;
      const fallbackResolver = prepared.resolver ?? (ownedFallbackResolver = api.createModuleResolver(options));
      let fallbackResults: ReturnType<typeof runBatch>;
      try {
        fallbackResults = runBatch(
          api,
          unresolvedEntries.map((entry) => {
            const mode: ResolutionMode =
              entry.kind === 'require'
                ? ModuleKind.CommonJS
                : entry.kind === 'dynamic-import'
                  ? ModuleKind.ESNext
                  : (resolvedModes.get(entry.specifier) ?? ModuleKind.None);
            return fallbackResolver.resolveModuleName.gen(
              entry.specifier.text,
              dirname(entry.sourceFile.fileName),
              mode,
              {
                snapshot,
              },
            );
          }),
        );
      } finally {
        ownedFallbackResolver?.dispose();
      }
      for (let i = 0; i < unresolvedEntries.length; i++) {
        const entry = unresolvedEntries[i]!;
        let resolved = (fallbackResults[i] as { resolvedModule?: ResolvedModule } | undefined)?.resolvedModule;
        if (resolved && javascriptDeclarations.has(extname(entry.sourceFile.fileName).toLowerCase())) {
          const named = normalizePath(resolve(dirname(entry.sourceFile.fileName), entry.specifier.text));
          if (/^\.{1,2}\//.test(entry.specifier.text) && jsWithAdjacentDeclaration.has(named)) {
            resolvedJsFlag.value = true;
            resolved = { ...resolved, resolvedFileName: named, extension: extname(named) };
          }
        }
        resolvedModuleCache.set(entry.specifier, resolved);
      }

      // `declare module '*.svg'` and similar declarations have no file to resolve to.
      const missing = unresolvedEntries.filter((entry) => !resolvedModuleCache.get(entry.specifier));
      const declared = missing.length ? checker.getSymbolAtLocation(missing.map((entry) => entry.specifier)) : [];
      for (let i = 0; i < missing.length; i++) if (declared[i]) ambientModules.add(missing[i]!.specifier);
    }
  }

  // Wave B: Batch alias dereferencing + const alias chain initializers.
  batchCanonical([
    ...symbolAtLocationCache.values(),
    ...shorthandValueCache.values(),
    ...elementPropertyCache.values(),
    ...bindingPropertyCache.values(),
  ]);

  // Pre-resolve const variable alias chains (e.g. `const alias = fn; alias();`) in batches.
  {
    let frontier = new Set<TSSymbol>();
    for (const sym of [
      ...symbolAtLocationCache.values(),
      ...shorthandValueCache.values(),
      ...elementPropertyCache.values(),
      ...bindingPropertyCache.values(),
    ]) {
      const actual = canonical(sym);
      if (actual && !bySymbol.has(actual)) frontier.add(actual);
    }
    const inspected = new Set<TSSymbol>();
    for (let depth = 0; depth < 8 && frontier.size > 0; depth++) {
      const initNodes: Node[] = [];
      const shorthands: ShorthandPropertyAssignment[] = [];
      for (const sym of frontier) {
        if (inspected.has(sym)) continue;
        inspected.add(sym);
        for (const handle of sym.declarations) {
          if (!aliasDeclarationKinds.has(handle.kind) || !sourcePathKeys.has(handle.path)) continue;
          const decl = handle.resolve();
          if (decl && isShorthandPropertyAssignment(decl)) {
            if (!shorthandValueCache.has(decl)) shorthands.push(decl);
          } else if (decl && isBinaryExpression(decl)) {
            const value = assignedValue(decl);
            if (value && (isIdentifier(value) || isPropertyAccessExpression(value))) initNodes.push(value);
          } else if (decl && (isPropertyAssignment(decl) || isPropertyDeclaration(decl)) && decl.initializer) {
            const init = unwrap(decl.initializer);
            if (isIdentifier(init) || isPropertyAccessExpression(init)) initNodes.push(init);
          } else if (
            decl &&
            isVariableDeclaration(decl) &&
            decl.initializer &&
            isVariableDeclarationList(decl.parent) &&
            decl.parent.flags & NodeFlags.Const
          ) {
            const init = unwrap(decl.initializer);
            if (isIdentifier(init) || isPropertyAccessExpression(init)) initNodes.push(init);
          }
        }
      }
      if (!initNodes.length && !shorthands.length) break;
      batchSymbolsAtLocations(initNodes);
      const values = runBatch(
        api,
        shorthands.map((n) => checker.getShorthandAssignmentValueSymbol.gen(n)),
      );
      for (let i = 0; i < shorthands.length; i++) shorthandValueCache.set(shorthands[i]!, values[i]);
      const nextSyms = [...initNodes.map((n) => getCachedSymbolAtLocation(n)), ...values];
      batchCanonical(nextSyms);
      frontier = new Set();
      for (const sym of nextSyms) {
        const actual = canonical(sym);
        if (actual && !bySymbol.has(actual) && !inspected.has(actual)) frontier.add(actual);
      }
    }
  }

  collectImplementations();
  collectReassignedMembers();

  return linkReferences;

  function linkReferences(): void {
    collectReceivers();
    const augmentationUses = new Set<string>();
    const visibleFiles = new Set(sources.map((source) => toPortableRealPath(source.fileName)));

    function isGuaranteedExternalCall(expr: Expression): boolean {
      const symbol = canonical(symbolOfExpression(expr));
      if (!symbol || !symbol.declarations.length) return false;
      const callableOnly =
        Boolean(symbol.flags & (SymbolFlags.Function | SymbolFlags.Method)) &&
        !(
          symbol.flags &
          (SymbolFlags.Variable | SymbolFlags.Property | SymbolFlags.Accessor | SymbolFlags.TypeParameter)
        );
      if (!callableOnly) return false;
      return !symbol.declarations.some(
        (handle) => sourcePathKeys.has(handle.path) || isOwnDeclarationFile(handle.path),
      );
    }

    function isGuaranteedUnknownCall(expr: Expression): boolean {
      return isIdentifier(expr) && !canonical(symbolOfExpression(expr));
    }

    // Wave C: Batch getResolvedSignature ONLY for calls/news whose target did not resolve to a CodeSymbol
    // and isn't already known to be purely external or an unresolved identifier.
    const unresolvedCallNodes: Node[] = [];
    for (const node of callOrNewNodes) {
      const expr = unwrap(node.expression);
      if (isCommonJsRequire(expr)) continue;
      if ((!callTargets(expr).length && !isImplicitSuper(expr)) || isReassigned(expr)) {
        if (isGuaranteedExternalCall(expr) || isGuaranteedUnknownCall(expr)) continue;
        unresolvedCallNodes.push(node);
      }
    }
    if (unresolvedCallNodes.length) {
      const sigs = runBatch(
        api,
        unresolvedCallNodes.map((n) => checker.getResolvedSignature.gen(n)),
      );
      for (let i = 0; i < unresolvedCallNodes.length; i++) {
        resolvedSignatureCache.set(unresolvedCallNodes[i]!, sigs[i]!);
      }
    }

    function isReassigned(callee: Expression): boolean {
      const symbol = canonical(symbolOfExpression(callee));
      if (!symbol) return false;
      return reassigned.has(symbol) || isReassignedProperty(symbol);
    }

    function addReference(
      target: CodeSymbol,
      node: Node,
      kind: ReferenceKind,
      callerId: string | null,
      possible = false,
    ): void {
      const at = location(node);
      const unseen = shared.augmentations.get(target.id)?.filter(({ id, location: { file } }) => {
        // Every declaration of the interface leads here, and the use counts once.
        const use = `${id} ${kind} ${at.file}:${at.start}`;
        return !visibleFiles.has(file) && !augmentationUses.has(use) && augmentationUses.add(use);
      });
      for (const { id } of [target, ...(unseen ?? [])]) {
        inventory.references.push({
          targetId: id,
          kind,
          location: at,
          callerId,
          scope: rules.scope(at.file),
          ...(possible ? { dispatch: 'possible' as const } : {}),
        });
      }
    }

    /** Leave out possible targets once a member has too many references, and say so. */
    function withinLimit(targets: Target[], node: Node): Target[] {
      const possible = targets.filter((target) => target.possible);
      if (possible.length < 2) return targets;
      const member = possible[0]!.symbol.id;
      const recorded = shared.recorded.get(member) ?? 0;
      const allLinked = possible.every((target) => shared.linked.has(target.symbol.id));
      if (allLinked && recorded + possible.length > MAX_POSSIBLE_REFERENCES) {
        diagnostics.push({
          code: 'dispatch-limit',
          message: `One of ${possible.length} implementations runs here. Too many places use this member to list them all.`,
          location: location(node),
        });
        return targets.filter((target) => !target.possible);
      }
      shared.recorded.set(member, recorded + possible.length);
      for (const target of possible) shared.linked.add(target.symbol.id);
      return targets;
    }

    /** Using a class uses the members that merged interfaces add to it, such as those of a module augmentation. */
    function addMergedInterfaces(symbol: TSSymbol | undefined, node: Node, callerId: string | null): void {
      if (!symbol || !((canonical(symbol)?.flags ?? 0) & SymbolFlags.Class)) return;
      for (const type of declaredTypes(symbol)) addReference(type, node, 'type', callerId);
    }

    /** Tell whether a name is the one that `exports.load = function () {}` declares, which doesn't use the function. */
    function isDeclaringAssignment(symbol: TSSymbol | undefined, node: Node): boolean {
      const assignment = node.parent.parent;
      return (
        !!assignment &&
        isBinaryExpression(assignment) &&
        !!canonical(symbol)?.declarations.some(
          (handle) => handle.kind === SyntaxKind.BinaryExpression && handle.resolve() === assignment,
        )
      );
    }

    /** Record a use that isn't a call. Reading or writing an accessor property runs the accessor, so that is a call. */
    function addUses(
      symbol: TSSymbol | undefined,
      node: Node,
      kind: ReferenceKind,
      callerId: string | null,
      access: Access,
      dynamic: boolean,
    ): void {
      if (access === 'write' && isDeclaringAssignment(symbol, node)) return;
      let targets = withReceiver(cachedTargetsOf(symbol, access, dynamic), node.parent);
      const inType = kind === 'type' && !namesValue(node);
      const types = inType || kind === 'import' || kind === 'reexport' ? declaredTypes(symbol) : [];
      // A namespace can merge with a class, function or type, and namespaces and enums can have several blocks.
      const blocks = declarationsOf(symbol, SymbolFlags.Namespace | SymbolFlags.Enum).filter(
        (target) => target.kind === 'namespace' || target.kind === 'enum',
      );
      // `let user: User` names the type, not a constant, function or namespace with the same name.
      if (inType && types.length + blocks.length) targets = targets.filter((target) => !isPlainValue(target.symbol));
      for (const part of inType && !isQualifiedName(node.parent) ? types : [...types, ...blocks]) {
        if (!targets.some((target) => target.symbol === part)) addReference(part, node, kind, callerId);
      }
      if (kind === 'read' || kind === 'jsx') addMergedInterfaces(symbol, node, callerId);
      const used = targets.filter(
        (target) =>
          !target.possible ||
          // Replacing a reassigned binding doesn't use the function it held.
          ((kind === 'read' || kind === 'jsx') && (access !== 'write' || target.accessor)),
      );
      for (const { symbol: target, accessor, possible } of withinLimit(used, node)) {
        addReference(target, node, accessor && kind === 'read' ? 'call' : kind, callerId, possible);
        const constructor = kind === 'jsx' && target.kind === 'class' ? constructorOf(target) : undefined;
        if (constructor) addReference(constructor, node, kind, callerId, possible);
      }
    }

    /** Find the stylesheet, image or data file that a bundler loads here. The compiler can't resolve those. */
    function assetPath(specifier: StringLiteralLikeNode): string | undefined {
      const path = specifier.text.replace(/[?#].*$/, '');
      if (extname(path) === '' || sourceExtension.test(path)) return undefined;
      const candidates = /^\.{1,2}\//.test(path)
        ? [resolve(dirname(toRealPath(specifier.getSourceFile().fileName)), path)]
        : [...aliasedPaths(path, options, project, root)];
      return candidates.find((candidate) => existsSync(candidate));
    }

    function addModule(
      node: Node,
      specifier: Expression | undefined,
      kind: 'import' | 'export' | 'dynamic-import' | 'require',
      callerId: string | null,
      typeOnly = false,
    ): void {
      if (!specifier || !isStringLiteralLike(specifier)) {
        diagnostics.push({
          code: 'dynamic-module',
          message: 'Module path is not a literal; its dependencies are unknown.',
          location: location(node),
        });
        return;
      }
      const found = resolvedModuleCache.get(specifier)?.resolvedFileName;
      // `./codec` finds `codec.d.ts`, but running it loads `codec.js`.
      const resolved = (found && jsByDeclaration.get(toRealPath(found))) ?? found ?? assetPath(specifier);
      inventory.modules.push({
        callerId,
        specifier: specifier.text,
        kind,
        location: location(specifier),
        typeOnly,
        resolvedFile: resolved ? toPortableRealPath(resolved) : null,
      });
      if (!resolved && !isBuiltin(specifier.text) && !ambientModules.has(specifier))
        diagnostics.push({
          code: 'unresolved-module',
          message: `Module could not be resolved: ${specifier.text}`,
          location: location(specifier),
        });
    }

    interface Caller {
      callerId: string | null;
      /** The name of the function being called, which already has its reference. */
      callTargetNode?: Node | undefined;
    }

    function visit(node: Node, caller: Caller): Caller {
      let { callerId, callTargetNode } = caller;
      const declaration = byNode.get(node);
      if (declaration && declaration.kind !== 'variable' && declaration.kind !== 'namespace') callerId = declaration.id;
      if (isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const erased =
          clause?.phaseModifier === SyntaxKind.TypeKeyword ||
          (!options.verbatimModuleSyntax &&
            !clause?.name &&
            bindings &&
            isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((item) => item.isTypeOnly));
        addModule(node, node.moduleSpecifier, 'import', callerId, Boolean(erased));
      }
      if (isExportDeclaration(node) && node.moduleSpecifier)
        addModule(node, node.moduleSpecifier, 'export', callerId, node.isTypeOnly);
      if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
        addModule(node, node.moduleReference.expression, 'require', callerId, node.isTypeOnly);
      }
      if (isCallExpression(node) || isNewExpression(node)) {
        const expression = unwrap(node.expression);
        if (expression.kind === SyntaxKind.ImportKeyword)
          addModule(node, node.arguments?.[0], 'dynamic-import', callerId);
        else if (isCommonJsRequire(expression)) {
          addModule(node, node.arguments?.[0], 'require', callerId);
        } else {
          const targets = callTargets(expression);
          for (const { symbol: target, possible } of withinLimit(targets, node.expression)) {
            const construct = isNewExpression(node) || target.kind === 'constructor';
            addReference(target, node.expression, construct ? 'construct' : 'call', callerId, possible);
            if (isNewExpression(node) && target.kind === 'class') {
              const constructor = constructorOf(target);
              if (constructor) addReference(constructor, node.expression, 'construct', callerId, possible);
            }
          }
          if (isNewExpression(node)) addMergedInterfaces(symbolOfExpression(expression), node.expression, callerId);
          if (targets.length) {
            callTargetNode = isPropertyAccessExpression(expression)
              ? expression.name
              : isElementAccessExpression(expression)
                ? expression.argumentExpression
                : expression;
          }
          if ((!targets.length && !isImplicitSuper(expression)) || isReassigned(expression)) {
            if (!isGuaranteedExternalCall(expression)) {
              const signature = isGuaranteedUnknownCall(expression)
                ? undefined
                : (resolvedSignatureCache.get(node) ?? checker.getResolvedSignature(node));
              const declHandle =
                !signature || checker.isUnknownSignature(signature) ? undefined : signature.declaration;
              if (!declHandle || sourcePathKeys.has(declHandle.path)) {
                diagnostics.push({
                  code: 'unresolved-call',
                  message: 'Call target cannot be tied to a concrete project declaration.',
                  location: location(node.expression),
                });
              }
            }
          }
        }
      }
      if (node !== callTargetNode && isUse(node)) {
        const element = isStringLiteralLike(node) && isElementAccessExpression(node.parent) ? node.parent : undefined;
        const compilerSymbol = element
          ? symbolOfExpression(element)
          : isShorthandPropertyAssignment(node.parent)
            ? memberAlias(node.parent)
            : getCachedSymbolAtLocation(node);
        addUses(compilerSymbol, node, contextKind(node), callerId, accessOf(node), !hasFixedReceiver(node.parent));
      }
      if (isShorthandBinding(node)) addUses(propertyOfBinding(node), node.name!, 'read', callerId, 'read', true);
      return { callerId, callTargetNode };
    }

    for (const source of owned) {
      analyzed.add(toPortableRealPath(source.fileName));
      collectExports(source);
      walk(source, { callerId: null }, visit);
    }

    // Phase 5: Batched compiler diagnostics (keeping declared types authoritative when JS overrode .d.ts).
    const needsSeparateDiagnosticProgram = !skipTypecheck && resolvedJsFlag.value && jsWithAdjacentDeclaration.size > 0;
    let ownedDiagProgram: Program | undefined;
    let ownedDiagSnapshot: Snapshot | undefined;
    let ownedDiagBaseResolver: ModuleResolver | undefined;
    let ownedDiagResolver: ModuleResolver | undefined;
    try {
      let diagnosticProgram: Program = program;
      if (needsSeparateDiagnosticProgram) {
        if (sfcByRealPath.size > 0) {
          const baseDiagResolver = (ownedDiagBaseResolver = api.createModuleResolver(options));
          ownedDiagResolver = api.createModuleResolver(options, {
            resolveModuleName(moduleName, containingDirectory, resolutionMode, cbOptions) {
              const sfcMatch = resolveSfcModuleName(
                moduleName,
                containingDirectory,
                options,
                project,
                root,
                sfcByRealPath,
              );
              if (sfcMatch) return sfcMatch;
              const fallback = baseDiagResolver.resolveModuleName(
                moduleName,
                containingDirectory,
                resolutionMode,
                cbOptions,
              );
              const resolved = fallback.resolvedModule;
              if (!resolved) return undefined;
              return {
                resolvedFileName: resolved.resolvedFileName,
                ...(resolved.originalPath ? { originalPath: resolved.originalPath } : {}),
                ...(resolved.packageId ? { packageId: resolved.packageId } : {}),
              };
            },
          });
          ownedDiagSnapshot = snapshot.update({
            createPrograms: [
              {
                rootFiles: rootNames,
                compilerOptions: options,
                options: {
                  ...(project.references.length ? { projectReferences: project.references } : {}),
                  moduleResolver: ownedDiagResolver,
                },
              },
            ],
          });
          diagnosticProgram = ownedDiagSnapshot.operation.createdPrograms![0]!;
        } else {
          ownedDiagProgram = api.createProgram(
            rootNames,
            options,
            project.references.length ? { projectReferences: project.references } : undefined,
          );
          diagnosticProgram = ownedDiagProgram;
        }
      }

      const [syntactic, programDiags, semantic] = skipTypecheck
        ? [
            ...api.batch(
              diagnosticProgram.getSyntacticDiagnostics.gen(),
              diagnosticProgram.getProgramDiagnostics.gen(),
            ),
            [] as readonly TSDiagnostic[],
          ]
        : api.batch(
            diagnosticProgram.getSyntacticDiagnostics.gen(),
            diagnosticProgram.getProgramDiagnostics.gen(),
            // Other projects report their own files. The separate program can lack some of them, so it gets no filter.
            diagnosticProgram.getSemanticDiagnostics.gen(
              diagnosticProgram === program ? owned.map((source) => source.fileName) : undefined,
            ),
          );

      for (const diagnostic of [...syntactic, ...programDiags, ...semantic]) {
        if (!diagnostic.fileName || owners.get(toRealPath(diagnostic.fileName)) === project) {
          addCompilerDiagnostic(diagnostic);
        }
      }
    } finally {
      ownedDiagProgram?.dispose();
      ownedDiagSnapshot?.dispose();
      ownedDiagResolver?.dispose();
      ownedDiagBaseResolver?.dispose();
    }
  }
}
