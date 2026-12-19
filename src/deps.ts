import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix, resolve } from 'node:path';
import picomatch from 'picomatch/posix.js';
import { LanguageVariant, SyntaxKind } from 'typescript/ast';
import { createScanner as createAstScanner } from 'typescript/ast/scanner';
import type { BaselineSummary } from './baseline.ts';
import { compare, discover, portablePath } from './discovery.ts';
import type { Inventory, Location, Scope } from './model.ts';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';
import { fileRules, type ScanOptions } from './projects.ts';
import { escapeMarkdown } from './report.ts';

export interface DependencyUsageSite {
  specifier: string;
  location: Location;
  typeOnly: boolean;
  scope: Scope;
}

export interface UnlistedDependency {
  name: string;
  sites: DependencyUsageSite[];
}

export interface DevInProductionDependency {
  name: string;
  sites: DependencyUsageSite[];
}

export interface DeclaredDependencyWithoutImports {
  name: string;
  section: 'dependencies' | 'devDependencies' | 'optionalDependencies';
}

export interface ExternalDependencyReference {
  name: string;
  section: 'dependencies' | 'devDependencies' | 'optionalDependencies';
  sources: string[];
}

export interface PackageDependencyAudit {
  manifest: string;
  name: string | null;
  unlisted: UnlistedDependency[];
  devInProduction: DevInProductionDependency[];
  noStaticImports: DeclaredDependencyWithoutImports[];
  referencedOutsideImports?: ExternalDependencyReference[];
}

export interface DependencyAuditReport {
  schemaVersion: 1;
  kind: 'dependency-audit';
  snapshotId: string;
  completeness: Inventory['completeness'];
  diagnostics: Inventory['diagnostics'];
  packages: PackageDependencyAudit[];
  limitations: string[];
  baseline?: BaselineSummary;
}

const LIMITATIONS = [
  'Static import, package.json script, and config evidence only; peer consumers, dynamic plugins, and runtime-loaded packages may use dependencies outside static analysis.',
  'Dynamic non-literal imports and require() calls cannot be mapped to package names.',
];

const WELL_KNOWN_BINARIES: Record<string, readonly string[]> = {
  tsc: ['typescript'],
  tsc6: ['typescript'],
  tsserver: ['typescript'],
  changeset: ['@changesets/cli'],
  depcruise: ['dependency-cruiser'],
  'svelte-kit': ['@sveltejs/kit'],
  'react-router': ['@react-router/dev'],
  remix: ['@remix-run/dev'],
  playwright: ['@playwright/test', 'playwright'],
  biome: ['@biomejs/biome'],
  oxlint: ['oxlint'],
  eslint: ['eslint'],
  prettier: ['prettier'],
  vitest: ['vitest'],
  vite: ['vite'],
  jest: ['jest'],
  next: ['next'],
  astro: ['astro'],
  nuxt: ['nuxt'],
  turbo: ['turbo'],
  knip: ['knip'],
  tsx: ['tsx'],
  'ts-node': ['ts-node'],
  'tsc-alias': ['tsc-alias'],
  storybook: ['storybook'],
};

const JS_CONFIG_PATTERN =
  /^(?:eslint|vitest|vite|vue|prettier|postcss|tailwind|next|astro|svelte|react-router|jest|playwright|babel|rollup|tsup|webpack|tsdown)\.config\.[cm]?[jt]s$/;

const SCRIPT_WRAPPERS = new Set(['npx', 'pnpx', 'bunx', 'cross-env', 'env', 'exec']);

/** Parse a JSONC file (comments and trailing commas) using the TypeScript lexer. */
export function parseJsonc(text: string): unknown {
  const scanner = createAstScanner(true, LanguageVariant.Standard, text);
  const tokens: { kind: SyntaxKind; text: string }[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    tokens.push({ kind, text: scanner.getTokenText() });
  }
  if (!tokens.length) return undefined;
  let json = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1];
    if (
      token.kind === SyntaxKind.CommaToken &&
      (next?.kind === SyntaxKind.CloseBraceToken || next?.kind === SyntaxKind.CloseBracketToken)
    ) {
      continue;
    }
    json += token.text;
  }
  return JSON.parse(json);
}

function isStaticStringToken(kind: SyntaxKind): boolean {
  return kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}

