import { Ajv } from 'ajv';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { frameworkEntries, loadConfig, scaffoldConfig, scan, type ProjectConfig } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const repoRoot = resolve(import.meta.dirname, '..');
const EXPECTED_SCHEMA_URL = 'https://huldoser.github.io/code-inventory/config-schema.json';
const validateConfigSchema = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/config-schema.json'), 'utf8')),
);

function run(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ['--max-old-space-size=2048', cli, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    ...(cwd ? { cwd } : {}),
  });
}

function makeTempProject(files: Record<string, string>, dirs: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'init-scaffold-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of dirs) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function assertValidGeneratedConfig(config: ProjectConfig): void {
  expect(config.$schema).toBe(EXPECTED_SCHEMA_URL);
  expect(validateConfigSchema(config), JSON.stringify(validateConfigSchema.errors)).toBe(true);

  const dir = makeTempProject({ 'code-inventory.json': JSON.stringify(config, null, 2) + '\n' });
  const loaded = loadConfig(dir);
  expect(loaded).not.toBeNull();
  const expectedLoaded: ProjectConfig = { ...config };
  delete expectedLoaded.$schema;
  expect(loaded!.config).toEqual(expectedLoaded);
}

describe('scaffoldConfig', () => {
  it('detects library packages with exports, main, module, and bin', () => {
    const exportsLib = makeTempProject({
      'package.json': JSON.stringify({
        name: 'my-lib',
        exports: { '.': './dist/index.js' },
        bin: { 'my-cli': './dist/cli.js' },
        devDependencies: { vitest: '5.1.2' },
      }),
      'vitest.config.ts': 'export default {};\n',
    });
    const exportsResult = scaffoldConfig(exportsLib);
    assertValidGeneratedConfig(exportsResult.config);
    expect(exportsResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      packageEntries: true,
      entryExports: true,
    });
    expect(exportsResult.reasons).toHaveLength(2);
    expect(exportsResult.reasons[0]).toContain('exports, bin');
    expect(exportsResult.reasons[1]).toContain('entryExports');

    const legacyLib = makeTempProject({
      'package.json': JSON.stringify({
        name: 'legacy-lib',
        main: './dist/index.cjs',
        module: './dist/index.mjs',
      }),
    });
    const legacyResult = scaffoldConfig(legacyLib);
    assertValidGeneratedConfig(legacyResult.config);
    expect(legacyResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      packageEntries: true,
      entryExports: true,
    });

    const cliOnly = makeTempProject({
      'package.json': JSON.stringify({
        name: 'cli-only',
        bin: './dist/cli.js',
      }),
    });
    const cliResult = scaffoldConfig(cliOnly);
    assertValidGeneratedConfig(cliResult.config);
    expect(cliResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      packageEntries: true,
    });
    expect(cliResult.config.entryExports).toBeUndefined();
  });

  it('detects npm, yarn, and pnpm workspace monorepos', () => {
    const npmMono = makeTempProject({
      'package.json': JSON.stringify({
        name: 'npm-mono',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/core/package.json': JSON.stringify({ name: '@mono/core', exports: './dist/index.js' }),
    });
    const npmResult = scaffoldConfig(npmMono);
    assertValidGeneratedConfig(npmResult.config);
    expect(npmResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
    });
    expect(npmResult.reasons).toEqual(['Detected workspace packages in package.json; enabled workspaceEntries.']);

    const yarnMono = makeTempProject({
      'package.json': JSON.stringify({
        name: 'yarn-mono',
        private: true,
        workspaces: { packages: ['apps/*', 'packages/*'] },
      }),
    });
    const yarnResult = scaffoldConfig(yarnMono);
    assertValidGeneratedConfig(yarnResult.config);
    expect(yarnResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
    });

    const pnpmMono = makeTempProject({
      'package.json': JSON.stringify({
        name: 'pnpm-mono',
        private: true,
      }),
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'packages/lib/package.json': JSON.stringify({ name: '@mono/lib', main: './dist/index.js' }),
    });
    const pnpmResult = scaffoldConfig(pnpmMono);
    assertValidGeneratedConfig(pnpmResult.config);
    expect(pnpmResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
    });
    expect(pnpmResult.reasons).toEqual([
      'Detected workspace packages in pnpm-workspace.yaml; enabled workspaceEntries.',
    ]);
  });

  it('detects Next.js App Router, Pages Router, and hybrid projects without false positives', () => {
    const nextApp = makeTempProject({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }),
      'app/page.tsx': 'export default function Page() { return null; }\n',
    });
    const appResult = scaffoldConfig(nextApp);
    assertValidGeneratedConfig(appResult.config);
    expect(appResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['next-app'],
    });

    const nextSrcPages = makeTempProject({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'src/pages/index.tsx': 'export default function Home() { return null; }\n',
    });
    const pagesResult = scaffoldConfig(nextSrcPages);
    assertValidGeneratedConfig(pagesResult.config);
    expect(pagesResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['next-pages'],
    });

    const nextHybrid = makeTempProject({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' }, devDependencies: { vite: '6.0.0' } }),
      'src/app/layout.tsx': 'export default function Layout() { return null; }\n',
      'pages/api/health.ts': 'export default function handler() { return 200; }\n',
      'vite.config.ts': 'export default {};\n',
    });
    const hybridResult = scaffoldConfig(nextHybrid);
    assertValidGeneratedConfig(hybridResult.config);
    expect(hybridResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['next-app', 'next-pages'],
    });

    // No false positives when next dependency is absent or router directories are absent
    const appWithoutNext = makeTempProject({
      'package.json': JSON.stringify({ name: 'plain-app' }),
      'app/page.tsx': 'export default function Page() { return null; }\n',
    });
    const noNextResult = scaffoldConfig(appWithoutNext);
    assertValidGeneratedConfig(noNextResult.config);
    expect(noNextResult.config).toEqual({ $schema: EXPECTED_SCHEMA_URL });

    const nextWithoutDirs = makeTempProject({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'src/utils.ts': 'export const x = 1;\n',
    });
    const noDirsResult = scaffoldConfig(nextWithoutDirs);
    assertValidGeneratedConfig(noDirsResult.config);
    expect(noDirsResult.config).toEqual({ $schema: EXPECTED_SCHEMA_URL });
  });

  it('detects Vite, React Router, Astro, SvelteKit, and standalone Vitest without duplicating Vite under meta-frameworks', () => {
    const viteHtml = makeTempProject({
      'package.json': JSON.stringify({
        dependencies: { 'react-router': '7.0.0' },
        devDependencies: { vite: '6.0.0' },
      }),
      'index.html': '<script type="module" src="/src/main.ts"></script>\n',
      'src/main.ts': 'export const ok = true;\n',
    });
    const viteHtmlResult = scaffoldConfig(viteHtml);
    assertValidGeneratedConfig(viteHtmlResult.config);
    expect(viteHtmlResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['vite'],
    });

    const viteConfigOnly = makeTempProject({
      'package.json': JSON.stringify({ devDependencies: { vite: '6.0.0' } }),
      'vite.config.mts': 'export default {};\n',
    });
    const viteConfigResult = scaffoldConfig(viteConfigOnly);
    assertValidGeneratedConfig(viteConfigResult.config);
    expect(viteConfigResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['vite'],
    });

    const reactRouterConfig = makeTempProject({
      'package.json': JSON.stringify({
        dependencies: { '@react-router/node': '7.0.0', 'react-router': '7.0.0' },
        devDependencies: { '@react-router/dev': '7.0.0', vite: '6.0.0' },
      }),
      'react-router.config.ts': 'export default {};\n',
      'vite.config.ts': 'export default {};\n',
      'app/root.tsx': 'export default function Root() { return null; }\n',
    });
    const rrConfigResult = scaffoldConfig(reactRouterConfig);
    assertValidGeneratedConfig(rrConfigResult.config);
    expect(rrConfigResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['react-router'],
    });

    const reactRouterRoot = makeTempProject({
      'package.json': JSON.stringify({ dependencies: { 'react-router': '7.0.0' } }),
      'src/root.tsx': 'export default function Root() { return null; }\n',
    });
    const rrRootResult = scaffoldConfig(reactRouterRoot);
    assertValidGeneratedConfig(rrRootResult.config);
    expect(rrRootResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['react-router'],
    });

    const svelteKitConfig = makeTempProject({
      'package.json': JSON.stringify({
        devDependencies: { '@sveltejs/kit': '2.0.0', vite: '6.0.0' },
      }),
      'svelte.config.js': 'export default {};\n',
      'vite.config.ts': 'export default {};\n',
    });
    const skConfigResult = scaffoldConfig(svelteKitConfig);
    assertValidGeneratedConfig(skConfigResult.config);
    expect(skConfigResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['sveltekit'],
    });

    const svelteKitRoutes = makeTempProject({
      'package.json': JSON.stringify({ peerDependencies: { '@sveltejs/kit': '^2.0.0' } }),
      'src/routes/+page.server.ts': 'export function load() { return {}; }\n',
    });
    const skRoutesResult = scaffoldConfig(svelteKitRoutes);
    assertValidGeneratedConfig(skRoutesResult.config);
    expect(skRoutesResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['sveltekit'],
    });

    const astroProject = makeTempProject({
      'package.json': JSON.stringify({
        dependencies: { astro: '5.0.0' },
        devDependencies: { vite: '6.0.0' },
      }),
      'astro.config.mjs': 'export default {};\n',
      'vite.config.ts': 'export default {};\n',
    });
    const astroResult = scaffoldConfig(astroProject);
    assertValidGeneratedConfig(astroResult.config);
    expect(astroResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['astro'],
    });

    const standaloneVitest = makeTempProject({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.0' } }),
      'vitest.config.ts': 'export default {};\n',
    });
    const vitestResult = scaffoldConfig(standaloneVitest);
    assertValidGeneratedConfig(vitestResult.config);
    expect(vitestResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['vitest'],
    });
  });

  it('produces a valid minimal config for bare projects without package.json and rejects invalid directories', () => {
    const bare = makeTempProject({ 'src/index.ts': 'export const ok = 1;\n' });
    const bareResult = scaffoldConfig(bare);
    assertValidGeneratedConfig(bareResult.config);
    expect(bareResult.config).toEqual({ $schema: EXPECTED_SCHEMA_URL });
    expect(bareResult.reasons).toEqual([]);

    const malformed = makeTempProject({
      'package.json': '{not valid json',
      'pnpm-workspace.yaml': 'packages: [unclosed',
    });
    const malformedResult = scaffoldConfig(malformed);
    assertValidGeneratedConfig(malformedResult.config);
    expect(malformedResult.config).toEqual({ $schema: EXPECTED_SCHEMA_URL });
    expect(malformedResult.reasons).toEqual([]);

    expect(() => scaffoldConfig(join(bare, 'does-not-exist'))).toThrow('Directory does not exist');
    expect(() => scaffoldConfig(join(bare, 'src/index.ts'))).toThrow('Not a directory');
  });

  it('scaffolds a valid library config for this repository itself', () => {
    const selfResult = scaffoldConfig(repoRoot);
    assertValidGeneratedConfig(selfResult.config);
    expect(selfResult.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      packageEntries: true,
      entryExports: true,
    });
  });

  it('validates detected entries when validateEntries is true while preserving working presets', () => {
    const dir = makeTempProject({
      'package.json': JSON.stringify({
        name: 'next-mono',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { next: '15.0.0', react: '19.0.0' },
      }),
      'packages/ui/package.json': JSON.stringify({ name: '@mono/ui', private: true }),
      'app/page.tsx': 'export default function Page() { return null; }\n',
    });

    const unchecked = scaffoldConfig(dir);
    expect(unchecked.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
      presets: ['next-app'],
    });

    const validated = scaffoldConfig(dir, { validateEntries: true });
    assertValidGeneratedConfig(validated.config);
    expect(validated.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['next-app'],
    });
    expect(validated.reasons.some((reason) => reason.includes('Left out workspaceEntries'))).toBe(true);
  });

  it('detects monorepo Astro and Vue workspace presets and resolves their entries', () => {
    const astroMono = makeTempProject({
      'package.json': JSON.stringify({ name: 'astro-mono', private: true }),
      'pnpm-workspace.yaml': 'packages:\n  - "docs"\n  - "packages/*"\n',
      'packages/core/package.json': JSON.stringify({ name: '@mono/core', exports: './src/index.ts' }),
      'packages/core/src/index.ts': 'export function helper() { return 1; }\n',
      'docs/package.json': JSON.stringify({ name: 'docs', dependencies: { astro: '5.0.0' } }),
      'docs/astro.config.mjs': 'export default {};\n',
      'docs/src/pages/index.astro':
        '---\nimport { helper } from "../../../packages/core/src/index.js";\nhelper();\n---\n',
    });
    const astroScaffold = scaffoldConfig(astroMono, { validateEntries: true });
    assertValidGeneratedConfig(astroScaffold.config);
    expect(astroScaffold.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
      presets: ['astro'],
    });
    expect(astroScaffold.reasons.some((r) => r.includes('docs/astro.config.mjs'))).toBe(true);
    const astroInv = scan(astroMono, { skipTypecheck: true });
    expect(frameworkEntries(astroMono, astroInv, ['astro']).files).toEqual([
      'docs/astro.config.mjs',
      'docs/src/pages/index.astro',
    ]);

    const vueMono = makeTempProject({
      'package.json': JSON.stringify({ name: 'vue-mono', private: true, workspaces: ['packages/*'] }),
      'packages/lib/package.json': JSON.stringify({ name: '@mono/lib', exports: './src/index.ts' }),
      'packages/lib/src/index.ts': 'export function greet() { return "hi"; }\n',
      'packages/playground/package.json': JSON.stringify({
        name: 'playground',
        dependencies: { vue: '3.5.0' },
        devDependencies: { vite: '6.0.0' },
      }),
      'packages/playground/vite.config.ts': 'export default {};\n',
      'packages/playground/index.html': '<script type="module" src="/src/main.ts"></script>\n',
      'packages/playground/src/App.vue':
        '<script setup lang="ts">\nimport { greet } from "../../lib/src/index.js";\nexport const msg = greet();\n</script>\n',
      'packages/playground/src/main.ts': "import App from './App.vue';\nexport const root = App;\n",
    });
    const vueScaffold = scaffoldConfig(vueMono, { validateEntries: true });
    assertValidGeneratedConfig(vueScaffold.config);
    expect(vueScaffold.config).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      workspaceEntries: true,
      presets: ['vue'],
    });
    expect(vueScaffold.reasons.some((r) => r.includes('packages/playground/src/App.vue'))).toBe(true);
    const vueInv = scan(vueMono, { skipTypecheck: true });
    expect(frameworkEntries(vueMono, vueInv, ['vue']).files).toEqual([
      'packages/playground/src/App.vue',
      'packages/playground/src/main.ts',
      'packages/playground/vite.config.ts',
    ]);
  });
});

