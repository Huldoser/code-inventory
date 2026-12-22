---
'code-inventory': patch
---

Give the same snapshot whatever directory the process runs in. Scans started outside the project could miss type packages in its `node_modules` and report false type errors.
