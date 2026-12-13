import type { BaselineSummary } from './baseline.ts';
import type { CallGraph } from './call-graph.ts';
import { compare } from './discovery.ts';
import type { CodeSymbol, Inventory, Location, ModuleReference } from './model.ts';
import type { Reachability } from './reachability.ts';
import { escapeMarkdown } from './report.ts';

export interface ModuleCycleEdge {
  from: string;
  to: string;
  kind: ModuleReference['kind'];
  specifier: string;
  location: Location;
}

export interface ModuleCycle {
  files: string[];
  path: string[];
  edges: ModuleCycleEdge[];
}

export interface ModuleCyclesReport {
  schemaVersion: 1;
  kind: 'module-cycles';
  snapshotId: string;
  completeness: Inventory['completeness'];
  diagnostics: Inventory['diagnostics'];
  cycles: ModuleCycle[];
  baseline?: BaselineSummary;
}

export interface ModuleGraphOptions {
  includeTypeOnly?: boolean;
}

function collectModuleEdges(inventory: Inventory, options: ModuleGraphOptions = {}) {
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
  const files = [...analyzed].sort(compare);
  const edges: ModuleCycleEdge[] = [];
  for (const dep of inventory.modules) {
    if (!options.includeTypeOnly && dep.typeOnly) continue;
    if (!dep.resolvedFile || !analyzed.has(dep.location.file) || !analyzed.has(dep.resolvedFile)) continue;
    edges.push({
      from: dep.location.file,
      to: dep.resolvedFile,
      kind: dep.kind,
      specifier: dep.specifier,
      location: dep.location,
    });
  }
  edges.sort(
    (a, b) =>
      compare(a.from, b.from) || compare(a.to, b.to) || a.location.start - b.location.start || compare(a.kind, b.kind),
  );
  return { files, edges };
}

/** Iterative Tarjan's strongly connected components algorithm in deterministic sorted order. */
function tarjanScc(nodes: readonly string[], adjacency: Map<string, string[]>): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  for (const root of nodes) {
    if (index.has(root)) continue;
    const callStack: { node: string; neighbors: string[]; cursor: number }[] = [
      { node: root, neighbors: adjacency.get(root) ?? [], cursor: 0 },
    ];
    index.set(root, nextIndex);
    lowlink.set(root, nextIndex);
    nextIndex++;
    stack.push(root);
    onStack.add(root);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.cursor < frame.neighbors.length) {
        const next = frame.neighbors[frame.cursor++]!;
        if (!index.has(next)) {
          index.set(next, nextIndex);
          lowlink.set(next, nextIndex);
          nextIndex++;
          stack.push(next);
          onStack.add(next);
          callStack.push({ node: next, neighbors: adjacency.get(next) ?? [], cursor: 0 });
        } else if (onStack.has(next)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, index.get(next)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!;
          lowlink.set(parent.node, Math.min(lowlink.get(parent.node)!, lowlink.get(frame.node)!));
        }
        if (lowlink.get(frame.node) === index.get(frame.node)) {
          const component: string[] = [];
          while (stack.length > 0) {
            const member = stack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === frame.node) break;
          }
          components.push(component);
        }
      }
    }
  }
  return components;
}