/** Extract static import, export-from, dynamic import(), and require() literal specifiers using the TS lexer. */
function extractStaticSpecifiers(sourceText: string): string[] {
  const scanner = createAstScanner(true, LanguageVariant.Standard, sourceText);
  const specifiers: string[] = [];
  let prevToken = SyntaxKind.Unknown;

  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; prevToken = token, token = scanner.scan()) {
    if (token === SyntaxKind.ImportKeyword && prevToken !== SyntaxKind.DotToken) {
      const next = scanner.scan();
      if (isStaticStringToken(next)) {
        specifiers.push(scanner.getTokenValue());
        token = next;
        continue;
      }
      if (next === SyntaxKind.OpenParenToken) {
        const arg = scanner.scan();
        if (isStaticStringToken(arg)) {
          const val = scanner.getTokenValue();
          const close = scanner.scan();
          if (close === SyntaxKind.CloseParenToken || close === SyntaxKind.CommaToken) {
            specifiers.push(val);
          }
          token = close;
          continue;
        }
        token = arg;
        continue;
      }
      if (next === SyntaxKind.DotToken) {
        token = next;
        continue;
      }
      // Static import declaration: advance until `from '...'` or `= require('...')` or statement boundary.
      let cur: SyntaxKind = next;
      while (cur !== SyntaxKind.EndOfFile && cur !== SyntaxKind.SemicolonToken) {
        if (cur === SyntaxKind.OpenBraceToken) {
          cur = scanner.scan();
          while (cur !== SyntaxKind.EndOfFile && cur !== SyntaxKind.CloseBraceToken) cur = scanner.scan();
          if (cur === SyntaxKind.CloseBraceToken) cur = scanner.scan();
          continue;
        }
        if (cur === SyntaxKind.FromKeyword) {
          const lit = scanner.scan();
          if (isStaticStringToken(lit)) specifiers.push(scanner.getTokenValue());
          cur = lit;
          break;
        }
        if (cur === SyntaxKind.EqualsToken) {
          const req = scanner.scan();
          if (
            req === SyntaxKind.RequireKeyword ||
            (req === SyntaxKind.Identifier && scanner.getTokenText() === 'require')
          ) {
            if (scanner.scan() === SyntaxKind.OpenParenToken) {
              const lit = scanner.scan();
              if (isStaticStringToken(lit)) specifiers.push(scanner.getTokenValue());
              cur = lit;
            }
          }
          break;
        }
        cur = scanner.scan();
      }
      token = cur;
      continue;
    }

    if (token === SyntaxKind.ExportKeyword && prevToken !== SyntaxKind.DotToken) {
      let next = scanner.scan();
      if (next === SyntaxKind.TypeKeyword) next = scanner.scan();
      if (next === SyntaxKind.AsteriskToken) {
        let cur = scanner.scan();
        if (cur === SyntaxKind.AsKeyword) {
          scanner.scan();
          cur = scanner.scan();
        }
        if (cur === SyntaxKind.FromKeyword) {
          const lit = scanner.scan();
          if (isStaticStringToken(lit)) specifiers.push(scanner.getTokenValue());
          cur = lit;
        }
        token = cur;
        continue;
      }
      if (next === SyntaxKind.OpenBraceToken) {
        let cur = scanner.scan();
        while (cur !== SyntaxKind.EndOfFile && cur !== SyntaxKind.CloseBraceToken) cur = scanner.scan();
        if (cur === SyntaxKind.CloseBraceToken) {
          const after = scanner.scan();
          if (after === SyntaxKind.FromKeyword) {
            const lit = scanner.scan();
            if (isStaticStringToken(lit)) specifiers.push(scanner.getTokenValue());
            token = lit;
            continue;
          }
          token = after;
          continue;
        }
        token = cur;
        continue;
      }
      token = next;
      continue;
    }

    if (
      prevToken !== SyntaxKind.DotToken &&
      (token === SyntaxKind.RequireKeyword || (token === SyntaxKind.Identifier && scanner.getTokenText() === 'require'))
    ) {
      const matched = scanner.lookAhead(() => {
        if (scanner.scan() !== SyntaxKind.OpenParenToken) return null;
        const arg = scanner.scan();
        if (!isStaticStringToken(arg)) return null;
        const value = scanner.getTokenValue();
        if (scanner.scan() !== SyntaxKind.CloseParenToken) return null;
        return value;
      });
      if (matched !== null) specifiers.push(matched);
    }
  }

  return specifiers;
}

interface ParsedManifest {
  manifest: string;
  member: string;
  name: string | null;
  dependencies: Set<string>;
  devDependencies: Set<string>;
  peerDependencies: Set<string>;
  optionalDependencies: Set<string>;
  scripts: Record<string, string>;
  raw: Record<string, unknown>;
}

function depKeys(record: unknown): Set<string> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return new Set();
  return new Set(Object.keys(record as Record<string, unknown>));
}

function readScripts(record: unknown): Record<string, string> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

