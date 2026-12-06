---
'code-inventory': minor
---

Trace JSX component edges (`kind: 'jsx'`) in `reachability()` and `changeImpact()` so rendering a JSX element connects callers to the rendered component and any helpers it calls. JSON entry reports (`reached[].via.kind`) and change-impact reports (`changes[].tests[].path[].kind`) can now emit `"jsx"` steps, as documented in `docs/report-schema.json`.
