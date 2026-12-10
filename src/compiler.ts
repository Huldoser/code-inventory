import ts from 'typescript';
import { isBuiltin } from 'node:module';
import manifest from '../package.json' with { type: 'json' };
import { realpathSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { loadProjects, projectOwners, fileRules } from './projects.ts';
import type { Project, ScanOptions } from './projects.ts';
import { compare, discover, hash, hashFile, portablePath } from './discovery.ts';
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

/** Scan a project using the compiler API without emitting or executing project code. */
export function scan(rootDirectory: string, settings: ScanOptions = {}): Inventory {
  const root = realpathSync(rootDirectory);
  const discovered = discover(root);
  const rules = fileRules(settings);
  const projects = loadProjects(root, settings.projects);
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
    files: discovered.map((path) => ({
      path: portablePath(root, path),
      hash: hashFile(path),
      status: 'excluded',
      reason: rules.excluded(portablePath(root, path))
        ? 'scan-exclude'
        : /\.d\.[cm]?ts$/.test(path)
          ? 'declaration-file'
          : 'project-config',
    })),
    symbols,
    references: [],
    modules: [],
    exports: [],
    diagnostics,
    limitations,
  };

  const skipTypecheck = Boolean(settings.skipTypecheck);
  for (const diagnostic of projects.diagnostics) addCompilerDiagnostic(diagnostic);
  for (const project of projects.ordered)
    analyze(project, { root, owners, eligible, analyzed, rules, skipTypecheck, inventory, addCompilerDiagnostic });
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
      const owner = owners.get(resolve(root, file.path))?.path;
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
    diagnostics.push({
      code: `TS${diagnostic.code}`,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').replaceAll(root, '.'),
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
  addCompilerDiagnostic(diagnostic: ts.Diagnostic): void;
}

function analyze(
  project: Project,
  { root, owners, eligible, analyzed, rules, skipTypecheck, inventory, addCompilerDiagnostic }: AnalysisContext,
): void {
  const { symbols, diagnostics } = inventory;
  const rootNames = [...(project.path ? project.files : eligible)].filter(
    (path) => eligible.has(path) || /\.d\.[cm]?ts$/.test(path),
  );
  if (!rootNames.length) return;
  const options = {
    ...project.options,
    noEmit: true,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    types: project.options.types ?? [],
  };
  const host = { ...ts.createCompilerHost(options), useSourceOfProjectReferenceRedirect: () => true };
  const programOptions = { rootNames, options, projectReferences: project.references };
  let resolvedJavaScript = false;
  const resolutionCache = ts.createModuleResolutionCache(
    host.getCurrentDirectory(),
    host.getCanonicalFileName,
    options,
  );
  const resolvedModules = new Map<ts.Node, ts.ResolvedModuleFull | undefined>();
  const redirectedReferences = new Map<string, ts.ResolvedProjectReference | undefined>();
  const program = ts.createProgram({
    ...programOptions,
    host: {
      ...host,
      resolveModuleNameLiterals(literals, from, redirect, settings, source) {
        redirectedReferences.set(from, redirect);
        return literals.map((literal) => {
          const mode = ts.getModeForUsageLocation(source, literal, settings);
          const result = ts.resolveModuleName(literal.text, from, settings, host, resolutionCache, redirect, mode);
          const runtime = relativeJavaScript(from, literal.text, result.resolvedModule);
          if (runtime) resolvedJavaScript = true;
          const resolvedModule = runtime ?? result.resolvedModule;
          resolvedModules.set(literal, resolvedModule);
          return runtime ? { ...result, resolvedModule: runtime } : result;
        });
      },
    },
  });

  function relativeJavaScript(from: string, specifier: string, resolved: ts.ResolvedModuleFull | undefined) {
    if (!resolved || !/\.d\.[cm]?ts$/.test(resolved.resolvedFileName) || !/^\.{1,2}\//.test(specifier)) return;
    if (!javascriptDeclarations.has(extname(from) as ts.Extension)) return;
    const extension = extname(specifier) as ts.Extension;
    const declarationExtension = javascriptDeclarations.get(extension);
    if (!declarationExtension) return;
    const runtime = resolve(dirname(from), specifier);
    if (
      eligible.has(runtime) &&
      resolved.resolvedFileName === runtime.slice(0, -extension.length) + declarationExtension
    )
      return { ...resolved, resolvedFileName: runtime, extension };
  }
  const checker = program.getTypeChecker();
  const sources = program
    .getSourceFiles()
    .filter((source) => eligible.has(source.fileName))
    .sort((a, b) => compare(a.fileName, b.fileName));
  const sourceSet = new Set(sources.map((source) => source.fileName));
  const constructors = new Map<string, CodeSymbol>();
  const byNode = new Map<ts.Node, CodeSymbol>();
  const bySymbol = new Map<ts.Symbol, CodeSymbol>();
  const owned = sources.filter((source) => {
    if (!owners.has(source.fileName)) owners.set(source.fileName, project);
    return owners.get(source.fileName) === project;
  });
  for (const source of sources) collectDeclarations(source, null);
  collectExportedVariables();
  for (const source of owned) {
    analyzed.add(portablePath(root, source.fileName));
    collectExports(source);
    visit(source, null);
  }
  // Keep the project's declared types authoritative for compiler diagnostics.
  const diagnosticProgram =
    !skipTypecheck && resolvedJavaScript ? ts.createProgram({ ...programOptions, host }) : program;
  for (const diagnostic of [
    ...diagnosticProgram.getSyntacticDiagnostics(),
    ...diagnosticProgram.getOptionsDiagnostics(),
    ...(skipTypecheck ? [] : diagnosticProgram.getSemanticDiagnostics()),
  ]) {
    if (!diagnostic.file || owners.get(diagnostic.file.fileName) === project) addCompilerDiagnostic(diagnostic);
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
      !hasModifier(node, ts.SyntaxKind.DeclareKeyword)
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
      const ownedHere = owners.get(node.getSourceFile().fileName) === project;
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
        if (compilerSymbol) bySymbol.set(compilerSymbol, symbol);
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
      visitStatements(source, owners.get(source.fileName) === project, source.statements, null, false);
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
        redirectedReferences.get(sourceFile.fileName),
        mode,
      ).resolvedModule;
      resolved = relativeJavaScript(sourceFile.fileName, specifier.text, raw) ?? raw;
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
          if (!declaration || sourceSet.has(declaration.getSourceFile().fileName)) {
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
