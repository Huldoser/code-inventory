import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import picomatch from 'picomatch/posix.js';
import type { ProjectConfig } from './config.ts';
import { scan } from './compiler.ts';
import { compare, discover, portablePath } from './discovery.ts';
import type { FrameworkPreset } from './framework-entries.ts';
import type { Inventory } from './model.ts';
import { packageEntries, workspaceEntries } from './package-entries.ts';
import { parsePnpmWorkspacePackages } from './pnpm-workspace.ts';

export const CONFIG_SCHEMA_URL = 'https://huldoser.github.io/code-inventory/config-schema.json';

export interface ScaffoldConfigOptions {
  /**
   * Verify that detected `packageEntries` or `workspaceEntries` match analyzed source files by running a fast
   * `--skip-typecheck` scan, omitting them with an explanation if they would fail on scan.
   */
  validateEntries?: boolean;
}

export interface ScaffoldConfigResult {
  config: ProjectConfig;
  reasons: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isDirectory(root: string, relPath: string): boolean {
  try {
    return statSync(resolve(root, relPath)).isDirectory();
  } catch {
    return false;
  }
}

function isFile(root: string, relPath: string): boolean {
  try {
    return statSync(resolve(root, relPath)).isFile();
  } catch {
    return false;
  }
}

function findMatchingFile(root: string, relDir: string, pattern: RegExp): string | null {
  const dirPath = relDir ? resolve(root, relDir) : root;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => compare(a.name, b.name));
  for (const entry of entries) {
    if (entry.isFile() && pattern.test(entry.name)) {
      return relDir ? `${relDir}/${entry.name}` : entry.name;
    }
  }
  return null;
}

function collectManifestDependencies(manifest: Record<string, unknown>, out: Set<string>): void {
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const field = manifest[section];
    if (!isRecord(field)) continue;
    for (const name of Object.keys(field)) {
      out.add(name);
    }
  }
}

