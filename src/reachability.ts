import { posix } from 'node:path';
import { globMatcher } from './globs.ts';
import type { EntryOrigin } from './package-entries.ts';
import { isAnonymous, selectSymbol } from './query.ts';
import { shortestPaths, type Edge } from './search.ts';
import type { CodeSymbol, Inventory, Location, ModuleReference, SymbolKind } from './model.ts';

type Step = {
  from: string;
  kind: ModuleReference['kind'] | 'call' | 'construct' | 'jsx' | 'read';
  location: Location;
  /** The call goes through an interface, base class, union or reassigned binding. */
  dispatch?: 'possible';
};

export interface IndirectReference {
  id: string;
  name: string;
  location: Location;
  references: { from: string; location: Location }[];
}

export interface Reachability {
  snapshotId: string;
  entries: string[];
  entrySymbols?: string[];
  entryOrigins?: EntryOrigin[];
  completeness: Inventory['completeness'];
  diagnostics: Inventory['diagnostics'];
  /** One shortest-path predecessor per reached module or declaration. Roots have no predecessor. */
  reached: { id: string; via: Step | null }[];
  declarations: { id: string; name: string; location: Location; status: 'reachable' | 'no-known-path' }[];
  indirectlyReferenced?: IndirectReference[];
  unreachedFiles?: string[];
  limitations: string[];
}

const moduleId = (file: string) => 'module:' + file;
const callable = new Set<SymbolKind>(['function', 'method', 'constructor']);

