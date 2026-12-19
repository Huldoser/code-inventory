import { Ajv } from 'ajv';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  callees,
  callers,
  changeImpact,
  createScanner,
  dependencyAudit,
  FRAMEWORK_PRESETS,
  frameworkEntries,
  loadConfig,
  packageEntries,
  reachability,
  scaffoldConfig,
  scan,
  workspaceEntries,
} from '../src/index.ts';
import { extractSfc, SFC_VIRTUAL_TOKEN } from '../src/sfc.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const reportSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8'));
const configSchema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/config-schema.json'), 'utf8'));
const validateReport = new Ajv({ strictTypes: false }).compile(reportSchema);
const validateConfig = new Ajv({ strictTypes: false }).compile(configSchema);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'sfc-test-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('extractSfc zero-execution static extractor', () => {
  it('preserves exact UTF-16 length and newline layout for Vue, Svelte, Astro, and template-only SFCs', () => {
    const vueSource = [
      '<template>',
      '  <!-- <script>const commented = 1;</script> -->',
      '  <template v-if="ok"><script>const insideTemplate = 2;</script>🚀</template>',
      '</template>',
      '',
      '<script lang="ts">',
      'export interface Props { label: string }',
      '</script>',
      '<script setup generic="T extends Record<string, unknown>" lang="ts">',
      'export function greet(name: string): string { return name; }',
      '</script>',
      '<script type="application/ld+json">{"@type": "WebPage"}</script>',
      '<script src="./external.ts"></script>',
      '<style>.x::after { content: "<script>bad</script>"; }</style>',
      '',
    ].join('\r\n');

    const vue = extractSfc('/app/Comp.vue', vueSource);
    expect(vue.extension).toBe('ts');
    expect(vue.blockCount).toBe(2);
    expect(vue.virtualText.length).toBe(vueSource.length);
    expect(vue.virtualText).toContain('export interface Props');
    expect(vue.virtualText).toContain('export function greet');
    expect(vue.virtualText).not.toContain('commented');
    expect(vue.virtualText).not.toContain('insideTemplate');
    expect(vue.virtualText).not.toContain('@type');
    expect(vue.virtualText).not.toContain('bad');
    const greetOffset = vueSource.indexOf('export function greet');
    expect(vue.virtualText.slice(greetOffset, greetOffset + 'export function greet'.length)).toBe(
      'export function greet',
    );

    const svelteSource = [
      '<svelte:head>',
      '  <script type="application/ld+json">{"@context":"https://schema.org"}</script>',
      '  <script>const headOnly = 1;</script>',
      '</svelte:head>',
      '<script module lang="ts">',
      'export function shared(): number { return 1; }',
      '</script>',
      '<script lang="ts">',
      'export function local(): number { return shared(); }',
      '</script>',
      '<p>Hello</p>',
      '',
    ].join('\n');

    const svelte = extractSfc('/app/Page.svelte', svelteSource);
    expect(svelte.extension).toBe('ts');
    expect(svelte.blockCount).toBe(2);
    expect(svelte.virtualText.length).toBe(svelteSource.length);
    expect(svelte.virtualText).toContain('export function shared');
    expect(svelte.virtualText).toContain('export function local');
    expect(svelte.virtualText).not.toContain('headOnly');
    expect(svelte.virtualText).not.toContain('schema.org');

    const astroSource = [
      '---',
      '/* block comment with',
      '---',
      'inside it */',
      'const fence = `',
      '---',
      '`;',
      'export function loadTitle(): string { return fence; }',
      '---',
      '<html>',
      '  <body>',
      '    <script type="application/ld+json">{"name":"demo"}</script>',
      '    <script type="text/plain">plain text</script>',
      '    <script define:vars={{ ok: 2 > 1 }}>',
      '      function bootClient() { return loadTitle(); }',
      '      bootClient();',
      '    </script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n');

    const astro = extractSfc('/app/index.astro', astroSource);
    expect(astro.extension).toBe('ts');
    expect(astro.blockCount).toBe(2);
    expect(astro.virtualText.length).toBe(astroSource.length);
    expect(astro.virtualText).toContain('export function loadTitle');
    expect(astro.virtualText).toContain('function bootClient');
    expect(astro.virtualText).not.toContain('"name":"demo"');
    expect(astro.virtualText).not.toContain('plain text');

    const templateOnlySource = '<template>\n  <svg><path d="M0 0" /></svg>\n</template>\n';
    const templateOnly = extractSfc('/app/Icon.vue', templateOnlySource);
    expect(templateOnly.extension).toBe('js');
    expect(templateOnly.blockCount).toBe(0);
    expect(templateOnly.virtualText.length).toBe(templateOnlySource.length);
    expect(templateOnly.virtualText.replaceAll(' ', '')).toBe('\n\n\n');

    const tsxVue = extractSfc('/app/Render.vue', '<script lang="tsx">export const el = <div />;</script>');
    expect(tsxVue.extension).toBe('tsx');
    const jsxVue = extractSfc('/app/Jsx.vue', '<script lang="jsx">export const el = <div />;</script>');
    expect(jsxVue.extension).toBe('jsx');
    const sameLine = extractSfc('/app/SameLine.vue', '<script>const a = 1</script><script>const b = 2</script>');
    expect(sameLine.virtualText.length).toBe('<script>const a = 1</script><script>const b = 2</script>'.length);
    expect(sameLine.virtualText).toContain('const a = 1;');
  });
});

