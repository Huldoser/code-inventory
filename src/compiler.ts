import ts from 'typescript';
import { isBuiltin } from 'node:module';
import manifest from '../package.json' with { type: 'json' };
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { loadProjects, projectOwners, fileRules } from './projects.ts';
import type { Project, ScanOptions } from './projects.ts';
import { compare, discover, hash, hashFile, normalizePath, portablePath } from './discovery.ts';
import type { CodeSymbol, Diagnostic, Inventory, Location, ReferenceKind, SymbolKind } from './model.ts';

const limitations = [
  'References describe source occurrences, not execution counts or reachability.',
  'Public exports may have consumers outside the scanned root.',
  'Reflection, framework conventions, mutable aliases and runtime dispatch may hide usages.',
  'Default discovery omits dependency/build directories and does not follow symlinks.',
  'Each source file is counted in one project context; configuration-dependent alternatives may differ.',
  'Symbol IDs are snapshot-local and may change when source locations change.',
];

const javascriptDeclarations = new Map([
  [ts.Extension.Js, ts.Extension.Dts],
  [ts.Extension.Jsx, ts.Extension.Dts],
  [ts.Extension.Mjs, ts.Extension.Dmts],
  [ts.Extension.Cjs, ts.Extension.Dcts],
]);

export interface Scanner {
  /** Run an incremental scan, reusing unchanged TypeScript ASTs and programs across calls. */
  scan(options?: { force?: boolean }): Inventory;
  /** Clear all cached snapshots, parsed source files, and TypeScript programs. */
  reset(): void;
}

interface CachedSourceFile {
  mtimeMs: number;
  size: number;
  sourceFile: ts.SourceFile;
}

interface IncrementalState {
  sourceFiles: Map<string, CachedSourceFile>;
  programs: Map<string, ts.Program>;
  diagnosticPrograms: Map<string, ts.Program>;
  redirectedReferences: Map<string, Map<string, ts.ResolvedProjectReference | undefined>>;
  resolvedJavaScriptFiles: Map<string, Set<string>>;
  projectConfigHashes: Map<string, string>;
  lastInputSignature: string | null;
  lastInventory: Inventory | null;
}

function createIncrementalState(): IncrementalState {
  return {
    sourceFiles: new Map(),
    programs: new Map(),
    diagnosticPrograms: new Map(),
    redirectedReferences: new Map(),
    resolvedJavaScriptFiles: new Map(),
    projectConfigHashes: new Map(),
    lastInputSignature: null,
    lastInventory: null,
  };
}

function scriptTargetKey(
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
  options: ts.CompilerOptions,
): string {
  const compilerFlavor = `${options.moduleDetection ?? ''}:${options.jsx ?? ''}:${options.module ?? ''}:${options.target ?? ''}`;
  if (typeof languageVersionOrOptions === 'number') return `${languageVersionOrOptions}|${compilerFlavor}`;
  return `${languageVersionOrOptions.languageVersion}:${languageVersionOrOptions.impliedNodeFormat ?? ''}:${languageVersionOrOptions.jsDocParsingMode ?? ''}:${languageVersionOrOptions.setExternalModuleIndicator ? '1' : '0'}|${compilerFlavor}`;
}