function readManifest(directory: string, manifestPath: string): ParsedManifest {
  const raw = JSON.parse(readFileSync(resolve(directory, manifestPath), 'utf8')) as Record<string, unknown>;
  const member = posix.dirname(manifestPath) === '.' ? '' : posix.dirname(manifestPath);
  return {
    manifest: manifestPath,
    member,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : null,
    dependencies: depKeys(raw.dependencies),
    devDependencies: depKeys(raw.devDependencies),
    peerDependencies: depKeys(raw.peerDependencies),
    optionalDependencies: depKeys(raw.optionalDependencies),
    scripts: readScripts(raw.scripts),
    raw,
  };
}

function workspacePatternsIfPresent(directory: string): string[] | null {
  const rootManifest = resolve(directory, 'package.json');
  if (existsSync(rootManifest)) {
    try {
      const parsed = JSON.parse(readFileSync(rootManifest, 'utf8')) as { workspaces?: unknown };
      if (parsed && typeof parsed === 'object' && parsed.workspaces !== undefined) {
        const ws = parsed.workspaces as { packages?: unknown } | unknown;
        const patterns = ws && typeof ws === 'object' && !Array.isArray(ws) && 'packages' in ws ? ws.packages : ws;
        if (Array.isArray(patterns) && patterns.every((p) => typeof p === 'string')) return patterns;
      }
    } catch {
      return null;
    }
  }
  const pnpmPath = resolve(directory, 'pnpm-workspace.yaml');
  if (existsSync(pnpmPath)) {
    try {
      return parsePnpmWorkspacePackages(readFileSync(pnpmPath, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

function matchWorkspaceMember(patterns: readonly string[]): (member: string) => boolean {
  let excluded: string[] = [];
  let included: string[] = [];
  for (const entry of patterns) {
    const bangs = entry.length - entry.replace(/^!+/, '').length;
    const pattern = entry.slice(bangs).replace(/^\.?\/+/, '');
    if (!pattern) continue;
    if (bangs % 2 === 1) excluded.push(pattern);
    else {
      excluded = excluded.filter((exclusion) => !picomatch(exclusion, { posix: true })(pattern));
      included.push(pattern);
    }
  }
  for (const exclusion of excluded) {
    included = included.filter((pattern) => !picomatch(exclusion, { posix: true })(pattern));
  }
  if (!included.length) return () => false;
  const include = picomatch(
    included.map((pattern) => pattern.replaceAll('\\', '/').replace(/\/+$/, '')),
    { posix: true },
  );
  const exclude = excluded.length ? picomatch(excluded, { dot: true, posix: true }) : () => false;
  return (member) => include(member) && !exclude(member) && !exclude(member + '/');
}

function discoverManifests(directory: string): ParsedManifest[] {
  const paths: string[] = [];
  if (existsSync(resolve(directory, 'package.json'))) paths.push('package.json');
  const patterns = workspacePatternsIfPresent(directory);
  if (patterns?.length) {
    const selected = matchWorkspaceMember(patterns);
    const all = discover(directory, (name) => name === 'package.json').map((p) => portablePath(directory, p));
    for (const manifest of all) {
      if (manifest === 'package.json') continue;
      if (selected(posix.dirname(manifest))) paths.push(manifest);
    }
  }
  if (!paths.length) throw new Error('No package.json found in the scanned directory.');
  return [...new Set(paths)].sort(compare).map((manifestPath) => readManifest(directory, manifestPath));
}

function packageNameOf(specifier: string): { name: string | null; builtin: boolean } {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
    return { name: null, builtin: false };
  }
  if (isBuiltin(specifier)) return { name: null, builtin: true };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)) return { name: null, builtin: false };
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    if (parts.length < 2 || !parts[1]) return { name: null, builtin: false };
    return { name: `${parts[0]}/${parts[1]}`, builtin: false };
  }
  const slash = specifier.indexOf('/');
  return { name: slash === -1 ? specifier : specifier.slice(0, slash), builtin: false };
}

function typesPackageFor(name: string): string {
  if (name.startsWith('@')) {
    const [scope, pkg] = name.slice(1).split('/');
    return `@types/${scope}__${pkg}`;
  }
  return `@types/${name}`;
}

function addEvidence(map: Map<string, Set<string>>, pkgName: string, source: string): void {
  const existing = map.get(pkgName);
  if (existing) existing.add(source);
  else map.set(pkgName, new Set([source]));
}

const SHELL_BUILTINS = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'yarn',
  'bun',
  'bunx',
  'sh',
  'bash',
  'zsh',
  'git',
  'rm',
  'cp',
  'mv',
  'mkdir',
  'cat',
  'echo',
  'test',
  'env',
  'cd',
  'ls',
  'find',
  'grep',
  'sed',
  'awk',
  'curl',
  'chmod',
  'true',
  'false',
  'exit',
]);

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  npx: new Set(['-p', '--package', '-c', '--call', '--prefix', '--userconfig']),
  pnpx: new Set(['-p', '--package', '-c', '--call']),
  bunx: new Set(['-p', '--package']),
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  exec: new Set(['-p', '--package', '-c', '--call']),
};

