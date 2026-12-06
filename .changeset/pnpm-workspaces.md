---
'code-inventory': minor
---

Support `pnpm-workspace.yaml` in `--workspace-entries` and `workspaceEntries()`, falling back to its top-level `packages` list when root `package.json` has no `workspaces` field (including pnpm workspaces without a root `package.json`).