/** Find one shortest closed path starting and ending at `start` within `members`. */
function shortestCyclePath(start: string, members: Set<string>, adjacency: Map<string, string[]>): string[] {
  const parent = new Map<string, string>();
  const queue: string[] = [];
  for (const next of adjacency.get(start) ?? []) {
    if (!members.has(next)) continue;
    if (next === start) return [start, start];
    if (!parent.has(next)) {
      parent.set(next, start);
      queue.push(next);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    for (const next of adjacency.get(current) ?? []) {
      if (!members.has(next)) continue;
      if (next === start) {
        const chain = [start];
        let cursor: string | undefined = current;
        while (cursor !== undefined) {
          chain.push(cursor);
          cursor = parent.get(cursor);
        }
        return chain.reverse();
      }
      if (!parent.has(next)) {
        parent.set(next, current);
        queue.push(next);
      }
    }
  }
  return [start, start];
}

/** Detect strongly connected module dependency cycles among analyzed source files. */
export function moduleCycles(inventory: Inventory, options: ModuleGraphOptions = {}): ModuleCyclesReport {
  const { files, edges } = collectModuleEdges(inventory, options);
  const adjacencySet = new Map<string, Set<string>>();
  for (const edge of edges) {
    let neighbors = adjacencySet.get(edge.from);
    if (!neighbors) {
      neighbors = new Set<string>();
      adjacencySet.set(edge.from, neighbors);
    }
    neighbors.add(edge.to);
  }
  const adjacency = new Map<string, string[]>();
  for (const [node, neighbors] of adjacencySet) {
    adjacency.set(node, [...neighbors].sort(compare));
  }

  const cycles: ModuleCycle[] = [];
  for (const component of tarjanScc(files, adjacency)) {
    const hasSelfLoop = component.length === 1 && adjacencySet.get(component[0]!)?.has(component[0]!);
    if (component.length < 2 && !hasSelfLoop) continue;
    const sortedFiles = [...component].sort(compare);
    const memberSet = new Set(sortedFiles);
    const cycleEdges = edges.filter((edge) => memberSet.has(edge.from) && memberSet.has(edge.to));
    const path = shortestCyclePath(sortedFiles[0]!, memberSet, adjacency);
    cycles.push({ files: sortedFiles, path, edges: cycleEdges });
  }
  cycles.sort((a, b) => compare(a.files[0]!, b.files[0]!) || a.files.length - b.files.length);

  return {
    schemaVersion: 1,
    kind: 'module-cycles',
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    cycles,
  };
}

/** Render a module dependency cycles report as concise terminal summary text. */
export function cyclesText(report: ModuleCyclesReport): string {
  const count = report.cycles.length;
  const lines = [
    count === 0
      ? 'No module dependency cycles found.'
      : `${count} module dependency ${count === 1 ? 'cycle' : 'cycles'} found`,
  ];
  for (let i = 0; i < report.cycles.length; i++) {
    const cycle = report.cycles[i]!;
    const fileLabel = cycle.files.length === 1 ? '1 file' : `${cycle.files.length} files`;
    lines.push(`Cycle ${i + 1} (${fileLabel}): ${cycle.path.join(' → ')}`);
    if (cycle.files.length > new Set(cycle.path).size) {
      lines.push(`  Component files: ${cycle.files.join(', ')}`);
    }
  }
  if (report.baseline) {
    lines.push(`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`);
  }
  lines.push(`Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`);
  return lines.join('\n') + '\n';
}

/** Render a module dependency cycles report as Markdown with escaped source strings. */
export function cyclesMarkdown(report: ModuleCyclesReport): string {
  const count = report.cycles.length;
  const lines = [
    '# Module dependency cycles',
    '',
    `Snapshot: ${report.snapshotId}`,
    '',
    ...(report.baseline
      ? [`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`, '']
      : []),
    `Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`,
    '',
    '## Cycles',
    '',
  ];
  if (!count) {
    lines.push('No module dependency cycles found.');
  } else {
    for (let i = 0; i < report.cycles.length; i++) {
      const cycle = report.cycles[i]!;
      lines.push(`### Cycle ${i + 1} (${cycle.files.length} ${cycle.files.length === 1 ? 'file' : 'files'})`, '');
      lines.push(`Path: ${cycle.path.map(escapeMarkdown).join(' → ')}`, '');
      for (const edge of cycle.edges) {
        lines.push(
          `- ${escapeMarkdown(edge.from)} → ${escapeMarkdown(edge.to)} (${edge.kind} at ${escapeMarkdown(edge.location.file)}:${edge.location.line})`,
        );
      }
      lines.push('');
    }
  }
  lines.push(
    '## Diagnostics',
    '',
    ...(report.diagnostics.length
      ? report.diagnostics.map(
          (diagnostic) =>
            `- ${escapeMarkdown(diagnostic.code)}${diagnostic.location ? ` at ${escapeMarkdown(diagnostic.location.file)}:${diagnostic.location.line}` : ''}: ${escapeMarkdown(diagnostic.message)}`,
        )
      : ['No diagnostics.']),
    '',
  );
  return lines.join('\n');
}

function escapeMermaidLabel(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ');
}

function escapeDotLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', ' ').replaceAll('\n', ' ');
}

