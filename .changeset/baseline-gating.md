---
'code-inventory': minor
---

Add baseline gating (`--baseline <report-json>`, `loadBaselineReport()`, `filterBoundariesBaseline()`, `filterCyclesBaseline()`, `filterDepsBaseline()`, and optional `baselinePath` on `check_boundaries`, `module_cycles`, and `dependency_audit` MCP tools) to suppress existing findings structurally independent of line shifts and fail `--strict` CI checks only on newly introduced boundary violations, cycles, or unlisted/`devInProduction` dependency findings.
