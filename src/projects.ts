import {
  API,
  DiagnosticCategory,
  JsxEmit,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  type CompilerOptions,
  type Diagnostic as TSDiagnostic,
  type ProjectReference,
} from 'typescript/sync';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, posix, resolve } from 'node:path';
import picomatch from 'picomatch/posix.js';
import { compare, discover, hashFile, normalizePath, portablePath, scopeOf } from './discovery.ts';
import { globMatcher } from './globs.ts';
import { parseJsonc } from './jsonc.ts';
import type { Scope } from './model.ts';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';

export interface ScanOptions {
  projects?: readonly string[];
  exclude?: readonly string[];
  scopes?: Partial<Record<Scope, readonly string[]>>;
  skipTypecheck?: boolean;
}

export interface Project {
  path: string | null;
  files: Set<string>;
  options: CompilerOptions;
  references: readonly ProjectReference[];
}

export function fileRules(options: ScanOptions) {
  const excluded = globMatcher(options.exclude ?? []);
  const scopes = (['test', 'tooling', 'production'] as const).map(
    (scope) => [scope, globMatcher(options.scopes?.[scope] ?? [])] as const,
  );
  return {
    excluded,
    scope(file: string): Scope {
      for (const [scope, matches] of scopes) {
        if (matches(file)) return scope;
      }
      return scopeOf(file);
    },
  };
}

function workspacePatternsIfPresent(root: string): string[] | null {
  const rootManifest = resolve(root, 'package.json');
  if (existsSync(rootManifest)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(rootManifest, 'utf8'));
      if (parsed && typeof parsed === 'object' && 'workspaces' in parsed && parsed.workspaces !== undefined) {
        const ws = parsed.workspaces as { packages?: unknown } | unknown;
        const patterns = ws && typeof ws === 'object' && !Array.isArray(ws) && 'packages' in ws ? ws.packages : ws;
        if (Array.isArray(patterns) && patterns.every((p) => typeof p === 'string')) return patterns;
        return null;
      }
    } catch {
      return null;
    }
  }
  const pnpmWorkspace = resolve(root, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWorkspace)) {
    try {
      return parsePnpmWorkspacePackages(readFileSync(pnpmWorkspace, 'utf8'));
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

function discoverWorkspaceConfigs(root: string): string[] {
  const patterns = workspacePatternsIfPresent(root);
  if (!patterns?.length) return [];
  const selected = matchWorkspaceMember(patterns);
  const manifests = discover(root, (name) => name === 'package.json').map((path) => portablePath(root, path));
  const configs: string[] = [];
  for (const manifest of manifests) {
    if (manifest === 'package.json') continue;
    const member = posix.dirname(manifest);
    if (!selected(member)) continue;
    const config = ['tsconfig.json', 'jsconfig.json']
      .map((name) => normalizePath(resolve(root, member, name)))
      .find(existsSync);
    if (config) configs.push(config);
  }
  return configs;
}

function resolveProjectReferencePath(reference: ProjectReference): string {
  const candidate = reference.path;
  if (existsSync(candidate)) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Fall through to extension check.
    }
  }
  return candidate.endsWith('.json') ? candidate : resolve(candidate, 'tsconfig.json');
}

function resolveExtendedConfigPath(fromConfig: string, spec: string): string | null {
  if (!spec) return null;
  if (spec.startsWith('.') || spec.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(spec)) {
    const base = resolve(dirname(fromConfig), spec);
    if (existsSync(base)) {
      try {
        const stat = statSync(base);
        if (stat.isFile()) return base;
        if (stat.isDirectory()) {
          const nested = resolve(base, 'tsconfig.json');
          if (existsSync(nested)) return nested;
        }
      } catch {
        // Ignore stat failures.
      }
    }
    const withJson = base.endsWith('.json') ? base : `${base}.json`;
    if (existsSync(withJson)) {
      try {
        if (statSync(withJson).isFile()) return withJson;
      } catch {
        // Ignore stat failures.
      }
    }
    return null;
  }
  try {
    const req = createRequire(fromConfig);
    for (const candidate of [spec, `${spec}.json`, `${spec}/tsconfig.json`]) {
      try {
        const resolved = req.resolve(candidate);
        if (existsSync(resolved) && statSync(resolved).isFile()) return resolved;
      } catch {
        // Try next candidate.
      }
    }
  } catch {
    // Ignore unresolvable external extends.
  }
  return null;
}

