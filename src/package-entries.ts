import ts from 'typescript';
import type { Inventory } from './model.ts';
import { loadProjects } from './projects.ts';
import { discover, portablePath } from './discovery.ts';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import picomatch from 'picomatch/posix.js';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';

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

function* expandPatterns(patterns: ExportPattern[], subpaths: string[], candidates: Set<string>) {
  const exact = new Set(subpaths.filter((key) => !key.includes('*')));
  // Node selects the longest prefix first, then the longest complete pattern.
  const wildcardKeys = subpaths
    .filter((key) => key.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length);
  const keys = wildcardKeys.map((key) => ({ key, parts: key.split('*') }));
  if (keys.some(({ parts }) => parts.length !== 2)) throw new Error('An export subpath pattern must contain one star.');
  for (const { key, target } of patterns) {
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
    if (!matched)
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
  const entries = hasRootManifest ? manifestEntries(directory, inventory, '', true) : [];
  const manifests = discover(directory, (name) => name === 'package.json').map((path) => portablePath(directory, path));
  const selected = workspaceMatcher(patterns);
  for (const manifest of manifests) {
    if (manifest === 'package.json') continue;
    const member = posix.dirname(manifest);
    if (selected(member)) {
      entries.push(...manifestEntries(directory, inventory, member, true));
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
): void {
  const keys = Object.keys(importsMap).filter((key) => key.startsWith('#'));
  if (!keys.length) return;
  const wildcardKeys = keys
    .filter((key) => key.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
    .map((key) => ({ key, parts: key.split('*') }));
  if (wildcardKeys.some(({ parts }) => parts.length !== 2)) {
    throw new Error('An import subpath pattern must contain one star.');
  }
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
      throw new Error('Package entry requires an explicit local source path. Use --entry to select it.');
    }
    const substituted = captured === null ? target : target.replaceAll('*', () => captured);
    if (/\.json$|\.d\.[cm]?ts$/.test(substituted)) return;
    remember(posix.join(member, substituted), 'imports[' + key + ']');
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

function manifestEntries(directory: string, inventory: Inventory, member: string, allowEmpty: boolean): EntryOrigin[] {
  const manifestPath = posix.join(member, 'package.json');
  const manifest = JSON.parse(readFileSync(resolve(directory, manifestPath), 'utf8'));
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
      throw new Error('Package entry requires an explicit local source path. Use --entry to select it.');
    }
    if (/\.json$|\.d\.[cm]?ts$/.test(target)) return;
    const path = posix.join(member, target);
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
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));
  if (manifest.imports && typeof manifest.imports === 'object' && !Array.isArray(manifest.imports)) {
    collectReferencedImports(directory, inventory, member, manifest.imports, analyzed, remember);
  }
  if (!patterns.length) {
    if (!files.size && allowEmpty) return [];
    if (!files.size) throw new Error('No explicit package entries. Select a source file with --entry.');
  }
  const sources = new Map<string, Set<string>>();
  for (const project of patterns.length || [...files.keys()].some((file) => !analyzed.has(file))
    ? loadProjects(directory, inventory.config.entries).ordered
    : []) {
    if (!project.path || project.options.noEmit || project.options.emitDeclarationOnly) continue;
    const config = { options: project.options, fileNames: [...project.files], errors: [] };
    for (const input of project.files) {
      const source = portablePath(directory, input);
      if (!analyzed.has(source)) continue;
      for (const output of ts.getOutputFileNames(config, input, !ts.sys.useCaseSensitiveFileNames)) {
        const path = portablePath(directory, output);
        if (!files.has(path) && !(patterns.length && /\.(?:[cm]?js|jsx)$/.test(path))) continue;
        const candidates = sources.get(path) ?? new Set<string>();
        candidates.add(source);
        sources.set(path, candidates);
      }
    }
  }
  if (patterns.length) {
    for (const { path, key } of expandPatterns(patterns, subpaths, new Set([...analyzed, ...sources.keys()])))
      remember(path, 'exports[' + key + ']');
    if (!files.size) throw new Error('No analyzed files are exposed by these package entries.');
  }
  const roots: EntryOrigin[] = [];
  for (const [file, fields] of files) {
    let source = file;
    if (!analyzed.has(file)) {
      const candidates = [...(sources.get(file) ?? [])];
      if (candidates.length !== 1)
        throw new Error(
          'Cannot map package entry to one analyzed source: ' +
            file +
            '. Select the build config with --project or use --entry.',
        );
      source = candidates[0]!;
    }
    for (const field of fields) roots.push({ file: source, manifest: manifestPath, field });
  }
  return roots;
}
