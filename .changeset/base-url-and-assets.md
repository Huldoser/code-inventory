---
'code-inventory': patch
---

Resolve imports through `baseUrl`, which TypeScript 7 no longer supports. Stylesheets and images imported through a path alias such as `@/assets/logo.svg` are no longer reported as `unresolved-module`, or by `--deps` as an unlisted package, and a type-only import needs only its `@types` package.
