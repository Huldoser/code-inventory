# code-inventory

## 0.12.0

### Minor Changes

- [#77](https://github.com/Huldoser/code-inventory/pull/77) [`4c560ee`](https://github.com/Huldoser/code-inventory/commit/4c560eea349baa27f11fc4b67244563ed5ea6274) - Export `isBlockingDiagnostic`, `blockingDiagnostics`, and `diagnosticCounts` from the package root so library consumers and CI integrations can classify scan-breaking diagnostics using the same rules as `--strict` and MCP `list_diagnostics`.

- [#76](https://github.com/Huldoser/code-inventory/pull/76) [`ba8d5d5`](https://github.com/Huldoser/code-inventory/commit/ba8d5d598a650bef43da55591f714b72003b436b) - Add `validateEntries` option to `scaffoldConfig(rootDirectory, options?)` (matching `code-inventory init` and MCP `scaffold_config` unmatched-entry filtering), detect workspace-level `astro` and `vue` presets in `scaffoldConfig()`, and add monorepo fallback entry discovery for `--preset vue`.

### Patch Changes

- [#75](https://github.com/Huldoser/code-inventory/pull/75) [`ff2ee8c`](https://github.com/Huldoser/code-inventory/commit/ff2ee8c7fe4a720d4a6b212bb1d46fd56522d577) - Scope custom JS/declaration module resolvers per project with per-snapshot memoization and skip redundant signature lookups for purely external or unbound calls, speeding up scans without changing output.

## 0.11.0

### Minor Changes

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Make MCP responses fit in a model's context. Tools return diagnostic counts instead of every diagnostic, compact JSON and `file:line:column` locations, and shorten the largest lists and texts to stay within 30,000 characters while reporting the totals in `shortened`. A `mermaid` or `dot` graph that doesn't fit is an error. `symbol_usages`, `list_symbols` and `list_findings` accept `limit` and `offset`, `symbol_usages` accepts `scope`, and `reachability` returns counts with the declarations that have no known path. Add `list_diagnostics` and `scaffold_config`.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - `--entry-exports` also starts from arrow-function members of exported classes, the functions of exported object constants, and the function or class in `module.exports = …`. That last export appears in `exports` as `export=`. It no longer starts from `#private` methods, which code outside the class can't call.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Leave anonymous functions, and members that outside code calls (`externalContract`), out of the absent-reference findings. Those are members that a type outside the analyzed source requires, and ones that JavaScript runs itself, such as `toString` and `[Symbol.iterator]`. Interfaces that add to a type from a package or the platform, such as `Window` in `declare global`, are left out too. The summary says how many of each there are. Change-impact, cycle and boundary Markdown reports list the diagnostics that fail `--strict` and count the rest.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Resolve references that 0.10 missed:

  - functions stored in class properties and object literals, and `#private` members that are passed along instead of called;
  - getters and setters, where each read or write counts as a `call`;
  - `super()` and inherited constructors;
  - `let` functions that are never reassigned, and aliases such as `{ save }`, `const { save } = service` and `export const verify = Jwt.verify`;
  - functions assigned in CommonJS, as in `module.exports = function () {}`, and JavaScript code with a declaration file next to it;
  - functions in an object typed as a `Record` with named keys;
  - every declaration of a merged interface or namespace, and a class, function or constant that shares its name with a type.

  Calls through an interface, a base class, a union, or a reassigned binding or property now also point at each known implementation, in other projects of the workspace too. These references have `dispatch: 'possible'` and count in `possibleCallSites`, not `directCallSites`. A member with more than 20,000 of them gets `dispatch-limit` diagnostics for the rest. Reference counts and reachable sets grow, and the `accessor-dispatch` diagnostic is gone.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Make `--strict` fail on real problems only. It exits with code 2 when source or configuration doesn't parse, or when modules, type packages or files can't be found, and no longer for ordinary dynamic calls, type errors or `--skip-typecheck`. `--cycles` and `--deps` findings now fail `--strict` without `--baseline` too. `completeness` keeps its meaning. A `tsconfig.json`, or a file it extends, that doesn't parse and a missing file in its `files` list are now reported; before, the scan said it was complete. Existing stylesheet, image and data imports, and modules matched by a `declare module` pattern, are no longer reported as `unresolved-module`.

### Patch Changes

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Resolve imports through `baseUrl`, which TypeScript 7 no longer supports. Stylesheets and images imported through a path alias such as `@/assets/logo.svg` are no longer reported as `unresolved-module`, or by `--deps` as an unlisted package, and a type-only import needs only its `@types` package.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Speed up findings and Markdown reports on large projects. They looked through every reference once per symbol, and now read them once.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - `code-inventory init` leaves out `packageEntries` or `workspaceEntries` when the manifests name files that a scan can't match to source, such as build output, and says why. The generated config made every later run fail.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Stop the compiler process when an MCP scan fails, instead of keeping it until the server exits. The server also accepts JSON-RPC batches, which protocol version 2025-03-26 requires, and the CLI no longer prints a stack trace when a reader such as `head` closes the pipe.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Give the same snapshot whatever directory the process runs in. Scans started outside the project could miss type packages in its `node_modules` and report false type errors.

- [#72](https://github.com/Huldoser/code-inventory/pull/72) [`0acc77e`](https://github.com/Huldoser/code-inventory/commit/0acc77e3e0a13f840945eeb4a01913d4fdec31d2) - Keep long-lived scanners, such as the MCP server, working after one update adds a project and removes another. This crashed the compiler process, and every later scan failed. Files with expressions nested thousands of levels deep, common in generated code, no longer fail with "Maximum call stack size exceeded".

## 0.10.0

### Minor Changes

- [#67](https://github.com/Huldoser/code-inventory/pull/67) [`4594561`](https://github.com/Huldoser/code-inventory/commit/4594561c28ab84041190386ae844f5c5f6b4d4ce) - Add a static, zero-execution `code-inventory init [directory] [--output <file>] [--stdout]` CLI subcommand and exported `scaffoldConfig()` library function that inspect project manifests and files to generate a deterministic, schema-valid `code-inventory.json` without overwriting existing files.

- [#68](https://github.com/Huldoser/code-inventory/pull/68) [`55a0955`](https://github.com/Huldoser/code-inventory/commit/55a0955c33ab88f2edc51d4a4f3f01d763a83c47) - Add zero-execution Single File Component (`<script>` and `.astro` frontmatter) analysis for `.vue`, `.svelte`, and `.astro` files with exact source coordinates, cross-file module and `tsconfig` path resolution, incremental `createScanner()` support, direct SFC package/workspace entries, a new `vue` framework preset (detected by `code-inventory init` / `scaffoldConfig()`), and extended `sveltekit` and `astro` presets.

- [#66](https://github.com/Huldoser/code-inventory/pull/66) [`4fcff46`](https://github.com/Huldoser/code-inventory/commit/4fcff468b6d88b2cbe807c05e041022dfd8043a7) - Migrate the compiler engine from `@typescript/typescript6@6.0.2` to native TypeScript 7.1 (`typescript@7.1.2`) using the modular synchronous programmatic API (`typescript/sync`, `typescript/ast`, `typescript/ast/is`, `typescript/ast/scanner`) with batched IPC queries, and add explicit `close()` and `Symbol.dispose` lifecycle methods to `Scanner` and `McpServer`.

### Patch Changes

- [#64](https://github.com/Huldoser/code-inventory/pull/64) [`5a5df62`](https://github.com/Huldoser/code-inventory/commit/5a5df6220f067e5b1517665d4f4ec9462d18e10a) - Suppress TypeScript debug and trace compiler options (`traceResolution`, `listFiles`, `listEmittedFiles`, `diagnostics`, `extendedDiagnostics`, and `explainFiles`) during scanning so CLI output stays clean, add an unambiguous bundler-convention source fallback for `packageEntries()` and `workspaceEntries()`, and keep `workspaceEntries()` resilient when individual workspace manifests reference non-JS/TS assets or unmapped compiled targets.

## 0.9.0

### Minor Changes

- [#56](https://github.com/Huldoser/code-inventory/pull/56) [`9db76bc`](https://github.com/Huldoser/code-inventory/commit/9db76bcfe491f9cf06af6a15836280faa01ee657) - Add baseline gating (`--baseline <report-json>`, `loadBaselineReport()`, `filterBoundariesBaseline()`, `filterCyclesBaseline()`, `filterDepsBaseline()`, and optional `baselinePath` on `check_boundaries`, `module_cycles`, and `dependency_audit` MCP tools) to suppress existing findings structurally independent of line shifts and fail `--strict` CI checks only on newly introduced boundary violations, cycles, or unlisted/`devInProduction` dependency findings.

- [#51](https://github.com/Huldoser/code-inventory/pull/51) [`8e8fabd`](https://github.com/Huldoser/code-inventory/commit/8e8fabd41693cb1ba091793ebf2690d35397835f) - Add declarative architecture boundary rules (`boundaries` in `code-inventory.json`, `--check-boundaries`, `checkBoundaries()`, `boundariesText()`, `boundariesMarkdown()`, `kind: 'boundary-report'` JSON schema, and the `check_boundaries` MCP tool) supporting `from`/`disallow` glob rules, `allowTypeOnly`, optional `noCycles`, and `--strict` exit code 2 on violations.

- [#52](https://github.com/Huldoser/code-inventory/pull/52) [`25f52f2`](https://github.com/Huldoser/code-inventory/commit/25f52f2045237c57cb2ef4179119569b03da886d) - Add static package dependency auditing (`--deps`, `dependencyAudit()`, `depsText()`, `depsMarkdown()`, `kind: 'dependency-audit'` JSON schema, and the `dependency_audit` MCP tool) to report unlisted imports, production runtime imports of `devDependencies`, and declared dependencies with no static source imports found across root and workspace `package.json` manifests.

- [#58](https://github.com/Huldoser/code-inventory/pull/58) [`46a0bb2`](https://github.com/Huldoser/code-inventory/commit/46a0bb2d620dff48d20060546cfe2469a7104a6d) - Add named framework entry presets (`--preset <name>`, `presets` in `code-inventory.json`, `frameworkEntries()`, and MCP `presets` parameter supporting `vite`, `vitest`, `react-router`, `sveltekit`, `astro`, `next-pages`, and `next-app`) and script/config-aware `--deps` hints (separating declared dependencies referenced via `package.json` scripts, `tsconfig*.json` `extends`/`types`, `.changeset/config.json`, or root JS/TS/JSON config files into optional `referencedOutsideImports` with source evidence).

- [#57](https://github.com/Huldoser/code-inventory/pull/57) [`e3fd477`](https://github.com/Huldoser/code-inventory/commit/e3fd4775e52039429579c4dbf70f87fc397cc700) - Add incremental scanning (`createScanner()`) reusing unchanged TypeScript ASTs and programs across edits (with fast-path short-circuiting when no inputs changed), back `code-inventory mcp` refreshes with it, and add optional `--watch` / `createMcpServer({ watch: true })` (plus `server.close()`) for automatic dirty-tracking when files change.

- [#53](https://github.com/Huldoser/code-inventory/pull/53) [`397c678`](https://github.com/Huldoser/code-inventory/commit/397c6785d46940f51a58e28e4923cf2e361c9451) - Inventory TypeScript `namespace` declarations (`SymbolKind` `'namespace'`) and exported `const` values declared inside `namespace` blocks (while omitting ambient `declare namespace` blocks), and add `0.8.0` saved-report replay fixtures covering inventories, usages, reachability, call graphs, module cycles, and diffs.

- [#54](https://github.com/Huldoser/code-inventory/pull/54) [`21b8da3`](https://github.com/Huldoser/code-inventory/commit/21b8da33a9d058168fb51fd5713d271360cdac3c) - Add SARIF 2.1.0 output (`--format sarif`, plus library helpers `inventorySarif()`, `cyclesSarif()`, `boundariesSarif()`, and `depsSarif()`) for default scans (absent-reference findings and diagnostics), `--cycles`, `--check-boundaries`, and `--deps` to integrate with GitHub Code Scanning and CI pipelines.

- [#55](https://github.com/Huldoser/code-inventory/pull/55) [`0c1518a`](https://github.com/Huldoser/code-inventory/commit/0c1518a82b597f9b6c19d3eb8b670beb63fa652b) - Add optional `unreachedFiles` file-level summary to `reachability()` reports (rendered in summary and Markdown, omitted when empty to preserve saved-report replay) and add `module_graph` (JSON, Mermaid, or DOT) and `diff_inventories` read-only tools to `code-inventory mcp`.

## 0.8.0

### Minor Changes

- [#48](https://github.com/Huldoser/code-inventory/pull/48) [`1c3f6b9`](https://github.com/Huldoser/code-inventory/commit/1c3f6b9677fa167464609257ce8f2165543f4c9b) - Support `base..head` and `base...head` Git commit ranges (adding optional `headTree` to JSON reports) and Git rename tracking (`-M`, emitting `renamed-file` diff notes and mapping only edited declarations in renamed files) in `--changed-since` and `changeImpact()`.

- [#47](https://github.com/Huldoser/code-inventory/pull/47) [`5e3de72`](https://github.com/Huldoser/code-inventory/commit/5e3de72e992b0f6999d76bbc9ddb0b5447f68f65) - Add module dependency cycle detection (`--cycles`, `moduleCycles()`, `cyclesText()`, `cyclesMarkdown()`, and the `module_cycles` MCP tool) and deterministic Mermaid (`--format mermaid`) and Graphviz DOT (`--format dot`) graph export (`moduleGraphMermaid()`, `moduleGraphDot()`, `callGraphMermaid()`, `callGraphDot()`, `reachabilityMermaid()`, and `reachabilityDot()`).

- [#49](https://github.com/Huldoser/code-inventory/pull/49) [`a61574c`](https://github.com/Huldoser/code-inventory/commit/a61574cdde148e57f467f5aa1858aa47ccc20a29) - Inventory exported non-function `const` values (such as Zod schemas, config objects, React contexts, and DI tokens) as `SymbolKind` `'variable'` across `scan()`, `usages()`, `findings()`, `changeImpact()`, `diffInventories()`, `docs/report-schema.json`, and the `list_symbols` MCP tool, while keeping saved `schemaVersion` 1 snapshots valid and replayable.

- [#46](https://github.com/Huldoser/code-inventory/pull/46) [`56471f2`](https://github.com/Huldoser/code-inventory/commit/56471f2d612027545fff6c3fce935eabc3bfc0b2) - Auto-discover per-workspace `tsconfig.json` (or `jsconfig.json`) files in npm and pnpm workspace monorepos when no `--project` option is passed and no root solution `tsconfig.json` `references` exist, applying each workspace package's compiler options, path aliases, and output mappings automatically.

- [#45](https://github.com/Huldoser/code-inventory/pull/45) [`ab86987`](https://github.com/Huldoser/code-inventory/commit/ab869876d21114ad248decbb9725e17c2bde3190) - Support the package `module` field (alongside `main` when `exports` is absent) and referenced local `#imports` subpath imports (including conditional targets, wildcard patterns, `null` exclusions, and compiled output mapping) in `packageEntries()` and `workspaceEntries()`.

- [#44](https://github.com/Huldoser/code-inventory/pull/44) [`469c73b`](https://github.com/Huldoser/code-inventory/commit/469c73b4553147941167056c69dd80e7c2968e41) - Add fast `--skip-typecheck` CLI flag (and `skipTypecheck` option in `scan()`, `code-inventory.json`, and `code-inventory mcp`) to skip TypeScript semantic type checking (`getSemanticDiagnostics()`) on large repositories while keeping declarations, references, call graphs, and reachability intact and explicitly marking the snapshot `partial` with a `typecheck-skipped` diagnostic.

## 0.7.0

### Minor Changes

- [#32](https://github.com/Huldoser/code-inventory/pull/32) [`0bcf4ec`](https://github.com/Huldoser/code-inventory/commit/0bcf4ecd7e4c7fad862c56eb899499e72fe95b99) - Add transitive caller and callee graph queries (`--callers <name-or-id>`, `--callees <name-or-id>`, and optional `--depth <n>`) to the CLI and export `callers`, `callees`, `callGraphText`, and `CallGraph` from the library.

- [#36](https://github.com/Huldoser/code-inventory/pull/36) [`dc959cb`](https://github.com/Huldoser/code-inventory/commit/dc959cbfea4e1aed0fe4d07d29646c99d0a3db10) - Add zero-dependency static JSON project configuration support (`code-inventory.json`, `--config <file>`, `--no-config`) to the CLI and export `loadConfig()` and `ProjectConfig` from the library.

- [#37](https://github.com/Huldoser/code-inventory/pull/37) [`f2b5923`](https://github.com/Huldoser/code-inventory/commit/f2b592386097484c1221a9e7f4d3f53ed741c3f1) - Add a zero-dependency read-only MCP stdio server (`code-inventory mcp [directory]`) with in-memory snapshot caching and 9 static-analysis tools, and export `createMcpServer()` and `McpServerOptions` from the library.

- [#35](https://github.com/Huldoser/code-inventory/pull/35) [`5189ca5`](https://github.com/Huldoser/code-inventory/commit/5189ca52617f240ed8d90bb6146cbb89a154ab47) - Add `--next-app` CLI option and `nextAppEntries(inventory)` library helper to trace Next.js App Router convention files (pages, layouts, route handlers, error/loading/not-found/template/default/metadata routes, middleware/proxy, and instrumentation) and their directly resolved callable framework exports.

- [#34](https://github.com/Huldoser/code-inventory/pull/34) [`52c55d9`](https://github.com/Huldoser/code-inventory/commit/52c55d9959f767a3e03e55ebb00c184ae8d0bacb) - Distinguish unreached declarations read from reached code (such as callbacks and handler registrations) in `reachability()` reports (`indirectlyReferenced`, summary, and Markdown output), and add opt-in `--include-reads` / `includeReads` traversal of `read` edges.

- [#33](https://github.com/Huldoser/code-inventory/pull/33) [`a69f23c`](https://github.com/Huldoser/code-inventory/commit/a69f23cf5c4f5c1d2308ebd6842945560a78bcb0) - Add snapshot diffing (`--diff <before-inventory-json>` against a live scan or `--from <after-inventory-json>`) to the CLI and export `diffInventories`, `diffText`, `diffMarkdown`, `InventoryDiff`, `DiffFinding`, and `DiagnosticDelta` from the library.

### Patch Changes

- [#41](https://github.com/Huldoser/code-inventory/pull/41) [`e570094`](https://github.com/Huldoser/code-inventory/commit/e57009484b72845628e1bb1abc44bfe64ccec82e) - Reuse the TypeScript program's resolved module literals (including `nodenext`/`node16` ESM/CJS usage mode, project-reference redirects, and module-resolution cache) when recording module edges in `scan()`, preventing false `unresolved-module` diagnostics and mismatched conditional export/import targets.

- [#39](https://github.com/Huldoser/code-inventory/pull/39) [`4865757`](https://github.com/Huldoser/code-inventory/commit/4865757778066979de85519cc4e7b9f4afd76ab2) - Recognize `route.tsx` and `route.jsx` handlers in `--next-routes` and `--next-app`, ship `docs/config-schema.json` for `code-inventory.json` editor validation, and preserve subdirectory `code-inventory.json` auto-discovery and `refresh: true` config reloads in `code-inventory mcp`.

## 0.6.0

### Minor Changes

- [#30](https://github.com/Huldoser/code-inventory/pull/30) [`da252cf`](https://github.com/Huldoser/code-inventory/commit/da252cf4ec73731c0c2720f4e1091156be2b8d18) - Add Markdown output support (`--format markdown`) for `--changed-since` and export `changeImpactMarkdown(report, inventory)` (and the `ChangeImpact` type) from the library, escaping source-controlled names, paths, diff notes, and diagnostics for pull request comments and CI summaries.

- [#27](https://github.com/Huldoser/code-inventory/pull/27) [`8ca5406`](https://github.com/Huldoser/code-inventory/commit/8ca5406bf057734f023a3b662804cdbf2bd11cb1) - Add `--entry-exports` to the CLI and `entryExports?: boolean` to `reachability()` to assume that callable declarations exported or re-exported from selected entry files (functions, methods, constructors, and exported classes with their constructors and methods) may be invoked externally.

- [#29](https://github.com/Huldoser/code-inventory/pull/29) [`67a5336`](https://github.com/Huldoser/code-inventory/commit/67a5336d42a45c6cc92c620408a0ef9d5a762806) - Add `--from <inventory-json>` to query a previously saved `schemaVersion` 1 full inventory snapshot without rescanning, and `--path <name-or-id>` to display or emit (`--format json`, `kind: "entry-path"`) one shortest path from selected entry points to a target declaration.

- [#26](https://github.com/Huldoser/code-inventory/pull/26) [`b1e6ddb`](https://github.com/Huldoser/code-inventory/commit/b1e6ddb2c6de52afaa2868eafba0352022ecf512) - Trace JSX component edges (`kind: 'jsx'`) in `reachability()` and `changeImpact()` so rendering a JSX element connects callers to the rendered component and any helpers it calls. JSON entry reports (`reached[].via.kind`) and change-impact reports (`changes[].tests[].path[].kind`) can now emit `"jsx"` steps, as documented in `docs/report-schema.json`.

- [#28](https://github.com/Huldoser/code-inventory/pull/28) [`68be35a`](https://github.com/Huldoser/code-inventory/commit/68be35a678d95caecc6da688073c420822a05efd) - Support `pnpm-workspace.yaml` in `--workspace-entries` and `workspaceEntries()`, falling back to its top-level `packages` list when root `package.json` has no `workspaces` field (including pnpm workspaces without a root `package.json`).

## 0.5.0

### Minor Changes

- [#24](https://github.com/Huldoser/code-inventory/pull/24) [`878940f`](https://github.com/Huldoser/code-inventory/commit/878940f5023962e37d15aaa5f4e3a16b85b39d78) - Support Node.js 22.12 and newer, down from Node.js 26.

- [#24](https://github.com/Huldoser/code-inventory/pull/24) [`878940f`](https://github.com/Huldoser/code-inventory/commit/878940f5023962e37d15aaa5f4e3a16b85b39d78) - Match glob options and npm workspace patterns with [picomatch](https://github.com/micromatch/picomatch), a new dependency, instead of Node's `path.matchesGlob`, so neither the CLI nor the library prints an experimental-feature warning on Node.js versions before 22.20 and 24.8. Most patterns select the same files as before. The differences:

  - `--workspace-entries` and `workspaceEntries()` select member folders as npm does. An exclusion such as `!packages/b` applies wherever it is listed, unless a later pattern that it matches lists the folder again; `!packages/b/**` also excludes `packages/b`; exclusions also apply to dot folders; and `packages/**` also selects `packages` when it has a manifest.
  - Glob options (`--exclude`, `--test`, `--tooling`, `--production`, `--entry-glob` and the matching library options) are case-sensitive on every platform. On macOS and Windows, path segments with wildcards or character classes used to ignore case.
  - `--exclude`, `--test`, `--tooling` and `--production` accept a leading `./`, as `--entry-glob` already did.
  - A pattern also matches a path spelled exactly like it, so `app/[id]/route.ts` selects that file as well as `app/i/route.ts`, and a pattern ending in `/**` also matches the path before it.
  - A `!(…)` extglob also rejects names that begin with one of its alternatives, so `src/!(a).ts` no longer matches `src/ab.ts`, and it can match dot files.

## 0.4.0

### Minor Changes

- [#20](https://github.com/Huldoser/code-inventory/pull/20) - Trace the tests affected by a change. With `--changed-since` and `--format json`, the change-impact report is versioned and lists direct references, notes on the diff, and one shortest chain of call sites from each candidate test to each changed declaration. The library exports it as `changeImpact`.

- [#20](https://github.com/Huldoser/code-inventory/pull/20) - Add `--workspace-entries`, which traces the explicit package entries of npm workspaces and reports the manifest that selected each file, and `--next-routes`, which traces the HTTP handlers exported by Next.js route files. The library exports them as `workspaceEntries` and `nextRouteEntries`.

## 0.3.3

### Patch Changes

- [#19](https://github.com/Huldoser/code-inventory/pull/19) - Fix two wrong paths in entry reports: a callback parameter named `require` no longer loads a module, and inline type-only imports that the compiler erases no longer trace module initialization.

## 0.3.2

### Patch Changes

- [#17](https://github.com/Huldoser/code-inventory/pull/17) - No change to the CLI or the library. Reports saved by 0.2.1 and 0.3.0 are now checked against the current schema and replayed with the current library in every test run.

## 0.3.1

### Patch Changes

- [#15](https://github.com/Huldoser/code-inventory/pull/15) - The package includes the compatibility reference for saved inventories, symbol queries and entry-path reports, and documents the CLI exit codes for successful, failed and strict partial scans.

## 0.3.0

### Minor Changes

- [#14](https://github.com/Huldoser/code-inventory/pull/14) - Add `--changed-since <revision>`. In a Git checkout it lists the declarations that tracked changes touch, their exports, and their references grouped by caller or test file, with source locations for calls and callback reads. Deleted files and removed base lines appear separately. The query uses the current checkout and accepts the summary format.

## 0.2.1

### Patch Changes

- [#13](https://github.com/Huldoser/code-inventory/pull/13) - Usage and entry-point reports follow explicit relative JavaScript imports to their implementation when a matching TypeScript declaration file is present. This recovers calls through namespace exports, including calls in tests. TypeScript diagnostics still use the declared types, and 0.2.0 snapshots remain readable.

## 0.2.0

### Minor Changes

- [#11](https://github.com/Huldoser/code-inventory/pull/11) - Trace paths from package entry points with `--package-entries`. The CLI reads explicit `exports`, `main` and `bin` targets and, for compiled packages, maps output files back to source through the selected TypeScript configuration. The library exports `packageEntries` and `entryPath`, the reference includes a JSON Schema for inventory, symbol and entry reports, and the scan summary groups diagnostics by cause.

- [#12](https://github.com/Huldoser/code-inventory/pull/12) - Resolve wildcard package exports, honoring private and remapped subpaths. Select entry files with `--entry-glob` and model an external call with `--entry-symbol`: a file entry traces module initialization, and a selected handler traces the calls from that declaration. Saved reports record the analyzer version of the installed package.

## 0.1.0

### Minor Changes

- [#8](https://github.com/Huldoser/code-inventory/pull/8) - First release on npm. Inventory the declarations of a JavaScript or TypeScript project and inspect their references, direct calls, construction sites and distinct callers. Select TypeScript projects and project references, exclude files, and label production, test and tooling code. Trace paths from explicit source entry points, and write terminal, Markdown or versioned JSON reports. Scanning reads the project without running its code.
