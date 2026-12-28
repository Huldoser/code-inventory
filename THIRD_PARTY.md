# Dependencies

| Package                                                  | License          | Source                                                                                                                            |
| -------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| typescript (and its platform-native binaries)            | Apache-2.0       | https://github.com/microsoft/TypeScript                                                                                           |
| picomatch                                                | MIT              | https://github.com/micromatch/picomatch                                                                                           |
| @types/node, @types/picomatch                            | MIT              | https://github.com/DefinitelyTyped/DefinitelyTyped                                                                                |
| undici-types (Node type dependency)                      | MIT              | https://github.com/nodejs/undici                                                                                                  |
| vitest and its workspace packages                        | MIT              | https://github.com/vitest-dev/vitest                                                                                              |
| prettier                                                 | MIT              | https://github.com/prettier/prettier                                                                                              |
| eslint, typescript-eslint, @typescript/typescript6 (dev) | MIT / Apache-2.0 | https://github.com/eslint/eslint; https://github.com/typescript-eslint/typescript-eslint; https://github.com/microsoft/TypeScript |
| ajv (dev schema validation in tests)                     | MIT              | https://github.com/ajv-validator/ajv                                                                                              |
| @changesets/cli and @changesets/changelog-github         | MIT              | https://github.com/changesets/changesets                                                                                          |

The lockfile records exact versions, integrity hashes and licenses for transitive dependencies. Installation uses
`--ignore-scripts`. The optional macOS-only fsevents package declares an install script and is not installed on Linux.

The runtime dependencies are `typescript@7.1.2` (native TypeScript 7 compiler and modular programmatic API) and
`picomatch@4.0.7`, which matches glob options and has no dependencies of its own.

`@typescript/typescript6@6.0.2` is a development-only dependency with two uses: `eslint.config.js` needs it while
`typescript-eslint` 8.x tracks native TypeScript 7 support, and `scripts/language-service.ts` checks scan results against
its language service. Consumers of `code-inventory` don't install it.

Security check: typescript-eslint 8.72.2 would pull minimatch 10.2.6, affected by
[GHSA-g3hv-75wg-m249](https://osv.dev/GHSA-g3hv-75wg-m249). Version 8.73.0 changes the parser's minimatch requirement to
`^11.0.1`, and this lockfile resolves 11.0.8. The upgrade used command-scoped release-age exceptions for
typescript-eslint and its ten matching workspace packages, all exactly 8.73.0, published November 16, 2026.
The exception expires when those releases pass 24 hours on November 17, 2026. No npm configuration was changed;
a subsequent plain `npm ci --ignore-scripts --no-audit` succeeded with the lockfile. The offline npm database dated
November 16, 2026 reported no issues in the final graph.

This records dependency licenses only. The project's own code is MIT licensed; see [LICENSE](LICENSE).