function renderMermaidGraph(
  nodes: readonly { key: string; label: string; highlight?: boolean }[],
  edges: readonly { from: string; to: string; label?: string }[],
  emptyComment: string,
  highlightClass = 'highlight',
  highlightStyle = 'stroke:#c62828,stroke-width:2px',
): string {
  const lines = ['flowchart LR'];
  if (!nodes.length) {
    lines.push(`  %% ${emptyComment}`);
    return lines.join('\n') + '\n';
  }
  const idByKey = new Map<string, string>();
  const highlighted: string[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const id = `n${i}`;
    idByKey.set(node.key, id);
    lines.push(`  ${id}["${escapeMermaidLabel(node.label)}"]`);
    if (node.highlight) highlighted.push(id);
  }
  for (const edge of edges) {
    const fromId = idByKey.get(edge.from);
    const toId = idByKey.get(edge.to);
    if (!fromId || !toId) continue;
    lines.push(edge.label ? `  ${fromId} -->|${escapeMermaidLabel(edge.label)}| ${toId}` : `  ${fromId} --> ${toId}`);
  }
  if (highlighted.length) {
    lines.push(`  classDef ${highlightClass} ${highlightStyle}`);
    lines.push(`  class ${highlighted.join(',')} ${highlightClass}`);
  }
  return lines.join('\n') + '\n';
}

function renderDotGraph(
  nodes: readonly { key: string; label: string; highlight?: boolean }[],
  edges: readonly { from: string; to: string; label?: string; highlight?: boolean }[],
  emptyComment: string,
): string {
  const lines = ['digraph "code-inventory" {', '  rankdir=LR;'];
  if (!nodes.length) {
    lines.push(`  // ${emptyComment}`, '}');
    return lines.join('\n') + '\n';
  }
  const idByKey = new Map<string, string>();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const id = `n${i}`;
    idByKey.set(node.key, id);
    const attrs = [`label="${escapeDotLabel(node.label)}"`];
    if (node.highlight) attrs.push('color="#c62828"', 'penwidth=2');
    lines.push(`  ${id} [${attrs.join(', ')}];`);
  }
  for (const edge of edges) {
    const fromId = idByKey.get(edge.from);
    const toId = idByKey.get(edge.to);
    if (!fromId || !toId) continue;
    const attrs: string[] = [];
    if (edge.label) attrs.push(`label="${escapeDotLabel(edge.label)}"`);
    if (edge.highlight) attrs.push('color="#c62828"', 'penwidth=2');
    lines.push(attrs.length ? `  ${fromId} -> ${toId} [${attrs.join(', ')}];` : `  ${fromId} -> ${toId};`);
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

function buildModuleGraphData(
  inventory: Inventory,
  options: ModuleGraphOptions & { cyclesOnly?: boolean; cyclesReport?: ModuleCyclesReport } = {},
) {
  const { files, edges } = collectModuleEdges(inventory, options);
  const cycleReport = options.cyclesReport ?? moduleCycles(inventory, options);
  const cyclicFiles = new Set<string>();
  const cyclicPairs = new Set<string>();
  for (const cycle of cycleReport.cycles) {
    for (const file of cycle.files) cyclicFiles.add(file);
    for (const edge of cycle.edges) cyclicPairs.add(`${edge.from}\0${edge.to}`);
  }
  const selectedFiles = options.cyclesOnly ? [...cyclicFiles].sort(compare) : files;
  const pairSeen = new Set<string>();
  const uniqueEdges: { from: string; to: string; highlight: boolean }[] = [];
  if (options.cyclesOnly && options.cyclesReport) {
    const cycleEdges = cycleReport.cycles
      .flatMap((cycle) => cycle.edges)
      .sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
    for (const edge of cycleEdges) {
      const pair = `${edge.from}\0${edge.to}`;
      if (pairSeen.has(pair)) continue;
      pairSeen.add(pair);
      uniqueEdges.push({ from: edge.from, to: edge.to, highlight: true });
    }
  } else {
    for (const edge of edges) {
      const pair = `${edge.from}\0${edge.to}`;
      if (pairSeen.has(pair)) continue;
      const inCycle = cyclicPairs.has(pair);
      if (options.cyclesOnly && !inCycle) continue;
      pairSeen.add(pair);
      uniqueEdges.push({ from: edge.from, to: edge.to, highlight: inCycle });
    }
  }
  const nodes = selectedFiles.map((file) => ({ key: file, label: file, highlight: cyclicFiles.has(file) }));
  return { nodes, edges: uniqueEdges };
}

/** Render the module dependency graph (or only cyclic subgraphs) in Mermaid flowchart syntax. */
export function moduleGraphMermaid(
  inventory: Inventory,
  options: ModuleGraphOptions & { cyclesOnly?: boolean; cyclesReport?: ModuleCyclesReport } = {},
): string {
  const { nodes, edges } = buildModuleGraphData(inventory, options);
  return renderMermaidGraph(
    nodes,
    edges,
    options.cyclesOnly ? 'No module dependency cycles found.' : 'No analyzed source files.',
    'cycle',
  );
}

/** Render the module dependency graph (or only cyclic subgraphs) in Graphviz DOT syntax. */
export function moduleGraphDot(
  inventory: Inventory,
  options: ModuleGraphOptions & { cyclesOnly?: boolean; cyclesReport?: ModuleCyclesReport } = {},
): string {
  const { nodes, edges } = buildModuleGraphData(inventory, options);
  return renderDotGraph(
    nodes,
    edges,
    options.cyclesOnly ? 'No module dependency cycles found.' : 'No analyzed source files.',
  );
}

function symbolDisplayLabel(id: string, byId: Map<string, CodeSymbol>): string {
  const symbol = byId.get(id);
  if (!symbol) return id;
  const container = symbol.containerId ? byId.get(symbol.containerId) : undefined;
  const name = container ? `${container.name}.${symbol.name}` : symbol.name;
  return `${name} (${symbol.location.file}:${symbol.location.line})`;
}

function buildCallGraphData(report: CallGraph, inventory?: Inventory) {
  const byId = new Map<string, CodeSymbol>(
    inventory ? inventory.symbols.map((symbol) => [symbol.id, symbol]) : [[report.target.id, report.target]],
  );
  if (!inventory) {
    for (const node of report.nodes) {
      if (node.symbol) byId.set(node.id, node.symbol);
    }
  }
  const keys = new Set<string>([report.target.id]);
  const edges: { from: string; to: string; label: string }[] = [];
  for (const node of report.nodes) {
    keys.add(node.id);
    keys.add(node.via.peer);
    const from = report.direction === 'callers' ? node.id : node.via.peer;
    const to = report.direction === 'callers' ? node.via.peer : node.id;
    edges.push({ from, to, label: node.via.kind });
  }
  const sortedKeys = [...keys].sort(compare);
  const nodes = sortedKeys.map((key) => ({
    key,
    label: symbolDisplayLabel(key, byId),
    highlight: key === report.target.id,
  }));
  edges.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.label, b.label));
  return { nodes, edges };
}

