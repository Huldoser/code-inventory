---
'code-inventory': minor
---

`--entry-exports` also starts from arrow-function members of exported classes and from the functions of exported object constants. It no longer starts from `#private` methods, which code outside the class can't call.
