---
'code-inventory': minor
---

Make MCP responses fit in a model's context. Tools return diagnostic counts instead of every diagnostic, compact JSON and `file:line:column` locations, and shorten the largest lists and texts to stay within 30,000 characters while reporting the totals in `shortened`. A `mermaid` or `dot` graph that doesn't fit is an error. `symbol_usages`, `list_symbols` and `list_findings` accept `limit` and `offset`, `symbol_usages` accepts `scope`, and `reachability` returns counts with the declarations that have no known path. Add `list_diagnostics` and `scaffold_config`.