/** Trace resolved direct calls, construction, JSX elements and literal module edges from selected source files. */
export function reachability(
  inventory: Inventory,
  files: readonly string[],
  options: {
    entryGlobs?: readonly string[];
    entrySymbols?: readonly string[];
    entryExports?: boolean;
    includeReads?: boolean;
  } = {},
): Reachability {
  const selected = new Set(files.map((file) => posix.normalize(file.replaceAll('\\', '/'))));
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
  for (const glob of options.entryGlobs ?? []) {
    const matches = [...analyzed].filter(globMatcher([glob]));
    if (!matches.length) throw new Error('No analyzed entry files match: ' + glob);
    for (const file of matches) selected.add(file);
  }
  const entries = [...selected].sort();
  if (options.entryExports && !entries.length) {
    throw new Error('Select at least one entry file when using --entry-exports.');
  }
  const invoked = new Set<string>();
  for (const selector of options.entrySymbols ?? []) {
    const symbol = selectSymbol(inventory, selector);
    if (!callable.has(symbol.kind)) {
      throw new Error('Entry symbol must be a function, method or constructor: ' + selector);
    }
    invoked.add(symbol.id);
  }
  if (options.entryExports) {
    const symbolsById = new Map<string, CodeSymbol>();
    const members = new Map<string, string[]>();
    for (const symbol of inventory.symbols) {
      symbolsById.set(symbol.id, symbol);
      // Code outside the class can't call a `#private` member, and nothing can name an anonymous function.
      if (!symbol.containerId || !callable.has(symbol.kind) || symbol.name.startsWith('#') || isAnonymous(symbol)) {
        continue;
      }
      const list = members.get(symbol.containerId);
      if (list) list.push(symbol.id);
      else members.set(symbol.containerId, [symbol.id]);
    }
    for (const exported of inventory.exports) {
      if (!selected.has(exported.file) || !exported.targetId) continue;
      const symbol = symbolsById.get(exported.targetId);
      if (!symbol) continue;
      if (callable.has(symbol.kind) || symbol.kind === 'class') invoked.add(symbol.id);
      if (symbol.kind === 'class' || symbol.kind === 'variable') {
        for (const memberId of members.get(symbol.id) ?? []) invoked.add(memberId);
      }
    }
  }
  const entrySymbols = [...invoked].sort();
  if (!entries.length && !entrySymbols.length) throw new Error('Select at least one entry file or symbol.');
  for (const file of entries) {
    if (!analyzed.has(file)) throw new Error('Entry file was not analyzed: ' + file);
  }

  const edges = new Map<string, Edge<Step>[]>();
  function connect(to: string, via: Step): void {
    const edge = { to, via, possible: !!via.dispatch };
    const list = edges.get(via.from);
    if (list) list.push(edge);
    else edges.set(via.from, [edge]);
  }
  for (const ref of inventory.references) {
    if (ref.kind === 'call' || ref.kind === 'construct' || ref.kind === 'jsx') {
      connect(ref.targetId, {
        from: ref.callerId ?? moduleId(ref.location.file),
        kind: ref.kind,
        location: ref.location,
        ...(ref.dispatch ? { dispatch: ref.dispatch } : {}),
      });
    }
  }
  if (options.includeReads) {
    for (const ref of inventory.references) {
      if (ref.kind === 'read') {
        connect(ref.targetId, {
          from: ref.callerId ?? moduleId(ref.location.file),
          kind: 'read',
          location: ref.location,
          ...(ref.dispatch ? { dispatch: ref.dispatch } : {}),
        });
      }
    }
  }
  // Older snapshots lack the containing declaration on module edges.
  const byFile = new Map<string, CodeSymbol[]>();
  for (const dep of inventory.modules) {
    if (dep.typeOnly || !dep.resolvedFile || !analyzed.has(dep.resolvedFile)) continue;
    let caller = dep.callerId;
    if (caller === undefined && (dep.kind === 'require' || dep.kind === 'dynamic-import')) {
      let symbols = byFile.get(dep.location.file);
      if (!symbols) {
        symbols = inventory.symbols
          .filter((s) => s.location.file === dep.location.file)
          .sort((a, b) => a.location.end - a.location.start - (b.location.end - b.location.start));
        byFile.set(dep.location.file, symbols);
      }
      caller = symbols.find((s) => s.location.start <= dep.location.start && dep.location.end <= s.location.end)?.id;
    }
    connect(moduleId(dep.resolvedFile), {
      from: caller ?? moduleId(dep.location.file),
      kind: dep.kind,
      location: dep.location,
    });
  }

  const paths = shortestPaths([...entries.map(moduleId), ...entrySymbols], (id) => edges.get(id) ?? []);
  const declarations: Reachability['declarations'] = inventory.symbols
    .filter((s) => ['class', 'constructor', 'function', 'method'].includes(s.kind))
    .map((s) => ({
      id: s.id,
      name: s.name,
      location: s.location,
      status: paths.has(s.id) ? 'reachable' : 'no-known-path',
    }));
  const readsByTarget = new Map<string, { from: string; location: Location }[]>();
  for (const ref of inventory.references) {
    if (ref.kind !== 'read') continue;
    const from = ref.callerId ?? moduleId(ref.location.file);
    if (!paths.has(from)) continue;
    const list = readsByTarget.get(ref.targetId);
    if (list) list.push({ from, location: ref.location });
    else readsByTarget.set(ref.targetId, [{ from, location: ref.location }]);
  }
  const indirectlyReferenced: IndirectReference[] = [];
  for (const decl of declarations) {
    if (decl.status !== 'no-known-path') continue;
    const refs = readsByTarget.get(decl.id);
    if (!refs?.length) continue;
    indirectlyReferenced.push({
      id: decl.id,
      name: decl.name,
      location: decl.location,
      references: refs,
    });
  }
  const reachedFiles = new Set<string>();
  for (const id of paths.keys()) {
    if (id.startsWith('module:')) reachedFiles.add(id.slice('module:'.length));
  }
  for (const decl of declarations) {
    if (decl.status === 'reachable') reachedFiles.add(decl.location.file);
  }
  const unreachedFiles = [...analyzed].filter((file) => !reachedFiles.has(file)).sort();
  return {
    snapshotId: inventory.snapshotId,
    entries,
    ...(entrySymbols.length ? { entrySymbols } : {}),
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    reached: [...paths].map(([id, { via }]) => ({ id, via })),
    declarations,
    ...(indirectlyReferenced.length ? { indirectlyReferenced } : {}),
    ...(unreachedFiles.length ? { unreachedFiles } : {}),
    limitations: [
      'Paths follow resolved direct calls, construction and source module edges. Conditional code can contribute a path.',
      ...(inventory.references.some((ref) => ref.dispatch)
        ? [
            'Calls through interfaces, base classes, unions and reassigned bindings reach every known implementation, and are marked possible.',
          ]
        : []),
      'Callbacks, external API consumers, framework dispatch, class initialization and computed imports can hide paths.',
      'No known path is relative to the selected entries and supported edges. Runtime execution is unknown.',
    ],
  };
}

/** Return one shortest path in entry-to-target order, or null for an unreached ID. */
export function entryPath(report: Reachability, id: string): Reachability['reached'] | null {
  const nodes = new Map(report.reached.map((node) => [node.id, node]));
  let node = nodes.get(id);
  if (!node) return null;
  const path = [node];
  while (node.via) {
    const parent = nodes.get(node.via.from);
    if (!parent || path.length >= nodes.size) throw new Error('Invalid reachability predecessor chain.');
    path.push(parent);
    node = parent;
  }
  return path.reverse();
}
