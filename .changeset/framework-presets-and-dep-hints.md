---
'code-inventory': minor
---

Add named framework entry presets (`--preset <name>`, `presets` in `code-inventory.json`, `frameworkEntries()`, and MCP `presets` parameter supporting `vite`, `vitest`, `react-router`, `sveltekit`, `astro`, `next-pages`, and `next-app`) and script/config-aware `--deps` hints (separating declared dependencies referenced via `package.json` scripts, `tsconfig*.json` `extends`/`types`, `.changeset/config.json`, or root JS/TS/JSON config files into optional `referencedOutsideImports` with source evidence).
