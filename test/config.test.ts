import { Ajv } from 'ajv';
import { describe, it, expect, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { callers, entryPath, loadConfig, reachability, scan, usages } from '../src/index.ts';

const cli = resolve(import.meta.dirname, '../dist/cli.js');
const basic = resolve(import.meta.dirname, 'fixtures/basic');
const broken = resolve(import.meta.dirname, 'fixtures/broken');
const entryExports = resolve(import.meta.dirname, 'fixtures/entry-exports');
const projects = resolve(import.meta.dirname, 'fixtures/projects');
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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copyFixture(source: string, prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(source, dir, { recursive: true });
  return dir;
}

describe('loadConfig', () => {
  it('returns null when code-inventory.json is absent from the directory', () => {
    const dir = makeTempDir('config-absent-');
    expect(loadConfig(dir)).toBeNull();
  });

  it('auto-discovers and validates code-inventory.json in the target directory', () => {
    const dir = makeTempDir('config-auto-');
    const configPath = join(dir, 'code-inventory.json');
    const fullConfig = {
      $schema: 'https://example.com/code-inventory.schema.json',
      projects: ['tsconfig.build.json'],
      exclude: ['generated/**'],
      scopes: {
        test: ['qa/**'],
        tooling: ['scripts/**'],
        production: ['src/**'],
      },
      entries: ['src/index.ts'],
      entryGlobs: ['src/routes/*.ts'],
      entrySymbols: ['main'],
      entryExports: true,
      includeReads: true,
      packageEntries: false,
      workspaceEntries: false,
      nextRoutes: false,
      nextApp: true,
      strict: true,
    };
    expect(validateConfigSchema(fullConfig), JSON.stringify(validateConfigSchema.errors)).toBe(true);
    writeFileSync(configPath, JSON.stringify(fullConfig));

    const loaded = loadConfig(dir);
    expect(loaded).toEqual({
      path: resolve(configPath),
      config: {
        projects: ['tsconfig.build.json'],
        exclude: ['generated/**'],
        scopes: {
          test: ['qa/**'],
          tooling: ['scripts/**'],
          production: ['src/**'],
        },
        entries: ['src/index.ts'],
        entryGlobs: ['src/routes/*.ts'],
        entrySymbols: ['main'],
        entryExports: true,
        includeReads: true,
        packageEntries: false,
        workspaceEntries: false,
        nextRoutes: false,
        nextApp: true,
        strict: true,
      },
    });
  });

  it('loads an explicit config path relative to process.cwd() and rejects missing paths', () => {
    const dir = makeTempDir('config-explicit-');
    const customPath = join(dir, 'custom.json');
    writeFileSync(customPath, JSON.stringify({ entries: ['app.ts'], strict: true }));

    const relPath = relative(process.cwd(), customPath);
    const loaded = loadConfig(basic, relPath);
    expect(loaded).toEqual({
      path: resolve(customPath),
      config: { entries: ['app.ts'], strict: true },
    });

    expect(() => loadConfig(basic, join(dir, 'missing.json'))).toThrow('Config file does not exist');
    expect(() => loadConfig(basic, '   ')).toThrow('Config path must not be empty');
  });

  it.each([
    ['invalid JSON', '{not valid json', 'Invalid JSON'],
    ['non-object root array', '[]', 'must contain a JSON object'],
    ['non-object root primitive', '42', 'must contain a JSON object'],
    ['unknown top-level key', JSON.stringify({ unknownKey: true }), 'Unknown config option "unknownKey"'],
    ['unknown scopes key', JSON.stringify({ scopes: { docs: ['docs/**'] } }), 'Unknown scopes option "docs"'],
    ['non-string $schema', JSON.stringify({ $schema: 123 }), 'Invalid config option "$schema"'],
    ['non-array projects', JSON.stringify({ projects: 'tsconfig.json' }), 'Invalid config option "projects"'],
    ['non-string element in exclude', JSON.stringify({ exclude: ['a', 1] }), 'Invalid config option "exclude"'],
    ['non-boolean strict', JSON.stringify({ strict: 'yes' }), 'Invalid config option "strict"'],
    ['non-boolean entryExports', JSON.stringify({ entryExports: 1 }), 'Invalid config option "entryExports"'],
    ['non-object scopes', JSON.stringify({ scopes: ['test/**'] }), 'Invalid config option "scopes"'],
    [
      'non-string-array scopes.test',
      JSON.stringify({ scopes: { test: 'spec/**' } }),
      'Invalid config option "scopes.test"',
    ],
  ])('rejects %s', (_label, content, expectedMessage) => {
    const dir = makeTempDir('config-invalid-');
    const configPath = join(dir, 'code-inventory.json');
    writeFileSync(configPath, content);
    expect(() => loadConfig(dir)).toThrow(expectedMessage);
    if (_label !== 'invalid JSON') {
      expect(validateConfigSchema(JSON.parse(content))).toBe(false);
    }
  });
});

describe('CLI project configuration', () => {
  it('auto-discovers code-inventory.json for projects, exclude, and scopes', () => {
    const dir = copyFixture(projects, 'config-cli-scan-');
    writeFileSync(
      join(dir, 'code-inventory.json'),
      JSON.stringify({
        projects: ['other.json'],
        exclude: ['demo.ts'],
        scopes: { tooling: ['extra.ts'] },
      }),
    );

    const result = run([dir, '--format', 'json']);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(
      scan(dir, {
        projects: ['other.json'],
        exclude: ['demo.ts'],
        scopes: { tooling: ['extra.ts'] },
      }),
    );
  });

  it('applies strict from auto-discovered code-inventory.json to set exit code 2 on broken scans', () => {
    const dir = copyFixture(broken, 'config-cli-strict-');
    writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ strict: true }));

    const result = run([dir, '--format', 'json']);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).completeness).toBe('partial');
  });

  it('uses config entries and entryExports by default and supports --path out of the box', () => {
    const dir = copyFixture(entryExports, 'config-cli-entries-');
    writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ entries: ['index.ts'], entryExports: true }));

    const inventory = scan(dir);
    const expectedReach = reachability(inventory, ['index.ts'], { entryExports: true });

    const reachResult = run([dir, '--format', 'json']);
    expect(reachResult.status).toBe(0);
    expect(reachResult.stderr).toBe('');
    expect(JSON.parse(reachResult.stdout)).toEqual(expectedReach);

    const pathResult = run([dir, '--path', 'formatValue', '--format', 'json']);
    expect(pathResult.status).toBe(0);
    expect(pathResult.stderr).toBe('');
    const parsedPath = JSON.parse(pathResult.stdout);
    const target = usages(inventory, 'formatValue').symbol;
    expect(parsedPath.kind).toBe('entry-path');
    expect(parsedPath.target).toEqual(target);
    expect(parsedPath.path).toEqual(entryPath(expectedReach, target.id));
  });

  it('ignores config entry defaults for standalone --symbol and --callers queries', () => {
    const dir = copyFixture(entryExports, 'config-cli-standalone-');
    writeFileSync(
      join(dir, 'code-inventory.json'),
      JSON.stringify({ entries: ['index.ts'], entryExports: true, includeReads: true }),
    );

    const inventory = scan(dir);

    const symbolResult = run([dir, '--symbol', 'formatValue', '--format', 'json']);
    expect(symbolResult.status).toBe(0);
    expect(symbolResult.stderr).toBe('');
    expect(JSON.parse(symbolResult.stdout)).toMatchObject({
      snapshotId: inventory.snapshotId,
      usage: usages(inventory, 'formatValue'),
    });

    const callersResult = run([dir, '--callers', 'formatValue', '--format', 'json']);
    expect(callersResult.status).toBe(0);
    expect(callersResult.stderr).toBe('');
    expect(JSON.parse(callersResult.stdout)).toEqual(callers(inventory, 'formatValue'));
  });

  it('lets CLI --entry replace config entries, --project replace config projects, and --exclude extend config exclude', () => {
    const dir = copyFixture(projects, 'config-cli-merge-');
    writeFileSync(
      join(dir, 'code-inventory.json'),
      JSON.stringify({
        projects: ['solution.json'],
        exclude: ['demo.ts'],
        entries: ['app/index.ts'],
      }),
    );

    const cliScan = run([
      dir,
      '--project',
      'other.json',
      '--exclude',
      'extra.ts',
      '--entry',
      'app/client.ts',
      '--format',
      'json',
    ]);
    expect(cliScan.status).toBe(0);
    expect(cliScan.stderr).toBe('');

    const expectedInventory = scan(dir, {
      projects: ['other.json'],
      exclude: ['demo.ts', 'extra.ts'],
    });
    expect(JSON.parse(cliScan.stdout)).toEqual(reachability(expectedInventory, ['app/client.ts']));
  });

  it('supports --config <file> and --no-config to override or bypass code-inventory.json', () => {
    const dir = copyFixture(basic, 'config-cli-override-');
    writeFileSync(join(dir, 'code-inventory.json'), JSON.stringify({ entries: ['app.ts'], exclude: ['spec.test.ts'] }));

    const customConfig = join(dir, 'alt.json');
    writeFileSync(customConfig, JSON.stringify({ exclude: ['barrel.ts'] }));

    const customResult = run([dir, '--config', customConfig, '--format', 'json']);
    expect(customResult.status).toBe(0);
    expect(customResult.stderr).toBe('');
    expect(JSON.parse(customResult.stdout)).toEqual(scan(dir, { exclude: ['barrel.ts'] }));

    const noConfigResult = run([dir, '--no-config', '--format', 'json']);
    expect(noConfigResult.status).toBe(0);
    expect(noConfigResult.stderr).toBe('');
    expect(JSON.parse(noConfigResult.stdout)).toEqual(scan(dir));
  });

  it('does not auto-discover code-inventory.json from cwd when using --from', () => {
    const dir = makeTempDir('config-cli-from-');
    const saved = join(dir, 'inventory.json');
    const basicInventory = scan(basic);
    writeFileSync(saved, JSON.stringify(basicInventory));
    // Place a broken/incompatible code-inventory.json in cwd to prove --from ignores it.
    writeFileSync(
      join(dir, 'code-inventory.json'),
      JSON.stringify({ projects: ['missing.json'], entries: ['app.ts'] }),
    );

    const result = run(['--from', saved, '--format', 'json'], dir);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(basicInventory);

    // Explicit --config with entry options (and no scan keys) works with --from.
    const entryConfig = join(dir, 'entries.json');
    writeFileSync(entryConfig, JSON.stringify({ entries: ['app.ts'] }));
    const entryFromResult = run(['--from', saved, '--config', entryConfig, '--format', 'json'], dir);
    expect(entryFromResult.status).toBe(0);
    expect(entryFromResult.stderr).toBe('');
    expect(JSON.parse(entryFromResult.stdout)).toEqual(reachability(basicInventory, ['app.ts']));
  });

  it.each([
    ['projects', { projects: ['tsconfig.json'] }],
    ['exclude', { exclude: ['spec.test.ts'] }],
    ['scopes', { scopes: { test: ['spec.test.ts'] } }],
  ])('rejects --from combined with --config containing scan option %s', (_key, cfg) => {
    const dir = makeTempDir('config-cli-from-scan-');
    const saved = join(dir, 'inventory.json');
    const cfgPath = join(dir, 'scan-config.json');
    writeFileSync(saved, JSON.stringify(scan(basic)));
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const result = run(['--from', saved, '--config', cfgPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--from cannot be combined with scan options in --config');
  });

  it('rejects combining --config and --no-config', () => {
    const result = run([basic, '--config', 'code-inventory.json', '--no-config']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--config cannot be combined with --no-config.');
  });
});
