---
'code-inventory': minor
---

Add incremental scanning (`createScanner()`) reusing unchanged TypeScript ASTs and programs across edits (with fast-path short-circuiting when no inputs changed), back `code-inventory mcp` refreshes with it, and add optional `--watch` / `createMcpServer({ watch: true })` (plus `server.close()`) for automatic dirty-tracking when files change.