function buildBinaryMap(directory: string, packageDir: string, declared: Set<string>): Map<string, Set<string>> {
  const bins = new Map<string, Set<string>>();
  const mapBin = (binName: string, pkgName: string) => {
    const existing = bins.get(binName);
    if (existing) existing.add(pkgName);
    else bins.set(binName, new Set([pkgName]));
  };

  for (const pkgName of declared) {
    if (pkgName.startsWith('@types/')) continue;
    const unscoped = pkgName.startsWith('@') ? (pkgName.split('/')[1] ?? '') : pkgName;
    let resolvedInstalledManifest = false;
    for (const nodeModulesRoot of [packageDir, directory]) {
      const pkgJsonPath = resolve(nodeModulesRoot, 'node_modules', ...pkgName.split('/'), 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      resolvedInstalledManifest = true;
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { bin?: unknown };
        if (typeof parsed.bin === 'string' && unscoped) {
          mapBin(unscoped, pkgName);
        } else if (parsed.bin && typeof parsed.bin === 'object' && !Array.isArray(parsed.bin)) {
          for (const binKey of Object.keys(parsed.bin as Record<string, unknown>)) {
            if (binKey) mapBin(binKey, pkgName);
          }
        }
        break;
      } catch {
        // Ignore unreadable dependency manifests.
      }
    }
    if (!resolvedInstalledManifest && !pkgName.startsWith('@') && unscoped && !SHELL_BUILTINS.has(unscoped)) {
      mapBin(unscoped, pkgName);
    }
  }

  for (const [binName, packages] of Object.entries(WELL_KNOWN_BINARIES)) {
    for (const pkgName of packages) {
      if (declared.has(pkgName)) mapBin(binName, pkgName);
    }
  }
  return bins;
}

function splitShellSegments(script: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushToken = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n' || ch === '\r') {
        pushSegment();
        continue;
      }
      if (ch === '|' || ch === '&') {
        if (script[i + 1] === ch) i++;
        pushSegment();
        continue;
      }
      if (/\s/.test(ch)) {
        pushToken();
        continue;
      }
    }
    current += ch;
  }
  pushSegment();
  return segments;
}

function extractCommandNames(script: string): string[] {
  const commands: string[] = [];
  for (const rawTokens of splitShellSegments(script)) {
    const tokens = rawTokens
      .map((token) => token.replace(/^\(+/, '').replace(/\)+$/, ''))
      .filter((token) => token.length > 0);
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i]!;
      if (token === '!' || token === '--') {
        i++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        i++;
        continue;
      }
      if (SCRIPT_WRAPPERS.has(token)) {
        const valueFlags = WRAPPER_VALUE_FLAGS[token];
        i++;
        while (i < tokens.length && tokens[i]!.startsWith('-')) {
          const flag = tokens[i]!;
          i++;
          if (valueFlags?.has(flag) && i < tokens.length) i++;
        }
        continue;
      }
      if ((token === 'npm' || token === 'pnpm' || token === 'yarn') && tokens[i + 1] === 'exec') {
        const valueFlags = WRAPPER_VALUE_FLAGS.exec;
        i += 2;
        while (i < tokens.length && tokens[i]!.startsWith('-')) {
          const flag = tokens[i]!;
          i++;
          if (valueFlags?.has(flag) && i < tokens.length) i++;
        }
        continue;
      }
      const base = token.replace(/^.*[/\\]/, '');
      if (base && !base.startsWith('-')) commands.push(base);
      break;
    }
  }
  return commands;
}

function resolveEslintCandidates(spec: string, kind: 'config' | 'plugin'): string[] {
  const prefix = kind === 'config' ? 'eslint-config-' : 'eslint-plugin-';
  const barePkg = kind === 'config' ? 'eslint-config' : 'eslint-plugin';
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    const scope = parts[0]!;
    const rest = parts[1];
    if (!rest) return [`${scope}/${barePkg}`];
    if (rest === barePkg || rest.startsWith(prefix)) return [`${scope}/${rest}`];
    return [`${scope}/${prefix}${rest}`, `${scope}/${barePkg}`, `${scope}/${rest}`];
  }
  const first = spec.split('/')[0]!;
  if (first.startsWith(prefix)) return [first];
  return [`${prefix}${first}`];
}

