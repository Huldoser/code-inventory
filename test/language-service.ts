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

/**
 * Compare an inventory with TypeScript's own find-references, which editors use. TypeScript 6 runs it, so the
 * reference implementation shares no code with the scanner's TypeScript 7 adapter.
 */
export function compareWithLanguageService(
  root: string,
  inventory: Inventory,
  options: { config?: string; select?: (symbol: CodeSymbol) => boolean } = {},
): Comparison {
  const configPath = resolve(root, options.config ?? 'tsconfig.json');
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config ?? {},
    ts.sys,
    root,
  );
  const files = inventory.files
    .filter((file) => file.status === 'analyzed' && /\.[cm]?[jt]sx?$/.test(file.path))
    .map((file) => resolve(root, file.path));
  const settings: ts.CompilerOptions = {
    ...config.options,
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
    const text = program.getSourceFile(resolve(root, symbol.location.file))?.text.slice(symbol.location.start);
    if (!text || !/^(?:(?:public|protected|private|static|override)\s+)*[gs]et\s/.test(text)) continue;
    const pair = accessors.get(accessorKey(symbol));
    if (pair) pair.push(symbol.id);
    else accessors.set(accessorKey(symbol), [symbol.id]);
  }

  const result: Comparison = { compared: 0, references: 0, missing: [], extra: [] };
  for (const symbol of inventory.symbols) {
    if (options.select && !options.select(symbol)) continue;
    const file = resolve(root, symbol.location.file);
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
        resolve(root, ours.location.file) === reference.fileName &&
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
