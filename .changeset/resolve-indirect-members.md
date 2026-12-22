---
'code-inventory': minor
---

Resolve references that 0.10 missed:

- functions stored in class properties and object literals, and `#private` members that are passed along instead of called;
- getters and setters, where each read or write counts as a `call`;
- `super()` and inherited constructors;
- `let` functions that are never reassigned, and aliases such as `{ save }`, `const { save } = service` and `export const verify = Jwt.verify`;
- functions assigned in CommonJS, as in `module.exports = function () {}`, and JavaScript code with a declaration file next to it;
- functions in an object typed as a `Record` with named keys;
- every declaration of a merged interface or namespace, and a class, function or constant that shares its name with a type.

Calls through an interface, a base class, a union, or a reassigned binding or property now also point at each known implementation, in other projects of the workspace too. These references have `dispatch: 'possible'` and count in `possibleCallSites`, not `directCallSites`. A member with more than 20,000 of them gets `dispatch-limit` diagnostics for the rest. Reference counts and reachable sets grow, and the `accessor-dispatch` diagnostic is gone.
