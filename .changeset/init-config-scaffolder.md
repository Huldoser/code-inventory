---
'code-inventory': minor
---

Add a static, zero-execution `code-inventory init [directory] [--output <file>] [--stdout]` CLI subcommand and exported `scaffoldConfig()` library function that inspect project manifests and files to generate a deterministic, schema-valid `code-inventory.json` without overwriting existing files.
