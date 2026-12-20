# <img src="docs/assets/mark.svg" alt="" width="40" height="40"> code-inventory

Find where JavaScript, TypeScript, and Single File Component (`.vue`, `.svelte`, `.astro`) declarations are used. The CLI and library inventory functions, methods, constructors, classes, interfaces, types, enums, namespaces, and exported non-function `const` values (such as schemas, config objects, React contexts, and DI tokens), resolve references through imports and aliases, distinguish direct calls from other reads, and trace paths from source entry points. For `.vue`, `.svelte`, and `.astro` files, `<script>` blocks and `.astro` `---` frontmatter are extracted statically with exact source coordinates while template markup expressions are not evaluated or executed. Powered by native TypeScript 7.1, scanning reads the project without running its code.

## Run your first scan

In a JavaScript or TypeScript project with Node.js 22.12 or newer:

```sh
npm install --save-dev code-inventory
npx code-inventory .
```

For a checkout of this repository, use the fixture to check how calls are counted. Development and CI use the version in [.node-version](.node-version); CI also tests Node.js 22.12.0 and the latest 22, 24 and 26.

```sh
npm ci --ignore-scripts --no-audit
npm run build
node dist/cli.js test/fixtures/basic --symbol normalize
```

The [fixture](test/fixtures/basic/app.ts) calls `normalize` through the imported name `clean`, assigns it to another variable, and passes it to an array callback. The first two lines of the result are:

```text
normalize (definitions.ts:0:function)
9 references; 4 direct call sites; 3 distinct callers
```

The lines that follow identify each reference by file, line, column, kind, and scope. The callback argument on line 9 appears as a read. For a name shared by multiple declarations, query one of the IDs in the ambiguity message.

## Choose a report

| Question                              | Command from the repository root                                              |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| What declarations are in the fixture? | `node dist/cli.js test/fixtures/basic`                                        |
| What can the application entry reach? | `node dist/cli.js test/fixtures/basic --entry app.ts --format markdown`       |
| How does an entry reach one symbol?   | `node dist/cli.js test/fixtures/basic --entry app.ts --path normalize`        |
| Who transitively calls a symbol?      | `node dist/cli.js test/fixtures/basic --callers normalize`                    |
| What does a symbol transitively call? | `node dist/cli.js test/fixtures/basic --callees main --depth 2`               |
| How do I save the full snapshot?      | `node dist/cli.js test/fixtures/basic --format json --output inventory.json`  |
| How do I query a saved snapshot?      | `node dist/cli.js --from inventory.json --symbol normalize`                   |
| How do I compare two snapshots?       | `node dist/cli.js --diff before.json --from after.json --format markdown`     |
| Are there circular module imports?    | `node dist/cli.js test/fixtures/basic --cycles`                               |
| Do imports violate layer rules?       | `node dist/cli.js . --check-boundaries --strict`                              |
| Gate only newly added violations?     | `node dist/cli.js . --check-boundaries --baseline baseline.json --strict`     |
| Are package.json dependencies clean?  | `node dist/cli.js . --deps`                                                   |
| How do I export a Mermaid/DOT graph?  | `node dist/cli.js test/fixtures/basic --format mermaid`                       |
| How do I export SARIF for CI?         | `node dist/cli.js . --check-boundaries --format sarif --output results.sarif` |
| How do I scan one TypeScript project? | `node dist/cli.js . --project tsconfig.build.json`                            |
| How do I generate a starter config?   | `node dist/cli.js init .`                                                     |
| How do I expose tools to AI agents?   | `node dist/cli.js mcp test/fixtures/basic`                                    |

In a Git checkout, run `npx code-inventory . --changed-since main` (or pass a commit range such as `main..HEAD` or `main...HEAD`) to see the declarations touched by tracked
source changes, their exports, and references grouped by caller or test file. Deleted files, renamed files, and removed base lines
appear separately (and renamed files with edits report only the edited declarations). Add `--format markdown` for a Markdown report suitable for pull request comments or CI summaries, or
`--format json` to consume one shortest path of calls, constructions, or JSX elements per candidate test and changed
declaration. With a single revision, the query compares against the current checkout including staged and unstaged edits; with `base..head` or `base...head`, it diffs the commit range directly without modifying the working tree.

