---
'code-inventory': patch
---

Scope custom JS/declaration module resolvers per project with per-snapshot memoization and skip redundant signature lookups for purely external or unbound calls, speeding up scans without changing output.
