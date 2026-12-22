import ts from '@typescript/typescript6';
import { relative, resolve } from 'node:path';
import type { CodeSymbol, Inventory } from '../src/index.ts';

export interface Mismatch {
  symbol: string;
  /** Reference sites as `file:line:column`. */
  sites: string[];
}

export interface Comparison {
  compared: number;
  references: number;
  /** Sites TypeScript finds and the inventory doesn't. */
  missing: Mismatch[];
  /** Sites the inventory attributes to a symbol with certainty and TypeScript doesn't. */
  extra: Mismatch[];
}

/** TypeScript names files with forward slashes on every platform. */
function absolutePath(root: string, file: string): string {
  return resolve(root, file).replaceAll('\\', '/');
}

/** Open a project in the TypeScript 6 language service, limited to the files the inventory analyzed. */
export function languageService(root: string, inventory: Inventory, config = 'tsconfig.json') {
  const configPath = absolutePath(root, config);
  const parsed = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config ?? {},
    ts.sys,
    root,
  );
  const files = inventory.files
    .filter((file) => file.status === 'analyzed' && /\.[cm]?[jt]sx?$/.test(file.path))
    .map((file) => absolutePath(root, file.path));
  const settings: ts.CompilerOptions = {
    ...parsed.options,
    allowJs: true,
    noEmit: true,
    composite: false,
    incremental: false,
    skipLibCheck: true,
  };
  const service = ts.createLanguageService({
    getScriptFileNames: () => files,
    getScriptVersion: () => '1',
    getScriptSnapshot: (file) => {
      const text = ts.sys.readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => settings,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  });
  return { service, files, selected: parsed.fileNames };
}

/**
 * Compare an inventory with TypeScript's own find-references, which editors use. TypeScript 6 runs it, so the
 * reference implementation shares no code with the scanner's TypeScript 7 adapter.
 */
export function compareWithLanguageService(
  root: string,
  inventory: Inventory,
  options: { config?: string; select?: (symbol: CodeSymbol) => boolean } = {},
): Comparison {
  const { service, files } = languageService(root, inventory, options.config);
  const program = service.getProgram()!;
  const analyzed = new Set(files);
  const byTarget = new Map<string, Inventory['references']>();
  for (const reference of inventory.references) {
    const list = byTarget.get(reference.targetId);
    if (list) list.push(reference);
    else byTarget.set(reference.targetId, [reference]);
  }
  const site = (file: string, position: number): string => {
    const at = program.getSourceFile(file)!.getLineAndCharacterOfPosition(position);
    return `${relative(root, file).replaceAll('\\', '/')}:${at.line + 1}:${at.character + 1}`;
  };

  const inDocComment = (reference: ts.ReferenceEntry): boolean => {
    let node: ts.Node | undefined = program.getSourceFile(reference.fileName);
    while (node) {
      if (ts.isJSDoc(node)) return true;
      const { start } = reference.textSpan;
      node = node.getChildren().find((child) => child.pos <= start && start < child.end);
    }
    return false;
  };
  // `import { a as b }` is one reference, recorded at `b`.
  const localName = (reference: ts.ReferenceEntry): ts.TextSpan => {
    const source = program.getSourceFile(reference.fileName)!;
    const { start } = reference.textSpan;
    let node: ts.Node = source;
    for (let next: ts.Node | undefined = source; next;) {
      node = next;
      if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName?.getStart(source) === start)
        return ts.createTextSpanFromBounds(node.name.getStart(source), node.name.end);
      next = ts.forEachChild(node, (child) => (child.pos <= start && start < child.end ? child : undefined));
    }
    return reference.textSpan;
  };
  const accessorKey = (symbol: CodeSymbol): string => `${symbol.containerId}\0${symbol.name}`;
  const accessors = new Map<string, string[]>();
  for (const symbol of inventory.symbols) {
    if (symbol.kind !== 'method' || symbol.containerId === null) continue;
    const text = program.getSourceFile(absolutePath(root, symbol.location.file))?.text.slice(symbol.location.start);
    if (!text || !/^(?:(?:public|protected|private|static|override)\s+)*[gs]et\s/.test(text)) continue;
    const pair = accessors.get(accessorKey(symbol));
    if (pair) pair.push(symbol.id);
    else accessors.set(accessorKey(symbol), [symbol.id]);
  }

  const result: Comparison = { compared: 0, references: 0, missing: [], extra: [] };
  for (const symbol of inventory.symbols) {
    if (options.select && !options.select(symbol)) continue;
    const file = absolutePath(root, symbol.location.file);
    const source = program.getSourceFile(file);
    const name = source && nameOf(source, symbol);
    if (!source || !name) continue;
    const start = name.getStart(source);
    const groups = (service.findReferences(file, start) ?? []).map(({ definition, references }) => ({
      // Imports of this declaration have their own alias definitions. The remaining definitions are the interface
      // members and overrides that TypeScript groups with it.
      own: (definition.fileName === file && definition.textSpan.start === start) || definition.kind === 'alias',
      references: references.filter((reference) => analyzed.has(reference.fileName) && !inDocComment(reference)),
    }));
    const related = groups.flatMap(({ references }) => references);
    const found = groups
      .filter((group) => group.own)
      .flatMap(({ references }) => references.filter((reference) => !reference.isDefinition));
    // TypeScript treats a getter and its setter as one property.
    const own = (accessors.get(accessorKey(symbol)) ?? [symbol.id]).flatMap((id) => byTarget.get(id) ?? []);
    const matches = (reference: ts.ReferenceEntry, ours: Inventory['references'][number]): boolean => {
      const span = localName(reference);
      const end = ts.textSpanEnd(span);
      // A call is recorded at its whole callee, such as `box['open']` or `(box.open)`, and TypeScript at the name.
      return (
        absolutePath(root, ours.location.file) === reference.fileName &&
        ours.location.start <= span.start &&
        ours.location.end >= end &&
        /^['"`\])!\s]*$/.test(program.getSourceFile(reference.fileName)!.text.slice(end, ours.location.end))
      );
    };
    result.compared++;
    result.references += found.length;
    const missing = found.filter((reference) => !own.some((ours) => matches(reference, ours)));
    const extra = own.filter((ours) => !ours.dispatch && !related.some((reference) => matches(reference, ours)));
    if (missing.length)
      result.missing.push({
        symbol: symbol.id + ' ' + symbol.name,
        sites: missing.map((r) => site(r.fileName, r.textSpan.start)),
      });
    if (extra.length)
      result.extra.push({
        symbol: symbol.id + ' ' + symbol.name,
        sites: extra.map((r) => `${r.location.file}:${r.location.line}:${r.location.column} ${r.kind}`),
      });
  }
  return result;
}