function collectScriptAndConfigEvidence(
  directory: string,
  manifest: ParsedManifest,
  declared: Set<string>,
): Map<string, Set<string>> {
  const evidence = new Map<string, Set<string>>();
  if (!declared.size) return evidence;

  const packageDir = manifest.member ? resolve(directory, manifest.member) : directory;
  const relPrefix = manifest.member ? `${manifest.member}/` : '';
  const binMap = buildBinaryMap(directory, packageDir, declared);

  const matchCommandString = (commandText: string, source: string) => {
    for (const cmd of extractCommandNames(commandText)) {
      const matched = binMap.get(cmd);
      if (!matched) continue;
      for (const pkgName of matched) addEvidence(evidence, pkgName, source);
    }
  };

  for (const [scriptName, scriptBody] of Object.entries(manifest.scripts)) {
    matchCommandString(scriptBody, `script:${scriptName}`);
  }

  // package.json#lint-staged commands
  const lintStaged = manifest.raw['lint-staged'];
  if (lintStaged && typeof lintStaged === 'object' && !Array.isArray(lintStaged)) {
    for (const value of Object.values(lintStaged as Record<string, unknown>)) {
      const cmds = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
      for (const cmd of cmds) {
        if (typeof cmd === 'string') matchCommandString(cmd, `${manifest.manifest}:lint-staged`);
      }
    }
  }

  // package.json#prettier plugins
  const prettierInline = manifest.raw.prettier;
  if (prettierInline && typeof prettierInline === 'object' && !Array.isArray(prettierInline)) {
    const plugins = (prettierInline as { plugins?: unknown }).plugins;
    if (Array.isArray(plugins)) {
      for (const plugin of plugins) {
        if (typeof plugin !== 'string') continue;
        const { name } = packageNameOf(plugin);
        if (name && declared.has(name)) addEvidence(evidence, name, `${manifest.manifest}:prettier`);
      }
    }
  }

  // package.json#eslintConfig
  const eslintInline = manifest.raw.eslintConfig;
  if (eslintInline && typeof eslintInline === 'object' && !Array.isArray(eslintInline)) {
    const cfg = eslintInline as { extends?: unknown; plugins?: unknown; parser?: unknown };
    if (typeof cfg.parser === 'string') {
      const { name } = packageNameOf(cfg.parser);
      if (name && declared.has(name)) addEvidence(evidence, name, `${manifest.manifest}:eslintConfig`);
    }
    const exts = typeof cfg.extends === 'string' ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends : [];
    for (const ext of exts) {
      if (typeof ext !== 'string') continue;
      if (ext.startsWith('eslint:')) continue;
      if (ext.startsWith('plugin:')) {
        const pluginSpec = ext.slice('plugin:'.length);
        const slashIdx = pluginSpec.lastIndexOf('/');
        const pluginName = slashIdx > 0 ? pluginSpec.slice(0, slashIdx) : pluginSpec;
        for (const candidate of resolveEslintCandidates(pluginName, 'plugin')) {
          if (declared.has(candidate)) addEvidence(evidence, candidate, `${manifest.manifest}:eslintConfig`);
        }
        continue;
      }
      const candidates = [...resolveEslintCandidates(ext, 'config')];
      const { name } = packageNameOf(ext);
      if (name) candidates.push(name);
      for (const candidate of candidates) {
        if (declared.has(candidate)) addEvidence(evidence, candidate, `${manifest.manifest}:eslintConfig`);
      }
    }
    if (Array.isArray(cfg.plugins)) {
      for (const plugin of cfg.plugins) {
        if (typeof plugin !== 'string') continue;
        const candidates = [...resolveEslintCandidates(plugin, 'plugin')];
        const { name } = packageNameOf(plugin);
        if (name) candidates.push(name);
        for (const candidate of candidates) {
          if (declared.has(candidate)) addEvidence(evidence, candidate, `${manifest.manifest}:eslintConfig`);
        }
      }
    }
  }

  // Root/package directory config files (JS/TS configs, tsconfig*.json, .prettierrc*, .changeset/config.json)
  let entries: string[] = [];
  try {
    entries = readdirSync(packageDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort(compare);
  } catch {
    entries = [];
  }

  for (const name of entries) {
    const fullPath = resolve(packageDir, name);
    const relPath = `${relPrefix}${name}`;
    if (JS_CONFIG_PATTERN.test(name)) {
      try {
        for (const specifier of extractStaticSpecifiers(readFileSync(fullPath, 'utf8'))) {
          const { name: pkgName } = packageNameOf(specifier);
          if (pkgName && declared.has(pkgName)) addEvidence(evidence, pkgName, relPath);
        }
      } catch {
        // Ignore unreadable config files.
      }
      continue;
    }
    if (/^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(name)) {
      try {
        const cfg = parseJsonc(readFileSync(fullPath, 'utf8')) as
          { extends?: unknown; compilerOptions?: { types?: unknown } } | undefined;
        if (!cfg || typeof cfg !== 'object') continue;
        const exts = typeof cfg.extends === 'string' ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends : [];
        for (const ext of exts) {
          if (typeof ext !== 'string') continue;
          const { name: pkgName } = packageNameOf(ext);
          if (pkgName && declared.has(pkgName)) addEvidence(evidence, pkgName, `${relPath}:extends`);
        }
        const types = cfg.compilerOptions?.types;
        if (Array.isArray(types)) {
          for (const typeEntry of types) {
            if (typeof typeEntry !== 'string') continue;
            const { name: pkgName } = packageNameOf(typeEntry);
            const candidates = new Set<string>([typeEntry, typesPackageFor(typeEntry)]);
            if (pkgName) {
              candidates.add(pkgName);
              candidates.add(typesPackageFor(pkgName));
            }
            for (const candidate of candidates) {
              if (declared.has(candidate)) addEvidence(evidence, candidate, `${relPath}:types`);
            }
          }
        }
      } catch {
        // Ignore malformed tsconfig files.
      }
      continue;
    }
    if (name === '.prettierrc' || name === '.prettierrc.json') {
      try {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as { plugins?: unknown };
        if (Array.isArray(parsed.plugins)) {
          for (const plugin of parsed.plugins) {
            if (typeof plugin !== 'string') continue;
            const { name: pkgName } = packageNameOf(plugin);
            if (pkgName && declared.has(pkgName)) addEvidence(evidence, pkgName, `${relPath}:plugins`);
          }
        }
      } catch {
        // Ignore non-JSON .prettierrc files.
      }
    }
  }

  const changesetConfig = resolve(packageDir, '.changeset/config.json');
  if (existsSync(changesetConfig)) {
    try {
      const parsed = JSON.parse(readFileSync(changesetConfig, 'utf8')) as { changelog?: unknown };
      const changelogSpec =
        typeof parsed.changelog === 'string'
          ? parsed.changelog
          : Array.isArray(parsed.changelog) && typeof parsed.changelog[0] === 'string'
            ? parsed.changelog[0]
            : null;
      if (changelogSpec) {
        const { name: pkgName } = packageNameOf(changelogSpec);
        if (pkgName && declared.has(pkgName)) {
          addEvidence(evidence, pkgName, `${relPrefix}.changeset/config.json:changelog`);
        }
      }
    } catch {
      // Ignore unreadable changeset config.
    }
  }

  return evidence;
}

export interface DependencyAuditOptions {
  /** Optional custom scope glob overrides matching scan options (for files with no local declarations or references). */
  scopes?: ScanOptions['scopes'];
}

/**
 * Audit external package imports in an inventory against `package.json` manifests (root and workspaces).
 * Reports unlisted imports, production runtime imports of devDependencies, and declared packages with no static source imports.
 */
export function dependencyAudit(
  directory: string,
  inventory: Inventory,
  options?: DependencyAuditOptions,
): DependencyAuditReport {
  const manifests = discoverManifests(directory);
  const byMember = new Map(manifests.map((m) => [m.member, m]));
  const workspacePackageNames = new Set(manifests.flatMap((m) => (m.name ? [m.name] : [])));
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));

  const fallbackRules = fileRules(options?.scopes ? { scopes: options.scopes } : {});
  const fileScopes = new Map<string, Scope>();
  for (const symbol of inventory.symbols) {
    if (!fileScopes.has(symbol.location.file)) fileScopes.set(symbol.location.file, symbol.scope);
  }
  for (const ref of inventory.references) {
    if (!fileScopes.has(ref.location.file)) fileScopes.set(ref.location.file, ref.scope);
  }
  const scopeForFile = (file: string): Scope => fileScopes.get(file) ?? fallbackRules.scope(file);

  function ownerOf(file: string): ParsedManifest | undefined {
    let dir = posix.dirname(file);
    while (dir && dir !== '.') {
      const match = byMember.get(dir);
      if (match) return match;
      const parent = posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return byMember.get('');
  }

  const rootManifest = byMember.get('');
  const usageByManifest = new Map<string, Map<string, DependencyUsageSite[]>>();
  const builtinsByManifest = new Map<string, boolean>();
  for (const m of manifests) {
    usageByManifest.set(m.manifest, new Map());
    builtinsByManifest.set(m.manifest, false);
  }

  for (const dep of inventory.modules) {
    if (!analyzed.has(dep.location.file)) continue;
    const owner = ownerOf(dep.location.file);
    if (!owner) continue;
    const { name, builtin } = packageNameOf(dep.specifier);
    if (builtin) {
      builtinsByManifest.set(owner.manifest, true);
      continue;
    }
    if (!name) continue;
    // Skip self-references (package importing its own name via exports).
    if (owner.name && name === owner.name) continue;
    // Skip tsconfig path aliases resolving to analyzed in-repo files unless they name a workspace package or declared dep.
    if (dep.resolvedFile && analyzed.has(dep.resolvedFile)) {
      const targetOwner = ownerOf(dep.resolvedFile);
      if (targetOwner?.manifest === owner.manifest) continue;
      const declaredAnywhere =
        owner.dependencies.has(name) ||
        owner.devDependencies.has(name) ||
        owner.peerDependencies.has(name) ||
        owner.optionalDependencies.has(name);
      if (!declaredAnywhere && !workspacePackageNames.has(name)) continue;
    }

    const site: DependencyUsageSite = {
      specifier: dep.specifier,
      location: dep.location,
      typeOnly: dep.typeOnly,
      scope: scopeForFile(dep.location.file),
    };
    const pkgUsage = usageByManifest.get(owner.manifest)!;
    const list = pkgUsage.get(name);
    if (list) list.push(site);
    else pkgUsage.set(name, [site]);
  }

  const packages: PackageDependencyAudit[] = [];
  for (const m of manifests) {
    const pkgUsage = usageByManifest.get(m.manifest)!;
    const usedNames = new Set<string>(pkgUsage.keys());
    const usedTypes = new Set<string>();
    if (builtinsByManifest.get(m.manifest)) usedTypes.add('@types/node');
    for (const name of usedNames) usedTypes.add(typesPackageFor(name));

    const declaredRuntime = (name: string) =>
      m.dependencies.has(name) || m.peerDependencies.has(name) || m.optionalDependencies.has(name);
    const declaredInRoot = (name: string) =>
      rootManifest &&
      rootManifest.manifest !== m.manifest &&
      (rootManifest.dependencies.has(name) ||
        rootManifest.devDependencies.has(name) ||
        rootManifest.peerDependencies.has(name) ||
        rootManifest.optionalDependencies.has(name));

    const unlisted: UnlistedDependency[] = [];
    const devInProduction: DevInProductionDependency[] = [];

    for (const name of [...pkgUsage.keys()].sort(compare)) {
      const sites = [...pkgUsage.get(name)!].sort(
        (a, b) => compare(a.location.file, b.location.file) || a.location.start - b.location.start,
      );
      const declaredHere = declaredRuntime(name) || m.devDependencies.has(name);
      if (!declaredHere) {
        const onlyNonProd = sites.every((site) => site.scope !== 'production' || site.typeOnly);
        if (!(onlyNonProd && declaredInRoot(name))) {
          unlisted.push({ name, sites });
        }
      } else if (!declaredRuntime(name) && m.devDependencies.has(name)) {
        const prodRuntimeSites = sites.filter((site) => site.scope === 'production' && !site.typeOnly);
        if (prodRuntimeSites.length) {
          devInProduction.push({ name, sites: prodRuntimeSites });
        }
      }
    }

    const declaredAll = new Set<string>([...m.dependencies, ...m.optionalDependencies, ...m.devDependencies]);
    const externalEvidence = collectScriptAndConfigEvidence(directory, m, declaredAll);
    const noStaticImports: DeclaredDependencyWithoutImports[] = [];
    const referencedOutsideImports: ExternalDependencyReference[] = [];
    const sections: readonly ('dependencies' | 'devDependencies' | 'optionalDependencies')[] = [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
    ];
    for (const section of sections) {
      for (const name of [...m[section]].sort(compare)) {
        if (usedNames.has(name) || usedTypes.has(name)) continue;
        const sources = externalEvidence.get(name);
        if (sources?.size) {
          referencedOutsideImports.push({ name, section, sources: [...sources].sort(compare) });
          continue;
        }
        noStaticImports.push({ name, section });
      }
    }
    noStaticImports.sort((a, b) => compare(a.section, b.section) || compare(a.name, b.name));
    referencedOutsideImports.sort((a, b) => compare(a.section, b.section) || compare(a.name, b.name));

    packages.push({
      manifest: m.manifest,
      name: m.name,
      unlisted,
      devInProduction,
      noStaticImports,
      ...(referencedOutsideImports.length ? { referencedOutsideImports } : {}),
    });
  }

  return {
    schemaVersion: 1,
    kind: 'dependency-audit',
    snapshotId: inventory.snapshotId,
    completeness: inventory.completeness,
    diagnostics: inventory.diagnostics,
    packages,
    limitations: LIMITATIONS,
  };
}