describe('SFC scanning, coordinates, cross-file analysis, and diagnostics', () => {
  it('analyzes Vue, Svelte, Astro, and template-only SFCs with exact coordinates, paths aliases, reachability, call graph, and --deps without leaking virtual paths', () => {
    const appVueSource = [
      '<template>',
      '  <div>{{ title }}</div>',
      '</template>',
      '',
      '<script lang="ts">',
      'export interface AppProps {',
      '  name: string;',
      '}',
      '</script>',
      '',
      '<script setup lang="ts">',
      "import { formatGreeting } from './helpers.js';",
      "import Icon from '@/Icon.vue';",
      "import { ref } from 'vue';",
      "import { extra } from 'unlisted-sfc-pkg';",
      'export function renderApp(name: string): string {',
      '  void Icon;',
      '  void ref;',
      '  void extra;',
      '  return formatGreeting(name);',
      '}',
      'const title = renderApp("world");',
      'void title;',
      '</script>',
      '',
    ].join('\n');

    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'sfc-app',
        dependencies: { vue: '3.5.0', unusedPkg: '1.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          paths: { '@/*': ['./src/*'] },
        },
        include: ['src/**/*'],
      }),
      'src/helpers.ts': [
        'export function formatGreeting(name: string): string { return `Hello ${name}`; }',
        'export function deadHelper(): number { return 0; }',
        '',
      ].join('\n'),
      'src/Icon.vue': '<template><svg /></template>\n',
      'src/App.vue': appVueSource,
      'src/main.ts': [
        "import App, { renderApp } from './App.vue';",
        'void App;',
        'export function boot(): string { return renderApp("boot"); }',
        'boot();',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);
    expect(validateReport(inventory), JSON.stringify(validateReport.errors)).toBe(true);
    expect(JSON.stringify(inventory)).not.toContain(SFC_VIRTUAL_TOKEN);

    const filesByPath = new Map(inventory.files.map((f) => [f.path, f]));
    expect(filesByPath.get('src/App.vue')?.status).toBe('analyzed');
    expect(filesByPath.get('src/Icon.vue')?.status).toBe('analyzed');
    expect(filesByPath.get('src/main.ts')?.status).toBe('analyzed');

    // Exact line, column, start, end match the original .vue file!
    const renderAppSym = inventory.symbols.find((s) => s.name === 'renderApp');
    expect(renderAppSym).toBeDefined();
    expect(renderAppSym!.location.file).toBe('src/App.vue');
    expect(renderAppSym!.location.line).toBe(16);
    expect(renderAppSym!.location.column).toBe(1);
    expect(appVueSource.slice(renderAppSym!.location.start, renderAppSym!.location.end)).toBe(
      [
        'export function renderApp(name: string): string {',
        '  void Icon;',
        '  void ref;',
        '  void extra;',
        '  return formatGreeting(name);',
        '}',
      ].join('\n'),
    );

    const propsSym = inventory.symbols.find((s) => s.name === 'AppProps');
    expect(propsSym?.location.file).toBe('src/App.vue');
    expect(propsSym?.location.line).toBe(6);

    // Module edges resolve to real SFC paths (including tsconfig paths alias and template-only Icon.vue).
    const iconImport = inventory.modules.find((m) => m.specifier === '@/Icon.vue');
    expect(iconImport?.location.file).toBe('src/App.vue');
    expect(iconImport?.resolvedFile).toBe('src/Icon.vue');

    const appImport = inventory.modules.find((m) => m.specifier === './App.vue');
    expect(appImport?.location.file).toBe('src/main.ts');
    expect(appImport?.resolvedFile).toBe('src/App.vue');

    // Reachability traces src/main.ts -> src/App.vue -> src/helpers.ts!
    const reach = reachability(inventory, ['src/main.ts']);
    expect(validateReport(reach), JSON.stringify(validateReport.errors)).toBe(true);
    expect(JSON.stringify(reach)).not.toContain(SFC_VIRTUAL_TOKEN);
    const reachMap = new Map(reach.declarations.map((d) => [d.name, d.status]));
    expect(reachMap.get('renderApp')).toBe('reachable');
    expect(reachMap.get('formatGreeting')).toBe('reachable');
    expect(reachMap.get('deadHelper')).toBe('no-known-path');

    // Call graph (callers / callees) works across .ts <-> .vue!
    const formatCallers = callers(inventory, 'formatGreeting');
    expect(formatCallers.nodes.map((n) => n.symbol?.name)).toContain('renderApp');
    const renderCallees = callees(inventory, 'renderApp');
    expect(renderCallees.nodes.map((n) => n.symbol?.name)).toContain('formatGreeting');

    // Dependency audit picks up `vue` (declared) and `unlisted-sfc-pkg` (unlisted) imported inside src/App.vue!
    const deps = dependencyAudit(root, inventory);
    expect(validateReport(deps), JSON.stringify(validateReport.errors)).toBe(true);
    expect(JSON.stringify(deps)).not.toContain(SFC_VIRTUAL_TOKEN);
    const pkg = deps.packages[0]!;
    expect(pkg.noStaticImports.map((d) => d.name)).toEqual(['unusedPkg']);
    expect(pkg.unlisted.map((u) => u.name)).toEqual(['unlisted-sfc-pkg']);
    expect(pkg.unlisted[0]!.sites[0]!.location.file).toBe('src/App.vue');
  });

  it('analyzes Svelte (<script module> + <script lang="ts">) and Astro (--- frontmatter + <script> ignoring ld+json) with exact coordinates and cross-file resolution', () => {
    const svelteSource = [
      '<script module lang="ts">',
      'export function preload(id: string): string {',
      '  return id.trim();',
      '}',
      '</script>',
      '<script lang="ts">',
      "import { formatTag } from './tag.js';",
      'export function buildLabel(id: string): string {',
      '  return formatTag(preload(id));',
      '}',
      '</script>',
      '<span>label</span>',
      '',
    ].join('\n');

    const astroSource = [
      '---',
      "import { formatTag } from './tag.js';",
      'export function pageHeading(): string {',
      '  return formatTag("home");',
      '}',
      'const heading = pageHeading();',
      'void heading;',
      '---',
      '<html>',
      '  <head>',
      '    <script type="application/ld+json">{ "@context": "https://schema.org" }</script>',
      '  </head>',
      '  <body>',
      '    <script>',
      '      function initInteractive() { return pageHeading(); }',
      '      initInteractive();',
      '    </script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n');

    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
      }),
      'src/tag.ts': 'export function formatTag(v: string): string { return `[${v}]`; }\n',
      'src/Panel.svelte': svelteSource,
      'src/Home.astro': astroSource,
      'src/index.ts': [
        "import Panel, { preload, buildLabel } from './Panel.svelte';",
        "import Home, { pageHeading } from './Home.astro';",
        'void Panel;',
        'void Home;',
        'export function runAll(): string { return preload("a") + buildLabel("b") + pageHeading(); }',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);
    expect(validateReport(inventory), JSON.stringify(validateReport.errors)).toBe(true);
    expect(JSON.stringify(inventory)).not.toContain(SFC_VIRTUAL_TOKEN);
    expect(inventory.completeness).toBe('complete');

    const buildLabel = inventory.symbols.find((s) => s.name === 'buildLabel');
    expect(buildLabel?.location.file).toBe('src/Panel.svelte');
    expect(buildLabel?.location.line).toBe(8);
    expect(buildLabel?.location.column).toBe(1);
    expect(svelteSource.slice(buildLabel!.location.start, buildLabel!.location.end)).toBe(
      ['export function buildLabel(id: string): string {', '  return formatTag(preload(id));', '}'].join('\n'),
    );

    const initInteractive = inventory.symbols.find((s) => s.name === 'initInteractive');
    expect(initInteractive?.location.file).toBe('src/Home.astro');
    expect(initInteractive?.location.line).toBe(15);
    expect(initInteractive?.location.column).toBe(7);
    expect(astroSource.slice(initInteractive!.location.start, initInteractive!.location.end)).toBe(
      'function initInteractive() { return pageHeading(); }',
    );

    expect(inventory.modules.find((m) => m.specifier === './Panel.svelte')?.resolvedFile).toBe('src/Panel.svelte');
    expect(inventory.modules.find((m) => m.specifier === './Home.astro')?.resolvedFile).toBe('src/Home.astro');
    expect(callers(inventory, 'formatTag').nodes.map((n) => n.symbol?.name)).toEqual(
      expect.arrayContaining(['buildLabel', 'pageHeading']),
    );
  });

  it('reports real TypeScript semantic errors inside SFC script blocks at exact real SFC coordinates without leaking virtual suffixes', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true },
      }),
      'src/Broken.vue': [
        '<template><div /></template>',
        '<script setup lang="ts">',
        'export const badCount: number = "not-a-number";',
        '</script>',
        '',
      ].join('\n'),
    });

    const inventory = scan(root);
    expect(inventory.completeness).toBe('partial');
    expect(JSON.stringify(inventory)).not.toContain(SFC_VIRTUAL_TOKEN);

    const ts2322 = inventory.diagnostics.find((d) => d.code === 'TS2322');
    expect(ts2322).toBeDefined();
    expect(ts2322!.location?.file).toBe('src/Broken.vue');
    expect(ts2322!.location?.line).toBe(3);
  });

  it('respects solution-style tsconfig references, tsconfig exclude, and scan --exclude globs for SFCs', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
      }),
      'tsconfig.app.json': JSON.stringify({
        compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', strict: true },
        include: ['src/**/*.ts', 'src/**/*.vue'],
        exclude: ['src/legacy/**'],
      }),
      'tsconfig.node.json': JSON.stringify({
        compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext' },
        include: ['vite.config.ts'],
      }),
      'vite.config.ts': 'export default {};\n',
      'src/App.vue': '<script setup lang="ts">\nexport function appFn() { return 1; }\n</script>\n',
      'src/legacy/Old.vue': '<script setup lang="ts">\nexport function oldFn() { return 0; }\n</script>\n',
      'src/ignored/Skip.vue': '<script setup lang="ts">\nexport function skipFn() { return 0; }\n</script>\n',
    });

    const inventory = scan(root, { exclude: ['src/ignored/**'] });
    expect(JSON.stringify(inventory)).not.toContain(SFC_VIRTUAL_TOKEN);
    const byPath = new Map(inventory.files.map((f) => [f.path, f]));
    expect(byPath.get('src/App.vue')).toMatchObject({ status: 'analyzed', project: 'tsconfig.app.json' });
    expect(byPath.get('src/legacy/Old.vue')).toMatchObject({ status: 'excluded', reason: 'project-config' });
    expect(byPath.get('src/ignored/Skip.vue')).toMatchObject({ status: 'excluded', reason: 'scan-exclude' });
    expect(inventory.symbols.map((s) => s.name)).toEqual(['appFn']);
  });
});