describe('CLI code-inventory init', () => {
  it('documents init in both top-level and subcommand --help output', () => {
    const topHelp = run(['--help']);
    expect(topHelp.status).toBe(0);
    expect(topHelp.stdout).toContain('code-inventory init [directory]');

    const initHelp = run(['init', '--help']);
    expect(initHelp.status).toBe(0);
    expect(initHelp.stdout).toContain('Usage: code-inventory init [directory] [--output new-file] [--stdout]');
  });

  it('writes code-inventory.json to a new path, prints a summary, and works directly for scans', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'vite-demo',
        private: true,
        devDependencies: { vite: '6.0.0' },
      }),
      'index.html': '<script type="module" src="/src/main.ts"></script>\n',
      'src/helper.ts': 'export function helper() { return 1; }\nexport function unused() { return 2; }\n',
      'src/main.ts': "import { helper } from './helper.js';\nhelper();\n",
    });

    const initRes = run(['init', root]);
    expect(initRes.status).toBe(0);
    expect(initRes.stderr).toBe('');
    expect(initRes.stdout).toContain(`Wrote ${join(root, 'code-inventory.json')}`);
    expect(initRes.stdout).toContain('preset "vite"');

    const configPath = join(root, 'code-inventory.json');
    const raw = readFileSync(configPath, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(raw) as ProjectConfig;
    assertValidGeneratedConfig(parsed);
    expect(parsed).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['vite'],
    });

    // Running a scan immediately picks up the scaffolded code-inventory.json
    const scanRes = run([root, '--format', 'json']);
    expect(scanRes.status).toBe(0);
    expect(scanRes.stderr).toBe('');
    const reachReport = JSON.parse(scanRes.stdout);
    expect(reachReport.entries).toEqual(['src/main.ts']);
  });

  it('defaults directory to current working directory and refuses to overwrite an existing code-inventory.json', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({ name: 'cwd-lib', exports: './dist/index.js' }),
    });

    const first = run(['init'], root);
    expect(first.status).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toContain('Wrote code-inventory.json');

    const originalContent = readFileSync(join(root, 'code-inventory.json'), 'utf8');
    const second = run(['init'], root);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already exists');
    expect(readFileSync(join(root, 'code-inventory.json'), 'utf8')).toBe(originalContent);

    // --stdout still works even when code-inventory.json already exists
    const preview = run(['init', '--stdout'], root);
    expect(preview.status).toBe(0);
    expect(preview.stderr).toBe('');
    expect(JSON.parse(preview.stdout)).toEqual(JSON.parse(originalContent));

    // Bare project writes minimal config with clear summary line
    const bare = makeTempProject({ 'index.ts': 'export const a = 1;\n' });
    const bareInit = run(['init', bare]);
    expect(bareInit.status).toBe(0);
    expect(bareInit.stdout).toContain('wrote minimal configuration');
    assertValidGeneratedConfig(JSON.parse(readFileSync(join(bare, 'code-inventory.json'), 'utf8')) as ProjectConfig);
  });

  it('supports --output <custom-file> and --stdout without writing files', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'custom-out-app',
        dependencies: { next: '15.0.0' },
      }),
      'app/page.tsx': 'export default function Page() { return null; }\n',
    });

    const stdoutRes = run(['init', root, '--stdout']);
    expect(stdoutRes.status).toBe(0);
    expect(stdoutRes.stderr).toBe('');
    expect(existsSync(join(root, 'code-inventory.json'))).toBe(false);
    const parsedStdout = JSON.parse(stdoutRes.stdout) as ProjectConfig;
    assertValidGeneratedConfig(parsedStdout);
    expect(parsedStdout).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
      presets: ['next-app'],
    });

    const customOut = join(root, 'config', 'inventory.json');
    mkdirSync(dirname(customOut), { recursive: true });
    const outRes = run(['init', root, '--output', customOut]);
    expect(outRes.status).toBe(0);
    expect(outRes.stderr).toBe('');
    expect(outRes.stdout).toContain(`Wrote ${customOut}`);
    expect(JSON.parse(readFileSync(customOut, 'utf8'))).toEqual(parsedStdout);

    // Refuses to overwrite the custom --output path too
    const overwriteRes = run(['init', root, '--output', customOut]);
    expect(overwriteRes.status).toBe(1);
    expect(overwriteRes.stderr).toContain('already exists');
  });

  it('rejects --stdout combined with --output, unknown flags, empty --output, and extra positionals', () => {
    const root = makeTempProject({});

    const both = run(['init', root, '--stdout', '--output', join(root, 'out.json')]);
    expect(both.status).toBe(1);
    expect(both.stderr).toContain('--stdout cannot be combined with --output.');

    const unknown = run(['init', root, '--unknown-flag']);
    expect(unknown.status).toBe(1);

    const emptyOut = run(['init', root, '--output', '   ']);
    expect(emptyOut.status).toBe(1);
    expect(emptyOut.stderr).toContain('Output path must not be empty.');

    const twoDirs = run(['init', root, root]);
    expect(twoDirs.status).toBe(1);
    expect(twoDirs.stderr).toContain('Provide at most one directory.');
  });

  it('leaves out package entries that no analyzed source matches', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({ name: 'lib', exports: { './styles/*': './generated/*.js' } }),
      'src/index.ts': 'export const go = () => 1;\n',
    });
    const result = run(['init', root]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Left out packageEntries, which would stop every scan');
    expect(JSON.parse(readFileSync(join(root, 'code-inventory.json'), 'utf8'))).toEqual({
      $schema: EXPECTED_SCHEMA_URL,
    });
    expect(run([root]).status).toBe(0);
  });
});
