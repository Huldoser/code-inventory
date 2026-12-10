---
'code-inventory': minor
---

Add fast `--skip-typecheck` CLI flag (and `skipTypecheck` option in `scan()`, `code-inventory.json`, and `code-inventory mcp`) to skip TypeScript semantic type checking (`getSemanticDiagnostics()`) on large repositories while keeping declarations, references, call graphs, and reachability intact and explicitly marking the snapshot `partial` with a `typecheck-skipped` diagnostic.
