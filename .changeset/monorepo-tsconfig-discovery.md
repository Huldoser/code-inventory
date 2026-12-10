---
'code-inventory': minor
---

Auto-discover per-workspace `tsconfig.json` (or `jsconfig.json`) files in npm and pnpm workspace monorepos when no `--project` option is passed and no root solution `tsconfig.json` `references` exist, applying each workspace package's compiler options, path aliases, and output mappings automatically.
