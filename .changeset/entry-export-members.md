---
'code-inventory': minor
---

`--entry-exports` also starts from arrow-function members of exported classes and from the functions of exported object constants, and from the function or class in `module.exports = …`. That export appears in `exports` as `export=`. It no longer starts from `#private` methods, which code outside the class can't call.
