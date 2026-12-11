import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix, resolve } from 'node:path';
import picomatch from 'picomatch/posix.js';
import type { BaselineSummary } from './baseline.ts';
import { compare, discover, portablePath, scopeOf } from './discovery.ts';
import type { Inventory, Location, Scope } from './model.ts';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';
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

export interface PackageDependencyAudit {
  manifest: string;
  name: string | null;
  unlisted: UnlistedDependency[];
  devInProduction: DevInProductionDependency[];
  noStaticImports: DeclaredDependencyWithoutImports[];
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
  'Static import evidence only; CLI binaries, build/lint plugins, config scripts, peer consumers, and runtime-loaded packages may use dependencies without static source imports.',
  'Dynamic non-literal imports and require() calls cannot be mapped to package names.',
];

interface ParsedManifest {
  manifest: string;
  member: string;
  name: string | null;
  dependencies: Set<string>;
  devDependencies: Set<string>;
  peerDependencies: Set<string>;
  optionalDependencies: Set<string>;
}

function depKeys(record: unknown): Set<string> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return new Set();
  return new Set(Object.keys(record as Record<string, unknown>));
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

/**
 * Audit external package imports in an inventory against `package.json` manifests (root and workspaces).
 * Reports unlisted imports, production runtime imports of devDependencies, and declared packages with no static source imports.
 */
export function dependencyAudit(directory: string, inventory: Inventory): DependencyAuditReport {
  const manifests = discoverManifests(directory);
  const byMember = new Map(manifests.map((m) => [m.member, m]));
  const workspacePackageNames = new Set(manifests.flatMap((m) => (m.name ? [m.name] : [])));
  const analyzed = new Set(inventory.files.filter((file) => file.status === 'analyzed').map((file) => file.path));

  const fileScopes = new Map<string, Scope>();
  for (const symbol of inventory.symbols) {
    if (!fileScopes.has(symbol.location.file)) fileScopes.set(symbol.location.file, symbol.scope);
  }
  for (const ref of inventory.references) {
    if (!fileScopes.has(ref.location.file)) fileScopes.set(ref.location.file, ref.scope);
  }
  const scopeForFile = (file: string): Scope => fileScopes.get(file) ?? scopeOf(file);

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

    const noStaticImports: DeclaredDependencyWithoutImports[] = [];
    const sections: readonly ('dependencies' | 'devDependencies' | 'optionalDependencies')[] = [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
    ];
    for (const section of sections) {
      for (const name of [...m[section]].sort(compare)) {
        if (usedNames.has(name) || usedTypes.has(name)) continue;
        noStaticImports.push({ name, section });
      }
    }
    noStaticImports.sort((a, b) => compare(a.section, b.section) || compare(a.name, b.name));

    packages.push({
      manifest: m.manifest,
      name: m.name,
      unlisted,
      devInProduction,
      noStaticImports,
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
    if (!pkg.unlisted.length && !pkg.devInProduction.length && !pkg.noStaticImports.length) {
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
    if (!pkg.unlisted.length && !pkg.devInProduction.length && !pkg.noStaticImports.length) {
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
  }
  lines.push('## Analysis boundaries', '', ...report.limitations.map((item) => `- ${item}`), '');
  return lines.join('\n');
}
