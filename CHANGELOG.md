# code-inventory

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