describe('incremental createScanner() with SFC edits, language switches, and deletes', () => {
  it('matches cold scan() byte-for-byte across SFC edits, virtual extension changes, and deletions', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true },
      }),
      'src/util.ts': 'export function helper(): number { return 1; }\n',
      'src/Widget.vue': [
        '<template><div /></template>',
        '<script setup lang="ts">',
        "import { helper } from './util.js';",
        'export function initial(): number { return helper(); }',
        '</script>',
        '',
      ].join('\n'),
      'src/entry.ts': "import Widget from './Widget.vue';\nvoid Widget;\n",
    });

    using scanner = createScanner(root);
    const first = scanner.scan();
    expect(first).toEqual(scan(root));
    expect(scanner.scan()).toBe(first);

    // Edit SFC body (same virtual extension .ts).
    writeFileSync(
      join(root, 'src/Widget.vue'),
      [
        '<template><div /></template>',
        '<script setup lang="ts">',
        "import { helper } from './util.js';",
        'export function initial(): number { return helper(); }',
        'export function addedInEdit(): number { return 2; }',
        '</script>',
        '',
      ].join('\n'),
    );
    const second = scanner.scan();
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(second.symbols.map((s) => s.name)).toContain('addedInEdit');
    expect(second).toEqual(scan(root));

    // Switch SFC from <script setup lang="ts"> to template-only (.js virtual extension).
    writeFileSync(join(root, 'src/Widget.vue'), '<template><span>plain</span></template>\n');
    const third = scanner.scan();
    expect(third.symbols.map((s) => s.name)).toEqual(['helper']);
    expect(third).toEqual(scan(root));

    // Delete the SFC file completely.
    unlinkSync(join(root, 'src/Widget.vue'));
    writeFileSync(join(root, 'src/entry.ts'), 'export const done = true;\n');
    const fourth = scanner.scan();
    expect(fourth).toEqual(scan(root));
    expect(JSON.stringify(fourth)).not.toContain(SFC_VIRTUAL_TOKEN);
  });
});

