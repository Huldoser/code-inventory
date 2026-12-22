import { certainFirst, selectSymbol } from './query.ts';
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

function isCallEdge(ref: Reference): ref is Reference & { kind: CallEdgeKind } {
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
  const maxDepth = parseMaxDepth(options);
  const target = selectSymbol(inventory, selector);
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const incoming = new Map<string, (Reference & { kind: CallEdgeKind })[]>();

  for (const ref of certainFirst(inventory.references)) {
    if (!isCallEdge(ref)) continue;
    const list = incoming.get(ref.targetId);
    if (list) list.push(ref);
    else incoming.set(ref.targetId, [ref]);
  }

  const visited = new Set<string>([target.id]);
  const queue: { id: string; depth: number }[] = [{ id: target.id, depth: 0 }];
  const nodes: CallGraphNode[] = [];
  let truncated = false;

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    const refs = incoming.get(current.id);
    if (!refs) continue;

    for (const ref of refs) {
      const callerId = ref.callerId ?? moduleId(ref.location.file);
      if (visited.has(callerId)) continue;
      if (maxDepth !== null && current.depth >= maxDepth) {
        truncated = true;
        continue;
      }
      visited.add(callerId);
      const nextDepth = current.depth + 1;
      const symbol = ref.callerId ? (symbolsById.get(ref.callerId) ?? null) : null;
      nodes.push({
        id: callerId,
        depth: nextDepth,
        symbol,
        scope: ref.scope,
        via: {
          peer: current.id,
          kind: ref.kind,
          location: ref.location,
          ...(ref.dispatch ? { dispatch: ref.dispatch } : {}),
        },
      });
      if (ref.callerId !== null) {
        queue.push({ id: ref.callerId, depth: nextDepth });
      }
    }
  }

  return {
    schemaVersion: 1,
    kind: 'call-graph',
    direction: 'callers',
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    target,
    maxDepth,
    nodes,
    truncated,
  };
}

/** Traverse transitive outgoing invocation edges (calls, constructions, JSX elements) from a target symbol. */
export function callees(inventory: Inventory, selector: string, options?: CallGraphOptions): CallGraph {
  const maxDepth = parseMaxDepth(options);
  const target = selectSymbol(inventory, selector);
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const outgoing = new Map<string, (Reference & { kind: CallEdgeKind })[]>();

  for (const ref of certainFirst(inventory.references)) {
    if (!isCallEdge(ref) || ref.callerId === null) continue;
    const list = outgoing.get(ref.callerId);
    if (list) list.push(ref);
    else outgoing.set(ref.callerId, [ref]);
  }

  const visited = new Set<string>([target.id]);
  const queue: { id: string; depth: number }[] = [{ id: target.id, depth: 0 }];
  const nodes: CallGraphNode[] = [];
  let truncated = false;

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    const refs = outgoing.get(current.id);
    if (!refs) continue;

    for (const ref of refs) {
      const calleeId = ref.targetId;
      if (visited.has(calleeId)) continue;
      if (maxDepth !== null && current.depth >= maxDepth) {
        truncated = true;
        continue;
      }
      visited.add(calleeId);
      const nextDepth = current.depth + 1;
      const symbol = symbolsById.get(calleeId) ?? null;
      nodes.push({
        id: calleeId,
        depth: nextDepth,
        symbol,
        scope: symbol?.scope ?? ref.scope,
        via: {
          peer: current.id,
          kind: ref.kind,
          location: ref.location,
          ...(ref.dispatch ? { dispatch: ref.dispatch } : {}),
        },
      });
      queue.push({ id: calleeId, depth: nextDepth });
    }
  }

  return {
    schemaVersion: 1,
    kind: 'call-graph',
    direction: 'callees',
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    target,
    maxDepth,
    nodes,
    truncated,
  };
}
