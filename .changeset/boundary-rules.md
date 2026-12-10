---
'code-inventory': minor
---

Add declarative architecture boundary rules (`boundaries` in `code-inventory.json`, `--check-boundaries`, `checkBoundaries()`, `boundariesText()`, `boundariesMarkdown()`, `kind: 'boundary-report'` JSON schema, and the `check_boundaries` MCP tool) supporting `from`/`disallow` glob rules, `allowTypeOnly`, optional `noCycles`, and `--strict` exit code 2 on violations.
