---
'code-inventory': minor
---

Distinguish unreached declarations read from reached code (such as callbacks and handler registrations) in `reachability()` reports (`indirectlyReferenced`, summary, and Markdown output), and add opt-in `--include-reads` / `includeReads` traversal of `read` edges.
