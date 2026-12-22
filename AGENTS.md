# AGENTS.md

Notes for coding agents working in this repository. People should read CONTRIBUTING.md.

## Commands

- `npm ci --ignore-scripts --no-audit` to install, with the Node.js version in `.node-version`.
- `npm run check` runs every project check: typecheck, build, lint, tests and formatting. It must pass.
- `npm test` alone needs a fresh `npm run build`: the CLI tests run `dist/cli.js`.
- There is no format script; rewrite a file with `npx prettier --write <file>` and review the diff.

## Layout

- `src/index.ts`: the public library API. `src/cli.ts`: the command line, a thin layer over the library.
- `src/model.ts`: the inventory format. `docs/report-schema.json` is its JSON Schema and ships with the package.
- `src/compiler.ts`: builds the inventory with the TypeScript compiler API. `src/projects.ts` and
  `src/discovery.ts`: TypeScript projects and source files.
- `src/query.ts`, `src/reachability.ts`, `src/change-impact.ts`: usage queries, entry paths and the `--changed-since`
  report. `src/package-entries.ts` and `src/next-routes.ts`: entry points from manifests, workspaces and Next.js routes.
- `scripts/language-service.ts`: TypeScript's own find-references, which `test/accuracy.test.ts` and
  `scripts/benchmark.ts` use as the judge.
- `test/fixtures/`: projects the tests scan; never run, linted or formatted. `test/fixtures/saved-reports/`: reports
  written by published versions, which the current library must still read.
- `docs/`: the static documentation website (HTML and CSS, relative links), published with the package.

## Conventions that are easy to get wrong

- Scanning reads files and never runs the scanned project's code. Only `--changed-since` runs a command, `git`.
- The CLI never overwrites a file: `--output` must name a new path.
- Output must be deterministic: no timestamps or absolute paths, paths relative to the scanned root with `/`, and
  stable sorting.
- Reports are `schemaVersion` 1. Readers follow the compatibility rules in `docs/reference.html#compatibility`; a
  change that breaks them is a breaking change, and a JSON shape change also updates `docs/report-schema.json`.
- Code problems in the scanned project become diagnostics and make the result `partial`. `src/diagnostics.ts` decides
  which of them mean the scan is broken; `--strict` turns only those, and findings, into exit code 2. Don't throw for them; errors are for invalid options and inputs the scan can't use at all.
- Relative imports in `src/` end in `.ts`; the build rewrites them. Type-only imports use `import type`.
- `no-console` is on; the CLI writes with `process.stdout.write`.
- The runtime dependencies are `typescript` (native TypeScript 7.1) and `picomatch`, which matches glob options.
  Every dependency is pinned to an exact version. Ask before adding one, and list it in `THIRD_PARTY.md`.
- A change users can see updates `README.md` and the matching page in `docs/` in the same pull request.
- Changesets: a change that affects users carries one (`npx changeset`). Breaking changes are `minor` before 1.0;
  never `major`.
- Releases follow CONTRIBUTING.md, Releases: merging a release pull request made with `npx changeset version` triggers
  the "Publish to npm" workflow (`.github/workflows/release.yml`) automatically on `main` (`detect` -> `pack` -> `npm`
  environment approval -> npm publish -> automatic `v<version>` tag and GitHub Release), with `workflow_dispatch` as a
  manual fallback. Prepare or publish a release only when a maintainer asks for it, and if a step fails, stop and report
  rather than publishing by hand.