describe('SFC package entries, framework presets, and scaffoldConfig', () => {
  it('resolves analyzed .vue, .svelte, and .astro entries in packageEntries and workspaceEntries', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'ui-kit',
        exports: {
          './Button.vue': './src/Button.vue',
          './Badge.svelte': './src/Badge.svelte',
          './Card.astro': './src/Card.astro',
          './components/*.vue': './src/components/*.vue',
          './styles.css': './src/styles.css',
        },
      }),
      'src/Button.vue': '<script setup lang="ts">\nexport function clickBtn() { return 1; }\n</script>\n',
      'src/Badge.svelte': '<script lang="ts">\nexport function badgeText() { return "ok"; }\n</script>\n',
      'src/Card.astro': '---\nexport function cardTitle() { return "hi"; }\n---\n<div>Card</div>\n',
      'src/components/Modal.vue': '<template><div /></template>\n',
      'src/styles.css': '.btn {}',
    });

    const inventory = scan(root);
    expect(packageEntries(root, inventory)).toEqual([
      'src/Badge.svelte',
      'src/Button.vue',
      'src/Card.astro',
      'src/components/Modal.vue',
    ]);

    const monoRoot = makeTempProject({
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
      'packages/ui/package.json': JSON.stringify({
        name: '@mono/ui',
        exports: { './Chip.vue': './src/Chip.vue' },
      }),
      'packages/ui/src/Chip.vue': '<script setup lang="ts">\nexport const chip = 1;\n</script>\n',
    });
    const monoInv = scan(monoRoot);
    expect(workspaceEntries(monoRoot, monoInv).map((e) => e.file)).toEqual(['packages/ui/src/Chip.vue']);
  });

  it('supports vue, sveltekit (.svelte routes), and astro (.astro pages + monorepo fallback without fixture false positives)', () => {
    expect(FRAMEWORK_PRESETS).toContain('vue');

    // Vue preset
    const vueRoot = makeTempProject({
      'package.json': JSON.stringify({
        name: 'vue-demo',
        dependencies: { vue: '3.5.0' },
        devDependencies: { vite: '6.0.0' },
      }),
      'index.html': '<script type="module" src="/src/main.ts"></script>\n',
      'vite.config.ts': 'export default {};\n',
      'src/util.ts': 'export function usedInVue() { return 1; }\nexport function deadInVue() { return 0; }\n',
      'src/App.vue': [
        '<script setup lang="ts">',
        "import { usedInVue } from './util.js';",
        'usedInVue();',
        '</script>',
        '<template><div /></template>',
        '',
      ].join('\n'),
      'src/main.ts': "import App from './App.vue';\nvoid App;\n",
    });

    const vueInv = scan(vueRoot);
    const vueEntries = frameworkEntries(vueRoot, vueInv, ['vue']);
    expect(vueEntries.files).toEqual(['src/App.vue', 'src/main.ts', 'vite.config.ts']);
    const vueReach = reachability(vueInv, vueEntries.files);
    expect(vueReach.declarations.find((d) => d.name === 'usedInVue')?.status).toBe('reachable');
    expect(vueReach.declarations.find((d) => d.name === 'deadInVue')?.status).toBe('no-known-path');

    // scaffoldConfig detects vue without duplicating vite and passes config schema validation
    const scaffolded = scaffoldConfig(vueRoot);
    expect(scaffolded.config.presets).toEqual(['vue']);
    expect(validateConfig(scaffolded.config), JSON.stringify(validateConfig.errors)).toBe(true);
    writeFileSync(join(vueRoot, 'code-inventory.json'), JSON.stringify(scaffolded.config, null, 2) + '\n');
    expect(loadConfig(vueRoot)?.config.presets).toEqual(['vue']);

    // CLI --preset vue works end-to-end
    const cliRes = spawnSync(process.execPath, [cli, vueRoot, '--no-config', '--preset', 'vue', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(cliRes.status).toBe(0);
    const cliReport = JSON.parse(cliRes.stdout);
    expect(validateReport(cliReport), JSON.stringify(validateReport.errors)).toBe(true);
    expect(cliReport.entries).toEqual(['src/App.vue', 'src/main.ts', 'vite.config.ts']);

    // SvelteKit preset includes +page.svelte, +layout.svelte, and +error.svelte
    const skRoot = makeTempProject({
      'src/lib/format.ts': 'export function fmt() { return "ok"; }\nexport function unusedFmt() { return "no"; }\n',
      'src/routes/+layout.svelte': '<script lang="ts">\nimport { fmt } from "../lib/format.js";\nfmt();\n</script>\n',
      'src/routes/+page.svelte': '<script lang="ts">\nexport const pageReady = true;\n</script>\n',
      'src/routes/+error.svelte': '<script lang="ts">\nexport const errReady = true;\n</script>\n',
      'src/routes/Helper.svelte': '<script lang="ts">\nexport const notARoute = true;\n</script>\n',
    });
    const skInv = scan(skRoot);
    const skEntries = frameworkEntries(skRoot, skInv, ['sveltekit']);
    expect(skEntries.files).toEqual([
      'src/routes/+error.svelte',
      'src/routes/+layout.svelte',
      'src/routes/+page.svelte',
    ]);
    const skReach = reachability(skInv, skEntries.files, { entrySymbols: skEntries.symbols });
    expect(skReach.declarations.find((d) => d.name === 'fmt')?.status).toBe('reachable');
    expect(skReach.declarations.find((d) => d.name === 'unusedFmt')?.status).toBe('no-known-path');

    // Astro preset: root pages + getStaticPaths export
    const astroRoot = makeTempProject({
      'src/data.ts': 'export function fetchPosts() { return []; }\nexport function loadSlugs() { return []; }\n',
      'src/pages/blog/[slug].astro': [
        '---',
        "import { fetchPosts, loadSlugs } from '../../data.js';",
        'export function getStaticPaths() { return loadSlugs(); }',
        'const posts = fetchPosts();',
        'void posts;',
        '---',
        '<main>Blog</main>',
        '',
      ].join('\n'),
    });
    const astroInv = scan(astroRoot);
    const astroEntries = frameworkEntries(astroRoot, astroInv, ['astro']);
    expect(astroEntries.files).toEqual(['src/pages/blog/[slug].astro']);
    const astroReach = reachability(astroInv, astroEntries.files, { entrySymbols: astroEntries.symbols });
    expect(astroReach.declarations.find((d) => d.name === 'fetchPosts')?.status).toBe('reachable');
    expect(astroReach.declarations.find((d) => d.name === 'loadSlugs')?.status).toBe('reachable');

    // Astro preset: monorepo fallback (docs/astro.config.mjs + docs/src/pages/**/*.astro) without test fixture false positives
    const monoAstroRoot = makeTempProject({
      'docs/astro.config.mjs': 'export default {};\n',
      'docs/src/lib/nav.ts': 'export function getNav() { return []; }\n',
      'docs/src/pages/index.astro': [
        '---',
        "import { getNav } from '../lib/nav.js';",
        'getNav();',
        '---',
        '<h1>Docs</h1>',
        '',
      ].join('\n'),
      'test/fixtures/astro-sample/astro.config.mjs': 'export default {};\n',
      'test/fixtures/astro-sample/src/pages/index.astro': '---\nconst fixtureOnly = 1;\nvoid fixtureOnly;\n---\n',
    });
    const monoAstroInv = scan(monoAstroRoot);
    const monoAstroEntries = frameworkEntries(monoAstroRoot, monoAstroInv, ['astro']);
    expect(monoAstroEntries.files).toEqual(['docs/astro.config.mjs', 'docs/src/pages/index.astro']);
    const monoAstroReach = reachability(monoAstroInv, monoAstroEntries.files, {
      entrySymbols: monoAstroEntries.symbols,
    });
    expect(monoAstroReach.declarations.find((d) => d.name === 'getNav')?.status).toBe('reachable');

    // Fixture-only Astro files must NOT trigger monorepo fallback!
    const fixtureOnlyAstro = makeTempProject({
      'test/fixtures/astro-sample/astro.config.mjs': 'export default {};\n',
      'test/fixtures/astro-sample/src/pages/index.astro': '---\nconst x = 1;\nvoid x;\n---\n',
    });
    const fixtureOnlyInv = scan(fixtureOnlyAstro);
    expect(() => frameworkEntries(fixtureOnlyAstro, fixtureOnlyInv, ['astro'])).toThrow(
      'No analyzed Astro entry files found.',
    );
  });
});

