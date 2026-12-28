export { createScanner, scan } from './compiler.ts';
export type { Scanner } from './compiler.ts';
export { blockingDiagnostics, diagnosticCounts, isBlockingDiagnostic } from './diagnostics.ts';
export { usages, findings } from './query.ts';
export { markdown, summary, usageText, callGraphText } from './report.ts';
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
export type { Reachability, IndirectReference } from './reachability.ts';
export { packageEntries, workspaceEntries } from './package-entries.ts';
export { changeImpact, changeImpactMarkdown } from './change-impact.ts';
export type { ChangeImpact } from './change-impact.ts';
export { nextAppEntries, nextRouteEntries } from './next-routes.ts';
export { FRAMEWORK_PRESETS, frameworkEntries } from './framework-entries.ts';
export type { FrameworkPreset } from './framework-entries.ts';
export { callers, callees } from './call-graph.ts';
export type { CallGraph, CallGraphNode, CallGraphOptions } from './call-graph.ts';
export { diffInventories, diffText, diffMarkdown } from './diff.ts';
export type { InventoryDiff, DiffFinding, DiagnosticDelta } from './diff.ts';
export {
  moduleCycles,
  cyclesText,
  cyclesMarkdown,
  moduleGraphMermaid,
  moduleGraphDot,
  callGraphMermaid,
  callGraphDot,
  reachabilityMermaid,
  reachabilityDot,
} from './cycles.ts';
export type { ModuleCyclesReport, ModuleCycle, ModuleCycleEdge, ModuleGraphOptions } from './cycles.ts';
export { checkBoundaries, boundariesText, boundariesMarkdown } from './boundaries.ts';
export type { BoundaryRule, BoundariesConfig, BoundaryViolation, BoundaryReport } from './boundaries.ts';
export { dependencyAudit, depsText, depsMarkdown } from './deps.ts';
export type {
  DependencyAuditOptions,
  DependencyAuditReport,
  PackageDependencyAudit,
  DependencyUsageSite,
  UnlistedDependency,
  DevInProductionDependency,
  DeclaredDependencyWithoutImports,
  ExternalDependencyReference,
} from './deps.ts';
export { filterBoundariesBaseline, filterCyclesBaseline, filterDepsBaseline, loadBaselineReport } from './baseline.ts';
export type { BaselineReportKind, BaselineSummary } from './baseline.ts';
export { inventorySarif, cyclesSarif, boundariesSarif, depsSarif } from './sarif.ts';
export type { SarifLog, SarifRule, SarifResult, SarifLocation } from './sarif.ts';
export { loadConfig } from './config.ts';
export type { ProjectConfig } from './config.ts';
export { scaffoldConfig } from './init.ts';
export type { ScaffoldConfigOptions, ScaffoldConfigResult } from './init.ts';
export { createMcpServer } from './mcp.ts';
export type { McpServer, McpServerOptions } from './mcp.ts';
