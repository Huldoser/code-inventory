import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import picomatch from 'picomatch/posix.js';
import { compare, discover, hashFile, normalizePath, portablePath, scopeOf } from './discovery.ts';
import { globMatcher } from './globs.ts';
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
  options: ts.CompilerOptions;
  references: readonly ts.ProjectReference[];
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

/** Read selected configurations and follow their project references without building them. */
export function loadProjects(root: string, requested: readonly string[] = []) {
  const rootConfig = requested.length
    ? undefined
    : ['tsconfig.json', 'jsconfig.json'].map((path) => normalizePath(resolve(root, path))).find(existsSync);
  const entrySet = new Set<string>(
    requested.length ? requested.map((path) => normalizePath(resolve(root, path))) : rootConfig ? [rootConfig] : [],
  );
  const projects = new Map<string, Project>();
  const inputs = new Map<string, string>();
  const diagnostics: ts.Diagnostic[] = [];

  function load(rawPath: string): void {
    const path = normalizePath(rawPath);
    if (projects.has(path)) return;
    const parsed = ts.getParsedCommandLineOfConfigFile(path, undefined, {
      ...ts.sys,
      readFile(file) {
        const content = ts.sys.readFile(file);
        const normalized = normalizePath(file);
        if (content !== undefined && !inputs.has(normalized)) inputs.set(normalized, hashFile(file));
        return content;
      },
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const project: Project = {
      path,
      files: new Set((parsed?.fileNames ?? []).map(normalizePath)),
      options: parsed?.options ?? {},
      references: parsed?.projectReferences ?? [],
    };
    projects.set(path, project);
    diagnostics.push(...(parsed?.errors ?? []));
    for (const reference of project.references) load(ts.resolveProjectReferencePath(reference));
  }

  for (const entry of [...entrySet].sort(compare)) {
    if (!existsSync(entry)) throw new Error('Project configuration does not exist: ' + portablePath(root, entry));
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
  const entries = [...entrySet].sort(compare);
  const ordered = [...projects.values()].sort((a, b) => compare(a.path!, b.path!));
  if (!ordered.length) {
    ordered.push({
      path: null,
      files: new Set(),
      references: [],
      options: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        jsx: ts.JsxEmit.Preserve,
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
