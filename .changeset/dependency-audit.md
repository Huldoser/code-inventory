---
'code-inventory': minor
---

Add static package dependency auditing (`--deps`, `dependencyAudit()`, `depsText()`, `depsMarkdown()`, `kind: 'dependency-audit'` JSON schema, and the `dependency_audit` MCP tool) to report unlisted imports, production runtime imports of `devDependencies`, and declared dependencies with no static source imports found across root and workspace `package.json` manifests.
