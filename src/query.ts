import type { CodeSymbol, Finding, Inventory, Reference, Usage } from './model.ts';

/** Select by exact snapshot ID or by unambiguous declaration name. */
export function selectSymbol(inventory: Inventory, selector: string): CodeSymbol {
  const matches = inventory.symbols.filter((symbol) => symbol.id === selector || symbol.name === selector);
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `Symbol not found: ${selector}`
        : `Ambiguous symbol ${selector}; use one of these IDs:\n${matches.map((symbol) => symbol.id).join('\n')}`,
    );
  }
  return matches[0]!;
}

export function usages(inventory: Inventory, selector: string): Usage {
  const symbol = selectSymbol(inventory, selector);
  const references = inventory.references.filter((reference) => reference.targetId === symbol.id);
  const certain = references.filter((reference) => !reference.dispatch);
  const possible = references.filter((reference) => reference.dispatch && reference.kind !== 'read');
  const calls = references.filter((reference) => reference.kind === 'call' || reference.kind === 'construct');
  return {
    symbol,
    references,
    counts: {
      references: references.length,
      directCallSites: certain.filter((reference) => reference.kind === 'call').length,
      ...(possible.length ? { possibleCallSites: possible.length } : {}),
      constructorSites: certain.filter((reference) => reference.kind === 'construct').length,
      distinctCallers: new Set(calls.map((reference) => reference.callerId ?? `module:${reference.location.file}`))
        .size,
      production: references.filter((reference) => reference.scope === 'production').length,
      test: references.filter((reference) => reference.scope === 'test').length,
      tooling: references.filter((reference) => reference.scope === 'tooling').length,
    },
  };
}

/** Order references so that a path search prefers certain evidence over possible calls of the same length. */
export function certainFirst(references: readonly Reference[]): Reference[] {
  return [
    ...references.filter((reference) => !reference.dispatch),
    ...references.filter((reference) => reference.dispatch),
  ];
}

/** Tell whether no other code can refer to this declaration by name. */
export function isAnonymous(symbol: Pick<CodeSymbol, 'name' | 'inline'>): boolean {
  return !!symbol.inline || /^<anonymous@[^>]+>$/.test(symbol.name);
}

/**
 * Describe absent references without asserting dead code or runtime reachability. Anonymous functions have no name to
 * reference, and a member that a type outside the analyzed source requires is called from there, so neither is a
 * finding.
 */
export function findings(inventory: Inventory): Finding[] {
  const used = new Set<string>();
  for (const { targetId, kind } of inventory.references) {
    if (kind !== 'import' && kind !== 'reexport') used.add(targetId);
  }
  return inventory.symbols.flatMap((symbol) => {
    if (used.has(symbol.id) || symbol.externalContract || isAnonymous(symbol)) return [];
    const exported = symbol.exportedAs.length > 0;
    return [
      {
        symbolId: symbol.id,
        kind: exported ? ('exported-without-local-usage' as const) : ('no-references-found' as const),
        message: exported
          ? 'Exported API with no usage found in analyzed source; external consumers are unknown.'
          : 'No usage found in analyzed source; this is not a dead-code verdict.',
        uncertainty: inventory.completeness === 'partial',
      },
    ];
  });
}
