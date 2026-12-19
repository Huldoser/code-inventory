import { JsxEmit } from 'typescript/sync';
import type { Inventory } from './model.ts';
import { loadProjects } from './projects.ts';
import type { Project } from './projects.ts';
import { discover, normalizePath, portablePath, sfcExtension } from './discovery.ts';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import picomatch from 'picomatch/posix.js';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';

const BUNDLER_SRC_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const TS_SRC_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const BUNDLED_DIR_TARGET = /^(?:dist|build|lib|out)\/(.+)\.(?:js|mjs|cjs)$/;
const BUNDLED_FORMAT_SUBDIR = /^(?:esm|cjs|es|mjs)\/(.+)$/;
const ROOT_COMPILED_TARGET = /^(.+)\.(?:js|mjs|cjs)$/;
const RUNTIME_CODE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

function isNonCodeAsset(target: string, resolvedPath: string, analyzed: ReadonlySet<string>): boolean {
  if (/\.d\.[cm]?ts$/i.test(target)) return true;
  if (sfcExtension.test(target)) {
    if (target.includes('*')) return false;
    return !analyzed.has(resolvedPath);
  }
  const ext = posix.extname(target);
  return ext.length > 0 && !RUNTIME_CODE_EXTENSION.test(target);
}

function collectMatchingSources(
  pkgPrefix: string,
  relBase: string,
  extensions: readonly string[],
  analyzed: Set<string>,
  out: Set<string>,
): void {
  for (const ext of extensions) {
    const candidate = `${pkgPrefix}${relBase}${ext}`;
    if (analyzed.has(candidate)) out.add(candidate);
  }
}

/**
 * Deterministic, unambiguous bundler-convention fallback when TypeScript output mapping yields no
 * analyzed source (for example with tsup, unbuild, rollup, tsdown, or `noEmit: true`).
 * Accepts a match only when exactly one analyzed source file corresponds to the compiled target.
 */
function bundlerSourceFallback(file: string, member: string, analyzed: Set<string>): string | null {
  const pkgPrefix = member ? member + '/' : '';
  if (member && !file.startsWith(pkgPrefix)) return null;
  const relFromPkg = member ? file.slice(pkgPrefix.length) : file;

  const dirMatch = BUNDLED_DIR_TARGET.exec(relFromPkg);
  if (dirMatch) {
    const rel = dirMatch[1]!;
    const primary = new Set<string>();
    collectMatchingSources(pkgPrefix, `src/${rel}`, BUNDLER_SRC_EXTENSIONS, analyzed, primary);
    if (primary.size > 0) return primary.size === 1 ? [...primary][0]! : null;

    const secondary = new Set<string>();
    collectMatchingSources(pkgPrefix, `src/${rel}/index`, BUNDLER_SRC_EXTENSIONS, analyzed, secondary);
    collectMatchingSources(pkgPrefix, rel, TS_SRC_EXTENSIONS, analyzed, secondary);
    const formatMatch = BUNDLED_FORMAT_SUBDIR.exec(rel);
    if (formatMatch) {
      const inner = formatMatch[1]!;
      collectMatchingSources(pkgPrefix, `src/${inner}`, BUNDLER_SRC_EXTENSIONS, analyzed, secondary);
      collectMatchingSources(pkgPrefix, `src/${inner}/index`, BUNDLER_SRC_EXTENSIONS, analyzed, secondary);
    }
    return secondary.size === 1 ? [...secondary][0]! : null;
  }

  const rootMatch = ROOT_COMPILED_TARGET.exec(relFromPkg);
  if (rootMatch) {
    const rel = rootMatch[1]!;
    const primary = new Set<string>();
    collectMatchingSources(pkgPrefix, rel, TS_SRC_EXTENSIONS, analyzed, primary);
    if (primary.size > 0) return primary.size === 1 ? [...primary][0]! : null;

    if (!rel.startsWith('src/')) {
      const secondary = new Set<string>();
      collectMatchingSources(pkgPrefix, `src/${rel}`, BUNDLER_SRC_EXTENSIONS, analyzed, secondary);
      return secondary.size === 1 ? [...secondary][0]! : null;
    }
  }

  return null;
}

