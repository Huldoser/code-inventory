---
'code-inventory': minor
---

Support `base..head` and `base...head` Git commit ranges (adding optional `headTree` to JSON reports) and Git rename tracking (`-M`, emitting `renamed-file` diff notes and mapping only edited declarations in renamed files) in `--changed-since` and `changeImpact()`.