Use `--workspace-entries` to trace npm or pnpm workspace packages (from `package.json` `workspaces` or `pnpm-workspace.yaml`) and identify which manifest selected each file. In workspace monorepos without root TypeScript solution `references`, `scan()` also auto-discovers per-workspace `tsconfig.json` (or `jsconfig.json`) files so each package's compiler options, path aliases, and output mappings apply automatically. When a package uses a bundler or `noEmit: true`, `--package-entries` and `--workspace-entries` fall back from compiled targets (such as `dist/`, `build/`, `lib/`, or `out/` `.js`/`.mjs`/`.cjs` files) to an unambiguous matching analyzed source file, resolve analyzed `.vue`/`.svelte`/`.astro` component entries directly, and `--workspace-entries` skips non-code assets (such as `.css`, `.json`, `.d.ts`, or unanalyzed component files) or unmapped member targets as long as at least one workspace entry resolves.
Use `--next-routes` at a Next.js app root to trace exported HTTP handlers, or `--next-app` to trace Next.js App Router convention files (pages, layouts, route handlers, error/loading/not-found/template/default/metadata routes, middleware/proxy, and instrumentation) and their directly resolved callable framework exports. For other frameworks, pass repeatable `--preset <name>` (`vite`, `vitest`, `vue`, `react-router`, `sveltekit`, `astro`, `next-pages`, `next-app`) or configure `presets` in `code-inventory.json` (for example, `--preset vite` statically resolves `<script src="...">` entries from `index.html` and `vite.config.*`, `--preset vue` selects `src/App.vue`, `src/main.*`, `index.html` script entries, and `vue.config.*`/`vite.config.*`, `--preset sveltekit` includes `+page.svelte`/`+layout.svelte`/`+error.svelte` routes alongside JS/TS hooks and loaders, and `--preset astro` includes `.astro` pages with monorepo fallback alongside endpoints and middleware).

For convention-based entry points, use a quoted pattern such as `--entry-glob 'src/routes/**/+page.ts'`. Combine it with `--package-entries` to include a package’s public entry files (`exports`, legacy `main`/`module`, `bin`, and referenced local `#imports` targets across runtime conditions). Add `--entry-exports` with any file entry option to also assume that callable declarations exported or re-exported from those entry files (functions, methods, constructors, and exported classes with their constructors and methods) may be invoked externally.

To review what an external caller can reach by invoking a handler, use `--entry-symbol GET`. If several declarations share that name, the CLI lists their snapshot IDs. File entries trace module initialization. Entry-point reachability follows resolved direct calls, construction, JSX elements, and literal module edges. Unreached declarations read from reached code (such as callbacks or handler registrations) are highlighted separately in summary, Markdown, and JSON (`indirectlyReferenced`); add `--include-reads` to traverse resolved `read` edges as well. Analyzed files with no reached module node or declaration are also summarized in `unreachedFiles` (omitted when empty). Combining file and symbol entry options includes both starting points. Add `--path <name-or-id>` with any entry option to print or emit (`--format json`) one shortest path from the selected entries to a single target declaration.

Use `--callers <name-or-id>` or `--callees <name-or-id>` to traverse transitive resolved calls, constructions, and JSX elements to or from a single declaration (summary, JSON, Mermaid, or DOT output). Add `--depth <n>` to limit traversal depth; the JSON report sets `truncated: true` when deeper callers or callees were cut off.

Use `--cycles` to detect strongly connected module dependency cycles among analyzed files (skipping type-only imports/re-exports by default; supports `summary`, `markdown`, `json`, `mermaid`, `dot`, and `sarif` output, and works with `--from` and `--baseline`). Pass `--format mermaid` or `--format dot` on default scans, `--cycles`, `--callers`/`--callees`, or entry reachability queries to export deterministic Mermaid flowcharts or Graphviz DOT graphs for architecture visualization.

Use `--check-boundaries` to validate declarative module import rules (`boundaries.rules` with `from` and `disallow` globs and optional `allowTypeOnly`/`message`, plus `boundaries.noCycles`) configured in `code-inventory.json` or `--config <file>`. Supports `summary`, `markdown`, `json` (`kind: 'boundary-report'`), and `sarif` output, works with `--from`, and sets exit code 2 under `--strict` when violations exist or the scan is partial.