/** Render a dependency audit report as concise terminal summary text. */
export function depsText(report: DependencyAuditReport): string {
  const lines: string[] = [];
  for (const pkg of report.packages) {
    const title = pkg.name ? `${pkg.manifest} (${pkg.name})` : pkg.manifest;
    lines.push(title);
    if (
      !pkg.unlisted.length &&
      !pkg.devInProduction.length &&
      !pkg.noStaticImports.length &&
      !pkg.referencedOutsideImports?.length
    ) {
      lines.push('  No dependency findings.');
      continue;
    }
    if (pkg.unlisted.length) {
      lines.push('  Unlisted dependencies:');
      for (const item of pkg.unlisted) {
        const first = item.sites[0]!;
        lines.push(
          `    - ${item.name} (${item.sites.length} import${item.sites.length === 1 ? '' : 's'}, first at ${first.location.file}:${first.location.line})`,
        );
      }
    }
    if (pkg.devInProduction.length) {
      lines.push('  devDependencies imported in production:');
      for (const item of pkg.devInProduction) {
        const first = item.sites[0]!;
        lines.push(
          `    - ${item.name} (${item.sites.length} import${item.sites.length === 1 ? '' : 's'}, first at ${first.location.file}:${first.location.line})`,
        );
      }
    }
    if (pkg.noStaticImports.length) {
      lines.push('  Declared with no static source imports found:');
      for (const item of pkg.noStaticImports) {
        lines.push(`    - ${item.name} [${item.section}]`);
      }
    }
    if (pkg.referencedOutsideImports?.length) {
      lines.push('  Referenced in scripts or config (no static source imports):');
      for (const item of pkg.referencedOutsideImports) {
        lines.push(`    - ${item.name} [${item.section}] (${item.sources.join(', ')})`);
      }
    }
  }
  if (report.baseline) {
    lines.push(`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`);
  }
  lines.push(`Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`);
  lines.push(...report.limitations);
  return lines.join('\n') + '\n';
}

