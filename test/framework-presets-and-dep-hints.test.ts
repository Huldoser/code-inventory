import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  createMcpServer,
  dependencyAudit,
  depsMarkdown,
  depsText,
  FRAMEWORK_PRESETS,
  frameworkEntries,
  loadConfig,
  reachability,
  scan,
} from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const reportSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8'));
const configSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/config-schema.json'), 'utf8'));
const validateReport = new Ajv({ strictTypes: false }).compile(reportSchema);
const validateConfig = new Ajv({ strictTypes: false }).compile(configSchema);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'presets-dep-hints-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('framework entry presets (--preset / frameworkEntries)', () => {
  it('resolves Vite entries statically from index.html script tags and vite.config, plus Vitest entries', () => {
    const root = makeTempProject({
      'index.html': [
        '<!doctype html>',
        '<html><body>',
        '<script src="https://cdn.example.com/analytics.js"></script>',
        '<script type="module" src="/src/boot.ts?v=1"></script>',
        '</body></html>',
      ].join('\n'),
      'vite.config.ts': 'export default {};\n',
      'src/helper.ts': 'export function helper() { return 1; }\nexport function unused() { return 2; }\n',
      'src/boot.ts': "import { helper } from './helper.js';\nhelper();\n",
      'src/helper.test.ts': "import { helper } from './helper.js';\nhelper();\n",
    });

    const inventory = scan(root);
    const vite = frameworkEntries(root, inventory, ['vite']);
    expect(vite.files).toEqual(['src/boot.ts', 'vite.config.ts']);
    expect(vite.symbols).toEqual([]);

    const paths = reachability(inventory, vite.files);
    const byName = new Map(paths.declarations.map((d) => [d.name, d.status]));
    expect(byName.get('helper')).toBe('reachable');
    expect(byName.get('unused')).toBe('no-known-path');

    const vitest = frameworkEntries(root, inventory, ['vitest']);
    expect(vitest.files).toEqual(['src/helper.test.ts']);

    const combined = frameworkEntries(root, inventory, ['vite', 'vitest']);
    expect(combined.files).toEqual(['src/boot.ts', 'src/helper.test.ts', 'vite.config.ts']);
  });

  it('supports React Router / Remix, SvelteKit, Astro, and Next.js Pages Router conventions and callable exports', () => {
    const rrRoot = makeTempProject({
      'app/lib.ts': 'export function fetchUser() { return 1; }\nexport function saveUser() { return 2; }\n',
      'app/root.tsx': 'export default function Root() { return null; }\n',
      'app/routes/_index.tsx': [
        "import { fetchUser, saveUser } from '../lib.js';",
        'export function loader() { return fetchUser(); }',
        'export function action() { return saveUser(); }',
        'export default function Home() { return null; }',
      ].join('\n'),
      'app/routes/_index.test.ts': 'export function shouldSkip() { return 0; }\n',
    });
    const rrInv = scan(rrRoot);
    const rr = frameworkEntries(rrRoot, rrInv, ['react-router']);
    expect(rr.files).toEqual(['app/root.tsx', 'app/routes/_index.tsx']);
    const rrReach = reachability(rrInv, rr.files, { entrySymbols: rr.symbols });
    expect(rrReach.declarations.find((d) => d.name === 'fetchUser')?.status).toBe('reachable');
    expect(rrReach.declarations.find((d) => d.name === 'saveUser')?.status).toBe('reachable');

    const skRoot = makeTempProject({
      'src/db.ts': 'export function readRow() { return 1; }\n',
      'src/hooks.server.ts': 'export function handle() { return 1; }\n',
      'src/routes/+page.server.ts':
        "import { readRow } from '../db.js';\nexport function load() { return readRow(); }\n",
      'src/routes/api/+server.ts': 'export function GET() { return 200; }\n',
    });
    const skInv = scan(skRoot);
    const sk = frameworkEntries(skRoot, skInv, ['sveltekit']);
    expect(sk.files).toEqual(['src/hooks.server.ts', 'src/routes/+page.server.ts', 'src/routes/api/+server.ts']);
    const skReach = reachability(skInv, sk.files, { entrySymbols: sk.symbols });
    expect(skReach.declarations.find((d) => d.name === 'readRow')?.status).toBe('reachable');

    const astroRoot = makeTempProject({
      'astro.config.mjs': 'export default {};\n',
      'src/svc.ts': 'export function healthCheck() { return true; }\n',
      'src/middleware.ts': 'export function onRequest() { return null; }\n',
      'src/pages/api/health.ts':
        "import { healthCheck } from '../../svc.js';\nexport function GET() { return healthCheck(); }\n",
    });
    const astroInv = scan(astroRoot);
    const astro = frameworkEntries(astroRoot, astroInv, ['astro']);
    expect(astro.files).toEqual(['astro.config.mjs', 'src/middleware.ts', 'src/pages/api/health.ts']);
    const astroReach = reachability(astroInv, astro.files, { entrySymbols: astro.symbols });
    expect(astroReach.declarations.find((d) => d.name === 'healthCheck')?.status).toBe('reachable');

    const nextPagesRoot = makeTempProject({
      'src/data.ts': 'export function loadProps() { return {}; }\n',
      'pages/index.tsx':
        "import { loadProps } from '../src/data.js';\nexport function getServerSideProps() { return loadProps(); }\nexport default function Home() { return null; }\n",
      'pages/api/ping.ts': 'export default function handler() { return 1; }\n',
    });
    const nextPagesInv = scan(nextPagesRoot);
    const nextPages = frameworkEntries(nextPagesRoot, nextPagesInv, ['next-pages']);
    expect(nextPages.files).toEqual(['pages/api/ping.ts', 'pages/index.tsx']);
    const nextPagesReach = reachability(nextPagesInv, nextPages.files, { entrySymbols: nextPages.symbols });
    expect(nextPagesReach.declarations.find((d) => d.name === 'loadProps')?.status).toBe('reachable');
  });

  it('supports CLI --preset, code-inventory.json presets, MCP presets, and rejects unknown presets', () => {
    const root = makeTempProject({
      'code-inventory.json': JSON.stringify({ presets: ['vite'] }),
      'src/main.ts': "import { run } from './work.js';\nrun();\n",
      'src/work.ts': 'export function run() { return 1; }\nexport function dead() { return 0; }\n',
    });

    const loaded = loadConfig(root);
    expect(loaded?.config.presets).toEqual(['vite']);
    expect(validateConfig(loaded?.config), JSON.stringify(validateConfig.errors)).toBe(true);
    expect(FRAMEWORK_PRESETS).toContain('vite');

    // Config-backed CLI reachability
    const cliConfigRes = spawnSync(process.execPath, [cli, root, '--format', 'json'], { encoding: 'utf8' });
    expect(cliConfigRes.status).toBe(0);
    const parsedConfig = JSON.parse(cliConfigRes.stdout);
    expect(parsedConfig.entries).toEqual(['src/main.ts']);

    // Explicit --preset CLI flag
    const cliFlagRes = spawnSync(process.execPath, [cli, root, '--no-config', '--preset', 'vite', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(cliFlagRes.status).toBe(0);
    expect(JSON.parse(cliFlagRes.stdout).entries).toEqual(['src/main.ts']);

    // Unknown preset fails cleanly
    const badRes = spawnSync(process.execPath, [cli, root, '--no-config', '--preset', 'unknown-fw'], {
      encoding: 'utf8',
    });
    expect(badRes.status).toBe(1);
    expect(badRes.stderr).toContain('Unknown framework preset');

    // MCP reachability tool supports presets
    const server = createMcpServer({ directory: root, noConfig: true });
    const raw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'reachability', arguments: { presets: ['vite'] } },
      }),
    );
    const mcpData = JSON.parse(JSON.parse(raw!).result.content[0].text);
    expect(mcpData.entries).toEqual(['src/main.ts']);
  });
});

