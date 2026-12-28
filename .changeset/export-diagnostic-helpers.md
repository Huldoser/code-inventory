---
'code-inventory': minor
---

Export `isBlockingDiagnostic`, `blockingDiagnostics`, and `diagnosticCounts` from the package root so library consumers and CI integrations can classify scan-breaking diagnostics using the same rules as `--strict` and MCP `list_diagnostics`.
