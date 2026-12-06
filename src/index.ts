export { scan } from './compiler.ts';
export { usages, findings } from './query.ts';
export { markdown, summary, usageText } from './report.ts';
export type {
  Inventory,
  CodeSymbol,
  Reference,
  ModuleReference,
  Diagnostic,
  Usage,
  Finding,
  Location,
} from './model.ts';
export type { ScanOptions } from './projects.ts';
export { entryPath, reachability } from './reachability.ts';
export type { Reachability } from './reachability.ts';
export { packageEntries, workspaceEntries } from './package-entries.ts';
export { changeImpact, changeImpactMarkdown } from './change-impact.ts';
export type { ChangeImpact } from './change-impact.ts';
export { nextRouteEntries } from './next-routes.ts';