export interface ReferencingFiles {
  /** Files that use the symbol, itself or through a type its class extends or implements. */
  used: Set<string>;
  /** Files that only import, re-export or declare the symbol, which are neither right nor wrong as an answer. */
  mentioned: Set<string>;
  /** Every file an editor lists, including sibling classes that declare or use a member of the same interface. */
  listed: Set<string>;
}

/** List the other files that refer to each symbol, according to the search behind an editor's "find all references". */
export function referencingFiles(root: string, inventory: Inventory, symbols: readonly CodeSymbol[]) {
  const { service, files } = languageService(root, inventory);
  const program = service.getProgram()!;
  const checker = program.getTypeChecker();
  const analyzed = new Set(files);

  /** Walk down to a position and return its ancestors, outermost first. */
  const nodesAt = (file: string, position: number): ts.Node[] => {
    const nodes: ts.Node[] = [];
    for (let node: ts.Node | undefined = program.getSourceFile(file); node;) {
      nodes.push(node);
      node = ts.forEachChild(node, (child) => (child.pos <= position && position < child.end ? child : undefined));
    }
    return nodes;
  };
  const typeAt = (file: string, position: number): ts.Node | undefined =>
    nodesAt(file, position).findLast((node) => ts.isClassLike(node) || ts.isInterfaceDeclaration(node));
  /** Add a class and everything it extends or implements. */
  const collectParents = (type: ts.Node, parents: Set<ts.Node>): Set<ts.Node> => {
    if (parents.has(type) || !(ts.isClassLike(type) || ts.isInterfaceDeclaration(type))) return parents;
    parents.add(type);
    for (const { expression } of type.heritageClauses?.flatMap((clause) => [...clause.types]) ?? []) {
      let symbol = checker.getSymbolAtLocation(expression);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      for (const declaration of symbol?.declarations ?? []) collectParents(declaration, parents);
    }
    return parents;
  };

  const result = new Map<string, ReferencingFiles>();
  for (const symbol of symbols) {
    const file = absolutePath(root, symbol.location.file);
    const source = program.getSourceFile(file);
    const name = source && nameOf(source, symbol);
    if (!source || !name) continue;
    const start = name.getStart(source);
    const owner = symbol.kind === 'method' ? typeAt(file, start) : undefined;
    const parents = owner && collectParents(owner, new Set());
    const found: ReferencingFiles = { used: new Set(), mentioned: new Set(), listed: new Set() };
    for (const { definition, references } of service.findReferences(file, start) ?? []) {
      const definedIn = parents && typeAt(definition.fileName, definition.textSpan.start);
      const related = !parents || !definedIn || parents.has(definedIn);
      for (const reference of references) {
        if (reference.fileName === file || reference.isDefinition || !analyzed.has(reference.fileName)) continue;
        const path = relative(root, reference.fileName).replaceAll('\\', '/');
        const nodes = nodesAt(reference.fileName, reference.textSpan.start);
        // A position before its innermost node's first token is inside a comment.
        if (nodes.at(-1)!.getStart() > reference.textSpan.start) continue;
        if (nodes.some((node) => ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) {
          found.mentioned.add(path);
          continue;
        }
        found.listed.add(path);
        if (!related) continue;
        if (isDeclarationName(nodes.at(-1)!)) found.mentioned.add(path);
        else found.used.add(path);
      }
    }
    for (const path of found.used) found.mentioned.delete(path);
    result.set(symbol.id, found);
  }
  return result;
}

function isDeclarationName(node: ts.Node): boolean {
  const { parent } = node;
  return (
    (ts.isClassElement(parent) ||
      ts.isTypeElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

/** List the files that a project's TypeScript config selects. */
export function configuredFiles(root: string, inventory: Inventory): Set<string> {
  const { selected } = languageService(root, inventory);
  return new Set([...selected].map((file) => relative(root, file).replaceAll('\\', '/')));
}

/** Find the identifier that names a declaration. Anonymous functions and constructors have none. */
function nameOf(source: ts.SourceFile, symbol: CodeSymbol): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found || node.pos > symbol.location.start || node.end < symbol.location.end) return;
    if (node.getStart(source) === symbol.location.start && node.end === symbol.location.end) {
      for (const owner of [node, node.parent]) {
        const name = (owner as ts.Node & { name?: ts.Node }).name;
        if (name?.getText(source) === symbol.name) {
          found = name;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