/** Render a callers or callees graph in Mermaid flowchart syntax. */
export function callGraphMermaid(report: CallGraph, inventory?: Inventory): string {
  const { nodes, edges } = buildCallGraphData(report, inventory);
  return renderMermaidGraph(nodes, edges, 'No call graph nodes.', 'target', 'stroke:#1565c0,stroke-width:2px');
}

/** Render a callers or callees graph in Graphviz DOT syntax. */
export function callGraphDot(report: CallGraph, inventory?: Inventory): string {
  const { nodes, edges } = buildCallGraphData(report, inventory);
  return renderDotGraph(nodes, edges, 'No call graph nodes.');
}

function buildReachabilityGraphData(report: Reachability, inventory?: Inventory) {
  const byId = new Map<string, CodeSymbol>(inventory ? inventory.symbols.map((symbol) => [symbol.id, symbol]) : []);
  const declById = new Map(report.declarations.map((decl) => [decl.id, decl]));
  const roots = new Set<string>();
  const keys = new Set<string>();
  const edges: { from: string; to: string; label: string }[] = [];
  for (const node of report.reached) {
    keys.add(node.id);
    if (node.via) {
      keys.add(node.via.from);
      edges.push({ from: node.via.from, to: node.id, label: node.via.kind });
    } else {
      roots.add(node.id);
    }
  }
  const labelFor = (id: string): string => {
    if (byId.has(id)) return symbolDisplayLabel(id, byId);
    const decl = declById.get(id);
    if (decl) return `${decl.name} (${decl.location.file}:${decl.location.line})`;
    return id;
  };
  const nodes = [...keys].sort(compare).map((key) => ({
    key,
    label: labelFor(key),
    highlight: roots.has(key),
  }));
  edges.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.label, b.label));
  return { nodes, edges };
}

/** Render an entry-point reachability tree in Mermaid flowchart syntax. */
export function reachabilityMermaid(report: Reachability, inventory?: Inventory): string {
  const { nodes, edges } = buildReachabilityGraphData(report, inventory);
  return renderMermaidGraph(nodes, edges, 'No reached nodes.', 'entry', 'stroke:#2e7d32,stroke-width:2px');
}

/** Render an entry-point reachability tree in Graphviz DOT syntax. */
export function reachabilityDot(report: Reachability, inventory?: Inventory): string {
  const { nodes, edges } = buildReachabilityGraphData(report, inventory);
  return renderDotGraph(nodes, edges, 'No reached nodes.');
}