function collectBundlerPatternTargets(
  directory: string,
  patterns: readonly ExportPattern[],
  member: string,
  analyzed: Set<string>,
  compilerSources: Map<string, Set<string>>,
): Set<string> {
  const pkgPrefix = member ? member + '/' : '';
  const candidateSources = new Map<string, Set<string>>();

  function record(virtualOut: string, sourceFile: string): void {
    if (compilerSources.has(virtualOut) || analyzed.has(virtualOut)) return;
    const set = candidateSources.get(virtualOut) ?? new Set<string>();
    set.add(sourceFile);
    candidateSources.set(virtualOut, set);
  }

  const seenSpecs = new Set<string>();
  for (const { target } of patterns) {
    if (member && !target.startsWith(pkgPrefix)) continue;
    const relTarget = member ? target.slice(pkgPrefix.length) : target;
    const dirMatch = BUNDLED_DIR_TARGET.exec(relTarget);
    if (dirMatch) {
      const outDir = relTarget.slice(0, relTarget.indexOf('/'));
      const ext = posix.extname(relTarget);
      const specKey = `dir:${outDir}:${ext}`;
      if (seenSpecs.has(specKey)) continue;
      seenSpecs.add(specKey);
      const srcPrefix = `${pkgPrefix}src/`;
      for (const sourceFile of analyzed) {
        if (!sourceFile.startsWith(srcPrefix)) continue;
        if (!ownsPackageFile(directory, member, sourceFile)) continue;
        const relSrc = sourceFile.slice(srcPrefix.length);
        const srcExt = posix.extname(relSrc);
        if (!BUNDLER_SRC_EXTENSIONS.includes(srcExt as (typeof BUNDLER_SRC_EXTENSIONS)[number])) continue;
        const base = relSrc.slice(0, -srcExt.length);
        record(`${pkgPrefix}${outDir}/${base}${ext}`, sourceFile);
      }
      continue;
    }
    const rootMatch = ROOT_COMPILED_TARGET.exec(relTarget);
    if (rootMatch) {
      const ext = posix.extname(relTarget);
      const specKey = `root:${ext}`;
      if (seenSpecs.has(specKey)) continue;
      seenSpecs.add(specKey);
      for (const sourceFile of analyzed) {
        if (member && !sourceFile.startsWith(pkgPrefix)) continue;
        if (!ownsPackageFile(directory, member, sourceFile)) continue;
        const relSrc = member ? sourceFile.slice(pkgPrefix.length) : sourceFile;
        const srcExt = posix.extname(relSrc);
        if (!TS_SRC_EXTENSIONS.includes(srcExt as (typeof TS_SRC_EXTENSIONS)[number])) continue;
        const base = relSrc.slice(0, -srcExt.length);
        record(`${pkgPrefix}${base}${ext}`, sourceFile);
      }
    }
  }

  const unambiguous = new Set<string>();
  for (const [virtualOut, mapped] of candidateSources) {
    if (mapped.size === 1) unambiguous.add(virtualOut);
  }
  return unambiguous;
}

/** Node substitutes the same nonempty subpath for every star in a target, including across directories. */
function capture(parts: string[], path: string): string | null {
  if (!path.startsWith(parts[0]!)) return null;
  const literals = parts.reduce((length, part) => length + part.length, 0);
  const length = (path.length - literals) / (parts.length - 1);
  if (length < 1 || !Number.isInteger(length)) return null;
  const value = path.slice(parts[0]!.length, parts[0]!.length + length);
  return parts.join(value) === path ? value : null;
}

export type EntryOrigin = { file: string; manifest: string; field: string };

type ExportPattern = { key: string; target: string };

function* expandPatterns(
  patterns: ExportPattern[],
  subpaths: string[],
  candidates: Set<string>,
  allowUnmatched: boolean,
) {
  const exact = new Set(subpaths.filter((key) => !key.includes('*')));
  // Node selects the longest prefix first, then the longest complete pattern.
  const wildcardKeys = subpaths
    .filter((key) => key.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length);
  const allKeys = wildcardKeys.map((key) => ({ key, parts: key.split('*') }));
  if (!allowUnmatched && allKeys.some(({ parts }) => parts.length !== 2)) {
    throw new Error('An export subpath pattern must contain one star.');
  }
  const keys = allKeys.filter(({ parts }) => parts.length === 2);
  for (const { key, target } of patterns) {
    if (key.split('*').length !== 2) continue;
    const parts = target.split('*');
    let matched = false;
    for (const path of candidates) {
      const value = capture(parts, path);
      if (value === null) continue;
      matched = true;
      const subpath = key.replaceAll('*', () => value);
      if (exact.has(subpath)) continue;
      const winner = keys.find(({ parts }) => capture(parts, subpath) !== null);
      if (winner?.key === key) yield { path, key };
    }
    if (!matched && !allowUnmatched)
      throw new Error(
        'No analyzed source or compiler output matches package target: ' +
          target +
          '. Select the build config with --project or use --entry.',
      );
  }
}