/** Record a configuration and the ones it extends, and report those that don't parse. */
function collectConfigInputs(
  configPath: string,
  api: API,
  inputs: Map<string, string>,
  diagnostics: TSDiagnostic[],
  visited = new Set<string>(),
): void {
  const normalized = normalizePath(configPath);
  if (visited.has(normalized) || !existsSync(configPath)) return;
  visited.add(normalized);
  const known = inputs.has(normalized);
  let parsed: unknown;
  try {
    if (!known) inputs.set(normalized, hashFile(configPath));
    const { config, error } = api.readConfigFile(configPath);
    parsed = config;
    // Several projects can extend the same configuration.
    if (error && !known) diagnostics.push(error);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || !('extends' in parsed)) return;
  const rawExtends = (parsed as { extends?: unknown }).extends;
  const extendsList =
    typeof rawExtends === 'string'
      ? [rawExtends]
      : Array.isArray(rawExtends)
        ? rawExtends.filter((item): item is string => typeof item === 'string')
        : [];
  for (const spec of extendsList) {
    const resolved = resolveExtendedConfigPath(configPath, spec);
    if (resolved) collectConfigInputs(resolved, api, inputs, diagnostics, visited);
  }
}

/** Read selected configurations and follow their project references without building them. */
export function loadProjects(root: string, requested: readonly string[] = [], sharedApi?: API) {
  const rootConfig = requested.length
    ? undefined
    : ['tsconfig.json', 'jsconfig.json'].map((path) => normalizePath(resolve(root, path))).find(existsSync);
  const entrySet = new Set<string>(
    requested.length ? requested.map((path) => normalizePath(resolve(root, path))) : rootConfig ? [rootConfig] : [],
  );
  const projects = new Map<string, Project>();
  const inputs = new Map<string, string>();
  const diagnostics: TSDiagnostic[] = [];

  for (const entry of [...entrySet].sort(compare)) {
    if (!existsSync(entry)) throw new Error('Project configuration does not exist: ' + portablePath(root, entry));
  }

  let ownedApi: API | undefined;
  const getApi = (): API => sharedApi ?? (ownedApi ??= new API({ cwd: root }));

  function load(rawPath: string): void {
    const path = normalizePath(rawPath);
    if (projects.has(path)) return;
    if (!existsSync(path)) {
      projects.set(path, { path, files: new Set(), options: {}, references: [] });
      diagnostics.push({
        code: 5083,
        category: DiagnosticCategory.Error,
        pos: 0,
        end: 0,
        text: `Cannot read file '${path}'.`,
      });
      return;
    }
    collectConfigInputs(path, getApi(), inputs, diagnostics);
    let parsed;
    try {
      parsed = getApi().parseConfigFile(path);
    } catch (error) {
      projects.set(path, { path, files: new Set(), options: {}, references: [] });
      diagnostics.push({
        code: 5083,
        category: DiagnosticCategory.Error,
        pos: 0,
        end: 0,
        text: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const project: Project = {
      path,
      files: new Set(parsed.fileNames.map(normalizePath)),
      options: parsed.options,
      references: parsed.projectReferences ?? [],
    };
    projects.set(path, project);
    const reported = new Set(diagnostics.map((item) => `${item.fileName}:${item.pos}:${item.code}`));
    diagnostics.push(...parsed.errors.filter((item) => !reported.has(`${item.fileName}:${item.pos}:${item.code}`)));
    // Only names in the "files" list can be missing, because "include" patterns match what exists.
    for (const file of parsed.fileNames) {
      if (existsSync(file)) continue;
      diagnostics.push({
        code: 6053,
        category: DiagnosticCategory.Error,
        pos: 0,
        end: 0,
        text: `File '${file}' not found.`,
      });
    }
    for (const reference of project.references) load(resolveProjectReferencePath(reference));
  }

  try {
    for (const entry of [...entrySet].sort(compare)) {
      load(entry);
    }
    if (!requested.length) {
      const rootHasReferences = rootConfig ? (projects.get(rootConfig)?.references.length ?? 0) > 0 : false;
      if (!rootHasReferences) {
        for (const config of discoverWorkspaceConfigs(root).sort(compare)) {
          entrySet.add(config);
          load(config);
        }
      }
    }
  } finally {
    ownedApi?.close();
  }
  const entries = [...entrySet].sort(compare);
  const ordered = [...projects.values()].sort((a, b) => compare(a.path!, b.path!));
  if (!ordered.length) {
    ordered.push({
      path: null,
      files: new Set(),
      references: [],
      options: {
        target: ScriptTarget.ESNext,
        module: ModuleKind.NodeNext,
        moduleResolution: ModuleResolutionKind.NodeNext,
        jsx: JsxEmit.Preserve,
      },
    });
  }
  return {
    ordered,
    entries,
    diagnostics,
    inputs: [...inputs]
      .map(([path, hash]) => ({ path: portablePath(root, path), hash }))
      .sort((a, b) => compare(a.path, b.path)),
  };
}

/** Prefer the closest config that explicitly includes the file, breaking equal distances by config path. */
export function projectOwners(projects: Project[]): Map<string, Project> {
  const owners = new Map<string, Project>();
  const distance = (config: string, file: string) => portablePath(dirname(config), file).split('/').length;
  for (const project of projects) {
    for (const file of project.files) {
      const previous = owners.get(file);
      if (!previous || distance(project.path!, file) < distance(previous.path!, file)) owners.set(file, project);
    }
  }
  return owners;
}

interface ConfigSfcMeta {
  configDir: string;
  isSolutionOnly: boolean;
  defaultInclude: boolean;
  explicitFiles: Set<string>;
  excludeMatcher: (relPath: string) => boolean;
  directIncludeMatcher: (relPath: string) => boolean;
  relaxedIncludeMatcher: (relPath: string) => boolean;
  allowsParentRelativeInclude: boolean;
}

function normalizeTsConfigPattern(raw: string, declaringDir: string, rootConfigDir: string): string {
  const substituted = raw.replaceAll('${configDir}', rootConfigDir);
  const slashed = substituted.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!slashed || slashed === '.') return '**/*';
  const resolvedBase =
    declaringDir !== rootConfigDir && !posix.isAbsolute(slashed)
      ? posix.relative(rootConfigDir, posix.join(declaringDir, slashed))
      : slashed;
  const cleaned = resolvedBase.replace(/^\.\//, '');
  if (!cleaned || cleaned === '.') return '**/*';
  return cleaned;
}

function expandTsConfigGlobs(patterns: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const pattern of patterns) {
    expanded.push(pattern);
    const hasGlob = /[*?[\]{}]/.test(pattern);
    const hasExt = /\.[a-z0-9]+$/i.test(posix.basename(pattern));
    if (!hasGlob && !hasExt) {
      expanded.push(`${pattern}/**/*`);
    }
  }
  return expanded;
}

function relaxJsTsIncludeGlobs(patterns: readonly string[]): string[] {
  const relaxed: string[] = [];
  const jsTsSuffix = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
  for (const pattern of patterns) {
    if (!pattern.includes('*')) continue;
    if (jsTsSuffix.test(pattern)) {
      relaxed.push(pattern.replace(jsTsSuffix, '.@(vue|svelte|astro)'));
    }
  }
  return relaxed;
}

function readRawTsConfigFields(
  configPath: string,
  rootConfigDir: string,
  visited = new Set<string>(),
): {
  files?: { patterns: string[]; dir: string };
  include?: { patterns: string[]; dir: string };
  exclude?: { patterns: string[]; dir: string };
} {
  const normalized = normalizePath(configPath);
  if (visited.has(normalized) || !existsSync(configPath)) return {};
  visited.add(normalized);

  let parsed: unknown;
  try {
    parsed = parseJsonc(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const obj = parsed as Record<string, unknown>;

  let merged: {
    files?: { patterns: string[]; dir: string };
    include?: { patterns: string[]; dir: string };
    exclude?: { patterns: string[]; dir: string };
  } = {};

  const rawExtends = obj.extends;
  const extendsList =
    typeof rawExtends === 'string'
      ? [rawExtends]
      : Array.isArray(rawExtends)
        ? rawExtends.filter((item): item is string => typeof item === 'string')
        : [];
  for (const spec of extendsList) {
    const basePath = resolveExtendedConfigPath(configPath, spec);
    if (basePath) {
      const base = readRawTsConfigFields(basePath, rootConfigDir, visited);
      merged = { ...merged, ...base };
    }
  }

  const dir = normalizePath(dirname(configPath));
  if (Array.isArray(obj.files) && obj.files.every((x): x is string => typeof x === 'string')) {
    merged.files = { patterns: obj.files, dir };
  }
  if (Array.isArray(obj.include) && obj.include.every((x): x is string => typeof x === 'string')) {
    merged.include = { patterns: obj.include, dir };
  }
  if (Array.isArray(obj.exclude) && obj.exclude.every((x): x is string => typeof x === 'string')) {
    merged.exclude = { patterns: obj.exclude, dir };
  }
  return merged;
}

function readConfigSfcMeta(configPath: string): ConfigSfcMeta {
  const configDir = normalizePath(dirname(configPath));
  const raw = readRawTsConfigFields(configPath, configDir);
  const explicitFiles = new Set<string>();
  if (raw.files) {
    for (const entry of raw.files.patterns) {
      const substituted = entry.replaceAll('${configDir}', configDir);
      explicitFiles.add(normalizePath(resolve(raw.files.dir, substituted)));
    }
  }
  const isSolutionOnly = raw.files !== undefined && raw.files.patterns.length === 0 && raw.include === undefined;
  const defaultInclude = raw.include === undefined && raw.files === undefined;

  const excludePatterns = raw.exclude
    ? expandTsConfigGlobs(raw.exclude.patterns.map((p) => normalizeTsConfigPattern(p, raw.exclude!.dir, configDir)))
    : [];
  const excludeMatcher = excludePatterns.length ? picomatch(excludePatterns, { posix: true, dot: true }) : () => false;

  const includePatterns = raw.include
    ? raw.include.patterns.map((p) => normalizeTsConfigPattern(p, raw.include!.dir, configDir))
    : [];
  const expandedIncludes = expandTsConfigGlobs(includePatterns);
  const directIncludeMatcher = expandedIncludes.length
    ? picomatch(expandedIncludes, { posix: true, dot: true })
    : () => false;

  const relaxedIncludes = relaxJsTsIncludeGlobs(includePatterns);
  const relaxedIncludeMatcher = relaxedIncludes.length
    ? picomatch(relaxedIncludes, { posix: true, dot: true })
    : () => false;

  const allowsParentRelativeInclude = includePatterns.some((p) => p.startsWith('..'));

  return {
    configDir,
    isSolutionOnly,
    defaultInclude,
    explicitFiles,
    excludeMatcher,
    directIncludeMatcher,
    relaxedIncludeMatcher,
    allowsParentRelativeInclude,
  };
}

/**
 * Assign each eligible Single File Component (`.vue`, `.svelte`, `.astro`) to at most one owning TypeScript project,
 * respecting `tsconfig.json` `include`, `exclude`, `files`, and directory proximity.
 */
export function assignSfcOwners(
  projects: readonly Project[],
  sfcFiles: readonly string[],
  owners: Map<string, Project>,
): Map<Project, string[]> {
  const byProject = new Map<Project, string[]>();
  if (!sfcFiles.length || !projects.length) return byProject;

  if (projects.length === 1 && projects[0]!.path === null) {
    const defaultProject = projects[0]!;
    for (const file of sfcFiles) owners.set(file, defaultProject);
    byProject.set(defaultProject, [...sfcFiles]);
    return byProject;
  }

  const configured = projects
    .filter((project): project is Project & { path: string } => project.path !== null)
    .map((project) => ({ project, meta: readConfigSfcMeta(project.path) }));

  for (const sfcFile of sfcFiles) {
    let best: { project: Project & { path: string }; tier: 1 | 2; depth: number } | null = null;
    for (const { project, meta } of configured) {
      if (meta.isSolutionOnly) continue;
      const rel = posix.relative(meta.configDir, sfcFile);
      const inside = rel !== '' && !rel.startsWith('..') && !posix.isAbsolute(rel);
      if (!inside && !meta.allowsParentRelativeInclude && !meta.explicitFiles.has(sfcFile)) continue;
      if (inside && meta.excludeMatcher(rel)) continue;

      let tier: 1 | 2 | null = null;
      if (meta.explicitFiles.has(sfcFile) || (inside && meta.defaultInclude) || meta.directIncludeMatcher(rel)) {
        tier = 1;
      } else if (inside && meta.relaxedIncludeMatcher(rel)) {
        tier = 2;
      }
      if (tier === null) continue;

      const depth = rel.split('/').length;
      if (
        !best ||
        tier < best.tier ||
        (tier === best.tier && depth < best.depth) ||
        (tier === best.tier && depth === best.depth && compare(project.path, best.project.path) < 0)
      ) {
        best = { project, tier, depth };
      }
    }
    if (best) {
      owners.set(sfcFile, best.project);
      const list = byProject.get(best.project) ?? [];
      list.push(sfcFile);
      byProject.set(best.project, list);
    }
  }

  return byProject;
}