Use `--deps` to statically audit external package imports against root and workspace `package.json` manifests (reporting unlisted/phantom imports, production runtime imports of `devDependencies`, and declared packages with no static source imports found, while accounting for Node built-ins, `@types/*` pairs, self-references, `tsconfig.json` path aliases, and separating packages referenced via `package.json` scripts, `tsconfig*.json` `extends`/`types`, `.changeset/config.json`, or root JS/TS/JSON config files into `referencedOutsideImports`). Supports `summary`, `markdown`, `json` (`kind: 'dependency-audit'`), and `sarif` output, and works with `--from`.

Use `--format sarif` on default scans (findings and diagnostics), `--cycles`, `--check-boundaries`, or `--deps` to emit deterministic SARIF 2.1.0 logs ready for GitHub Code Scanning.

Use `--baseline <report-json>` with `--check-boundaries`, `--cycles`, or `--deps` to suppress findings already present in a saved `schemaVersion` 1 JSON report of the same kind and report only newly introduced violations, cycles, or dependency findings (matched structurally independent of line shifts). Works with `--from` and `--format sarif`, adds a `baseline` summary (`snapshotId`, `suppressed`) to the report, and sets exit code 2 under `--strict` when new boundary violations, new cycles, or new unlisted/`devInProduction` dependency findings appear (or when the scan is partial).

Use `--from <inventory-json>` to load a previously saved `schemaVersion` 1 full inventory and run queries (`--symbol`, `--callers`, `--callees`, `--cycles`, `--check-boundaries`, `--deps`, `--baseline`, entry reachability, `--path`, `--changed-since`, `--diff`, or report formatting including SARIF) without rescanning source files.

Use `--diff <before-inventory-json>` to compare a saved `schemaVersion` 1 inventory against either a live scan of `[directory]` or a second saved snapshot passed with `--from <after-inventory-json>`. Declarations are matched by file, container chain, kind, and normalized name so line shifts do not churn unchanged symbols. Supports `summary`, `markdown`, and `json` output; with `--strict`, exit code 2 reflects `after.completeness === 'partial'`.

Repeat `--entry` to combine entry points or `--project` to select multiple configs. Pass `--skip-typecheck` (or `skipTypecheck: true` in `scan()` / `code-inventory.json`) to skip TypeScript's semantic type-checking pass for faster scans on large repositories; the report is explicitly marked `partial` with a `typecheck-skipped` diagnostic while still resolving declarations, references, call graphs, and reachability. Output files must be new. Use `--strict` when a partial scan, boundary violations, or newly introduced baselined `--cycles`/`--deps` findings should set exit code 2. The CLI still produces the report.

