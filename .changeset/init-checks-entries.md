---
'code-inventory': patch
---

`code-inventory init` leaves out `packageEntries` or `workspaceEntries` when the manifests name files that a scan can't match to source, such as build output, and says why. The generated config made every later run fail.
