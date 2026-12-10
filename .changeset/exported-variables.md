---
'code-inventory': minor
---

Inventory exported non-function `const` values (such as Zod schemas, config objects, React contexts, and DI tokens) as `SymbolKind` `'variable'` across `scan()`, `usages()`, `findings()`, `changeImpact()`, `diffInventories()`, `docs/report-schema.json`, and the `list_symbols` MCP tool, while keeping saved `schemaVersion` 1 snapshots valid and replayable.
