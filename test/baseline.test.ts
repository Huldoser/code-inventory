import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  boundariesMarkdown,
  boundariesSarif,
  boundariesText,
  checkBoundaries,
  createMcpServer,
  cyclesMarkdown,
  cyclesSarif,
  cyclesText,
  dependencyAudit,
  depsMarkdown,
  depsSarif,
  depsText,
  filterBoundariesBaseline,
  filterCyclesBaseline,
  filterDepsBaseline,
  loadBaselineReport,
  moduleCycles,
  moduleGraphMermaid,
  scan,
} from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const reportSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8'));
const validateReport = new Ajv({ strictTypes: false }).compile(reportSchema);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'baseline-gating-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('baseline gating (--baseline)', () => {
  it('suppresses existing boundary violations across line shifts while catching new violations and duplicates', () => {
    const root = makeTempProject({
      'src/db/client.ts': 'export function query() { return 1; }\n',
      'src/ui/a.ts': "import { query } from '../db/client.js';\nexport function a() { return query(); }\n",
      'src/cycle/x.ts': "import { y } from './y.js';\nexport function x() { return y(); }\n",
      'src/cycle/y.ts': "import { x } from './x.js';\nexport function y() { return x(); }\n",
    });

    const config = {
      rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
      noCycles: true,
    };

    const baselineReport = checkBoundaries(scan(root), config);
    expect(baselineReport.violations).toHaveLength(2);

    // Shift lines in existing violating file and add a brand-new violation in another file.
    writeFileSync(
      join(root, 'src/ui/a.ts'),
      "// comment line 1\n// comment line 2\nimport { query } from '../db/client.js';\nexport function a() { return query(); }\n",
    );
    writeFileSync(
      join(root, 'src/ui/b.ts'),
      "import { query } from '../db/client.js';\nexport function b() { return query(); }\n",
    );

    const currentReport = checkBoundaries(scan(root), config);
    expect(currentReport.violations).toHaveLength(3);

    const filtered = filterBoundariesBaseline(currentReport, baselineReport);
    expect(validateReport(filtered), JSON.stringify(validateReport.errors)).toBe(true);
    expect(filtered.baseline).toEqual({
      snapshotId: baselineReport.snapshotId,
      suppressed: 2,
    });
    expect(filtered.violations).toHaveLength(1);
    expect(filtered.violations[0]?.from).toBe('src/ui/b.ts');

    const text = boundariesText(filtered);
    expect(text).toContain(`Baseline: ${baselineReport.snapshotId} (2 suppressed)`);
    expect(text).toContain('src/ui/b.ts');
    expect(text).not.toContain('src/ui/a.ts');

    const md = boundariesMarkdown(filtered);
    expect(md).toContain(`Baseline: ${baselineReport.snapshotId} (2 suppressed)`);

    const sarif = boundariesSarif(filtered);
    expect(sarif.runs[0].results).toHaveLength(1);
    expect(sarif.runs[0].results[0]?.locations?.[0]?.physicalLocation.artifactLocation.uri).toBe('src/ui/b.ts');
  });

  it('suppresses unchanged module cycles and reports newly introduced or expanded cycles', () => {
    const root = makeTempProject({
      'src/a.ts': "import { b } from './b.js';\nexport function a() { return b(); }\n",
      'src/b.ts': "import { a } from './a.js';\nexport function b() { return a(); }\n",
    });

    const baselineCycles = moduleCycles(scan(root));
    expect(baselineCycles.cycles).toHaveLength(1);

    // Add an unrelated new cycle c <-> d.
    writeFileSync(join(root, 'src/c.ts'), "import { d } from './d.js';\nexport function c() { return d(); }\n");
    writeFileSync(join(root, 'src/d.ts'), "import { c } from './c.js';\nexport function d() { return c(); }\n");

    const currentInventory = scan(root);
    const currentCycles = moduleCycles(currentInventory);
    expect(currentCycles.cycles).toHaveLength(2);

    const filtered = filterCyclesBaseline(currentCycles, baselineCycles);
    expect(validateReport(filtered), JSON.stringify(validateReport.errors)).toBe(true);
    expect(filtered.baseline).toEqual({ snapshotId: baselineCycles.snapshotId, suppressed: 1 });
    expect(filtered.cycles).toHaveLength(1);
    expect(filtered.cycles[0]?.files).toEqual(['src/c.ts', 'src/d.ts']);

    expect(cyclesText(filtered)).toContain(`Baseline: ${baselineCycles.snapshotId} (1 suppressed)`);
    expect(cyclesMarkdown(filtered)).toContain(`Baseline: ${baselineCycles.snapshotId} (1 suppressed)`);
    expect(cyclesSarif(filtered).runs[0].results).toHaveLength(1);

    const mermaid = moduleGraphMermaid(currentInventory, { cyclesOnly: true, cyclesReport: filtered });
    expect(mermaid).toContain('src/c.ts');
    expect(mermaid).not.toContain('src/a.ts');
  });

  it('suppresses baselined dependency audit findings and flags newly introduced ones', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'demo',
        dependencies: { unused: '1.0.0' },
        devDependencies: { vitest: '1.0.0', eslint: '9.0.0' },
      }),
      'src/app.ts':
        "import { x } from 'phantom-old';\nimport { describe } from 'vitest';\nexport const v = [x, describe];\n",
    });

    const baselineDeps = dependencyAudit(root, scan(root));
    expect(baselineDeps.packages[0]?.unlisted.map((u) => u.name)).toEqual(['phantom-old']);
    expect(baselineDeps.packages[0]?.devInProduction.map((d) => d.name)).toEqual(['vitest']);

    writeFileSync(
      join(root, 'src/app.ts'),
      "import { x } from 'phantom-old';\nimport { y } from 'phantom-new';\nimport { describe } from 'vitest';\nexport const v = [x, y, describe];\n",
    );

    const currentDeps = dependencyAudit(root, scan(root));
    const filtered = filterDepsBaseline(currentDeps, baselineDeps);
    expect(validateReport(filtered), JSON.stringify(validateReport.errors)).toBe(true);
    expect(filtered.baseline?.snapshotId).toBe(baselineDeps.snapshotId);
    expect(filtered.baseline?.suppressed).toBe(4); // phantom-old, vitest, unused, eslint
    expect(filtered.packages[0]?.unlisted.map((u) => u.name)).toEqual(['phantom-new']);
    expect(filtered.packages[0]?.devInProduction).toEqual([]);
    expect(filtered.packages[0]?.noStaticImports).toEqual([]);

    expect(depsText(filtered)).toContain(`Baseline: ${baselineDeps.snapshotId} (4 suppressed)`);
    expect(depsMarkdown(filtered)).toContain(`Baseline: ${baselineDeps.snapshotId} (4 suppressed)`);
    expect(depsSarif(filtered).runs[0].results).toHaveLength(1);
    expect(depsSarif(filtered).runs[0].results[0]?.ruleId).toBe('unlisted-dependency');
  });

  it('validates baseline files and rejects mismatched report kinds', () => {
    const root = makeTempProject({
      'src/a.ts': 'export const a = 1;\n',
    });
    const inventory = scan(root);
    const invPath = join(root, 'inventory.json');
    const cyclesPath = join(root, 'cycles.json');
    writeFileSync(invPath, JSON.stringify(inventory));
    writeFileSync(cyclesPath, JSON.stringify(moduleCycles(inventory)));

    expect(() => loadBaselineReport(invPath, 'boundary-report')).toThrow(
      /expected a schemaVersion 1 "boundary-report"/,
    );
    expect(() => loadBaselineReport(cyclesPath, 'boundary-report')).toThrow(
      /is a "module-cycles" report; expected a schemaVersion 1 "boundary-report"/,
    );
    expect(() => loadBaselineReport(join(root, 'missing.json'), 'module-cycles')).toThrow(
      /Could not read baseline file/,
    );
  });

  it('gates CLI --strict exit codes with --baseline for boundaries, cycles, and deps', { timeout: 20000 }, () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'gate-demo',
        dependencies: {},
        devDependencies: { 'dev-only': '1.0.0' },
      }),
      'code-inventory.json': JSON.stringify({
        boundaries: {
          rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
        },
      }),
      'src/db/store.ts': 'export function readStore(): number { return 1; }\n',
      'src/ui/view.ts':
        "import { readStore } from '../db/store.js';\nexport function view(): number { return readStore(); }\n",
      'src/c1.ts': "import { c2 } from './c2.js';\nexport function c1(): number { return c2(); }\n",
      'src/c2.ts': "import { c1 } from './c1.js';\nexport function c2(): number { return c1(); }\n",
      'src/env.d.ts': "declare module 'unlisted-pkg' { export const foo: number; }\n",
    });

    const beforeSnap = join(root, 'before-inv.json');
    writeFileSync(beforeSnap, JSON.stringify(scan(root)));
    const configFile = join(root, 'code-inventory.json');
    const boundariesBaseline = join(root, 'boundaries-baseline.json');
    const cyclesBaseline = join(root, 'cycles-baseline.json');
    const depsBaseline = join(root, 'deps-baseline.json');

    expect(
      spawnSync(
        process.execPath,
        [
          cli,
          '--from',
          beforeSnap,
          '--config',
          configFile,
          '--check-boundaries',
          '--format',
          'json',
          '--output',
          boundariesBaseline,
        ],
        { encoding: 'utf8' },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        process.execPath,
        [cli, '--from', beforeSnap, '--cycles', '--format', 'json', '--output', cyclesBaseline],
        { encoding: 'utf8' },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        process.execPath,
        [cli, root, '--from', beforeSnap, '--deps', '--format', 'json', '--output', depsBaseline],
        { encoding: 'utf8' },
      ).status,
    ).toBe(0);

    // With all findings baselined, --strict passes with exit code 0.
    const boundaryPass = spawnSync(
      process.execPath,
      [cli, root, '--check-boundaries', '--baseline', boundariesBaseline, '--strict'],
      { encoding: 'utf8' },
    );
    expect(boundaryPass.status).toBe(0);
    expect(boundaryPass.stdout).toContain('No boundary violations found');
    expect(boundaryPass.stdout).toContain('1 suppressed');

    const cyclesPass = spawnSync(
      process.execPath,
      [cli, '--from', beforeSnap, '--cycles', '--baseline', cyclesBaseline, '--strict'],
      { encoding: 'utf8' },
    );
    expect(cyclesPass.status).toBe(0);
    expect(cyclesPass.stdout).toContain('No module dependency cycles found');

    const depsPass = spawnSync(
      process.execPath,
      [cli, root, '--from', beforeSnap, '--deps', '--baseline', depsBaseline, '--strict'],
      { encoding: 'utf8' },
    );
    expect(depsPass.status).toBe(0);

    // Introduce a new boundary violation, a new cycle, and a new unlisted import.
    writeFileSync(
      join(root, 'src/ui/new-view.ts'),
      "import { readStore } from '../db/store.js';\nexport function newView(): number { return readStore(); }\n",
    );
    writeFileSync(
      join(root, 'src/c3.ts'),
      "import { c4 } from './c4.js';\nexport function c3(): number { return c4(); }\n",
    );
    writeFileSync(
      join(root, 'src/c4.ts'),
      "import { c3 } from './c3.js';\nexport function c4(): number { return c3(); }\n",
    );
    writeFileSync(join(root, 'src/unlisted.ts'), "import { foo } from 'unlisted-pkg';\nexport const u = foo;\n");

    const afterSnap = join(root, 'after-inv.json');
    writeFileSync(afterSnap, JSON.stringify(scan(root)));

    const boundaryFail = spawnSync(
      process.execPath,
      [
        cli,
        '--from',
        afterSnap,
        '--config',
        configFile,
        '--check-boundaries',
        '--baseline',
        boundariesBaseline,
        '--strict',
      ],
      { encoding: 'utf8' },
    );
    expect(boundaryFail.status).toBe(2);
    expect(boundaryFail.stdout).toContain('src/ui/new-view.ts');

    const cyclesFail = spawnSync(
      process.execPath,
      [cli, '--from', afterSnap, '--cycles', '--baseline', cyclesBaseline, '--strict'],
      { encoding: 'utf8' },
    );
    expect(cyclesFail.status).toBe(2);
    expect(cyclesFail.stdout).toContain('src/c3.ts');

    const depsFail = spawnSync(
      process.execPath,
      [cli, root, '--from', afterSnap, '--deps', '--baseline', depsBaseline, '--strict'],
      { encoding: 'utf8' },
    );
    expect(depsFail.status).toBe(2);
    expect(depsFail.stdout).toContain('unlisted-pkg');

    // Reject --baseline without a compatible mode.
    const badCli = spawnSync(process.execPath, [cli, root, '--baseline', boundariesBaseline], { encoding: 'utf8' });
    expect(badCli.status).toBe(1);
    expect(badCli.stderr).toContain('--baseline requires --check-boundaries, --cycles, or --deps');
  });

  it('supports baselinePath on check_boundaries, module_cycles, and dependency_audit MCP tools', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'mcp-gate-demo',
        dependencies: {},
        devDependencies: { 'dev-only': '1.0.0' },
      }),
      'code-inventory.json': JSON.stringify({
        boundaries: {
          rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
        },
      }),
      'src/db/store.ts': 'export function readStore(): number { return 1; }\n',
      'src/ui/view.ts':
        "import { readStore } from '../db/store.js';\nexport function view(): number { return readStore(); }\n",
      'src/c1.ts': "import { c2 } from './c2.js';\nexport function c1(): number { return c2(); }\n",
      'src/c2.ts': "import { c1 } from './c1.js';\nexport function c2(): number { return c1(); }\n",
      'src/env.d.ts': "declare module 'unlisted-pkg' { export const foo: number; }\n",
    });

    const initial = scan(root);
    writeFileSync(
      join(root, 'boundaries-baseline.json'),
      JSON.stringify(
        checkBoundaries(initial, { rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }] }),
      ),
    );
    writeFileSync(join(root, 'cycles-baseline.json'), JSON.stringify(moduleCycles(initial)));
    writeFileSync(join(root, 'deps-baseline.json'), JSON.stringify(dependencyAudit(root, initial)));

    writeFileSync(
      join(root, 'src/ui/new-view.ts'),
      "import { readStore } from '../db/store.js';\nexport function newView(): number { return readStore(); }\n",
    );
    writeFileSync(
      join(root, 'src/c3.ts'),
      "import { c4 } from './c4.js';\nexport function c3(): number { return c4(); }\n",
    );
    writeFileSync(
      join(root, 'src/c4.ts'),
      "import { c3 } from './c3.js';\nexport function c4(): number { return c3(); }\n",
    );
    writeFileSync(join(root, 'src/unlisted.ts'), "import { foo } from 'unlisted-pkg';\nexport const u = foo;\n");

    const server = createMcpServer({ directory: root });
    const callTool = (name: string, args: Record<string, unknown>) => {
      const raw = server.handleMessage(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      );
      const parsed = JSON.parse(raw!) as { result: { content: { text: string }[]; isError?: boolean } };
      expect(parsed.result.isError).toBeUndefined();
      return JSON.parse(parsed.result.content[0]!.text);
    };

    const mcpBoundaries = callTool('check_boundaries', { baselinePath: 'boundaries-baseline.json' });
    expect(mcpBoundaries.violations).toHaveLength(1);
    expect(mcpBoundaries.baseline.suppressed).toBe(1);

    const mcpCycles = callTool('module_cycles', { baselinePath: 'cycles-baseline.json' });
    expect(mcpCycles.cycles).toHaveLength(1);
    expect(mcpCycles.baseline.suppressed).toBe(1);

    const mcpDeps = callTool('dependency_audit', { baselinePath: 'deps-baseline.json' });
    expect(mcpDeps.packages[0].unlisted.map((u: { name: string }) => u.name)).toEqual(['unlisted-pkg']);
    expect(mcpDeps.baseline.suppressed).toBe(1);
  });

  it('catches expanded SCC cycles and suppresses unchanged SCCs across shortest-path changes in filterBoundariesBaseline', () => {
    const root = makeTempProject({
      'a.ts': "import { b } from './b.js';\nexport function a(): number { return b(); }\n",
      'b.ts': "import { a } from './a.js';\nexport function b(): number { return a(); }\n",
    });

    const base = checkBoundaries(scan(root), { noCycles: true });
    expect(base.violations).toHaveLength(1);
    expect(base.violations[0]?.files).toEqual(['a.ts', 'b.ts']);

    // Expand the SCC with c.ts while keeping shortest cycle path a -> b -> a unchanged.
    writeFileSync(
      join(root, 'b.ts'),
      "import { a } from './a.js';\nimport { c } from './c.js';\nexport function b(): number { return a() + c(); }\n",
    );
    writeFileSync(join(root, 'c.ts'), "import { b } from './b.js';\nexport function c(): number { return b(); }\n");

    const expanded = checkBoundaries(scan(root), { noCycles: true });
    const filteredExpanded = filterBoundariesBaseline(expanded, base);
    expect(filteredExpanded.violations).toHaveLength(1);
    expect(filteredExpanded.violations[0]?.files).toEqual(['a.ts', 'b.ts', 'c.ts']);

    // Removing a redundant cyclic edge within the same 3-file SCC keeps the SCC set unchanged -> still suppressed.
    writeFileSync(join(root, 'b.ts'), "import { c } from './c.js';\nexport function b(): number { return c(); }\n");
    writeFileSync(join(root, 'c.ts'), "import { a } from './a.js';\nexport function c(): number { return a(); }\n");
    const reduced = checkBoundaries(scan(root), { noCycles: true });
    const filteredReduced = filterBoundariesBaseline(reduced, expanded);
    expect(filteredReduced.violations).toEqual([]);
    expect(filteredReduced.baseline?.suppressed).toBe(1);
  });

  it('renders type-only cycle edges when passing a type-only cyclesReport to moduleGraphMermaid', () => {
    const root = makeTempProject({
      'a.ts': "import type { B } from './b.js';\nexport interface A { b?: B }\n",
      'b.ts': "import type { A } from './a.js';\nexport interface B { a?: A }\n",
    });
    const inv = scan(root);
    const typeCycles = moduleCycles(inv, { includeTypeOnly: true });
    expect(typeCycles.cycles).toHaveLength(1);
    const mermaid = moduleGraphMermaid(inv, { cyclesOnly: true, cyclesReport: typeCycles });
    expect(mermaid).toContain('-->');
  });
});
