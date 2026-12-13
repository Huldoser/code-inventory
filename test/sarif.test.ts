import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  boundariesSarif,
  checkBoundaries,
  cyclesSarif,
  dependencyAudit,
  depsSarif,
  inventorySarif,
  moduleCycles,
  scan,
} from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'sarif-output-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('SARIF 2.1.0 output (--format sarif)', () => {
  it('renders valid SARIF 2.1.0 logs for inventory findings/diagnostics, cycles, boundaries, and dependency audits', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'sarif-demo',
        dependencies: { unuseddep: '1.0.0' },
        devDependencies: { devpkg: '1.0.0' },
      }),
      'code-inventory.json': JSON.stringify({
        boundaries: {
          rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
          noCycles: true,
        },
      }),
      'src/db/a.ts':
        "import { b } from './b.js';\nexport function a() { return b(); }\nfunction deadLocal() { return 0; }\n",
      'src/db/b.ts': "import { a } from './a.js';\nexport function b() { return a(); }\n",
      'src/ui/view.ts': [
        "import { a } from '../db/a.js';",
        "import { dev } from 'devpkg';",
        "import { ghost } from 'unlisted-pkg';",
        'export function view() { return [a(), dev, ghost]; }',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);

    // 1. Inventory SARIF (findings + diagnostics).
    const invLog = inventorySarif(inventory);
    expect(invLog.version).toBe('2.1.0');
    expect(invLog.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(invLog.runs[0].tool.driver.name).toBe('code-inventory');
    expect(invLog.runs[0].results.some((r) => r.ruleId === 'no-references-found')).toBe(true);
    expect(invLog.runs[0].results.some((r) => r.ruleId === 'unresolved-module')).toBe(true);

    // 2. Cycles SARIF.
    const cycLog = cyclesSarif(moduleCycles(inventory));
    expect(cycLog.runs[0].results).toHaveLength(1);
    expect(cycLog.runs[0].results[0]).toMatchObject({
      ruleId: 'module-cycle',
      level: 'warning',
    });

    // 3. Boundaries SARIF.
    const boundLog = boundariesSarif(
      checkBoundaries(inventory, {
        rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
        noCycles: true,
      }),
    );
    expect(boundLog.runs[0].results.map((r) => r.ruleId)).toEqual(['no-cycles', 'ui-no-db']);
    expect(boundLog.runs[0].results.every((r) => r.level === 'error')).toBe(true);

    // 4. Dependency audit SARIF.
    const depLog = depsSarif(dependencyAudit(root, inventory));
    const depRuleIds = depLog.runs[0].results.map((r) => r.ruleId);
    expect(depRuleIds).toContain('unlisted-dependency');
    expect(depRuleIds).toContain('dev-dependency-in-production');
    expect(depRuleIds).toContain('dependency-no-static-imports');

    // CLI end-to-end checks.
    const cliInv = spawnSync(process.execPath, [cli, root, '--format', 'sarif'], { encoding: 'utf8' });
    expect(cliInv.status).toBe(0);
    expect(JSON.parse(cliInv.stdout).version).toBe('2.1.0');

    const cliBound = spawnSync(process.execPath, [cli, root, '--check-boundaries', '--format', 'sarif'], {
      encoding: 'utf8',
    });
    expect(cliBound.status).toBe(0);
    expect(JSON.parse(cliBound.stdout).runs[0].results).toHaveLength(2);

    const cliDeps = spawnSync(process.execPath, [cli, root, '--deps', '--format', 'sarif'], { encoding: 'utf8' });
    expect(cliDeps.status).toBe(0);
    expect(JSON.parse(cliDeps.stdout).runs[0].results.length).toBeGreaterThanOrEqual(3);

    const cliCycles = spawnSync(process.execPath, [cli, root, '--cycles', '--format', 'sarif'], { encoding: 'utf8' });
    expect(cliCycles.status).toBe(0);
    expect(JSON.parse(cliCycles.stdout).runs[0].results).toHaveLength(1);

    // Unsupported query combinations reject cleanly.
    const badSymbol = spawnSync(process.execPath, [cli, root, '--symbol', 'view', '--format', 'sarif'], {
      encoding: 'utf8',
    });
    expect(badSymbol.status).toBe(1);
    const badEntry = spawnSync(process.execPath, [cli, root, '--entry', 'src/ui/view.ts', '--format', 'sarif'], {
      encoding: 'utf8',
    });
    expect(badEntry.status).toBe(1);
  });

  it('percent-encodes special characters in SARIF URIs and aligns cycle SARIF locations with cycle.path', () => {
    const root = makeTempProject({
      'app/users/[id]/page.tsx': 'export function deadRoute() { return 1; }\n',
      'a.ts':
        "import { b } from './b.js';\nimport { c } from './c.js';\nexport function a(): number { return b() + c(); }\n",
      'b.ts': "import { c } from './c.js';\nexport function b(): number { return c(); }\n",
      'c.ts': "import { a } from './a.js';\nexport function c(): number { return a(); }\n",
    });

    const inv = scan(root);
    const invSarif = inventorySarif(inv);
    const uris = invSarif.runs[0].results.flatMap((r) =>
      (r.locations ?? []).map((l) => l.physicalLocation.artifactLocation.uri),
    );
    expect(uris).toContain('app/users/%5Bid%5D/page.tsx');
    expect(uris.every((u) => !u.includes('[') && !u.includes(']'))).toBe(true);

    const cycSarif = cyclesSarif(moduleCycles(inv));
    expect(cycSarif.runs[0].results).toHaveLength(1);
    expect(cycSarif.runs[0].results[0]?.message.text).toContain('a.ts → c.ts → a.ts');
    expect(cycSarif.runs[0].results[0]?.locations?.[0]?.physicalLocation.region?.startLine).toBe(2);
  });
});