/** Collect explicit runtime entry files from one package, across its declared conditions. */
export function packageEntries(directory: string, inventory: Inventory): string[] {
  return [...new Set(manifestEntries(directory, inventory, '', false).map((origin) => origin.file))].sort();
}

function workspacePatterns(directory: string, hasRootManifest: boolean): string[] {
  if (hasRootManifest) {
    const root = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
    if (root && typeof root === 'object' && root.workspaces !== undefined) {
      const patterns: unknown = root.workspaces?.packages ?? root.workspaces;
      if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === 'string')) {
        throw new Error('Expected an npm workspaces array in package.json.');
      }
      return patterns;
    }
  }
  const pnpmWorkspacePath = resolve(directory, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWorkspacePath)) {
    return parsePnpmWorkspacePackages(readFileSync(pnpmWorkspacePath, 'utf8'));
  }
  throw new Error('Expected a workspaces array in package.json or a packages list in pnpm-workspace.yaml.');
}

export function workspaceEntries(directory: string, inventory: Inventory): EntryOrigin[] {
  const hasRootManifest = existsSync(resolve(directory, 'package.json'));
  const patterns = workspacePatterns(directory, hasRootManifest);
  let cachedProjects: Project[] | undefined;
  const getProjects = () => (cachedProjects ??= loadProjects(directory, inventory.config.entries).ordered);
  const entries = hasRootManifest ? manifestEntries(directory, inventory, '', true, getProjects) : [];
  const manifests = discover(directory, (name) => name === 'package.json').map((path) => portablePath(directory, path));
  const selected = workspaceMatcher(patterns);
  for (const manifest of manifests) {
    if (manifest === 'package.json') continue;
    const member = posix.dirname(manifest);
    if (selected(member)) {
      entries.push(...manifestEntries(directory, inventory, member, true, getProjects));
    }
  }
  if (!entries.length) throw new Error('No explicit runtime entries found in the selected workspaces.');
  return entries;
}

/**
 * Select workspace folders as npm does (@npmcli/map-workspaces). A pattern with an odd number of leading `!` excludes
 * the folders it matches, including dot folders. An including pattern cancels the exclusions listed before it that
 * match the pattern itself. Including patterns match folders, and their `*` and `**` skip dot folders unless the
 * pattern names them.
 */
