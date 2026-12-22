export interface Edge<Via> {
  to: string;
  via: Via;
  /** The step depends on a value at run time. */
  possible: boolean;
}

export interface Found<Via> {
  /** The step that leads here, or null for a starting point. */
  via: Via | null;
  depth: number;
  /** How many possible steps the path takes. */
  possible: number;
}

/**
 * Find a shortest path from the starting points to everything they reach. Of several paths with the same length, take
 * one with the fewest possible steps, because that is the stronger evidence.
 */
export function shortestPaths<Via>(
  starts: Iterable<string>,
  edgesFrom: (id: string) => Iterable<Edge<Via>>,
  maxDepth = Infinity,
): Map<string, Found<Via>> {
  const found = new Map<string, Found<Via>>();
  for (const id of starts) found.set(id, { via: null, depth: 0, possible: 0 });
  let level = [...found.keys()];
  for (let depth = 1; level.length && depth <= maxDepth; depth++) {
    const next = new Set<string>();
    for (const from of level) {
      const before = found.get(from)!.possible;
      for (const edge of edgesFrom(from)) {
        const possible = before + (edge.possible ? 1 : 0);
        const known = found.get(edge.to);
        if (known && (known.depth < depth || known.possible <= possible)) continue;
        found.set(edge.to, { via: edge.via, depth, possible });
        next.add(edge.to);
      }
    }
    level = [...next];
  }
  return found;
}
