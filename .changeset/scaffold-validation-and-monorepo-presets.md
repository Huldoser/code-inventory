---
'code-inventory': minor
---

Add `validateEntries` option to `scaffoldConfig(rootDirectory, options?)` (matching `code-inventory init` and MCP `scaffold_config` unmatched-entry filtering), detect workspace-level `astro` and `vue` presets in `scaffoldConfig()`, and add monorepo fallback entry discovery for `--preset vue`.
