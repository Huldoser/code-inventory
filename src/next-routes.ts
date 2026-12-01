import type { Inventory } from './model.ts';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);

export function nextRouteEntries(inventory: Inventory) {
  const files = inventory.files
    .filter(
      (file) =>
        file.status === 'analyzed' &&
        /^(?:src\/)?app\/(?:[^/]+\/)*route\.[jt]s$/.test(file.path) &&
        !file.path.split('/').some((segment) => segment.startsWith('_')),
    )
    .map((file) => file.path);
  if (!files.length) throw new Error('No analyzed Next.js App Router route files.');
  const routes = new Set(files);
  const symbols = new Set<string>();
  for (const entry of inventory.exports) {
    if (!routes.has(entry.file) || !methods.has(entry.name)) continue;
    if (!entry.targetId) throw new Error('Cannot resolve route handler ' + entry.file + '#' + entry.name);
    symbols.add(entry.targetId);
  }
  return { files, symbols: [...symbols].sort() };
}