To share scan and entry defaults across runs, place a static JSON `code-inventory.json` file in the scanned directory (supported keys: `$schema`, `projects`, `exclude`, `scopes`, `entries`, `entryGlobs`, `entrySymbols`, `entryExports`, `includeReads`, `packageEntries`, `workspaceEntries`, `nextRoutes`, `nextApp`, `presets`, `skipTypecheck`, `strict`, and `boundaries`; unknown keys are rejected, no code is executed, and [docs/config-schema.json](docs/config-schema.json) provides editor validation). Run `npx code-inventory init [directory]` (with optional `--output <new-file>` or `--stdout` to preview) to scaffold a valid starter `code-inventory.json` statically from your manifests and project files without executing code or overwriting existing files. Pass `--config <file>` to load an explicit config path (resolved relative to the current working directory) or `--no-config` to ignore `code-inventory.json`. Standalone queries (`--symbol`, `--callers`, `--callees`, `--cycles`, `--check-boundaries`, `--deps`, `--changed-since`, `--diff`) apply scan defaults and `strict` while ignoring entry defaults, and `--from` skips auto-discovery so snapshot queries stay self-contained. See the [project configuration reference](docs/reference.html#config) for full precedence rules.

For scripts that save JSON, see the [0.x report compatibility rules](docs/reference.html#compatibility) and [CLI exit codes](docs/reference.html#exit-codes).

Check diagnostics before interpreting counts. Call sites measure source occurrences. Runtime dispatch, callbacks, and external consumers can introduce paths the scanner cannot see. Review declarations with no known path before considering removal.

## Use as an MCP server

Start a zero-dependency [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server over stdio so coding agents (such as Claude Code, Cursor, and other MCP clients) can query static analysis results directly:

```json
{
  "mcpServers": {
    "code-inventory": {
      "command": "npx",
      "args": ["-y", "code-inventory", "mcp", "."]
    }
  }
}
```

The server accepts optional `--config`, `--no-config`, `--project`, `--exclude`, `--test`, `--tooling`, `--production`, `--skip-typecheck`, and `--watch` flags, reads files without executing project code (only `change_impact` invokes `git`), and keeps an incremental scanner session cached per `(directory, scanOptions)` across tool calls (reusing unchanged TypeScript ASTs and programs on refresh and short-circuiting when no inputs changed). Pass `refresh: true` to any tool after editing files (`change_impact` defaults `refresh` to `true`), or pass `--watch` (library: `createMcpServer({ watch: true })`) to mark cached snapshots dirty automatically on file edits.

Exposed read-only tools: `scan_summary`, `list_symbols`, `symbol_usages`, `list_findings`, `callers`, `callees`, `reachability`, `entry_path`, `change_impact`, `module_cycles`, `check_boundaries`, `dependency_audit`, `module_graph`, and `diff_inventories`. See the [MCP server reference](docs/reference.html#mcp) for full tool arguments.

For the standalone MCP Registry package (`io.github.Huldoser/code-inventory`) exposing 15 read-only tools for Claude Code, Cursor, VS Code, and Codex, see [`code-inventory-mcp`](https://github.com/Huldoser/code-inventory-mcp).

## Use in CI and GitHub Actions

Run `--changed-since`, `--check-boundaries`, `--cycles`, or `--deps` with `--baseline`, `--format sarif`, and `--strict` in any CI pipeline. For turnkey GitHub Actions integration — fork-safe pull request change-impact comments, GitHub Code Scanning SARIF upload, and baseline gating — use the companion [`code-inventory-action`](https://github.com/Huldoser/code-inventory-action).

## Use the library

From an ES module in a project with the package installed:

```js
import { scan, usages, reachability } from 'code-inventory';

// For a project with an app.ts entry and a normalize declaration:
const inventory = scan('.');
const usage = usages(inventory, 'normalize');
const paths = reachability(inventory, ['app.ts']);
```

The package also exports `createScanner` (reusable incremental scanner with `scan()`, `reset()`, `close()`, and `Symbol.dispose` for `using` cleanup), `loadConfig`, `scaffoldConfig`, `createMcpServer`, `findings`, `callers`, `callees`, `moduleCycles`, `checkBoundaries`, `dependencyAudit`, `filterBoundariesBaseline`, `filterCyclesBaseline`, `filterDepsBaseline`, `loadBaselineReport`, `packageEntries`, `workspaceEntries`, `nextRouteEntries`, `nextAppEntries`, `frameworkEntries`, `FRAMEWORK_PRESETS`, `entryPath`, `changeImpact`, `diffInventories`, `summary`, `usageText`, `callGraphText`, `cyclesText`, `cyclesMarkdown`, `boundariesText`, `boundariesMarkdown`, `depsText`, `depsMarkdown`, `diffText`, `markdown`, `changeImpactMarkdown`, `diffMarkdown`, `moduleGraphMermaid`, `moduleGraphDot`, `callGraphMermaid`, `callGraphDot`, `reachabilityMermaid`, `reachabilityDot`, `inventorySarif`, `cyclesSarif`, `boundariesSarif`, and `depsSarif`.

## Documentation website

Read the live documentation at [huldoser.github.io/code-inventory](https://huldoser.github.io/code-inventory/), or open [the site home](docs/index.html) from a local checkout. The [guide](docs/guide.html) works through the fixture, project setup, MCP, and CI, and shows how to [read a partial scan of the CLI](docs/guide.html#self-scan). The [reference](docs/reference.html) covers every CLI option, scope and project selection, snapshot fields, and analysis limits.

The site is static HTML and CSS with relative links. It opens directly from disk, and the [docs directory](docs/) can be served as a GitHub Pages publishing source.

## Development

```sh
npm run check
osv-scanner scan source --offline -L package-lock.json
```

The project check type-checks source and tests, builds the CLI and library, runs ESLint and Vitest, and checks formatting. CI also validates its workflows with actionlint and zizmor.

[CONTRIBUTING.md](CONTRIBUTING.md) explains the layout, changesets and releases. Changes in each version are listed in [CHANGELOG.md](CHANGELOG.md). Report vulnerabilities privately as [SECURITY.md](SECURITY.md) describes.

[MIT license](LICENSE) · [Dependency licenses](THIRD_PARTY.md)
