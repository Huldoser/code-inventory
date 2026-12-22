---
'code-inventory': patch
---

Keep long-lived scanners, such as the MCP server, working after one update adds a project and removes another. This crashed the compiler process, and every later scan failed. Files with expressions nested thousands of levels deep, common in generated code, no longer fail with "Maximum call stack size exceeded".