/** Render a dependency audit report as Markdown with escaped source strings. */
export function depsMarkdown(report: DependencyAuditReport): string {
  const lines = [
    '# Dependency audit',
    '',
    `Snapshot: ${report.snapshotId}`,
    '',
    ...(report.baseline
      ? [`Baseline: ${report.baseline.snapshotId} (${report.baseline.suppressed} suppressed)`, '']
      : []),
    `Analysis: ${report.completeness}; ${report.diagnostics.length} diagnostics`,
    '',
  ];
  for (const pkg of report.packages) {
    const title = pkg.name
      ? `${escapeMarkdown(pkg.manifest)} (${escapeMarkdown(pkg.name)})`
      : escapeMarkdown(pkg.manifest);
    lines.push(`## ${title}`, '');
    if (
      !pkg.unlisted.length &&
      !pkg.devInProduction.length &&
      !pkg.noStaticImports.length &&
      !pkg.referencedOutsideImports?.length
    ) {
      lines.push('No dependency findings.', '');
      continue;
    }
    if (pkg.unlisted.length) {
      lines.push('### Unlisted dependencies', '');
      for (const item of pkg.unlisted) {
        const sites = item.sites.map((s) => `${escapeMarkdown(s.location.file)}:${s.location.line}`).join(', ');
        lines.push(`- ${escapeMarkdown(item.name)} (${sites})`);
      }
      lines.push('');
    }
    if (pkg.devInProduction.length) {
      lines.push('### devDependencies imported in production', '');
      for (const item of pkg.devInProduction) {
        const sites = item.sites.map((s) => `${escapeMarkdown(s.location.file)}:${s.location.line}`).join(', ');
        lines.push(`- ${escapeMarkdown(item.name)} (${sites})`);
      }
      lines.push('');
    }
    if (pkg.noStaticImports.length) {
      lines.push('### Declared with no static source imports found', '');
      for (const item of pkg.noStaticImports) {
        lines.push(`- ${escapeMarkdown(item.name)} (${item.section})`);
      }
      lines.push('');
    }
    if (pkg.referencedOutsideImports?.length) {
      lines.push('### Referenced in scripts or config', '');
      for (const item of pkg.referencedOutsideImports) {
        lines.push(`- ${escapeMarkdown(item.name)} (${item.section}): ${item.sources.map(escapeMarkdown).join(', ')}`);
      }
      lines.push('');
    }
  }
  lines.push('## Analysis boundaries', '', ...report.limitations.map((item) => `- ${item}`), '');
  return lines.join('\n');
}
