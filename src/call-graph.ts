import { selectSymbol } from './query.ts';
import { shortestPaths, type Edge } from './search.ts';
import type { CodeSymbol, Inventory, Location, Reference, Scope } from './model.ts';

export type CallEdgeKind = 'call' | 'construct' | 'jsx';

export interface CallGraphOptions {
  maxDepth?: number;
}

export interface CallGraphNode {
  id: string;
  depth: number;
  symbol: CodeSymbol | null;
  scope: Scope;
  via: {
    peer: string;
    kind: CallEdgeKind;
    location: Location;
    /** The call goes through an interface, base class, union or reassigned binding. */
    dispatch?: 'possible';
  };
}

export interface CallGraph {
  schemaVersion: 1;
  kind: 'call-graph';
  direction: 'callers' | 'callees';
  snapshotId: string;
  completeness: Inventory['completeness'];
  diagnostics: Inventory['diagnostics'];
  target: CodeSymbol;
  maxDepth: number | null;
  nodes: CallGraphNode[];
  truncated: boolean;
}

const moduleId = (file: string) => 'module:' + file;

type CallReference = Reference & { kind: CallEdgeKind };

function isCallEdge(ref: Reference): ref is CallReference {
  return ref.kind === 'call' || ref.kind === 'construct' || ref.kind === 'jsx';
}

function parseMaxDepth(options?: CallGraphOptions): number | null {
  if (options?.maxDepth === undefined) return null;
  if (typeof options.maxDepth !== 'number' || !Number.isInteger(options.maxDepth) || options.maxDepth < 0) {
    throw new Error('maxDepth must be a non-negative integer.');
  }
  return options.maxDepth;
}

/** Traverse transitive incoming invocation edges (calls, constructions, JSX elements) to a target symbol. */
export function callers(inventory: Inventory, selector: string, options?: CallGraphOptions): CallGraph {
  return callGraph(inventory, selector, 'callers', options);
}

/** Traverse transitive outgoing invocation edges (calls, constructions, JSX elements) from a target symbol. */
export function callees(inventory: Inventory, selector: string, options?: CallGraphOptions): CallGraph {
  return callGraph(inventory, selector, 'callees', options);
}

function callGraph(
  inventory: Inventory,
  selector: string,
  direction: CallGraph['direction'],
  options?: CallGraphOptions,
): CallGraph {
  const maxDepth = parseMaxDepth(options);
  const target = selectSymbol(inventory, selector);
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const edges = new Map<string, Edge<CallReference>[]>();
  for (const ref of inventory.references) {
    if (!isCallEdge(ref) || (direction === 'callees' && ref.callerId === null)) continue;
    const caller = ref.callerId ?? moduleId(ref.location.file);
    const [from, to] = direction === 'callers' ? [ref.targetId, caller] : [caller, ref.targetId];
    const edge = { to, via: ref, possible: !!ref.dispatch };
    const list = edges.get(from);
    if (list) list.push(edge);
    else edges.set(from, [edge]);
  }

  const edgesFrom = (id: string) => edges.get(id) ?? [];
  const found = shortestPaths([target.id], edgesFrom, maxDepth ?? Infinity);
  const nodes: CallGraphNode[] = [];
  let truncated = false;
  for (const [id, { via, depth }] of found) {
    if (depth === maxDepth && edgesFrom(id).some(({ to }) => !found.has(to))) truncated = true;
    if (!via) continue;
    const symbol = symbolsById.get(id) ?? null;
    nodes.push({
      id,
      depth,
      symbol,
      scope: direction === 'callers' ? via.scope : (symbol?.scope ?? via.scope),
      via: {
        peer: direction === 'callers' ? via.targetId : via.callerId!,
        kind: via.kind,
        location: via.location,
        ...(via.dispatch ? { dispatch: via.dispatch } : {}),
      },
    });
  }

  return {
    schemaVersion: 1,
    kind: 'call-graph',
    direction,
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    target,
    maxDepth,
    nodes,
    truncated,
  };
}
