---
'code-inventory': minor
---

Leave anonymous functions, and members that outside code calls (`externalContract`), out of the absent-reference findings. Those are members that a type outside the analyzed source requires, and ones that JavaScript runs itself, such as `toString` and `[Symbol.iterator]`. The summary says how many of each there are. Change-impact, cycle and boundary Markdown reports list the diagnostics that fail `--strict` and count the rest.
