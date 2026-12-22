import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createMcpServer, dependencyAudit, depsMarkdown, depsText, scan } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'dep-audit-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

describe('static dependency audit (--deps)', () => {
  it('detects unlisted imports, devDependencies in production, unused declarations, and handles @types, builtins, self-refs, and tsconfig aliases', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          paths: { '@app/*': ['./src/*'] },
        },
        include: ['src', 'test'],
      }),
      'package.json': JSON.stringify({
        name: 'my-app',
        dependencies: {
          usedpkg: '1.0.0',
          unuseddep: '1.0.0',
        },
        devDependencies: {
          vitest: '5.0.0',
          devleak: '1.0.0',
          '@types/node': '22.0.0',
          '@types/usedpkg': '1.0.0',
          unuseddev: '1.0.0',
        },
      }),
      'src/util.ts': 'export function helper() { return 1; }\n',
      'src/app.ts': [
        "import { readFileSync } from 'node:fs';",
        "import { helper } from '@app/util';",
        "import { foo } from 'usedpkg/sub';",
        "import { leak } from 'devleak';",
        "import { phantom } from '@scope/phantom/deep';",
        "import type { TestAPI } from 'vitest';",
        "import selfRef from 'my-app';",
        'export function main(t: TestAPI) { return [readFileSync, helper(), foo, leak, phantom, t, selfRef]; }',
        '',
      ].join('\n'),
      'test/app.test.ts': "import { expect } from 'vitest';\nvoid expect;\n",
    });

    const inventory = scan(root);
    const report = dependencyAudit(root, inventory);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report.kind).toBe('dependency-audit');
    expect(report.packages).toHaveLength(1);
    const pkg = report.packages[0]!;
    expect(pkg.manifest).toBe('package.json');
    expect(pkg.name).toBe('my-app');
    expect(pkg.unlisted.map((d) => d.name)).toEqual(['@scope/phantom']);
    expect(pkg.devInProduction.map((d) => d.name)).toEqual(['devleak']);
    expect(pkg.noStaticImports).toEqual([
      { name: 'unuseddep', section: 'dependencies' },
      { name: 'unuseddev', section: 'devDependencies' },
    ]);

    const text = depsText(report);
    expect(text).toContain('Unlisted dependencies:');
    expect(text).toContain('@scope/phantom');
    expect(text).toContain('devDependencies imported in production:');
    expect(text).toContain('devleak');
    expect(text).toContain('unuseddep [dependencies]');

    const md = depsMarkdown(report);
    expect(md).toContain('# Dependency audit');
    expect(md).toContain('## package.json (my-app)');
    expect(md).toContain('@scope/phantom');
  });

  it('audits workspace packages independently and supports CLI --deps, --from, and MCP dependency_audit', () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { vitest: '5.0.0' },
      }),
      'packages/a/package.json': JSON.stringify({
        name: '@mono/a',
        dependencies: { '@mono/b': '1.0.0' },
      }),
      'packages/a/index.ts': [
        "import { b } from '@mono/b';",
        "import { missing } from 'ghost-pkg';",
        'export function a() { return [b(), missing]; }',
        '',
      ].join('\n'),
      'packages/a/a.test.ts': "import { describe } from 'vitest';\nvoid describe;\n",
      'packages/b/package.json': JSON.stringify({
        name: '@mono/b',
        exports: { '.': './index.ts' },
      }),
      'packages/b/index.ts': 'export function b() { return 2; }\n',
    });

    const snapRes = spawnSync(process.execPath, [cli, root, '--format', 'json'], { encoding: 'utf8' });
    expect(snapRes.status).toBe(0);
    const snapPath = join(root, 'snap.json');
    writeFileSync(snapPath, snapRes.stdout);

    const cliRes = spawnSync(process.execPath, [cli, root, '--from', snapPath, '--deps', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(cliRes.status).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    const pkgA = parsed.packages.find((p: { name: string }) => p.name === '@mono/a');
    expect(pkgA.unlisted.map((d: { name: string }) => d.name)).toEqual(['ghost-pkg']);
    expect(pkgA.noStaticImports).toEqual([]);

    // MCP dependency_audit tool.
    const server = createMcpServer({ directory: root });
    const raw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'dependency_audit', arguments: {} },
      }),
    );
    const mcpPayload = JSON.parse(JSON.parse(raw!).result.content[0].text);
    expect(mcpPayload.kind).toBe('dependency-audit');
    expect(mcpPayload.packages).toHaveLength(3);
  });

  it('accepts aliased assets and type-only imports that have an @types package', () => {
    const root = makeTempProject({
      'tsconfig.json':
        '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","noEmit":true,"types":[],"paths":{"@/*":["./src/*"]}}}',
      'package.json': '{"name":"site","devDependencies":{"@types/mdx":"2.0.13","@types/estree":"1.0.0"}}',
      'src/assets/logo.svg': '<svg/>',
      'src/main.ts': [
        "import logo from '@/assets/logo.svg?url';",
        "import missing from '@/assets/missing.svg';",
        "import type { MDXComponents } from 'mdx/types';",
        "import { parse } from 'estree';",
        'export const main = (components: MDXComponents) => [logo, missing, components, parse];',
        '',
      ].join('\n'),
    });
    const inventory = scan(root);
    expect(inventory.modules.map((entry) => entry.resolvedFile)).toEqual(['src/assets/logo.svg', null, null, null]);
    const unresolved = inventory.diagnostics.filter((entry) => entry.code === 'unresolved-module');
    expect(unresolved.map((entry) => entry.location?.line)).toEqual([2, 3, 4]);
    expect(dependencyAudit(root, inventory).packages[0]!.unlisted.map((entry) => entry.name)).toEqual([
      '@/assets',
      'estree',
    ]);
  });
});
