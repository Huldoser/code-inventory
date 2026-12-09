---
'code-inventory': patch
---

Reuse the TypeScript program's resolved module literals (including `nodenext`/`node16` ESM/CJS usage mode, project-reference redirects, and module-resolution cache) when recording module edges in `scan()`, preventing false `unresolved-module` diagnostics and mismatched conditional export/import targets.