function extractWorkspacePatterns(
  root: string,
  rootManifest: Record<string, unknown> | null,
): { source: 'package.json' | 'pnpm-workspace.yaml'; patterns: string[] } | null {
  if (rootManifest && 'workspaces' in rootManifest && rootManifest.workspaces !== undefined) {
    const ws = rootManifest.workspaces;
    const rawPatterns = isRecord(ws) && 'packages' in ws ? ws.packages : ws;
    if (
      Array.isArray(rawPatterns) &&
      rawPatterns.length > 0 &&
      rawPatterns.every((item): item is string => typeof item === 'string')
    ) {
      return { source: 'package.json', patterns: rawPatterns };
    }
  }
  const pnpmPath = resolve(root, 'pnpm-workspace.yaml');
  if (isFile(root, 'pnpm-workspace.yaml')) {
    try {
      const patterns = parsePnpmWorkspacePackages(readFileSync(pnpmPath, 'utf8'));
      if (patterns.length > 0) {
        return { source: 'pnpm-workspace.yaml', patterns };
      }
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

function collectWorkspaceMembers(root: string, patterns: readonly string[]): { members: string[]; deps: Set<string> } {
  const deps = new Set<string>();
  const members: string[] = [];
  const selected = matchWorkspaceMember(patterns);
  const manifests = discover(root, (name) => name === 'package.json').map((file) => portablePath(root, file));
  for (const manifestRel of manifests) {
    if (manifestRel === 'package.json') continue;
    const member = posix.dirname(manifestRel);
    if (!selected(member)) continue;
    if (!/(^|\/)(?:test|tests|__tests__|__mocks__|fixtures)(\/|$)/.test(member)) {
      members.push(member);
    }
    const manifest = readJsonObject(resolve(root, manifestRel));
    if (manifest) collectManifestDependencies(manifest, deps);
  }
  members.sort(compare);
  return { members, deps };
}

function hasNonEmptyExports(manifest: Record<string, unknown>): boolean {
  const value = manifest.exports;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return false;
}

function hasNonEmptyString(manifest: Record<string, unknown>, key: string): boolean {
  const value = manifest[key];
  return typeof value === 'string' && value.trim().length > 0;
}

function hasNonEmptyBin(manifest: Record<string, unknown>): boolean {
  const value = manifest.bin;
  if (typeof value === 'string') return value.trim().length > 0;
  if (isRecord(value)) {
    return Object.values(value).some((target) => typeof target === 'string' && target.trim().length > 0);
  }
  return false;
}

function hasDependency(deps: ReadonlySet<string>, name: string): boolean {
  return deps.has(name);
}

function hasScopedDependency(deps: ReadonlySet<string>, scopePrefix: string): boolean {
  for (const dep of deps) {
    if (dep.startsWith(scopePrefix)) return true;
  }
  return false;
}

/**
 * Inspect manifests and project files in `rootDirectory` without executing code and generate a deterministic,
 * schema-valid `code-inventory.json` configuration along with human-readable reasons for each detected setting.
 * Pass `{ validateEntries: true }` to verify detected `packageEntries`/`workspaceEntries` against a fast scan and
 * drop them if they would fail to match analyzed source files.
 */
export function scaffoldConfig(rootDirectory: string, options?: ScaffoldConfigOptions): ScaffoldConfigResult {
  const root = resolve(rootDirectory);
  if (!existsSync(root)) {
    throw new Error(`Directory does not exist: ${rootDirectory}`);
  }
  if (!statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${rootDirectory}`);
  }

  const config: ProjectConfig = {
    $schema: CONFIG_SCHEMA_URL,
  };
  const reasons: string[] = [];

  const rootManifest = readJsonObject(resolve(root, 'package.json'));
  const rootDeps = new Set<string>();
  if (rootManifest) {
    collectManifestDependencies(rootManifest, rootDeps);
  }

  const workspaces = extractWorkspacePatterns(root, rootManifest);
  const allDeps = new Set<string>(rootDeps);
  let workspaceMembers: string[] = [];
  if (workspaces) {
    config.workspaceEntries = true;
    reasons.push(`Detected workspace packages in ${workspaces.source}; enabled workspaceEntries.`);
    const collected = collectWorkspaceMembers(root, workspaces.patterns);
    workspaceMembers = collected.members;
    for (const dep of collected.deps) {
      allDeps.add(dep);
    }
  } else if (rootManifest) {
    const entryFields: string[] = [];
    const libraryFields: string[] = [];
    if (hasNonEmptyExports(rootManifest)) {
      entryFields.push('exports');
      libraryFields.push('exports');
    }
    if (hasNonEmptyString(rootManifest, 'main')) {
      entryFields.push('main');
      libraryFields.push('main');
    }
    if (hasNonEmptyString(rootManifest, 'module')) {
      entryFields.push('module');
      libraryFields.push('module');
    }
    if (hasNonEmptyBin(rootManifest)) {
      entryFields.push('bin');
    }
    if (entryFields.length > 0) {
      config.packageEntries = true;
      reasons.push(
        `Detected package entry fields (${entryFields.join(', ')}) in package.json; enabled packageEntries.`,
      );
      if (libraryFields.length > 0) {
        config.entryExports = true;
        reasons.push(
          `Detected library export fields (${libraryFields.join(', ')}) in package.json; enabled entryExports.`,
        );
      }
    }
  }

  const presetReasons = new Map<FrameworkPreset, string>();

  // Next.js App Router & Pages Router
  if (hasDependency(rootDeps, 'next')) {
    const appDir = isDirectory(root, 'app') ? 'app/' : isDirectory(root, 'src/app') ? 'src/app/' : null;
    if (appDir) {
      presetReasons.set('next-app', `Detected Next.js App Router (next + ${appDir}); added preset "next-app".`);
    }
    const pagesDir = isDirectory(root, 'pages') ? 'pages/' : isDirectory(root, 'src/pages') ? 'src/pages/' : null;
    if (pagesDir) {
      presetReasons.set('next-pages', `Detected Next.js Pages Router (next + ${pagesDir}); added preset "next-pages".`);
    }
  }

  // React Router (v7 / framework mode)
  const hasReactRouterRootDep =
    hasDependency(rootDeps, 'react-router') || hasScopedDependency(rootDeps, '@react-router/');
  const hasReactRouterAnyDep =
    hasReactRouterRootDep || hasDependency(allDeps, 'react-router') || hasScopedDependency(allDeps, '@react-router/');
  if (hasReactRouterAnyDep) {
    const rrConfig = findMatchingFile(root, '', /^react-router\.config\.[cm]?[jt]s$/);
    const rrRootFile = hasReactRouterRootDep
      ? (findMatchingFile(root, 'app', /^root\.[jt]sx?$/) ?? findMatchingFile(root, 'src', /^root\.[jt]sx?$/))
      : null;
    const evidence = rrConfig ?? rrRootFile;
    if (evidence) {
      presetReasons.set('react-router', `Detected React Router (${evidence}); added preset "react-router".`);
    }
  }

  // SvelteKit
  const hasSvelteKitRootDep = hasDependency(rootDeps, '@sveltejs/kit');
  const hasSvelteKitAnyDep = hasSvelteKitRootDep || hasDependency(allDeps, '@sveltejs/kit');
  if (hasSvelteKitAnyDep) {
    const svelteConfig = findMatchingFile(root, '', /^svelte\.config\.[cm]?[jt]s$/);
    const svelteRoutes = hasSvelteKitRootDep && isDirectory(root, 'src/routes') ? 'src/routes/' : null;
    const evidence = svelteConfig ?? svelteRoutes;
    if (evidence) {
      presetReasons.set('sveltekit', `Detected SvelteKit (@sveltejs/kit + ${evidence}); added preset "sveltekit".`);
    }
  }

  // Astro
  if (hasDependency(allDeps, 'astro')) {
    let astroConfig = findMatchingFile(root, '', /^astro\.config\.[cm]?[jt]s$/);
    if (!astroConfig) {
      for (const member of workspaceMembers) {
        astroConfig = findMatchingFile(root, member, /^astro\.config\.[cm]?[jt]s$/);
        if (astroConfig) break;
      }
    }
    if (astroConfig) {
      presetReasons.set('astro', `Detected Astro (astro + ${astroConfig}); added preset "astro".`);
    }
  }

  // Vue
  const hasVueRootDep = hasDependency(rootDeps, 'vue');
  const hasVueAnyDep = hasVueRootDep || hasDependency(allDeps, 'vue');
  if (hasVueAnyDep) {
    const vueApp = isFile(root, 'src/App.vue') ? 'src/App.vue' : null;
    const vueConfig = findMatchingFile(root, '', /^vue\.config\.[cm]?[jt]s$/);
    let vueEvidence = vueApp ?? vueConfig;
    if (!vueEvidence) {
      const vueFiles = discover(root, (name) => name.endsWith('.vue'))
        .map((file) => portablePath(root, file))
        .filter((file) => !/(^|\/)(?:test|tests|__tests__|__mocks__|fixtures)(\/|$)/.test(file));
      if (hasVueRootDep && vueFiles.length > 0) {
        const hasVueEntryCompanion =
          Boolean(findMatchingFile(root, 'src', /^main\.[jt]sx?$/)) ||
          isFile(root, 'index.html') ||
          Boolean(findMatchingFile(root, '', /^vite\.config\.[cm]?[jt]s$/));
        if (hasVueEntryCompanion) {
          vueEvidence = vueFiles[0]!;
        }
      }
      if (!vueEvidence && workspaceMembers.length > 0) {
        for (const member of workspaceMembers) {
          const memberApp = isFile(root, `${member}/src/App.vue`) ? `${member}/src/App.vue` : null;
          const memberVueConfig = findMatchingFile(root, member, /^vue\.config\.[cm]?[jt]s$/);
          if (memberApp || memberVueConfig) {
            vueEvidence = memberApp ?? memberVueConfig;
            break;
          }
          const prefix = `${member}/`;
          const memberVueFile = vueFiles.find((file) => file.startsWith(prefix));
          if (memberVueFile) {
            const hasMemberEntryCompanion =
              Boolean(findMatchingFile(root, `${member}/src`, /^main\.[jt]sx?$/)) ||
              isFile(root, `${member}/index.html`) ||
              Boolean(findMatchingFile(root, member, /^vite\.config\.[cm]?[jt]s$/));
            if (hasMemberEntryCompanion) {
              vueEvidence = memberVueFile;
              break;
            }
          }
        }
      }
    }
    if (vueEvidence) {
      presetReasons.set('vue', `Detected Vue (vue + ${vueEvidence}); added preset "vue".`);
    }
  }

  // Vite (skip when a meta-framework or Vue already owns the app)
  const hasAppMetaFramework =
    presetReasons.has('astro') ||
    presetReasons.has('next-app') ||
    presetReasons.has('next-pages') ||
    presetReasons.has('react-router') ||
    presetReasons.has('sveltekit') ||
    presetReasons.has('vue');
  if (!hasAppMetaFramework) {
    const hasViteRootDep = hasDependency(rootDeps, 'vite');
    const hasViteAnyDep = hasViteRootDep || hasDependency(allDeps, 'vite');
    if (hasViteAnyDep) {
      const viteConfig = findMatchingFile(root, '', /^vite\.config\.[cm]?[jt]s$/);
      const htmlEntry = hasViteRootDep && isFile(root, 'index.html') ? 'index.html' : null;
      const evidence = htmlEntry ?? viteConfig;
      if (evidence) {
        presetReasons.set('vite', `Detected Vite (vite + ${evidence}); added preset "vite".`);
      }
    }
  }

  // Vitest (only when no workspace, package, or app framework entries were detected,
  // so unit tests do not pollute production reachability for libraries and apps)
  const hasProductionEntries =
    Boolean(config.workspaceEntries) || Boolean(config.packageEntries) || presetReasons.size > 0;
  if (!hasProductionEntries && hasDependency(allDeps, 'vitest')) {
    const vitestConfig = findMatchingFile(root, '', /^vitest\.(?:config|workspace)\.[cm]?[jt]s$/);
    if (vitestConfig) {
      presetReasons.set('vitest', `Detected Vitest (vitest + ${vitestConfig}); added preset "vitest".`);
    }
  }

  if (presetReasons.size > 0) {
    const sortedPresets = [...presetReasons.keys()].sort(compare);
    config.presets = sortedPresets;
    for (const preset of sortedPresets) {
      reasons.push(presetReasons.get(preset)!);
    }
  }

  const result: ScaffoldConfigResult = { config, reasons };
  return options?.validateEntries ? withoutUnmatchedEntries(root, result) : result;
}

/**
 * Turn off `workspaceEntries` or `packageEntries` when the manifests name no file that a scan analyzes, because every
 * later run would fail. Unlike `scaffoldConfig`, this scans the project.
 */
export function withoutUnmatchedEntries(
  rootDirectory: string,
  { config, reasons }: ScaffoldConfigResult,
): ScaffoldConfigResult {
  const setting = config.workspaceEntries ? 'workspaceEntries' : config.packageEntries ? 'packageEntries' : undefined;
  if (!setting) return { config, reasons };
  let inventory: Inventory;
  try {
    inventory = scan(rootDirectory, { skipTypecheck: true });
  } catch {
    // The settings aren't what stops this scan. The next run reports what does.
    return { config, reasons };
  }
  try {
    if (setting === 'workspaceEntries') workspaceEntries(rootDirectory, inventory);
    else packageEntries(rootDirectory, inventory);
    return { config, reasons };
  } catch (error) {
    const kept = { ...config };
    delete kept[setting];
    if (!kept.presets) delete kept.entryExports;
    return {
      config: kept,
      reasons: [
        ...reasons.filter((reason) => !/enabled (?:workspaceEntries|packageEntries|entryExports)\.$/.test(reason)),
        `Left out ${setting}, which would stop every scan: ${error instanceof Error ? error.message : String(error)} You can also list entry files in "entries".`,
      ],
    };
  }
}
