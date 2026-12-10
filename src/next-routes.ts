import type { Inventory } from './model.ts';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);
const callableKinds = new Set(['function', 'method', 'constructor']);
const appConventions: readonly { pattern: RegExp; exports: ReadonlySet<string> }[] = [
  {
    pattern: /^(?:src\/)?app\/(?:[^/]+\/)*route\.[jt]sx?$/,
    exports: methods,
  },
  {
    pattern:
      /^(?:src\/)?app\/(?:[^/]+\/)*(?:page|layout|template|error|global-error|loading|not-found|default|forbidden|unauthorized)\.[jt]sx?$/,
    exports: new Set(['default', 'generateMetadata', 'generateStaticParams', 'generateViewport']),
  },
  {
    pattern:
      /^(?:src\/)?app\/(?:[^/]+\/)*(?:opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.[jt]sx?$/,
    exports: new Set(['default', 'generateImageMetadata', 'generateSitemaps']),
  },
  {
    pattern: /^(?:src\/)?(?:middleware|proxy)\.[jt]s$/,
    exports: new Set(['default', 'middleware', 'proxy']),
  },
  {
    pattern: /^(?:src\/)?instrumentation(?:-client)?\.[jt]s$/,
    exports: new Set(['register', 'onRequestError']),
  },
];

export function nextRouteEntries(inventory: Inventory) {
  const files = inventory.files
    .filter(
      (file) =>
        file.status === 'analyzed' &&
        /^(?:src\/)?app\/(?:[^/]+\/)*route\.[jt]sx?$/.test(file.path) &&
        !file.path.split('/').some((segment) => segment.startsWith('_')),
    )
    .map((file) => file.path);
  if (!files.length) throw new Error('No analyzed Next.js App Router route files.');
  const routes = new Set(files);
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const symbols = new Set<string>();
  for (const entry of inventory.exports) {
    if (!routes.has(entry.file) || !methods.has(entry.name)) continue;
    const target = entry.targetId ? symbolsById.get(entry.targetId) : undefined;
    if (!target || !callableKinds.has(target.kind))
      throw new Error('Cannot resolve route handler ' + entry.file + '#' + entry.name);
    symbols.add(target.id);
  }
  return { files, symbols: [...symbols].sort() };
}

/**
 * Select analyzed Next.js App Router convention files and their directly resolved callable framework exports
 * (functions, methods, and constructors). Unresolved or non-callable exports are skipped while the matched file still
 * contributes its module initialization root.
 */
export function nextAppEntries(inventory: Inventory): { files: string[]; symbols: string[] } {
  const matched = new Map<string, ReadonlySet<string>>();
  for (const file of inventory.files) {
    if (file.status !== 'analyzed') continue;
    if (file.path.split('/').some((segment) => segment.startsWith('_'))) continue;
    const convention = appConventions.find((rule) => rule.pattern.test(file.path));
    if (convention) matched.set(file.path, convention.exports);
  }
  if (!matched.size) throw new Error('No analyzed Next.js App Router files.');
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const symbols = new Set<string>();
  for (const entry of inventory.exports) {
    const expected = matched.get(entry.file);
    if (!expected || !expected.has(entry.name) || !entry.targetId) continue;
    const symbol = symbolsById.get(entry.targetId);
    if (symbol && callableKinds.has(symbol.kind)) symbols.add(symbol.id);
  }
  return { files: [...matched.keys()].sort(), symbols: [...symbols].sort() };
}