function isReadOnlyExternalFile(fileName: string): boolean {
  const normalized = fileName.replaceAll('\\', '/');
  return normalized.includes('/node_modules/');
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
 * Reuses cached snapshots when no source, config, or manifest inputs changed, and reuses unchanged
 * TypeScript SourceFile ASTs and previous Programs when files are edited.
 */
export function createScanner(rootDirectory: string, settings: ScanOptions = {}): Scanner {
  const state = createIncrementalState();
  return {
    scan(scanOptions?: { force?: boolean }): Inventory {
      return runScan(rootDirectory, settings, state, Boolean(scanOptions?.force));
    },
    reset(): void {
      state.sourceFiles.clear();
      state.programs.clear();
      state.diagnosticPrograms.clear();
      state.redirectedReferences.clear();
      state.resolvedJavaScriptFiles.clear();
      state.projectConfigHashes.clear();
      state.lastInputSignature = null;
      state.lastInventory = null;
    },
  };
}

/** Scan a project using the compiler API without emitting or executing project code. */
export function scan(rootDirectory: string, settings: ScanOptions = {}): Inventory {
  return runScan(rootDirectory, settings);
}

function runScan(
  rootDirectory: string,
  settings: ScanOptions = {},
  state?: IncrementalState,
  force = false,
): Inventory {
  const rawRoot = realpathSync(rootDirectory);
  const root = normalizePath(rawRoot);
  const discovered = discover(root);
  const discoveredSet = new Set(discovered);
  const rules = fileRules(settings);
  const projects = loadProjects(root, settings.projects);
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
  const inputSignature = state
    ? hash(
        JSON.stringify({
          files: fileRecords,
          entries: projects.entries.map((path) => portablePath(root, path)),
          projects: projects.ordered.flatMap((project) => (project.path ? [portablePath(root, project.path)] : [])),
          inputs: projects.inputs,
          aux: auxiliarySignature(root, projects.ordered, discoveredSet),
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
    analyzer: { name: 'code-inventory', version: manifest.version, compilerVersion: ts.version },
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
  const activeSourceKeys = state ? new Set<string>() : undefined;
  const activeProjectKeys = state ? new Set<string>() : undefined;
  const configInputsHash = state ? hash(JSON.stringify(projects.inputs)) : '';
  for (const diagnostic of projects.diagnostics) addCompilerDiagnostic(diagnostic);
  for (const project of projects.ordered) {
    const projectKey = project.path ?? '<default>';
    activeProjectKeys?.add(projectKey);
    analyze(project, {
      root,
      owners,
      eligible,
      analyzed,
      rules,
      skipTypecheck,
      inventory,
      state,
      activeSourceKeys,
      configInputsHash,
      addCompilerDiagnostic,
    });
  }
  if (state && activeSourceKeys && activeProjectKeys) {
    for (const key of state.sourceFiles.keys()) {
      if (!activeSourceKeys.has(key)) state.sourceFiles.delete(key);
    }
    for (const key of state.programs.keys()) {
      if (!activeProjectKeys.has(key)) state.programs.delete(key);
    }
    for (const key of state.diagnosticPrograms.keys()) {
      if (!activeProjectKeys.has(key)) state.diagnosticPrograms.delete(key);
    }
    for (const key of state.redirectedReferences.keys()) {
      if (!activeProjectKeys.has(key)) state.redirectedReferences.delete(key);
    }
    for (const key of state.resolvedJavaScriptFiles.keys()) {
      if (!activeProjectKeys.has(key)) state.resolvedJavaScriptFiles.delete(key);
    }
    for (const key of state.projectConfigHashes.keys()) {
      if (!activeProjectKeys.has(key)) state.projectConfigHashes.delete(key);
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
    state.lastInputSignature = inputSignature;
    state.lastInventory = inventory;
  }
  return inventory;

  function addCompilerDiagnostic(diagnostic: ts.Diagnostic): void {
    let at: Location | null = null;
    if (diagnostic.file && diagnostic.start !== undefined) {
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      at = {
        file: portablePath(root, diagnostic.file.fileName),
        start: diagnostic.start,
        end: diagnostic.start + (diagnostic.length ?? 0),
        line: line + 1,
        column: character + 1,
      };
    }
    let message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').replaceAll(root, '.');
    if (rawRoot !== root) message = message.replaceAll(rawRoot, '.');
    diagnostics.push({
      code: `TS${diagnostic.code}`,
      message,
      location: at,
    });
  }
}

interface AnalysisContext {
  root: string;
  owners: Map<string, Project>;
  eligible: Set<string>;
  analyzed: Set<string>;
  rules: ReturnType<typeof fileRules>;
  skipTypecheck: boolean;
  inventory: Inventory;
  state: IncrementalState | undefined;
  activeSourceKeys: Set<string> | undefined;
  configInputsHash: string;
  addCompilerDiagnostic(diagnostic: ts.Diagnostic): void;
}

function analyze(
  project: Project,
  {
    root,
    owners,
    eligible,
    analyzed,
    rules,
    skipTypecheck,
    inventory,
    state,
    activeSourceKeys,
    configInputsHash,
    addCompilerDiagnostic,
  }: AnalysisContext,
): void {
  const { symbols, diagnostics } = inventory;
  const rootNames = [...(project.path ? project.files : eligible)].filter(
    (path) => eligible.has(path) || /\.d\.[cm]?ts$/.test(path),
  );
  if (!rootNames.length) return;
  const options: ts.CompilerOptions = {
    ...project.options,
    noEmit: true,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    types: project.options.types ?? [],
    traceResolution: false,
    listFiles: false,
    listEmittedFiles: false,
    diagnostics: false,
    extendedDiagnostics: false,
    explainFiles: false,
  };
  const baseHost = ts.createCompilerHost(options);
  const getSourceFile: ts.CompilerHost['getSourceFile'] = state
    ? (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
        const key = `${normalizePath(fileName)}\0${scriptTargetKey(languageVersionOrOptions, options)}`;
        activeSourceKeys?.add(key);
        if (!shouldCreateNewSourceFile) {
          const cached = state.sourceFiles.get(key);
          if (cached) {
            try {
              const stat = statSync(fileName);
              if (isReadOnlyExternalFile(fileName)) {
                if (cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.sourceFile;
              } else {
                const currentText = readFileSync(fileName, 'utf8');
                if (currentText === cached.sourceFile.text) return cached.sourceFile;
              }
            } catch {
              state.sourceFiles.delete(key);
            }
          }
        }
        const sourceFile = baseHost.getSourceFile(
          fileName,
          languageVersionOrOptions,
          onError,
          shouldCreateNewSourceFile,
        );
        if (sourceFile) {
          try {
            const stat = statSync(fileName);
            state.sourceFiles.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, sourceFile });
          } catch {
            // Skip caching virtual/unreadable paths.
          }
        }
        return sourceFile;
      }
    : baseHost.getSourceFile.bind(baseHost);
  const host = {
    ...baseHost,
    getSourceFile,
    useSourceOfProjectReferenceRedirect: () => true,
  };
  const projectKey = project.path ?? '<default>';
  const programOptions = { rootNames, options, projectReferences: project.references };
  let resolvedJavaScript = false;
  const resolutionCache = ts.createModuleResolutionCache(
    host.getCurrentDirectory(),
    host.getCanonicalFileName,
    options,
  );
  const resolvedModules = new Map<ts.Node, ts.ResolvedModuleFull | undefined>();
  const configChanged = state ? state.projectConfigHashes.get(projectKey) !== configInputsHash : false;
  if (state) state.projectConfigHashes.set(projectKey, configInputsHash);
  const redirectedReferences =
    state && !configChanged
      ? (state.redirectedReferences.get(projectKey) ?? new Map<string, ts.ResolvedProjectReference | undefined>())
      : new Map<string, ts.ResolvedProjectReference | undefined>();
  if (state) state.redirectedReferences.set(projectKey, redirectedReferences);
  const projectJsFiles =
    state && !configChanged ? (state.resolvedJavaScriptFiles.get(projectKey) ?? new Set<string>()) : new Set<string>();
  if (state) state.resolvedJavaScriptFiles.set(projectKey, projectJsFiles);
  const oldProgram = state?.programs.get(projectKey);
  const program = ts.createProgram({
    ...programOptions,
    ...(oldProgram ? { oldProgram } : {}),
    host: {
      ...host,
      resolveModuleNameLiterals(literals, from, redirect, settings, source) {
        const normalizedFrom = normalizePath(from);
        redirectedReferences.set(normalizedFrom, redirect);
        projectJsFiles.delete(normalizedFrom);
        return literals.map((literal) => {
          const mode = ts.getModeForUsageLocation(source, literal, settings);
          const result = ts.resolveModuleName(literal.text, from, settings, host, resolutionCache, redirect, mode);
          const runtime = relativeJavaScript(from, literal.text, result.resolvedModule);
          if (runtime) {
            resolvedJavaScript = true;
            projectJsFiles.add(normalizedFrom);
          }
          const resolvedModule = runtime ?? result.resolvedModule;
          resolvedModules.set(literal, resolvedModule);
          return runtime ? { ...result, resolvedModule: runtime } : result;
        });
      },
    },
  });
  if (state) state.programs.set(projectKey, program);
  const programFileNames = new Set(program.getSourceFiles().map((source) => normalizePath(source.fileName)));
  for (const file of projectJsFiles) {
    if (!programFileNames.has(file)) projectJsFiles.delete(file);
  }
  if (projectJsFiles.size > 0) resolvedJavaScript = true;

  function relativeJavaScript(from: string, specifier: string, resolved: ts.ResolvedModuleFull | undefined) {
    if (!resolved || !/\.d\.[cm]?ts$/.test(resolved.resolvedFileName) || !/^\.{1,2}\//.test(specifier)) return;
    if (!javascriptDeclarations.has(extname(from) as ts.Extension)) return;
    const extension = extname(specifier) as ts.Extension;
    const declarationExtension = javascriptDeclarations.get(extension);
    if (!declarationExtension) return;
    const runtime = normalizePath(resolve(dirname(from), specifier));
    if (
      eligible.has(runtime) &&
      normalizePath(resolved.resolvedFileName) === runtime.slice(0, -extension.length) + declarationExtension
    )
      return { ...resolved, resolvedFileName: runtime, extension };
  }
  const checker = program.getTypeChecker();
  const sources = program
    .getSourceFiles()
    .filter((source) => eligible.has(normalizePath(source.fileName)))
    .sort((a, b) => compare(normalizePath(a.fileName), normalizePath(b.fileName)));
  const sourceSet = new Set(sources.map((source) => normalizePath(source.fileName)));
  const constructors = new Map<string, CodeSymbol>();
  const byNode = new Map<ts.Node, CodeSymbol>();
  const bySymbol = new Map<ts.Symbol, CodeSymbol>();
  const owned = sources.filter((source) => {
    const fileName = normalizePath(source.fileName);
    if (!owners.has(fileName)) owners.set(fileName, project);
    return owners.get(fileName) === project;
  });
  for (const source of sources) collectDeclarations(source, null);
  collectExportedVariables();
  for (const source of owned) {
    analyzed.add(portablePath(root, source.fileName));
    collectExports(source);
    visit(source, null);
  }
  // Keep the project's declared types authoritative for compiler diagnostics.
  const oldDiagnosticProgram = state?.diagnosticPrograms.get(projectKey);
  const diagnosticProgram =
    !skipTypecheck && resolvedJavaScript
      ? ts.createProgram({
          ...programOptions,
          ...(oldDiagnosticProgram ? { oldProgram: oldDiagnosticProgram } : {}),
          host,
        })
      : program;
  if (state) {
    if (!skipTypecheck && resolvedJavaScript) state.diagnosticPrograms.set(projectKey, diagnosticProgram);
    else state.diagnosticPrograms.delete(projectKey);
  }
  for (const diagnostic of [
    ...diagnosticProgram.getSyntacticDiagnostics(),
    ...diagnosticProgram.getOptionsDiagnostics(),
    ...(skipTypecheck ? [] : diagnosticProgram.getSemanticDiagnostics()),
  ]) {
    if (!diagnostic.file || owners.get(normalizePath(diagnostic.file.fileName)) === project)
      addCompilerDiagnostic(diagnostic);
  }
  function location(node: ts.Node): Location {
    const source = node.getSourceFile();
    const start = node.getStart(source);
    const { line, character } = source.getLineAndCharacterOfPosition(start);
    return {
      file: portablePath(root, source.fileName),
      start,
      end: node.getEnd(),
      line: line + 1,
      column: character + 1,
    };
  }

  function kindOf(node: ts.Node): SymbolKind | null {
    if (ts.isFunctionDeclaration(node)) return node.body ? 'function' : null;
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return 'function';
    if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))
      return node.body ? 'method' : null;
    if (ts.isConstructorDeclaration(node)) return node.body ? 'constructor' : null;
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return 'class';
    if (ts.isInterfaceDeclaration(node)) return 'interface';
    if (ts.isTypeAliasDeclaration(node)) return 'type';
    if (ts.isEnumDeclaration(node)) return 'enum';
    if (
      ts.isModuleDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.body &&
      !(node.flags & ts.NodeFlags.GlobalAugmentation) &&
      !isAmbient(node)
    )
      return 'namespace';
    return null;
  }

  function nameNode(node: ts.Node): ts.Node | undefined {
    const named = node as ts.NamedDeclaration;
    if (named.name) return named.name;
    const parent = node.parent;
    if (
      parent &&
      (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent))
    )
      return parent.name;
    return undefined;
  }

  function collectDeclarations(node: ts.Node, containerId: string | null): void {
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
      const ownedHere = owners.get(normalizePath(node.getSourceFile().fileName)) === project;
      if (ownedHere) symbols.push(symbol);
      if (kind === 'constructor' && containerId) constructors.set(containerId, symbol);
      byNode.set(node, symbol);
      if (ownedHere && (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))) {
        diagnostics.push({
          code: 'accessor-dispatch',
          message: 'Accessor declarations are inventoried, but implicit getter/setter dispatch is not resolved.',
          location: at,
        });
      }
      if (
        ownedHere &&
        (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isVariableDeclarationList(node.parent.parent) &&
        !(node.parent.parent.flags & ts.NodeFlags.Const)
      ) {
        diagnostics.push({
          code: 'mutable-binding',
          message: 'Function binding can be reassigned; references are not attributed to its initializer.',
          location: at,
        });
      }
      if (named) {
        const compilerSymbol = checker.getSymbolAtLocation(named);
        // Preserve merged primary declarations (function, class, enum) when a namespace merges with them.
        if (compilerSymbol && !(kind === 'namespace' && bySymbol.has(compilerSymbol))) {
          bySymbol.set(compilerSymbol, symbol);
        }
      }
      // Named expressions have both an inner name and an outer variable binding.
      if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && ts.isVariableDeclaration(node.parent)) {
        const outer = checker.getSymbolAtLocation(node.parent.name);
        if (outer) bySymbol.set(outer, symbol);
      }
      containerId = symbol.id;
    }
    ts.forEachChild(node, (child) => collectDeclarations(child, containerId));
  }

  function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
    return ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((modifier) => modifier.kind === kind);
  }

  function isAmbient(node: ts.Node): boolean {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      if (hasModifier(current, ts.SyntaxKind.DeclareKeyword)) return true;
    }
    return false;
  }

  function hasExportModifier(node: ts.Node): boolean {
    return hasModifier(node, ts.SyntaxKind.ExportKeyword);
  }

  function collectExportedVariables(): void {
    const exportedSymbols = new Set<ts.Symbol>();
    for (const source of sources) {
      const moduleSymbol = checker.getSymbolAtLocation(source);
      if (!moduleSymbol) continue;
      for (const exported of checker.getExportsOfModule(moduleSymbol)) {
        const target = canonical(exported);
        if (target) exportedSymbols.add(target);
        for (const declaration of target?.declarations ?? []) {
          if (ts.isExportAssignment(declaration)) {
            const expression = unwrap(declaration.expression);
            if (ts.isIdentifier(expression)) {
              const exprSymbol = canonical(checker.getSymbolAtLocation(expression));
              if (exprSymbol) exportedSymbols.add(exprSymbol);
            }
          }
        }
      }
    }

    function visitStatements(
      source: ts.SourceFile,
      ownedHere: boolean,
      statements: ts.NodeArray<ts.Statement>,
      containerId: string | null,
      insideNamespace: boolean,
    ): void {
      for (const statement of statements) {
        if (ts.isModuleDeclaration(statement) && statement.body) {
          if (
            !ts.isIdentifier(statement.name) ||
            isAmbient(statement) ||
            statement.flags & ts.NodeFlags.GlobalAugmentation
          ) {
            continue;
          }
          let current: ts.ModuleDeclaration | ts.ModuleBody = statement;
          let nsContainer = containerId;
          while (ts.isModuleDeclaration(current) && current.body) {
            nsContainer = byNode.get(current)?.id ?? nsContainer;
            current = current.body;
          }
          if (ts.isModuleBlock(current)) {
            visitStatements(source, ownedHere, current.statements, nsContainer, true);
          }
          continue;
        }
        if (!ts.isVariableStatement(statement)) continue;
        if (!(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        const statementExported = hasExportModifier(statement);
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue;
          const compilerSymbol = checker.getSymbolAtLocation(declaration.name);
          const isExported = insideNamespace
            ? statementExported
            : statementExported || (!!compilerSymbol && exportedSymbols.has(compilerSymbol));
          if (!isExported) continue;
          if (compilerSymbol && bySymbol.has(compilerSymbol)) continue;
          if (declaration.initializer) {
            const init = unwrap(declaration.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isClassExpression(init)) continue;
            if ((ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) && resolveExpression(init)) continue;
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
      visitStatements(source, owners.get(normalizePath(source.fileName)) === project, source.statements, null, false);
    }
  }

  function hasDefaultModifier(node: ts.Node): boolean {
    return (
      ts.canHaveModifiers(node) &&
      !!ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
    );
  }

  function canonical(symbol: ts.Symbol | undefined): ts.Symbol | undefined {
    if (!symbol) return undefined;
    return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  }

  function resolveSymbol(symbol: ts.Symbol | undefined, seen = new Set<ts.Symbol>()): CodeSymbol | undefined {
    const actual = canonical(symbol);
    if (!actual || seen.has(actual)) return undefined;
    if (actual.flags & ts.SymbolFlags.Accessor) return undefined;
    if (
      actual.declarations?.some(
        (declaration) =>
          ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) &&
          !(declaration.parent.flags & ts.NodeFlags.Const),
      )
    )
      return undefined;
    const direct = bySymbol.get(actual);
    if (direct) return direct;
    seen.add(actual);
    for (const declaration of actual.declarations ?? []) {
      const stored = byNode.get(declaration);
      if (stored) return stored;
      if (
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const
      ) {
        const expression = unwrap(declaration.initializer);
        if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression)) {
          const target = resolveSymbol(checker.getSymbolAtLocation(expression), seen);
          if (target) return target;
        }
      }
    }
    return undefined;
  }

  function unwrap(node: ts.Expression): ts.Expression {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      node = node.expression;
    return node;
  }

  function resolveExpression(node: ts.Expression): CodeSymbol | undefined {
    const expression = unwrap(node);
    const direct = byNode.get(expression);
    if (direct) return direct;
    if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression))
      return resolveSymbol(checker.getSymbolAtLocation(expression));
    if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
      const property = checker.getTypeAtLocation(expression.expression).getProperty(expression.argumentExpression.text);
      return resolveSymbol(property);
    }
    return undefined;
  }

  function collectExports(source: ts.SourceFile): void {
    const moduleSymbol = checker.getSymbolAtLocation(source);
    if (!moduleSymbol) return;
    const file = portablePath(root, source.fileName);
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      let target = resolveSymbol(exported);
      if (!target) {
        for (const declaration of canonical(exported)?.declarations ?? []) {
          if (ts.isExportAssignment(declaration)) target = resolveExpression(declaration.expression);
        }
      }
      inventory.exports.push({ file, name: exported.name, targetId: target?.id ?? null });
    }
  }

  function addReference(target: CodeSymbol, node: ts.Node, kind: ReferenceKind, callerId: string | null): void {
    const at = location(node);
    inventory.references.push({ targetId: target.id, kind, location: at, callerId, scope: rules.scope(at.file) });
  }

  function declarationName(node: ts.Node): boolean {
    const parent = node.parent;
    return (
      !!parent &&
      (parent as ts.NamedDeclaration).name === node &&
      !ts.isPropertyAccessExpression(parent) &&
      !ts.isShorthandPropertyAssignment(parent) &&
      !ts.isJsxAttribute(parent)
    );
  }

  function contextKind(node: ts.Node): ReferenceKind {
    for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
      if (ts.isImportDeclaration(parent) || ts.isImportEqualsDeclaration(parent)) return 'import';
      if (ts.isExportDeclaration(parent)) return 'reexport';
      if (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) {
        if (node === parent.tagName || node.parent === parent.tagName) return 'jsx';
      }
      if (ts.isTypeNode(parent)) return 'type';
      if (ts.isExpressionStatement(parent) || ts.isStatement(parent)) break;
    }
    return 'read';
  }

  function addModule(
    node: ts.Node,
    specifier: ts.Expression | undefined,
    kind: 'import' | 'export' | 'dynamic-import' | 'require',
    callerId: string | null,
    typeOnly = false,
  ): void {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      diagnostics.push({
        code: 'dynamic-module',
        message: 'Module path is not a literal; its dependencies are unknown.',
        location: location(node),
      });
      return;
    }
    const sourceFile = node.getSourceFile();
    let resolved: ts.ResolvedModuleFull | undefined;
    if (resolvedModules.has(specifier)) {
      resolved = resolvedModules.get(specifier);
    } else {
      const mode =
        kind === 'require'
          ? ts.ModuleKind.CommonJS
          : kind === 'dynamic-import'
            ? ts.ModuleKind.ESNext
            : ts.getModeForUsageLocation(sourceFile, specifier, options);
      const raw = ts.resolveModuleName(
        specifier.text,
        sourceFile.fileName,
        options,
        host,
        resolutionCache,
        redirectedReferences.get(normalizePath(sourceFile.fileName)),
        mode,
      ).resolvedModule;
      const runtime = relativeJavaScript(sourceFile.fileName, specifier.text, raw);
      if (runtime) resolvedJavaScript = true;
      resolved = runtime ?? raw;
    }
    inventory.modules.push({
      callerId,
      specifier: specifier.text,
      kind,
      location: location(specifier),
      typeOnly,
      resolvedFile: resolved ? portablePath(root, resolved.resolvedFileName) : null,
    });
    if (!resolved && !isBuiltin(specifier.text))
      diagnostics.push({
        code: 'unresolved-module',
        message: `Module could not be resolved: ${specifier.text}`,
        location: location(specifier),
      });
  }

  function isCommonJsRequire(expression: ts.Expression): boolean {
    if (!ts.isIdentifier(expression) || expression.text !== 'require') return false;
    const binding = checker.getSymbolAtLocation(expression);
    return (
      !binding?.declarations?.length ||
      binding.declarations.every(
        (decl) =>
          decl.getSourceFile().isDeclarationFile &&
          ts.isVariableDeclaration(decl) &&
          !!decl.parent.parent.parent &&
          (ts.isSourceFile(decl.parent.parent.parent) ||
            (ts.isModuleBlock(decl.parent.parent.parent) &&
              !!(decl.parent.parent.parent.parent.flags & ts.NodeFlags.GlobalAugmentation))),
      )
    );
  }

  function visit(node: ts.Node, callerId: string | null, callTargetNode?: ts.Node): void {
    const declaration = byNode.get(node);
    if (declaration && declaration.kind !== 'variable' && declaration.kind !== 'namespace') callerId = declaration.id;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const erased =
        clause?.isTypeOnly ||
        (!options.verbatimModuleSyntax &&
          !clause?.name &&
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 &&
          bindings.elements.every((item) => item.isTypeOnly));
      addModule(node, node.moduleSpecifier, 'import', callerId, Boolean(erased));
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      addModule(node, node.moduleSpecifier, 'export', callerId, node.isTypeOnly);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addModule(node, node.moduleReference.expression, 'require', callerId, node.isTypeOnly);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = unwrap(node.expression);
      if (expression.kind === ts.SyntaxKind.ImportKeyword)
        addModule(node, node.arguments?.[0], 'dynamic-import', callerId);
      else if (isCommonJsRequire(expression)) {
        addModule(node, node.arguments?.[0], 'require', callerId);
      } else {
        const target = resolveExpression(expression);
        if (target) {
          addReference(target, node.expression, ts.isNewExpression(node) ? 'construct' : 'call', callerId);
          if (ts.isNewExpression(node) && target.kind === 'class') {
            const constructor = constructors.get(target.id);
            if (constructor) addReference(constructor, node.expression, 'construct', callerId);
          }
          callTargetNode = ts.isPropertyAccessExpression(expression)
            ? expression.name
            : ts.isElementAccessExpression(expression)
              ? expression.argumentExpression
              : expression;
        } else {
          const signature = checker.getResolvedSignature(node);
          const declaration = signature?.declaration;
          if (!declaration || sourceSet.has(normalizePath(declaration.getSourceFile().fileName))) {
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
      (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)) &&
      node.parent.propertyName === node;
    if (
      (ts.isIdentifier(node) || (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent))) &&
      !aliasSource &&
      node !== callTargetNode &&
      (!declarationName(node) || importOrExport === 'import' || importOrExport === 'reexport')
    ) {
      let compilerSymbol = checker.getSymbolAtLocation(node);
      if (ts.isShorthandPropertyAssignment(node.parent))
        compilerSymbol = checker.getShorthandAssignmentValueSymbol(node.parent);
      const target =
        ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent)
          ? resolveExpression(node.parent)
          : resolveSymbol(compilerSymbol);
      if (target) addReference(target, node, importOrExport, callerId);
    }
    ts.forEachChild(node, (child) => visit(child, callerId, callTargetNode));
  }
}
