import { version as tsVersion } from 'typescript';
import {
  API,
  ModuleKind,
  SymbolFlags,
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
  type Declaration,
  type ElementAccessExpression,
  type Expression,
  type ModuleBody,
  type ModuleDeclaration,
  type Node,
  type NodeArray,
  type SourceFile,
  type Statement,
  type StringLiteralLikeNode,
  type __String,
} from 'typescript/ast';
import {
  canHaveModifiers,
  isArrowFunction,
  isAsExpression,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isClassExpression,
  isConstructorDeclaration,
  isElementAccessExpression,
  isEnumDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isExpressionStatement,
  isExternalModuleReference,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportSpecifier,
  isInterfaceDeclaration,
  isJsxAttribute,
  isJsxClosingElement,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isMethodDeclaration,
  isModuleBlock,
  isModuleDeclaration,
  isNamedImports,
  isNewExpression,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isSatisfiesExpression,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isSourceFile,
  isStatement,
  isStringLiteral,
  isTypeAliasDeclaration,
  isTypeAssertion,
  isTypeNode,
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
import { compare, discover, hash, hashFile, normalizePath, portablePath } from './discovery.ts';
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
    if (state.api) {
      try {
        state.api.close();
      } catch {
        // Ignore errors while closing the API.
      }
      state.api = null;
    }
  }

  return {
    scan(scanOptions?: { force?: boolean }): Inventory {
      if (state.closed) throw new Error('Scanner has been closed.');
      const api = (state.api ??= new API());
      return runScan(rootDirectory, settings, api, state, Boolean(scanOptions?.force));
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

/** Scan a project using the compiler API without emitting or executing project code. */
export function scan(rootDirectory: string, settings: ScanOptions = {}): Inventory {
  using api = new API();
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

  const paths = options.paths;
  const { baseUrl, pathsBasePath } = options as CompilerOptions & { baseUrl?: string; pathsBasePath?: string };
  const pathsBase = baseUrl ?? pathsBasePath ?? (project.path ? dirname(project.path) : root);

  if (paths) {
    const exact = paths[moduleName];
    if (exact) {
      for (const target of exact) {
        const candidate = normalizePath(resolve(pathsBase, target));
        const found = sfcByRealPath.get(candidate);
        if (found) return { resolvedFileName: found.virtualPath };
      }
    }
    const wildcardKeys = Object.keys(paths)
      .filter((key) => {
        const first = key.indexOf('*');
        return first !== -1 && key.indexOf('*', first + 1) === -1;
      })
      .sort((a, b) => b.indexOf('*') - a.indexOf('*') || compare(a, b));
    for (const key of wildcardKeys) {
      const star = key.indexOf('*');
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (
        moduleName.length >= prefix.length + suffix.length &&
        moduleName.startsWith(prefix) &&
        moduleName.endsWith(suffix)
      ) {
        const matched = moduleName.slice(prefix.length, moduleName.length - suffix.length);
        for (const target of paths[key] ?? []) {
          const targetStar = target.indexOf('*');
          if (targetStar !== -1 && target.indexOf('*', targetStar + 1) !== -1) continue;
          const substituted =
            targetStar === -1 ? target : target.slice(0, targetStar) + matched + target.slice(targetStar + 1);
          const candidate = normalizePath(resolve(pathsBase, substituted));
          const found = sfcByRealPath.get(candidate);
          if (found) return { resolvedFileName: found.virtualPath };
        }
      }
    }
  }

  if (baseUrl) {
    const candidate = normalizePath(resolve(baseUrl, moduleName));
    const found = sfcByRealPath.get(candidate);
    if (found) return { resolvedFileName: found.virtualPath };
  }

  return undefined;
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
    if (existsSync(declPath)) jsWithAdjacentDeclaration.add(file);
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
      ...project.options,
      noEmit: true,
      allowJs: true,
      checkJs: false,
      skipLibCheck: true,
      types: project.options.types ?? [],
      traceResolution: false,
    };
    const resolvedJsFlag = {
      value: Boolean(state && jsWithAdjacentDeclaration.size > 0 && state.resolvedJavaScriptProjects.has(projectKey)),
    };
    let resolver: ModuleResolver | undefined;
    if (jsWithAdjacentDeclaration.size > 0 || sfcByRealPath.size > 0) {
      const baseResolver = api.createModuleResolver(options);
      newResolvers.push(baseResolver);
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
          if (jsWithAdjacentDeclaration.size > 0 && /^\.{1,2}\//.test(moduleName)) {
            const ext = extname(moduleName).toLowerCase();
            if (javascriptDeclarations.has(ext)) {
              const candidate = normalizePath(resolve(containingDirectory, moduleName));
              if (jsWithAdjacentDeclaration.has(candidate)) {
                resolvedJsFlag.value = true;
                return { resolvedFileName: candidate };
              }
            }
          }
          const fallback = baseResolver.resolveModuleName(moduleName, containingDirectory, resolutionMode, cbOptions);
          const resolved = fallback.resolvedModule;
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

      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i]!;
        const program = state
          ? snapshot.getProgram(state.programIds.get(item.projectKey)!)!
          : snapshot.operation.createdPrograms![i]!;
        analyze(item, program, snapshot, {
          api,
          root,
          owners,
          eligible,
          sfcByRealPath,
          toRealPath,
          toPortableRealPath,
          jsWithAdjacentDeclaration,
          analyzed,
          rules,
          skipTypecheck,
          inventory,
          addCompilerDiagnostic,
        });
        if (state) {
          if (item.resolvedJsFlag.value) state.resolvedJavaScriptProjects.add(item.projectKey);
          else state.resolvedJavaScriptProjects.delete(item.projectKey);
        }
      }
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
  for (const entry of inventory.exports) {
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
      compare(a.location.file, b.location.file) || a.location.start - b.location.start || compare(a.kind, b.kind),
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

interface AnalysisContext {
  api: API;
  root: string;
  owners: Map<string, Project>;
  eligible: Set<string>;
  sfcByRealPath: ReadonlyMap<string, ExtractedSfc>;
  toRealPath(fileName: string): string;
  toPortableRealPath(fileName: string): string;
  jsWithAdjacentDeclaration: Set<string>;
  analyzed: Set<string>;
  rules: ReturnType<typeof fileRules>;
  skipTypecheck: boolean;
  inventory: Inventory;
  addCompilerDiagnostic(diagnostic: TSDiagnostic): void;
}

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
    analyzed,
    rules,
    skipTypecheck,
    inventory,
    addCompilerDiagnostic,
  }: AnalysisContext,
): void {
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
  const byNode = new Map<Node, CodeSymbol>();
  const bySymbol = new Map<TSSymbol, CodeSymbol>();
  const owned = sources.filter((source) => {
    const fileName = toRealPath(source.fileName);
    if (!owners.has(fileName)) owners.set(fileName, project);
    return owners.get(fileName) === project;
  });

  // Per-program batched lookup caches.
  const symbolAtLocationCache = new Map<Node, TSSymbol | undefined>();
  const shorthandValueCache = new Map<Node, TSSymbol | undefined>();
  const canonicalCache = new Map<TSSymbol, TSSymbol | undefined>();
  const elementPropertyCache = new Map<ElementAccessExpression, TSSymbol | undefined>();
  const resolvedSignatureCache = new Map<Node, Signature>();
  const resolvedModuleCache = new Map<StringLiteralLikeNode, ResolvedModule | undefined>();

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

  function canonical(symbol: TSSymbol | undefined): TSSymbol | undefined {
    if (!symbol) return undefined;
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol;
    if (canonicalCache.has(symbol)) return canonicalCache.get(symbol);
    const aliased = checker.getAliasedSymbol(symbol);
    const resolved = checker.isUnknownSymbol(aliased) ? undefined : aliased;
    canonicalCache.set(symbol, resolved);
    return resolved;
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

  function nameNode(node: Node): Node | undefined {
    const named = node as Declaration & { name?: Node };
    if (named.name) return named.name;
    const parent = node.parent;
    if (parent && (isVariableDeclaration(parent) || isPropertyAssignment(parent) || isPropertyDeclaration(parent)))
      return parent.name;
    return undefined;
  }

  // Phase 2: Local AST Pass 1 — Collect Declarations, then batch-resolve declaration symbols.
  const pendingDeclBindings: { node: Node; symbol: CodeSymbol; isNamespace: boolean }[] = [];

  function collectDeclarations(node: Node, containerId: string | null): void {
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
      };
      const ownedHere = owners.get(toRealPath(node.getSourceFile().fileName)) === project;
      if (ownedHere) symbols.push(symbol);
      if (kind === 'constructor' && containerId) constructors.set(containerId, symbol);
      byNode.set(node, symbol);
      if (ownedHere && (isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node))) {
        diagnostics.push({
          code: 'accessor-dispatch',
          message: 'Accessor declarations are inventoried, but implicit getter/setter dispatch is not resolved.',
          location: at,
        });
      }
      if (
        ownedHere &&
        (isArrowFunction(node) || isFunctionExpression(node)) &&
        isVariableDeclaration(node.parent) &&
        isVariableDeclarationList(node.parent.parent) &&
        !(node.parent.parent.flags & NodeFlags.Const)
      ) {
        diagnostics.push({
          code: 'mutable-binding',
          message: 'Function binding can be reassigned; references are not attributed to its initializer.',
          location: at,
        });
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
    node.forEachChild((child) => collectDeclarations(child, containerId));
  }

  for (const source of sources) collectDeclarations(source, null);
  batchSymbolsAtLocations(pendingDeclBindings.map((entry) => entry.node));
  for (const entry of pendingDeclBindings) {
    const compilerSymbol = getCachedSymbolAtLocation(entry.node);
    // Preserve merged primary declarations (function, class, enum) when a namespace merges with them.
    if (compilerSymbol && !(entry.isNamespace && bySymbol.has(compilerSymbol))) {
      bySymbol.set(compilerSymbol, entry.symbol);
    }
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

  function resolveSymbol(symbol: TSSymbol | undefined, seen = new Set<TSSymbol>()): CodeSymbol | undefined {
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
          !(declaration.parent.flags & NodeFlags.Const)
        ) {
          return undefined;
        }
      }
    }
    if (direct) return direct;
    seen.add(actual);
    for (const handle of actual.declarations) {
      if (!sourcePathKeys.has(handle.path) && /\.d\.[cm]?ts$/i.test(handle.path)) continue;
      const declaration = handle.resolve();
      if (!declaration) continue;
      const stored = byNode.get(declaration);
      if (stored) return stored;
      if (
        isVariableDeclaration(declaration) &&
        declaration.initializer &&
        isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & NodeFlags.Const
      ) {
        const expression = unwrap(declaration.initializer);
        if (isIdentifier(expression) || isPropertyAccessExpression(expression)) {
          const target = resolveSymbol(getCachedSymbolAtLocation(expression), seen);
          if (target) return target;
        }
      }
      if (isCommonJsModuleExportsProperty(declaration)) {
        if (isShorthandPropertyAssignment(declaration)) {
          const valueSym = shorthandValueCache.has(declaration)
            ? shorthandValueCache.get(declaration)
            : checker.getShorthandAssignmentValueSymbol(declaration);
          const target = resolveSymbol(valueSym, seen);
          if (target) return target;
        } else if (isPropertyAssignment(declaration)) {
          const target = resolveExpression(declaration.initializer);
          if (target) return target;
        }
      }
    }
    return undefined;
  }

  function resolveExpression(node: Expression): CodeSymbol | undefined {
    const expression = unwrap(node);
    const direct = byNode.get(expression);
    if (direct) return direct;
    if (isIdentifier(expression) || isPropertyAccessExpression(expression))
      return resolveSymbol(getCachedSymbolAtLocation(expression));
    if (isElementAccessExpression(expression) && isStringLiteralLike(expression.argumentExpression)) {
      let property: TSSymbol | undefined;
      if (elementPropertyCache.has(expression)) {
        property = elementPropertyCache.get(expression);
      } else {
        property = checker.getTypeAtLocation(expression.expression).getProperty(expression.argumentExpression.text);
        elementPropertyCache.set(expression, property);
      }
      return resolveSymbol(property);
    }
    return undefined;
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
  if (validModuleSymbols.length) {
    const exportLists = runBatch(
      api,
      validModuleSymbols.map((sym) => checker.getExportsOfModule.gen(sym)),
    );
    const allExported: TSSymbol[] = [];
    const cjsFallbackSources: { source: SourceFile; sym: TSSymbol }[] = [];
    for (let i = 0; i < validModuleSymbols.length; i++) {
      const sym = validModuleSymbols[i]!;
      const list = exportLists[i] ?? [];
      exportsByModuleSymbol.set(sym, list);
      allExported.push(...list);
      if (!list.length) {
        const src = sources.find((s) => moduleSymbolBySource.get(s) === sym);
        if (src?.commonJsModuleIndicator) cjsFallbackSources.push({ source: src, sym });
      }
    }
    if (cjsFallbackSources.length) {
      const exportMaps = runBatch(
        api,
        cjsFallbackSources.map(({ sym }) => sym.getExports.gen()),
      );
      const exportEqualsEntries: { sym: TSSymbol; exportEquals: TSSymbol }[] = [];
      for (let i = 0; i < cjsFallbackSources.length; i++) {
        const expEq = exportMaps[i]?.get('export=' as __String);
        if (expEq) exportEqualsEntries.push({ sym: cjsFallbackSources[i]!.sym, exportEquals: expEq });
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
          const compilerSymbol = getCachedSymbolAtLocation(declaration.name);
          const isExported = insideNamespace
            ? statementExported
            : statementExported || (!!compilerSymbol && exportedSymbols.has(compilerSymbol));
          if (!isExported) continue;
          if (compilerSymbol && bySymbol.has(compilerSymbol)) continue;
          if (declaration.initializer) {
            const init = unwrap(declaration.initializer);
            if (isArrowFunction(init) || isFunctionExpression(init) || isClassExpression(init)) continue;
            if ((isIdentifier(init) || isPropertyAccessExpression(init)) && resolveExpression(init)) continue;
          }
          const at = location(declaration);
          const symbol: CodeSymbol = {
            id: `${at.file}:${at.start}:variable`,
            name: declaration.name.text,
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
        }
      }
    }

    for (const source of sources) {
      visitStatements(owners.get(toRealPath(source.fileName)) === project, source.statements, null, false);
    }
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
      inventory.exports.push({ file, name: exported.name, targetId: target?.id ?? null });
    }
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

    const importOrExport = contextKind(node);
    const aliasSource =
      node.parent &&
      (isImportSpecifier(node.parent) || isExportSpecifier(node.parent)) &&
      node.parent.propertyName === node;
    if (
      (isIdentifier(node) || (isStringLiteralLike(node) && isElementAccessExpression(node.parent))) &&
      !aliasSource &&
      (!declarationName(node) || importOrExport === 'import' || importOrExport === 'reexport')
    ) {
      if (isShorthandPropertyAssignment(node.parent)) {
        shorthandQueryNodes.add(node.parent);
      } else if (isStringLiteralLike(node) && isElementAccessExpression(node.parent)) {
        elementAccessQueryNodes.add(node.parent);
      } else {
        symbolQueryNodes.add(node);
      }
    }
    node.forEachChild(preCollect);
  }

  for (const source of owned) preCollect(source);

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
        if (resolved && /\.d\.[cm]?ts$/.test(resolved.resolvedFileName) && /^\.{1,2}\//.test(entry.specifier.text)) {
          const fromExt = extname(entry.sourceFile.fileName).toLowerCase();
          const specExt = extname(entry.specifier.text).toLowerCase();
          const declExt = javascriptDeclarations.get(specExt);
          if (javascriptDeclarations.has(fromExt) && declExt) {
            const runtime = normalizePath(resolve(dirname(entry.sourceFile.fileName), entry.specifier.text));
            if (
              eligible.has(runtime) &&
              normalizePath(resolved.resolvedFileName) === runtime.slice(0, -specExt.length) + declExt
            ) {
              resolvedJsFlag.value = true;
              resolved = { ...resolved, resolvedFileName: runtime, extension: specExt };
            }
          }
        }
        resolvedModuleCache.set(entry.specifier, resolved);
      }
    }
  }

  // Wave B: Batch alias dereferencing + const alias chain initializers.
  batchCanonical([
    ...symbolAtLocationCache.values(),
    ...shorthandValueCache.values(),
    ...elementPropertyCache.values(),
  ]);

  // Pre-resolve const variable alias chains (e.g. `const alias = fn; alias();`) in batches.
  {
    let frontier = new Set<TSSymbol>();
    for (const sym of [
      ...symbolAtLocationCache.values(),
      ...shorthandValueCache.values(),
      ...elementPropertyCache.values(),
    ]) {
      const actual = canonical(sym);
      if (actual && !bySymbol.has(actual)) frontier.add(actual);
    }
    const inspected = new Set<TSSymbol>();
    for (let depth = 0; depth < 8 && frontier.size > 0; depth++) {
      const initNodes: Node[] = [];
      for (const sym of frontier) {
        if (inspected.has(sym)) continue;
        inspected.add(sym);
        for (const handle of sym.declarations) {
          if (handle.kind !== SyntaxKind.VariableDeclaration || !sourcePathKeys.has(handle.path)) continue;
          const decl = handle.resolve();
          if (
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
      if (!initNodes.length) break;
      batchSymbolsAtLocations(initNodes);
      const nextSyms = initNodes.map((n) => getCachedSymbolAtLocation(n));
      batchCanonical(nextSyms);
      frontier = new Set();
      for (const sym of nextSyms) {
        const actual = canonical(sym);
        if (actual && !bySymbol.has(actual) && !inspected.has(actual)) frontier.add(actual);
      }
    }
  }

  // Wave C: Batch getResolvedSignature ONLY for calls/news whose target did not resolve to a CodeSymbol.
  const unresolvedCallNodes: Node[] = [];
  for (const node of callOrNewNodes) {
    const expr = unwrap(node.expression);
    if (isCommonJsRequire(expr)) continue;
    if (!resolveExpression(expr)) unresolvedCallNodes.push(node);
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

  function addReference(target: CodeSymbol, node: Node, kind: ReferenceKind, callerId: string | null): void {
    const at = location(node);
    inventory.references.push({ targetId: target.id, kind, location: at, callerId, scope: rules.scope(at.file) });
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
    const resolved = resolvedModuleCache.get(specifier);
    inventory.modules.push({
      callerId,
      specifier: specifier.text,
      kind,
      location: location(specifier),
      typeOnly,
      resolvedFile: resolved ? toPortableRealPath(resolved.resolvedFileName) : null,
    });
    if (!resolved && !isBuiltin(specifier.text))
      diagnostics.push({
        code: 'unresolved-module',
        message: `Module could not be resolved: ${specifier.text}`,
        location: location(specifier),
      });
  }

  function visit(node: Node, callerId: string | null, callTargetNode?: Node): void {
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
        const target = resolveExpression(expression);
        if (target) {
          addReference(target, node.expression, isNewExpression(node) ? 'construct' : 'call', callerId);
          if (isNewExpression(node) && target.kind === 'class') {
            const constructor = constructors.get(target.id);
            if (constructor) addReference(constructor, node.expression, 'construct', callerId);
          }
          callTargetNode = isPropertyAccessExpression(expression)
            ? expression.name
            : isElementAccessExpression(expression)
              ? expression.argumentExpression
              : expression;
        } else {
          const signature = resolvedSignatureCache.get(node) ?? checker.getResolvedSignature(node);
          const declHandle = checker.isUnknownSignature(signature) ? undefined : signature.declaration;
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
    const importOrExport = contextKind(node);
    const aliasSource =
      node.parent &&
      (isImportSpecifier(node.parent) || isExportSpecifier(node.parent)) &&
      node.parent.propertyName === node;
    if (
      (isIdentifier(node) || (isStringLiteralLike(node) && isElementAccessExpression(node.parent))) &&
      !aliasSource &&
      node !== callTargetNode &&
      (!declarationName(node) || importOrExport === 'import' || importOrExport === 'reexport')
    ) {
      let target: CodeSymbol | undefined;
      if (isStringLiteralLike(node) && isElementAccessExpression(node.parent)) {
        target = resolveExpression(node.parent);
      } else if (isShorthandPropertyAssignment(node.parent)) {
        const compilerSymbol = shorthandValueCache.has(node.parent)
          ? shorthandValueCache.get(node.parent)
          : checker.getShorthandAssignmentValueSymbol(node.parent);
        target = resolveSymbol(compilerSymbol);
      } else {
        target = resolveSymbol(getCachedSymbolAtLocation(node));
      }
      if (target) addReference(target, node, importOrExport, callerId);
    }
    node.forEachChild((child) => visit(child, callerId, callTargetNode));
  }

  for (const source of owned) {
    analyzed.add(toPortableRealPath(source.fileName));
    collectExports(source);
    visit(source, null);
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
          ...api.batch(diagnosticProgram.getSyntacticDiagnostics.gen(), diagnosticProgram.getProgramDiagnostics.gen()),
          [] as readonly TSDiagnostic[],
        ]
      : api.batch(
          diagnosticProgram.getSyntacticDiagnostics.gen(),
          diagnosticProgram.getProgramDiagnostics.gen(),
          diagnosticProgram.getSemanticDiagnostics.gen(),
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
