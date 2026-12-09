import { Ajv } from 'ajv';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { entryPath, nextAppEntries, nextRouteEntries, reachability, scan, usages } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const fixture = resolve(import.meta.dirname, 'fixtures/next-app');
const basic = resolve(import.meta.dirname, 'fixtures/basic');
const validate = new Ajv({ strictTypes: false }).compile(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/report-schema.json'), 'utf8')),
);

function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10000 });
}

function makeTempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'next-app-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [filePath, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, filePath)), { recursive: true });
    writeFileSync(join(root, filePath), content);
  }
  return root;
}

describe('Next.js App Router entry discovery', () => {
  it('traces pages, layouts, routes, middleware, and instrumentation while excluding private folders', () => {
    const inventory = scan(fixture);
    expect(inventory.diagnostics).toEqual([]);

    const app = nextAppEntries(inventory);
    expect(app.files).toEqual([
      'app/(marketing)/page.tsx',
      'app/api/items/route.ts',
      'app/layout.tsx',
      'instrumentation.ts',
      'middleware.ts',
    ]);
    expect(app.symbols).toEqual(
      [
        usages(inventory, 'RootLayout').symbol.id,
        usages(inventory, 'MarketingPage').symbol.id,
        usages(inventory, 'generateMetadata').symbol.id,
        usages(inventory, 'GET').symbol.id,
        usages(inventory, 'middleware').symbol.id,
        usages(inventory, 'register').symbol.id,
      ].sort(),
    );

    const report = reachability(inventory, app.files, { entrySymbols: app.symbols });
    const statusByName = new Map(report.declarations.map((decl) => [decl.name, decl.status]));

    for (const name of [
      'RootLayout',
      'Header',
      'MarketingPage',
      'Hero',
      'generateMetadata',
      'loadSeo',
      'GET',
      'listItems',
      'middleware',
      'checkAuth',
      'register',
      'initTelemetry',
    ]) {
      expect(statusByName.get(name), `${name} should be reachable`).toBe('reachable');
    }

    for (const name of ['UnusedBanner', 'InternalPage', 'InternalWidget', 'routeHelper', 'unusedDataHelper']) {
      expect(statusByName.get(name), `${name} should have no known path`).toBe('no-known-path');
    }

    const heroId = usages(inventory, 'Hero').symbol.id;
    const pageId = usages(inventory, 'MarketingPage').symbol.id;
    expect(entryPath(report, heroId)).toEqual([
      { id: pageId, via: null },
      {
        id: heroId,
        via: { from: pageId, kind: 'jsx', location: expect.objectContaining({ file: 'app/(marketing)/page.tsx' }) },
      },
    ]);
  });

  it('supports src/app conventions, dynamic/parallel segments, metadata routes, proxy, and skips non-callable exports', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve', strict: true },
        include: ['**/*.ts', '**/*.tsx'],
      }),
      'src/app/page.tsx': [
        'function wrap(fn: () => null): () => null { return fn; }',
        'function WrappedPage(): null { return null; }',
        'export const metadata = { title: "App" };',
        'export function generateViewport(): { themeColor: string } { return { themeColor: "#fff" }; }',
        'export default wrap(WrappedPage);',
      ].join('\n'),
      'src/app/@modal/[...slug]/default.tsx': [
        'export function generateStaticParams(): { slug: string[] }[] { return []; }',
        'export default function ModalDefault(): null { return null; }',
      ].join('\n'),
      'src/app/blog/[id]/error.tsx': 'export default function BlogError(): null { return null; }\n',
      'src/app/loading.tsx': 'export default function Loading(): null { return null; }\n',
      'src/app/not-found.tsx': 'export default function NotFound(): null { return null; }\n',
      'src/app/template.tsx': 'export default function Template(): null { return null; }\n',
      'src/app/global-error.tsx': 'export default function GlobalError(): null { return null; }\n',
      'src/app/forbidden.tsx': 'export default function Forbidden(): null { return null; }\n',
      'src/app/unauthorized.tsx': 'export default function Unauthorized(): null { return null; }\n',
      'src/app/sitemap.ts': [
        'export function generateSitemaps(): { id: number }[] { return [{ id: 0 }]; }',
        'export default function sitemap(): string[] { return []; }',
      ].join('\n'),
      'src/app/opengraph-image.tsx': [
        'export function generateImageMetadata(): { id: string }[] { return [{ id: "og" }]; }',
        'export default function Image(): null { return null; }',
      ].join('\n'),
      'src/app/robots.ts': 'export default function robots(): { rules: string } { return { rules: "*" }; }\n',
      'src/app/manifest.ts': 'export default function manifest(): { name: string } { return { name: "app" }; }\n',
      'src/app/icon.tsx': 'export default class IconClass {}\n',
      'src/app/api/wrapped/route.ts': [
        'function withAuth(fn: () => void): () => void { return fn; }',
        'function innerPost(): void {}',
        'export const POST = withAuth(innerPost);',
        'export function DELETE(): void {}',
      ].join('\n'),
      'src/app/_hidden/page.tsx': 'export default function HiddenPage(): null { return null; }\n',
      'src/components/page.tsx': 'export default function NotARoutePage(): null { return null; }\n',
      'src/app/middleware.ts': 'export function middleware(): void {}\n',
      'src/proxy.ts': 'export function proxy(): void {}\n',
      'src/instrumentation-client.ts': 'export function onRequestError(): void {}\n',
    });

    const inventory = scan(root);
    const app = nextAppEntries(inventory);
    expect(app.files).toEqual([
      'src/app/@modal/[...slug]/default.tsx',
      'src/app/api/wrapped/route.ts',
      'src/app/blog/[id]/error.tsx',
      'src/app/forbidden.tsx',
      'src/app/global-error.tsx',
      'src/app/icon.tsx',
      'src/app/loading.tsx',
      'src/app/manifest.ts',
      'src/app/not-found.tsx',
      'src/app/opengraph-image.tsx',
      'src/app/page.tsx',
      'src/app/robots.ts',
      'src/app/sitemap.ts',
      'src/app/template.tsx',
      'src/app/unauthorized.tsx',
      'src/instrumentation-client.ts',
      'src/proxy.ts',
    ]);

    // Non-callable class default export (IconClass) and wrapped HOC/handler expressions (WrappedPage, innerPost) are skipped cleanly.
    const report = reachability(inventory, app.files, { entrySymbols: app.symbols });
    const statusByName = new Map(report.declarations.map((decl) => [decl.name, decl.status]));
    expect(statusByName.get('wrap')).toBe('reachable');
    expect(statusByName.get('withAuth')).toBe('reachable');
    expect(statusByName.get('DELETE')).toBe('reachable');
    expect(statusByName.get('generateViewport')).toBe('reachable');
    expect(statusByName.get('generateStaticParams')).toBe('reachable');
    expect(statusByName.get('generateSitemaps')).toBe('reachable');
    expect(statusByName.get('generateImageMetadata')).toBe('reachable');
    expect(statusByName.get('proxy')).toBe('reachable');
    expect(statusByName.get('onRequestError')).toBe('reachable');
    expect(statusByName.get('IconClass')).toBe('no-known-path');
    expect(statusByName.get('HiddenPage')).toBe('no-known-path');
    expect(statusByName.get('NotARoutePage')).toBe('no-known-path');
    expect(statusByName.get('middleware')).toBe('no-known-path');

    // Existing nextRouteEntries remains unchanged (throws on unresolved wrapped route handler).
    expect(() => nextRouteEntries(inventory)).toThrow('Cannot resolve route handler src/app/api/wrapped/route.ts#POST');
  });

  it('throws a clear error when no analyzed Next.js App Router files exist', () => {
    const inventory = scan(basic);
    expect(() => nextAppEntries(inventory)).toThrow('No analyzed Next.js App Router files.');
  });

  it('recognizes route.tsx and route.jsx handlers in both nextRouteEntries and nextAppEntries', () => {
    const root = makeTempProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve', allowJs: true },
        include: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
      }),
      'app/api/og/route.tsx': ['function Badge() { return null; }', 'export function GET() { return <Badge />; }'].join(
        '\n',
      ),
      'app/api/card/route.jsx': [
        'function Card() { return null; }',
        'export function POST() { return <Card />; }',
      ].join('\n'),
    });

    const inventory = scan(root);
    const routes = nextRouteEntries(inventory);
    const app = nextAppEntries(inventory);
    expect(routes.files).toEqual(['app/api/card/route.jsx', 'app/api/og/route.tsx']);
    expect(app.files).toEqual(['app/api/card/route.jsx', 'app/api/og/route.tsx']);
    expect(routes.symbols).toEqual(app.symbols);

    const report = reachability(inventory, app.files, { entrySymbols: app.symbols });
    const statusByName = new Map(report.declarations.map((decl) => [decl.name, decl.status]));
    expect(statusByName.get('GET')).toBe('reachable');
    expect(statusByName.get('Badge')).toBe('reachable');
    expect(statusByName.get('POST')).toBe('reachable');
    expect(statusByName.get('Card')).toBe('reachable');
  });

  it('supports CLI --next-app with JSON schema validation, --from, --path, and --next-routes', () => {
    const inventory = scan(fixture);
    const app = nextAppEntries(inventory);
    const expected = reachability(inventory, app.files, { entrySymbols: app.symbols });

    const jsonResult = run(fixture, '--next-app', '--format', 'json');
    expect(jsonResult.status).toBe(0);
    expect(jsonResult.stderr).toBe('');
    const report = JSON.parse(jsonResult.stdout);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    expect(report).toEqual(expected);

    const savedDir = mkdtempSync(join(tmpdir(), 'next-app-saved-'));
    onTestFinished(() => rmSync(savedDir, { recursive: true, force: true }));
    const savedPath = join(savedDir, 'inventory.json');
    writeFileSync(savedPath, JSON.stringify(inventory));

    const pathResult = run('--from', savedPath, '--next-app', '--path', 'Hero', '--format', 'json');
    expect(pathResult.status).toBe(0);
    expect(pathResult.stderr).toBe('');
    const pathReport = JSON.parse(pathResult.stdout);
    expect(validate(pathReport), JSON.stringify(validate.errors)).toBe(true);
    expect(pathReport.kind).toBe('entry-path');
    expect(pathReport.path).toEqual([
      { id: usages(inventory, 'MarketingPage').symbol.id, via: null },
      {
        id: usages(inventory, 'Hero').symbol.id,
        via: {
          from: usages(inventory, 'MarketingPage').symbol.id,
          kind: 'jsx',
          location: expect.objectContaining({ file: 'app/(marketing)/page.tsx' }),
        },
      },
    ]);

    const combinedResult = run('--from', savedPath, '--next-app', '--next-routes', '--format', 'json');
    expect(combinedResult.status).toBe(0);
    expect(JSON.parse(combinedResult.stdout)).toEqual(expected);
  });

  it('advertises --next-app in help, composes with --entry-exports, and errors when no App Router files exist', () => {
    const help = run('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--next-app');

    const missing = run(basic, '--next-app');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('No analyzed Next.js App Router files.');

    const withExports = run(fixture, '--next-app', '--entry-exports', '--format', 'json');
    expect(withExports.status).toBe(0);
    const parsed = JSON.parse(withExports.stdout);
    expect(parsed.declarations.find((decl: { name: string }) => decl.name === 'routeHelper')?.status).toBe('reachable');
  });

  it('rejects combining --next-app with incompatible query options', () => {
    const withSymbol = run(fixture, '--next-app', '--symbol', 'Hero');
    expect(withSymbol.status).toBe(1);
    expect(withSymbol.stderr).toContain('Select either entry points or --symbol.');

    const withCallers = run(fixture, '--next-app', '--callers', 'Hero');
    expect(withCallers.status).toBe(1);
    expect(withCallers.stderr).toContain('--callers and --callees cannot be combined');

    const withChangedSince = run(fixture, '--next-app', '--changed-since', 'HEAD');
    expect(withChangedSince.status).toBe(1);
    expect(withChangedSince.stderr).toContain('--changed-since cannot be combined');

    const withDiff = run(fixture, '--next-app', '--diff', 'before.json');
    expect(withDiff.status).toBe(1);
    expect(withDiff.stderr).toContain('--diff cannot be combined');
  });
});
