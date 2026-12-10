# code-inventory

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