describe('script and config-aware --deps hints', () => {
  it('separates packages referenced in package.json scripts, tsconfig, .changeset, and JS/TS configs into referencedOutsideImports', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        extends: '@tsconfig/node22/tsconfig.json',
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          types: ['node', 'custom-env'],
        },
        include: ['src'],
      }),
      'package.json': JSON.stringify({
        name: 'hint-demo',
        scripts: {
          typecheck: 'tsc6 -p tsconfig.json',
          lint: 'NODE_ENV=test eslint src',
          format: 'prettier --check .',
          release: 'npx changeset version',
        },
        prettier: {
          plugins: ['prettier-plugin-sql'],
        },
        dependencies: {
          trulyUnusedDep: '1.0.0',
        },
        devDependencies: {
          typescript: '6.0.2',
          eslint: '10.0.0',
          prettier: '3.10.0',
          'prettier-plugin-sql': '1.0.0',
          '@changesets/cli': '3.1.0',
          '@changesets/changelog-github': '2.0.0',
          'typescript-eslint': '8.0.0',
          '@tsconfig/node22': '22.0.0',
          '@types/custom-env': '1.0.0',
          trulyUnusedDev: '1.0.0',
        },
      }),
      'eslint.config.js': "import tseslint from 'typescript-eslint';\nexport default tseslint.config();\n",
      '.changeset/config.json': JSON.stringify({
        changelog: ['@changesets/changelog-github', { repo: 'example/repo' }],
      }),
      'src/index.ts': 'export function ok(): number { return 1; }\n',
    });

    const inventory = scan(root);
    const report = dependencyAudit(root, inventory);
    expect(validateReport(report), JSON.stringify(validateReport.errors)).toBe(true);

    const pkg = report.packages[0]!;
    expect(pkg.noStaticImports).toEqual([
      { name: 'trulyUnusedDep', section: 'dependencies' },
      { name: 'trulyUnusedDev', section: 'devDependencies' },
    ]);

    const byName = new Map((pkg.referencedOutsideImports ?? []).map((item) => [item.name, item.sources]));
    expect(byName.get('typescript')).toEqual(['script:typecheck']);
    expect(byName.get('eslint')).toEqual(['script:lint']);
    expect(byName.get('prettier')).toEqual(['script:format']);
    expect(byName.get('prettier-plugin-sql')).toEqual(['package.json:prettier']);
    expect(byName.get('@changesets/cli')).toEqual(['script:release']);
    expect(byName.get('@changesets/changelog-github')).toEqual(['.changeset/config.json:changelog']);
    expect(byName.get('typescript-eslint')).toEqual(['eslint.config.js']);
    expect(byName.get('@tsconfig/node22')).toEqual(['tsconfig.json:extends']);
    expect(byName.get('@types/custom-env')).toEqual(['tsconfig.json:types']);

    const text = depsText(report);
    expect(text).toContain('Referenced in scripts or config (no static source imports):');
    expect(text).toContain('typescript-eslint [devDependencies] (eslint.config.js)');
    expect(text).toContain('trulyUnusedDev [devDependencies]');

    const md = depsMarkdown(report);
    expect(md).toContain('### Referenced in scripts or config');
    expect(md).toContain('@changesets/changelog-github');
  });

  it('handles HTML comments, data-src, unquoted src, and __tests__ directories in framework presets', () => {
    const root = makeTempProject({
      'index.html': [
        '<!-- <script type="module" src="/src/commented.ts"></script> -->',
        '<script type="module" src="/src/real.ts" data-src="/src/fake.ts"></script>',
        '<script type=module src=/src/unquoted.ts></script>',
        '<script data-src="/src/only-data.ts"></script>',
      ].join('\n'),
      'src/commented.ts': 'export const c = 1;\n',
      'src/real.ts': 'export const r = 1;\n',
      'src/fake.ts': 'export const f = 1;\n',
      'src/unquoted.ts': 'export const u = 1;\n',
      'src/only-data.ts': 'export const d = 1;\n',
      'pages/index.tsx': 'export default function Home() { return null; }\n',
      'pages/__tests__/index.tsx': 'export default function TestPage() { return null; }\n',
    });

    const inv = scan(root);
    expect(frameworkEntries(root, inv, ['vite']).files).toEqual(['src/real.ts', 'src/unquoted.ts']);
    expect(frameworkEntries(root, inv, ['next-pages']).files).toEqual(['pages/index.tsx']);
  });

  it('avoids false binary/script/eslint matches, resolves subpath tsconfig types, and honors custom scopes in dependencyAudit', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', types: ['vite/client', 'vitest/globals'] },
        include: ['src', 'qa'],
      }),
      'package.json': JSON.stringify({
        name: 'strict-hints-demo',
        scripts: {
          start: 'node dist/index.js',
          lint: '! eslint src',
          test: 'env -u NODE_OPTIONS vitest run -t "foo|prettier"',
          release: 'npx -p @changesets/cli changeset version',
          sub: '(cd sub && tsc)',
        },
        eslintConfig: {
          extends: ['plugin:react/recommended', 'plugin:@typescript-eslint/recommended', '@acme/base'],
        },
        dependencies: {
          react: '19.0.0',
        },
        devDependencies: {
          '@types/node': '22.0.0',
          '@types/eslint': '9.0.0',
          eslint: '9.0.0',
          prettier: '3.0.0',
          vitest: '5.0.0',
          vite: '6.0.0',
          typescript: '6.0.2',
          '@changesets/cli': '3.0.0',
          'eslint-plugin-react': '7.0.0',
          '@typescript-eslint/eslint-plugin': '8.0.0',
          '@acme/eslint-config-base': '1.0.0',
          'dev-setup': '1.0.0',
        },
      }),
      'src/index.ts': 'export const ok = 1;\n',
      'qa/setup.ts': "import 'dev-setup';\n",
    });

    const scopes = { test: ['qa/**'] };
    const inv = scan(root, { scopes });
    const report = dependencyAudit(root, inv, { scopes });
    expect(validateReport(report), JSON.stringify(validateReport.errors)).toBe(true);

    const pkg = report.packages[0]!;
    // Side-effect-only file under custom test scope must not trigger devInProduction.
    expect(pkg.devInProduction).toEqual([]);

    // @types/node, @types/eslint, prettier (inside quotes), and react (not plugin:react) remain in noStaticImports.
    expect(pkg.noStaticImports.map((d) => d.name)).toEqual(['react', '@types/eslint', '@types/node', 'prettier']);

    const byName = new Map((pkg.referencedOutsideImports ?? []).map((item) => [item.name, item.sources]));
    expect(byName.get('eslint')).toEqual(['script:lint']);
    expect(byName.get('vitest')).toEqual(['script:test', 'tsconfig.json:types']);
    expect(byName.get('vite')).toEqual(['tsconfig.json:types']);
    expect(byName.get('typescript')).toEqual(['script:sub']);
    expect(byName.get('@changesets/cli')).toEqual(['script:release']);
    expect(byName.get('eslint-plugin-react')).toEqual(['package.json:eslintConfig']);
    expect(byName.get('@typescript-eslint/eslint-plugin')).toEqual(['package.json:eslintConfig']);
    expect(byName.get('@acme/eslint-config-base')).toEqual(['package.json:eslintConfig']);
  });
});