describe('--changed-since on SFC files', () => {
  it('maps Git diff hunks inside an SFC script block to the exact changed declaration and candidate tests', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true },
      }),
      'src/Counter.vue': [
        '<template>',
        '  <button>Count</button>',
        '</template>',
        '',
        '<script setup lang="ts">',
        'export function computeNext(n: number): number {',
        '  return n + 1;',
        '}',
        '',
        'export function untouched(): number {',
        '  return 42;',
        '}',
        '</script>',
        '',
      ].join('\n'),
      'src/Counter.test.ts': [
        "import { computeNext } from './Counter.vue';",
        'export function testCounter(): number {',
        '  return computeNext(1);',
        '}',
        '',
      ].join('\n'),
    });

    git(root, 'init');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'initial');

    // Edit line 7 inside computeNext() in src/Counter.vue!
    writeFileSync(
      join(root, 'src/Counter.vue'),
      [
        '<template>',
        '  <button>Count</button>',
        '</template>',
        '',
        '<script setup lang="ts">',
        'export function computeNext(n: number): number {',
        '  return n + 2;',
        '}',
        '',
        'export function untouched(): number {',
        '  return 42;',
        '}',
        '</script>',
        '',
      ].join('\n'),
    );

    const inventory = scan(root);
    const impact = changeImpact(root, 'HEAD', inventory);
    expect(validateReport(impact), JSON.stringify(validateReport.errors)).toBe(true);
    expect(JSON.stringify(impact)).not.toContain(SFC_VIRTUAL_TOKEN);

    expect(impact.changes.map((c) => c.symbol.name)).toEqual(['computeNext']);
    expect(impact.changes[0]!.symbol.location.file).toBe('src/Counter.vue');
    expect(impact.changes[0]!.symbol.location.line).toBe(6);
    expect(impact.changes[0]!.tests.map((t) => t.file)).toEqual(['src/Counter.test.ts']);
  });
});
