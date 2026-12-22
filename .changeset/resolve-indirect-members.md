---
'code-inventory': minor
---

Resolve references that 0.10 missed: functions stored in class properties and object literals, getters and setters (each read or write counts as a `call`), `super()` and inherited constructors, `let` functions that are never reassigned, aliases such as `{ save }` and `const { save } = service`, and every declaration of a merged interface. Calls through an interface, a base class, a union or a reassigned binding now also point at each known implementation with `dispatch: 'possible'` and count in `possibleCallSites`, not `directCallSites`. Reference counts and reachable sets grow, and the `accessor-dispatch` diagnostic is gone.
