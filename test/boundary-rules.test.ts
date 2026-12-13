import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  boundariesMarkdown,
  boundariesText,
  checkBoundaries,
  createMcpServer,
  loadConfig,
  scan,
} from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const reportSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8'));
const configSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/config-schema.json'), 'utf8'));
const validateReport = new Ajv({ strictTypes: false }).compile(reportSchema);
const validateConfig = new Ajv({ strictTypes: false }).compile(configSchema);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundary-rules-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('architecture boundary rules (--check-boundaries)', () => {
  it('detects forbidden imports, respects allowTypeOnly, enforces noCycles, and validates schemas', () => {
    const root = makeTempProject({
      'src/db/client.ts': 'export interface User { id: string }\nexport function queryUsers(): User[] { return []; }\n',
      'src/ui/bad.ts':
        "import { queryUsers } from '../db/client.js';\nexport function render() { return queryUsers(); }\n",
      'src/ui/good.ts':
        "import type { User } from '../db/client.js';\nexport function show(u: User) { return u.id; }\n",
      'src/cycle/a.ts': "import { b } from './b.js';\nexport function a() { return b(); }\n",
      'src/cycle/b.ts': "import { a } from './a.js';\nexport function b() { return a(); }\n",
    });

    const config = {
      rules: [
        {
          name: 'ui-no-db',
          from: ['src/ui/**'],
          disallow: ['src/db/**'],
          allowTypeOnly: true,
          message: 'UI components must not import database modules at runtime.',
        },
      ],
      noCycles: true,
    };
    expect(validateConfig({ boundaries: config }), JSON.stringify(validateConfig.errors)).toBe(true);

    const inventory = scan(root);
    const report = checkBoundaries(inventory, config);
    expect(validateReport(report), JSON.stringify(validateReport.errors)).toBe(true);
    expect(report.kind).toBe('boundary-report');
    expect(report.rulesChecked).toBe(2);
    expect(report.violations).toHaveLength(2);
    expect(report.violations[0]).toMatchObject({
      rule: 'no-cycles',
      kind: 'cycle',
      path: ['src/cycle/a.ts', 'src/cycle/b.ts', 'src/cycle/a.ts'],
    });
    expect(report.violations[1]).toMatchObject({
      rule: 'ui-no-db',
      kind: 'forbidden-import',
      from: 'src/ui/bad.ts',
      to: 'src/db/client.ts',
      message: 'UI components must not import database modules at runtime.',
    });

    // Without allowTypeOnly, src/ui/good.ts is also flagged.
    const strictTypesReport = checkBoundaries(inventory, {
      rules: [{ name: 'ui-no-db-any', from: ['src/ui/**'], disallow: ['src/db/**'] }],
    });
    expect(strictTypesReport.violations.map((v) => v.from)).toEqual(['src/ui/bad.ts', 'src/ui/good.ts']);

    expect(boundariesText(report)).toContain('2 boundary violations found (2 rules checked)');
    expect(boundariesMarkdown(report)).toContain('# Boundary check');
    expect(boundariesMarkdown(report)).toContain('**ui-no-db**');
  });

  it('supports CLI --check-boundaries with code-inventory.json, --from, --strict exit code 2, and MCP check_boundaries', () => {
    const root = makeTempProject({
      'code-inventory.json': JSON.stringify({
        boundaries: {
          rules: [{ name: 'ui-no-db', from: ['src/ui/**'], disallow: ['src/db/**'] }],
        },
      }),
      'src/db/repo.ts': 'export function load() { return 1; }\n',
      'src/ui/view.ts': "import { load } from '../db/repo.js';\nexport function view() { return load(); }\n",
    });

    const loaded = loadConfig(root);
    expect(loaded?.config.boundaries?.rules).toHaveLength(1);

    // Without --strict, exit code is 0 even when violations exist.
    const normalRes = spawnSync(process.execPath, [cli, root, '--check-boundaries', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(normalRes.status).toBe(0);
    const parsed = JSON.parse(normalRes.stdout);
    expect(validateReport(parsed), JSON.stringify(validateReport.errors)).toBe(true);
    expect(parsed.violations).toHaveLength(1);

    // With --strict, violations trigger exit code 2.
    const strictRes = spawnSync(process.execPath, [cli, root, '--check-boundaries', '--strict'], {
      encoding: 'utf8',
    });
    expect(strictRes.status).toBe(2);
    expect(strictRes.stdout).toContain('1 boundary violation found');

    // Works with --from + --config without rescanning.
    const snapRes = spawnSync(process.execPath, [cli, root, '--no-config', '--format', 'json'], { encoding: 'utf8' });
    const snapPath = join(root, 'snap.json');
    writeFileSync(snapPath, snapRes.stdout);
    const fromRes = spawnSync(
      process.execPath,
      [
        cli,
        '--from',
        snapPath,
        '--config',
        join(root, 'code-inventory.json'),
        '--check-boundaries',
        '--format',
        'markdown',
      ],
      { encoding: 'utf8' },
    );
    expect(fromRes.status).toBe(0);
    expect(fromRes.stdout).toContain('# Boundary check');

    // Missing boundaries config errors cleanly.
    const noCfgRes = spawnSync(process.execPath, [cli, root, '--no-config', '--check-boundaries'], {
      encoding: 'utf8',
    });
    expect(noCfgRes.status).toBe(1);
    expect(noCfgRes.stderr).toContain('No boundary rules configured');

    // MCP check_boundaries tool (using config fallback and inline override).
    const server = createMcpServer({ directory: root });
    const cfgRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'check_boundaries', arguments: {} },
      }),
    );
    const cfgPayload = JSON.parse(JSON.parse(cfgRaw!).result.content[0].text);
    expect(cfgPayload.kind).toBe('boundary-report');
    expect(cfgPayload.violations).toHaveLength(1);

    const cleanRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'check_boundaries',
          arguments: { rules: [{ name: 'db-no-ui', from: ['src/db/**'], disallow: ['src/ui/**'] }] },
        },
      }),
    );
    const cleanPayload = JSON.parse(JSON.parse(cleanRaw!).result.content[0].text);
    expect(cleanPayload.violations).toEqual([]);
  });

  it('rejects malformed, duplicate, or reserved boundaries config keys in loadConfig and checkBoundaries', () => {
    const root = makeTempProject({
      'bad1.json': JSON.stringify({ boundaries: { unknownKey: true } }),
      'bad2.json': JSON.stringify({ boundaries: { rules: [{ name: 'r', from: [], disallow: ['a'] }] } }),
      'bad3.json': JSON.stringify({ boundaries: { rules: [{ name: 'r', from: ['a'], disallow: ['b'], extra: 1 }] } }),
      'bad4.json': JSON.stringify({
        boundaries: {
          rules: [
            { name: 'dup', from: ['a'], disallow: ['b'] },
            { name: 'dup', from: ['c'], disallow: ['d'] },
          ],
        },
      }),
      'bad5.json': JSON.stringify({
        boundaries: { noCycles: true, rules: [{ name: 'no-cycles', from: ['a'], disallow: ['b'] }] },
      }),
      'bad6.json': JSON.stringify({ boundaries: { rules: [{ name: 'r', from: [''], disallow: ['b'] }] } }),
      'src/a.ts': 'export const a = 1;\n',
    });
    expect(() => loadConfig(root, join(root, 'bad1.json'))).toThrow(/Unknown boundaries option/);
    expect(() => loadConfig(root, join(root, 'bad2.json'))).toThrow(/non-empty array of non-empty strings/);
    expect(() => loadConfig(root, join(root, 'bad3.json'))).toThrow(/Unknown boundaries rule option/);
    expect(() => loadConfig(root, join(root, 'bad4.json'))).toThrow(/Duplicate boundary rule name "dup"/);
    expect(() => loadConfig(root, join(root, 'bad5.json'))).toThrow(/reserved when "noCycles" is enabled/);
    expect(() => loadConfig(root, join(root, 'bad6.json'))).toThrow(/non-empty array of non-empty strings/);

    const inv = scan(root);
    expect(() =>
      checkBoundaries(inv, {
        rules: [
          { name: 'dup', from: ['a'], disallow: ['b'] },
          { name: 'dup', from: ['c'], disallow: ['d'] },
        ],
      }),
    ).toThrow(/Duplicate boundary rule name/);
    expect(() =>
      checkBoundaries(inv, { noCycles: true, rules: [{ name: 'no-cycles', from: ['a'], disallow: ['b'] }] }),
    ).toThrow(/reserved when "noCycles" is enabled/);
  });

  it('aligns noCycles violation edge/location with cycle.path and includes full SCC files', () => {
    const root = makeTempProject({
      'a.ts':
        "import { b } from './b.js';\nimport { c } from './c.js';\nexport function a(): number { return b() + c(); }\n",
      'b.ts': "import { c } from './c.js';\nexport function b(): number { return c(); }\n",
      'c.ts': "import { a } from './a.js';\nexport function c(): number { return a(); }\n",
    });

    const report = checkBoundaries(scan(root), { noCycles: true });
    expect(validateReport(report), JSON.stringify(validateReport.errors)).toBe(true);
    expect(report.violations).toHaveLength(1);
    const violation = report.violations[0]!;
    expect(violation.path).toEqual(['a.ts', 'c.ts', 'a.ts']);
    expect(violation.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(violation.from).toBe('a.ts');
    expect(violation.to).toBe('c.ts');
    expect(violation.location.line).toBe(2);
  });
});
