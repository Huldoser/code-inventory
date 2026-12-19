---
'code-inventory': minor
---

Migrate the compiler engine from `@typescript/typescript6@6.0.2` to native TypeScript 7.1 (`typescript@7.1.2`) using the modular synchronous programmatic API (`typescript/sync`, `typescript/ast`, `typescript/ast/is`, `typescript/ast/scanner`) with batched IPC queries, and add explicit `close()` and `Symbol.dispose` lifecycle methods to `Scanner` and `McpServer`.
