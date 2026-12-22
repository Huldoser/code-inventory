---
'code-inventory': minor
---

Make `--strict` fail on real problems only. It exits with code 2 when source or configuration doesn't parse, or when modules, type packages or files can't be found, and no longer for ordinary dynamic calls, type errors or `--skip-typecheck`. `--cycles` and `--deps` findings now fail `--strict` without `--baseline` too. `completeness` keeps its meaning. A `tsconfig.json`, or a file it extends, that doesn't parse and a missing file in its `files` list are now reported; before, the scan said it was complete. Existing stylesheet, image and data imports, and modules matched by a `declare module` pattern, are no longer reported as `unresolved-module`.