function workspaceMatcher(patterns: readonly string[]): (member: string) => boolean {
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

function ownsPackageFile(directory: string, member: string, file: string): boolean {
  if (member && !file.startsWith(member + '/')) return false;
  let current = posix.dirname(file);
  const rootDir = member || '.';
  while (current !== rootDir && current !== '.' && current !== '') {
    if (existsSync(resolve(directory, current, 'package.json'))) return false;
    const parent = posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return true;
}

function collectReferencedImports(
  directory: string,
  inventory: Inventory,
  member: string,
  importsMap: Record<string, unknown>,
  analyzed: Set<string>,
  remember: (path: string, field: string) => void,
  resilient: boolean,
): void {
  const keys = Object.keys(importsMap).filter((key) => key.startsWith('#'));
  if (!keys.length) return;
  const allWildcardKeys = keys
    .filter((key) => key.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
    .map((key) => ({ key, parts: key.split('*') }));
  if (!resilient && allWildcardKeys.some(({ parts }) => parts.length !== 2)) {
    throw new Error('An import subpath pattern must contain one star.');
  }
  const wildcardKeys = allWildcardKeys.filter(({ parts }) => parts.length === 2);
  const referenced = new Set<string>();
  for (const dep of inventory.modules) {
    if (dep.typeOnly || !dep.specifier.startsWith('#')) continue;
    if (!analyzed.has(dep.location.file)) continue;
    if (!ownsPackageFile(directory, member, dep.location.file)) continue;
    referenced.add(dep.specifier);
  }
  if (!referenced.size) return;

  function addImportTarget(target: unknown, key: string, captured: string | null): void {
    if (typeof target !== 'string' || !target) {
      if (resilient) return;
      throw new Error('Package entry requires an explicit local source path. Use --entry to select it.');
    }
    // Node #imports may point to external bare package specifiers; skip non-local targets.
    if (!target.startsWith('./')) return;
    if (
      (target.includes('*') && captured === null) ||
      posix.isAbsolute(target) ||
      target.includes('\\') ||
      target.split('/').includes('..')
    ) {
      if (resilient) return;
      throw new Error('Package entry requires an explicit local source path. Use --entry to select it.');
    }
    const substituted = captured === null ? target : target.replaceAll('*', () => captured);
    const joined = posix.join(member, substituted);
    if (isNonCodeAsset(substituted, joined, analyzed)) return;
    remember(joined, 'imports[' + key + ']');
  }

  function collectTarget(target: unknown, key: string, captured: string | null): void {
    if (target === null) return;
    if (Array.isArray(target)) {
      for (const item of target) collectTarget(item, key, captured);
    } else if (typeof target === 'object') {
      for (const [condition, value] of Object.entries(target)) {
        if (condition !== 'types' && !condition.startsWith('types@')) collectTarget(value, key, captured);
      }
    } else {
      addImportTarget(target, key, captured);
    }
  }

  for (const specifier of [...referenced].sort()) {
    if (Object.prototype.hasOwnProperty.call(importsMap, specifier)) {
      collectTarget(importsMap[specifier], specifier, null);
      continue;
    }
    for (const { key, parts } of wildcardKeys) {
      const value = capture(parts, specifier);
      if (value !== null) {
        collectTarget(importsMap[key], key, value);
        break;
      }
    }
  }
}

function commonSourceRoot(project: Project): string {
  if (project.options.rootDir) return normalizePath(project.options.rootDir);
  if (project.options.composite && project.path) return posix.dirname(normalizePath(project.path));
  const dirs = [...project.files]
    .filter((file) => !/\.d\.[cm]?ts$/i.test(file))
    .map((file) => posix.dirname(normalizePath(file)));
  if (!dirs.length) return project.path ? posix.dirname(normalizePath(project.path)) : '';
  const caseInsensitive = process.platform === 'win32';
  const parts = dirs.map((dir) => dir.split('/'));
  const first = parts[0]!;
  let commonLen = first.length;
  for (let i = 1; i < parts.length; i++) {
    const cur = parts[i]!;
    const limit = Math.min(commonLen, cur.length);
    let j = 0;
    while (j < limit) {
      const a = caseInsensitive ? first[j]!.toLowerCase() : first[j]!;
      const b = caseInsensitive ? cur[j]!.toLowerCase() : cur[j]!;
      if (a !== b) break;
      j++;
    }
    commonLen = j;
  }
  const joined = first.slice(0, commonLen).join('/');
  return joined || (first[0] === '' ? '/' : '');
}

function outputFileNamesForSource(project: Project, input: string, sourceRoot: string): string[] {
  if (/\.d\.[cm]?ts$/i.test(input)) return [];
  const options = project.options;
  const ext = posix.extname(input).toLowerCase();
  let outExt: string | null = null;
  if (ext === '.mts') outExt = '.mjs';
  else if (ext === '.cts') outExt = '.cjs';
  else if (ext === '.tsx') outExt = options.jsx === JsxEmit.Preserve ? '.jsx' : '.js';
  else if (ext === '.ts') outExt = '.js';
  else if (ext === '.jsx') {
    if (options.allowJs || options.checkJs) outExt = options.jsx === JsxEmit.Preserve ? '.jsx' : '.js';
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    if (options.allowJs || options.checkJs) outExt = ext;
  }
  if (!outExt) return [];
  const normalizedInput = normalizePath(input);
  const replaced = normalizedInput.slice(0, -ext.length) + outExt;
  if (options.outDir) {
    const outDir = normalizePath(options.outDir);
    const rel = sourceRoot ? posix.relative(sourceRoot, replaced) : posix.basename(replaced);
    return [posix.join(outDir, rel)];
  }
  if (replaced === normalizedInput) return [];
  return [replaced];
}

function manifestEntries(
  directory: string,
  inventory: Inventory,
  member: string,
  resilient: boolean,
  getProjects?: () => Project[],
): EntryOrigin[] {
  const manifestPath = posix.join(member, 'package.json');
  const manifest = JSON.parse(readFileSync(resolve(directory, manifestPath), 'utf8'));
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
  const files = new Map<string, Set<string>>();
  function remember(path: string, field: string) {
    const fields = files.get(path) ?? new Set<string>();
    fields.add(field);
    files.set(path, fields);
  }
  const patterns: ExportPattern[] = [];
  const exports = manifest.exports;
  const subpaths =
    exports && typeof exports === 'object' && Object.keys(exports).some((key) => key.startsWith('.'))
      ? Object.keys(exports)
      : [];
  function add(target: unknown, field: string, key = ''): void {
    if (
      typeof target !== 'string' ||
      !target ||
      (target.includes('*') && !key.includes('*')) ||
      posix.isAbsolute(target) ||
      target.includes('\\') ||
      target.split('/').includes('..')
    ) {
      if (resilient) return;
      throw new Error('Package entry requires an explicit local source path. Use --entry to select it.');
    }
    const path = posix.join(member, target);
    if (isNonCodeAsset(target, path, analyzed)) return;
    if (path.includes('*')) patterns.push({ key, target: path });
    else remember(path, field);
  }
  function collect(target: unknown, key = ''): void {
    if (target === null) return;
    if (Array.isArray(target)) {
      for (const item of target) collect(item, key);
    } else if (typeof target === 'object') {
      for (const [condition, value] of Object.entries(target)) {
        if (condition !== 'types' && !condition.startsWith('types@')) collect(value, key);
      }
    } else add(target, key ? 'exports[' + key + ']' : 'exports', key);
  }
  if (subpaths.length) {
    for (const key of subpaths) collect(exports[key], key);
  } else if ('exports' in manifest) {
    collect(exports);
  } else {
    if ('main' in manifest) add(manifest.main, 'main');
    if ('module' in manifest) add(manifest.module, 'module');
  }
  if (typeof manifest.bin === 'string') add(manifest.bin, 'bin');
  else if (manifest.bin) Object.entries(manifest.bin).forEach(([name, target]) => add(target, 'bin.' + name));
  if (manifest.imports && typeof manifest.imports === 'object' && !Array.isArray(manifest.imports)) {
    collectReferencedImports(directory, inventory, member, manifest.imports, analyzed, remember, resilient);
  }
  if (!patterns.length) {
    if (!files.size && resilient) return [];
    if (!files.size) throw new Error('No explicit package entries. Select a source file with --entry.');
  }
  const sources = new Map<string, Set<string>>();
  for (const project of patterns.length || [...files.keys()].some((file) => !analyzed.has(file))
    ? (getProjects?.() ?? loadProjects(directory, inventory.config.entries).ordered)
    : []) {
    if (!project.path || project.options.noEmit || project.options.emitDeclarationOnly) continue;
    const sourceRoot = commonSourceRoot(project);
    for (const input of project.files) {
      const source = portablePath(directory, input);
      if (!analyzed.has(source)) continue;
      for (const output of outputFileNamesForSource(project, input, sourceRoot)) {
        const path = portablePath(directory, output);
        if (!files.has(path) && !(patterns.length && /\.(?:[cm]?js|jsx)$/.test(path))) continue;
        const candidates = sources.get(path) ?? new Set<string>();
        candidates.add(source);
        sources.set(path, candidates);
      }
    }
  }
  if (patterns.length) {
    const bundlerTargets = collectBundlerPatternTargets(directory, patterns, member, analyzed, sources);
    for (const { path, key } of expandPatterns(
      patterns,
      subpaths,
      new Set([...analyzed, ...sources.keys(), ...bundlerTargets]),
      resilient,
    ))
      remember(path, 'exports[' + key + ']');
    if (!files.size) {
      if (resilient) return [];
      throw new Error('No analyzed files are exposed by these package entries.');
    }
  }
  const roots: EntryOrigin[] = [];
  const seenOrigins = new Set<string>();
  for (const [file, fields] of files) {
    let source: string | null = file;
    if (!analyzed.has(file)) {
      const candidates = [...(sources.get(file) ?? [])];
      if (candidates.length === 1) {
        source = candidates[0]!;
      } else if (candidates.length === 0) {
        source = bundlerSourceFallback(file, member, analyzed);
      } else {
        source = null;
      }
      if (!source) {
        if (resilient) continue;
        throw new Error(
          'Cannot map package entry to one analyzed source: ' +
            file +
            '. Select the build config with --project or use --entry.',
        );
      }
    }
    for (const field of fields) {
      const originKey = `${source}\0${manifestPath}\0${field}`;
      if (seenOrigins.has(originKey)) continue;
      seenOrigins.add(originKey);
      roots.push({ file: source, manifest: manifestPath, field });
    }
  }
  return roots;
}
