---
'code-inventory': minor
---

Add Markdown output support (`--format markdown`) for `--changed-since` and export `changeImpactMarkdown(report, inventory)` (and the `ChangeImpact` type) from the library, escaping source-controlled names, paths, diff notes, and diagnostics for pull request comments and CI summaries.
