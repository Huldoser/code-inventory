---
'code-inventory': patch
---

Suppress TypeScript debug and trace compiler options (`traceResolution`, `listFiles`, `listEmittedFiles`, `diagnostics`, `extendedDiagnostics`, and `explainFiles`) during scanning so CLI output stays clean, add an unambiguous bundler-convention source fallback for `packageEntries()` and `workspaceEntries()`, and keep `workspaceEntries()` resilient when individual workspace manifests reference non-JS/TS assets or unmapped compiled targets.
