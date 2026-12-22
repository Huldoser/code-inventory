# Contributing

Thanks for helping. Bug reports with a short source file that shows the problem are the most useful contribution.

## Setup

Use the Node.js version in [.node-version](.node-version), which CI uses too, then:

```sh
npm ci --ignore-scripts --no-audit
npm run check
```

No dependency needs an install script, so installs skip them.

| Command                                                  | Does                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run check`                                          | Everything CI checks in the project: typecheck, build, lint, tests and formatting.       |
| `npm run typecheck`                                      | Type checks `src/`, `scripts/`, the tests and the Vitest config.                         |
| `npm run build`                                          | Compiles `src/` to `dist/`.                                                              |
| `npm run lint`                                           | Checks ESLint rules on `src/`, `scripts/` and the tests.                                 |
| `npm test`                                               | Runs the Vitest suite. The CLI tests run `dist/cli.js`, so build first.                  |
| `npm run format:check`                                   | Checks formatting without rewriting files. `npx prettier --write <files>` rewrites them. |
| `npm pack --dry-run --ignore-scripts`                    | Lists the files the package would publish, as CI does.                                   |
| `osv-scanner scan source --offline -L package-lock.json` | Checks the lockfile for known vulnerabilities, if you have osv-scanner installed.        |
| `npx changeset`                                          | Writes a changeset for your change.                                                      |

CI also checks the workflows in `.github/workflows/` with actionlint and zizmor.

## How the code is laid out

- `src/index.ts` is the library's public API and `src/cli.ts` the command line. `src/model.ts` defines the inventory
  format; `docs/report-schema.json` is its JSON Schema and is published with the package.
- `src/discovery.ts` finds source files, `src/projects.ts` loads TypeScript projects, and `src/compiler.ts` builds the
  inventory with the TypeScript compiler API.
- `src/query.ts` answers usage queries and `src/reachability.ts` traces paths from entry points.
  `src/package-entries.ts` and `src/next-routes.ts` select entry points from package manifests, npm workspaces and
  Next.js route files. `src/change-impact.ts` reports the declarations a Git diff touches.
- `src/report.ts` writes the summary and Markdown reports.
- `test/*.test.ts` are the tests. `test/fixtures/` holds the projects they scan; the scanner reads them and never runs
  them. `test/fixtures/saved-reports/` holds reports written by published versions, which the current library must
  still read.
- `scripts/language-service.ts` compares scan results with TypeScript's own find-references, and `scripts/benchmark.ts`
  runs the [published benchmark](docs/benchmark.html).
- `docs/` is the documentation website: static HTML and CSS with relative links, published with the package.

## Tests

- Name tests by the behaviour they check. A project that a test scans belongs in `test/fixtures/`; a test that needs
  to change files, such as a Git history, builds them in a temporary directory.
- `test/accuracy.test.ts` checks that the scanner finds the references TypeScript finds, in
  `test/fixtures/resolution/` and in `src/`. Add a case to that fixture when you teach the scanner a new kind of
  reference.
- A change to the report format keeps the saved reports in `test/fixtures/saved-reports/` readable, as the
  [compatibility rules](docs/reference.html#compatibility) describe, and keeps every report valid against
  `docs/report-schema.json`.

## Docs

A change that users can see updates the docs with it: `README.md`, and the guide or reference page in `docs/` that
describes the behaviour. Search both for the old behaviour, such as an option, a default, a diagnostic code or a
version, and update each place, not only one. The docs describe the code on `main`.

## Changesets

Every change that affects users of the package carries a changeset. Run `npx changeset`, select `code-inventory`, and
describe the change in a sentence or two, for users rather than for reviewers. Changes to tests, CI or development
dependencies don't need one.

Before 1.0:

- A breaking change is `minor`. Never choose `major`: it would release 1.0.0. The
  [compatibility rules](docs/reference.html#compatibility) say which changes to reports and exit codes are breaking.
- A new feature is `minor`.
- A fix is `patch`.

## Releases

Releases are made from `main`. Changesets collect there until a maintainer releases them; normal pushes to `main`
short-circuit in the `detect` job of `.github/workflows/release.yml` and publish nothing.

1. Read each pending changeset in `.changeset/` and check that the docs describe it. Fix what's missing in a pull
   request first.
2. From an up-to-date `main`, make a branch such as `release-0.11.0` and run
   `GITHUB_TOKEN=$(gh auth token) npx changeset version`. It raises the version in `package.json`, writes the
   `CHANGELOG.md` entry with a link to each pull request, and deletes the changesets it used. The token is set for this
   one command and stored nowhere.
3. Run `npm install --package-lock-only --ignore-scripts --no-audit` so that `package-lock.json` has the new version
   too, then `npm run check`.
4. Commit as "Release x.y.z", push, and open a pull request. Review the `CHANGELOG.md` entry and the version, and
   squash merge it when the checks pass.
5. Merging the release pull request automatically triggers the "Publish to npm" workflow (`.github/workflows/release.yml`)
   on `main`:
   - `detect` checks that `package.json` has a stable `x.y.z` version, `.changeset/` has no pending changesets,
     `CHANGELOG.md` leads with `## x.y.z`, and `refs/tags/vx.y.z` does not yet exist on `origin`.
   - `pack` installs dependencies, runs `npm run check`, packs the tarball, records its SHA-256, and uploads it as an
     artifact.
   - `publish` runs in the `npm` environment (protected `main` only, waiting for a maintainer's approval), downloads the
     tested tarball without checking out the repository or running `npm ci`, verifies its SHA-256, and publishes via npm
     Trusted Publishing (`release.yml` + `npm` environment, no npm token).
   - `github-release` runs `node scripts/release.ts --publish` to idempotently create the immutable `vx.y.z` tag and
     GitHub Release from the leading `CHANGELOG.md` section.
6. Approve the `npm` environment deployment when prompted, then check that npm lists the version with
   `npm view code-inventory@x.y.z --prefer-online` and that the `vx.y.z` tag and GitHub Release were created. If an
   incomplete release needs to be retried, run the "Publish to npm" workflow manually on `main` via `workflow_dispatch`
   (or re-run failed jobs).

### When a release goes wrong

- **The workflow fails before publishing.** Nothing reached npm. Fix the problem in a pull request and run the workflow
  again.
- **A release is broken.** Deprecate it first, so that new installs warn, with a message that says what is wrong and
  which version to use: `npm deprecate code-inventory@x.y.z "<message>"`. Then release the fix as a patch.
- **Unpublishing** is only possible for 72 hours after a publish, and a version number can never be used again, even
  after it is unpublished. Prefer deprecating.

## Dependencies

Every dependency in `package.json` is pinned to an exact version, so a version changes only in a pull request. Update
them after reading their changelogs, with `npm install --save-exact --ignore-scripts`, and run `npm audit`. The runtime
dependencies are `typescript` (native TypeScript 7.1) and `picomatch`; ask before adding another one.

When a dependency is added, add it to [THIRD_PARTY.md](THIRD_PARTY.md) with its license.

## Pull requests

Keep a pull request to one change and fill in the template. Pull requests are squash merged, and the title becomes the
commit message, so write it as a sentence that says what the change does.
