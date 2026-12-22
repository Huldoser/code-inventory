# <img src="docs/assets/mark.svg" alt="" width="40" height="40"> code-inventory

What breaks if I change this? code-inventory answers for JavaScript and TypeScript, for you or your coding agent, and
shows the line behind every claim. It reads your project with the native TypeScript 7 compiler and never runs its code.

```sh
npx code-inventory . --changed-since main
```

```text
Change impact since main

function normalize (definitions.ts:1)
  Exports: barrel.ts#clean, definitions.ts#normalize
  [production] app.ts: import app.ts:1:10
  [production] main: call app.ts:6:3, read app.ts:7:17, call app.ts:8:3, read app.ts:9:19
  [production] barrel.ts: reexport barrel.ts:1:23
  [production] Formatter.format: call definitions.ts:15:12
  [test] spec.test.ts: import spec.test.ts:1:10, call spec.test.ts:4:3
  Candidate test spec.test.ts: spec.test.ts:4:3 → normalize
Analysis: complete; 0 diagnostics
```

The change was to `normalize`. `app.ts` calls it as `clean`, through a re-export and then a local alias, which a text
search for `normalize` misses. The last line names a test that covers the change, and the call that proves it.

It needs Node.js 22.12 or newer. Install your project's dependencies first, so that imports resolve.

## Give it to your coding agent

code-inventory is also a read-only [MCP](https://modelcontextprotocol.io/) server for Claude Code, Cursor and other
clients:

```json
{
  "mcpServers": {
    "code-inventory": {
      "command": "npx",
      "args": ["-y", "code-inventory", "mcp", ".", "--watch"]
    }
  }
}
```

An agent can ask where a symbol is used before editing it, and what an edit affects afterwards. Answers are short enough
for a model's context and say what they leave out. The [MCP reference](docs/reference.html#mcp) describes the 16 tools.
[`code-inventory-mcp`](https://github.com/Huldoser/code-inventory-mcp) packages the same server for the MCP Registry.

## Check pull requests

```sh
npx code-inventory . --changed-since origin/main...HEAD --format markdown  # a summary to post as a comment
npx code-inventory . --cycles --strict                                     # exit code 2 when imports form a cycle
```

`--strict` fails on real problems: cycles, forbidden imports, undeclared dependencies, or a scan that is missing files.
Add `--baseline` to fail only on new ones, or `--format sarif` for GitHub Code Scanning.
[`code-inventory-action`](https://github.com/Huldoser/code-inventory-action) does all of this in a workflow.

## Ask something else

| Question                                   | Command                                                 |
| ------------------------------------------ | ------------------------------------------------------- |
| Where is this symbol used?                 | `npx code-inventory . --symbol normalize`               |
| What calls it, directly or not?            | `npx code-inventory . --callers normalize`              |
| How does the app reach it?                 | `npx code-inventory . --entry src/app.ts --path format` |
| What can the package's entry files reach?  | `npx code-inventory . --package-entries`                |
| Do imports respect the architecture?       | `npx code-inventory . --check-boundaries`               |
| Which imports are missing in package.json? | `npx code-inventory . --deps`                           |
| What changed between two saved scans?      | `npx code-inventory . --diff before.json`               |
| Which settings fit this project?           | `npx code-inventory init . --stdout`                    |

Vue, Svelte and Astro scripts, workspaces, and framework entry points are supported. The
[reference](docs/reference.html) covers every option, and the [guide](docs/guide.html) works through an example.

## Trust the answers

We asked three tools which files use a function, for 60 functions in each of three projects, and compared the answers
with TypeScript's own search. The share of files each one found:

| Tool               | hono | kysely |  h3 |
| ------------------ | ---: | -----: | --: |
| code-inventory     | 100% |   100% | 98% |
| fallow, type-aware |  90% |    45% | 95% |
| CodeGraph          |  76% |    70% | 95% |

The others are quicker to their first answer, and better at other jobs. The [benchmark](docs/benchmark.html) has the
method, response sizes, and where each tool wins. The tests here make the same comparison on
every change.

## Know the limits

code-inventory reports static evidence. It can't see reflection, code that a framework calls by convention, or users
outside the project. Calls through an interface or a base class are marked `possible`. The
[analysis limits](docs/reference.html#boundaries) list the rest.

It isn't a dead-code remover. To clean up unused files, exports and dependencies, use a tool made for that, such as
[knip](https://knip.dev) or [fallow](https://github.com/fallow-rs/fallow).

## Use the library

```js
import { scan, usages, reachability } from 'code-inventory';

const inventory = scan('.');
const usage = usages(inventory, 'normalize');
const paths = reachability(inventory, ['src/app.ts']);
```

The [JSON format](docs/reference.html#snapshot) is versioned, and reports saved by older versions
[stay readable](docs/reference.html#compatibility).

## Develop

```sh
npm ci --ignore-scripts --no-audit
npm run check
```

[CONTRIBUTING.md](CONTRIBUTING.md) explains the layout, changesets and releases, and [CHANGELOG.md](CHANGELOG.md) lists
the changes in each version. Report vulnerabilities privately as [SECURITY.md](SECURITY.md) describes.

[Documentation website](https://huldoser.github.io/code-inventory/) · [MIT license](LICENSE) ·
[Dependency licenses](THIRD_PARTY.md)
