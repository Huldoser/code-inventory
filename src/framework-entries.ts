import { existsSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { compare } from './discovery.ts';
import type { Inventory } from './model.ts';
import { nextAppEntries } from './next-routes.ts';

export const FRAMEWORK_PRESETS = [
  'vite',
  'vitest',
  'vue',
  'react-router',
  'sveltekit',
  'astro',
  'next-pages',
  'next-app',
] as const;

export type FrameworkPreset = (typeof FRAMEWORK_PRESETS)[number];

const PRESET_SET = new Set<string>(FRAMEWORK_PRESETS);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);

interface ConventionRule {
  pattern: RegExp;
  exports?: ReadonlySet<string>;
  excludeTestFiles?: boolean;
}

const REACT_ROUTER_ROUTE_EXPORTS = new Set([
  'default',
  'loader',
  'clientLoader',
  'action',
  'clientAction',
  'meta',
  'links',
  'headers',
  'ErrorBoundary',
  'HydrateFallback',
  'Layout',
  'handle',
  'middleware',
  'clientMiddleware',
  'shouldRevalidate',
]);

const REACT_ROUTER_CONVENTIONS: readonly ConventionRule[] = [
  { pattern: /^react-router\.config\.[cm]?[jt]s$/ },
  { pattern: /^(?:app|src)\/root\.[jt]sx?$/, exports: REACT_ROUTER_ROUTE_EXPORTS },
  {
    pattern: /^(?:app|src)\/entry\.(?:client|server)\.[jt]sx?$/,
    exports: new Set(['default', 'handleRequest', 'handleError']),
  },
  { pattern: /^(?:app|src)\/routes\.[jt]s$/, exports: new Set(['default']) },
  {
    pattern: /^(?:app|src)\/routes\/(?:[^/]+\/)*[^/]+\.[jt]sx?$/,
    exports: REACT_ROUTER_ROUTE_EXPORTS,
    excludeTestFiles: true,
  },
];

const SVELTEKIT_CONVENTIONS: readonly ConventionRule[] = [
  { pattern: /^svelte\.config\.[cm]?[jt]s$/ },
  {
    pattern: /^src\/hooks(?:\.(?:client|server))?\.[jt]s$/,
    exports: new Set(['handle', 'handleError', 'handleFetch', 'reroute', 'transport', 'init']),
  },
  { pattern: /^src\/params\/[^/]+\.[jt]s$/, exports: new Set(['match']) },
  {
    pattern: /^src\/routes\/(?:[^/]+\/)*\+(?:page|layout)(?:\.server)?\.[jt]s$/,
    exports: new Set(['load', 'actions', 'entries']),
  },
  {
    pattern: /^src\/routes\/(?:[^/]+\/)*\+server\.[jt]s$/,
    exports: new Set([...HTTP_METHODS, 'fallback']),
  },
  {
    pattern: /^src\/routes\/(?:[^/]+\/)*\+(?:(?:page|layout)(?:@[^/]*)?|error)\.svelte$/,
    excludeTestFiles: true,
  },
];

const ASTRO_CONVENTIONS: readonly ConventionRule[] = [
  { pattern: /^astro\.config\.[cm]?[jt]s$/ },
  { pattern: /^src\/middleware(?:\/index)?\.[jt]s$/, exports: new Set(['onRequest']) },
  { pattern: /^src\/content(?:\.config|\/config)\.[jt]s$/ },
  { pattern: /^src\/actions\/index\.[jt]s$/ },
  {
    pattern: /^src\/pages\/(?:[^/]+\/)*[^/]+\.[jt]s$/,
    exports: new Set([...HTTP_METHODS, 'ALL', 'getStaticPaths']),
    excludeTestFiles: true,
  },
  {
    pattern: /^src\/pages\/(?:[^/]+\/)*[^/]+\.astro$/,
    exports: new Set(['getStaticPaths']),
    excludeTestFiles: true,
  },
];

const NEXT_PAGES_CONVENTIONS: readonly ConventionRule[] = [
  {
    pattern: /^(?:src\/)?pages\/api\/(?:[^/]+\/)*[^/]+\.[jt]sx?$/,
    exports: new Set(['default']),
    excludeTestFiles: true,
  },
  {
    pattern: /^(?:src\/)?pages\/(?:[^/]+\/)*[^/]+\.[jt]sx?$/,
    exports: new Set(['default', 'getStaticProps', 'getServerSideProps', 'getStaticPaths', 'getInitialProps']),
    excludeTestFiles: true,
  },
  {
    pattern: /^(?:src\/)?middleware\.[jt]s$/,
    exports: new Set(['default', 'middleware']),
  },
];

function isTestPath(path: string): boolean {
  return /(^|\/)(?:test|tests|__tests__|__mocks__|fixtures)(\/|$)|\.(?:test|spec)\.[^.]+$/.test(path);
}

/** Validate a framework preset name, throwing a clear error if unknown. */
export function assertFrameworkPreset(name: string): FrameworkPreset {
  if (!PRESET_SET.has(name)) {
    throw new Error(`Unknown framework preset "${name}". Supported presets: ${FRAMEWORK_PRESETS.join(', ')}.`);
  }
  return name as FrameworkPreset;
}

function extractScriptOpenTagAttributes(html: string): string[] {
  const attrsList: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const tag = html.slice(lt + 1, lt + 7).toLowerCase();
    const afterTag = html[lt + 7];
    if (tag !== 'script' || (afterTag !== undefined && !/[\s/>]/.test(afterTag))) {
      i = lt + 1;
      continue;
    }
    let j = lt + 7;
    let quote: string | null = null;
    while (j < html.length) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= html.length) break;
    attrsList.push(html.slice(lt + 7, j));
    i = j + 1;
  }
  return attrsList;
}

function extractHtmlScriptEntries(directory: string, analyzedSet: Set<string>, prefix = ''): string[] {
  const htmlPath = prefix ? resolve(directory, prefix, 'index.html') : resolve(directory, 'index.html');
  if (!existsSync(htmlPath)) return [];
  let html: string;
  try {
    html = readFileSync(htmlPath, 'utf8');
  } catch {
    return [];
  }
  const found: string[] = [];
  const srcAttrPattern = /(?:^|[\s/])src\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i;
  for (const attrs of extractScriptOpenTagAttributes(html)) {
    const srcMatch = srcAttrPattern.exec(attrs);
    if (!srcMatch) continue;
    const rawSrc = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim();
    if (!rawSrc || /^(?:https?:|data:|\/\/)/i.test(rawSrc)) continue;
    const withoutQuery = rawSrc.split(/[?#]/, 1)[0] ?? '';
    const normalized = posix.normalize(withoutQuery.replace(/^\/+/, '').replace(/^\.\//, ''));
    if (!normalized || normalized.startsWith('..')) continue;
    const prefixed = prefix ? `${prefix}${normalized}` : normalized;
    if (analyzedSet.has(prefixed)) {
      found.push(prefixed);
      continue;
    }
    // Map compiled .js/.mjs references back to .ts/.tsx/.jsx source if present.
    const jsMatch = /\.(m?js)$/.exec(prefixed);
    if (jsMatch) {
      const stem = prefixed.slice(0, -jsMatch[0].length);
      for (const ext of ['.ts', '.tsx', '.jsx', '.mts']) {
        if (analyzedSet.has(stem + ext)) {
          found.push(stem + ext);
          break;
        }
      }
    }
  }
  return found;
}

function collectByConventions(
  inventory: Inventory,
  analyzedFiles: readonly string[],
  conventions: readonly ConventionRule[],
  prefix = '',
): { files: string[]; symbols: string[] } {
  const matched = new Map<string, ReadonlySet<string> | undefined>();
  for (const file of analyzedFiles) {
    if (prefix && !file.startsWith(prefix)) continue;
    const candidate = prefix ? file.slice(prefix.length) : file;
    for (const rule of conventions) {
      if (rule.excludeTestFiles && isTestPath(file)) continue;
      if (rule.pattern.test(candidate)) {
        matched.set(file, rule.exports);
        break;
      }
    }
  }
  if (!matched.size) return { files: [], symbols: [] };
  const symbolsById = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const symbols = new Set<string>();
  for (const entry of inventory.exports) {
    const expected = matched.get(entry.file);
    if (!expected || !expected.has(entry.name) || !entry.targetId) continue;
    const symbol = symbolsById.get(entry.targetId);
    if (symbol && CALLABLE_KINDS.has(symbol.kind)) symbols.add(symbol.id);
  }
  return { files: [...matched.keys()].sort(compare), symbols: [...symbols].sort(compare) };
}

function selectByConventions(
  inventory: Inventory,
  analyzedFiles: readonly string[],
  conventions: readonly ConventionRule[],
  label: string,
): { files: string[]; symbols: string[] } {
  const result = collectByConventions(inventory, analyzedFiles, conventions);
  if (!result.files.length) throw new Error(`No analyzed ${label} entry files found.`);
  return result;
}

const ASTRO_CONFIG_FILE_PATTERN = /^astro\.config\.[cm]?[jt]s$/;

function extractAstroMonorepoPagePrefix(file: string): string | undefined {
  if (!file.endsWith('.astro')) return undefined;
  const marker = '/src/pages/';
  const pagesIdx = file.lastIndexOf(marker);
  if (pagesIdx <= 0) return undefined;
  const rest = file.slice(pagesIdx + marker.length);
  const segments = rest.split('/');
  if (segments.some((segment) => segment.length === 0)) return undefined;
  if (segments[segments.length - 1]!.length <= '.astro'.length) return undefined;
  return file.slice(0, pagesIdx + 1);
}

function selectAstroEntries(
  inventory: Inventory,
  analyzedFiles: readonly string[],
): { files: string[]; symbols: string[] } {
  const rootMatch = collectByConventions(inventory, analyzedFiles, ASTRO_CONVENTIONS);
  if (rootMatch.files.length) return rootMatch;

  // Fallback for monorepo Astro packages (e.g. docs/astro.config.mjs or docs/src/pages/**/*.astro),
  // ignoring test and fixture directories.
  const packagePrefixes = new Set<string>();
  for (const file of analyzedFiles) {
    if (isTestPath(file)) continue;
    const lastSlash = file.lastIndexOf('/');
    if (lastSlash > 0 && ASTRO_CONFIG_FILE_PATTERN.test(file.slice(lastSlash + 1))) {
      packagePrefixes.add(file.slice(0, lastSlash + 1));
      continue;
    }
    const pagePrefix = extractAstroMonorepoPagePrefix(file);
    if (pagePrefix) {
      packagePrefixes.add(pagePrefix);
    }
  }

  const files = new Set<string>();
  const symbols = new Set<string>();
  for (const prefix of [...packagePrefixes].sort(compare)) {
    const sub = collectByConventions(inventory, analyzedFiles, ASTRO_CONVENTIONS, prefix);
    for (const file of sub.files) {
      if (!isTestPath(file)) files.add(file);
    }
    for (const symbol of sub.symbols) symbols.add(symbol);
  }

  if (!files.size) throw new Error('No analyzed Astro entry files found.');
  return { files: [...files].sort(compare), symbols: [...symbols].sort(compare) };
}

function collectVueEntriesAtPrefix(
  directory: string,
  analyzedFiles: readonly string[],
  analyzedSet: Set<string>,
  prefix: string,
): string[] {
  const files = new Set<string>();
  for (const file of analyzedFiles) {
    if (prefix && !file.startsWith(prefix)) continue;
    if (prefix && isTestPath(file)) continue;
    const rel = prefix ? file.slice(prefix.length) : file;
    if (/^(?:vue|vite)\.config\.[cm]?[jt]s$/.test(rel) || rel === 'src/App.vue' || /^src\/main\.[jt]sx?$/.test(rel)) {
      files.add(file);
    }
  }
  for (const entry of extractHtmlScriptEntries(directory, analyzedSet, prefix)) {
    if (!prefix || !isTestPath(entry)) files.add(entry);
  }
  return [...files].sort(compare);
}

function selectVueEntries(
  directory: string,
  analyzedFiles: readonly string[],
  analyzedSet: Set<string>,
): { files: string[]; symbols: string[] } {
  const rootFiles = collectVueEntriesAtPrefix(directory, analyzedFiles, analyzedSet, '');
  if (rootFiles.length) return { files: rootFiles, symbols: [] };

  // Fallback for monorepo Vue apps (e.g. packages/app/src/App.vue or packages/app/vite.config.ts alongside .vue files).
  const vueFiles = analyzedFiles.filter((file) => file.endsWith('.vue') && !isTestPath(file));
  const candidatePrefixes = new Set<string>();
  for (const file of analyzedFiles) {
    if (isTestPath(file)) continue;
    if (file.endsWith('/src/App.vue')) {
      candidatePrefixes.add(file.slice(0, -'src/App.vue'.length));
      continue;
    }
    const lastSlash = file.lastIndexOf('/');
    if (lastSlash <= 0) continue;
    const base = file.slice(lastSlash + 1);
    const dirPrefix = file.slice(0, lastSlash + 1);
    if (/^vue\.config\.[cm]?[jt]s$/.test(base)) {
      candidatePrefixes.add(dirPrefix);
    } else if (/^vite\.config\.[cm]?[jt]s$/.test(base) && vueFiles.some((vue) => vue.startsWith(dirPrefix))) {
      candidatePrefixes.add(dirPrefix);
    } else if (
      /^main\.[jt]sx?$/.test(base) &&
      dirPrefix.endsWith('/src/') &&
      vueFiles.some((vue) => vue.startsWith(dirPrefix.slice(0, -'src/'.length)))
    ) {
      candidatePrefixes.add(dirPrefix.slice(0, -'src/'.length));
    }
  }

  const files = new Set<string>();
  for (const prefix of [...candidatePrefixes].sort(compare)) {
    for (const entry of collectVueEntriesAtPrefix(directory, analyzedFiles, analyzedSet, prefix)) {
      files.add(entry);
    }
  }
  if (!files.size) throw new Error('No analyzed Vue entry files found.');
  return { files: [...files].sort(compare), symbols: [] };
}

function selectSinglePreset(
  directory: string,
  inventory: Inventory,
  analyzedFiles: readonly string[],
  analyzedSet: Set<string>,
  preset: FrameworkPreset,
): { files: string[]; symbols: string[] } {
  switch (preset) {
    case 'next-app':
      return nextAppEntries(inventory);
    case 'next-pages':
      return selectByConventions(inventory, analyzedFiles, NEXT_PAGES_CONVENTIONS, 'Next.js Pages Router');
    case 'react-router':
      return selectByConventions(inventory, analyzedFiles, REACT_ROUTER_CONVENTIONS, 'React Router / Remix');
    case 'sveltekit':
      return selectByConventions(inventory, analyzedFiles, SVELTEKIT_CONVENTIONS, 'SvelteKit');
    case 'astro':
      return selectAstroEntries(inventory, analyzedFiles);
    case 'vue':
      return selectVueEntries(directory, analyzedFiles, analyzedSet);
    case 'vitest': {
      const files = analyzedFiles.filter(
        (file) => /^vitest\.(?:config|workspace)\.[cm]?[jt]s$/.test(file) || isTestPath(file),
      );
      if (!files.length) throw new Error('No analyzed Vitest config or test files found.');
      return { files: files.sort(compare), symbols: [] };
    }
    case 'vite': {
      const files = new Set<string>();
      for (const file of analyzedFiles) {
        if (/^vite\.config\.[cm]?[jt]s$/.test(file)) files.add(file);
      }
      const htmlEntries = extractHtmlScriptEntries(directory, analyzedSet);
      for (const entry of htmlEntries) files.add(entry);
      if (!htmlEntries.length) {
        for (const file of analyzedFiles) {
          if (/^src\/(?:main|index)\.[jt]sx?$/.test(file)) files.add(file);
        }
      }
      if (!files.size) throw new Error('No analyzed Vite entry files found.');
      return { files: [...files].sort(compare), symbols: [] };
    }
  }
}

/**
 * Select analyzed entry files and directly resolved callable framework exports for one or more named framework presets
 * without executing project code.
 */
export function frameworkEntries(
  directory: string,
  inventory: Inventory,
  presets: readonly string[],
): { files: string[]; symbols: string[] } {
  if (!presets.length) throw new Error('Select at least one framework preset.');
  const validated = presets.map(assertFrameworkPreset);
  const analyzedFiles = inventory.files
    .filter((file) => file.status === 'analyzed')
    .map((file) => file.path)
    .sort(compare);
  const analyzedSet = new Set(analyzedFiles);
  const files = new Set<string>();
  const symbols = new Set<string>();
  for (const preset of validated) {
    const selected = selectSinglePreset(directory, inventory, analyzedFiles, analyzedSet, preset);
    for (const file of selected.files) files.add(file);
    for (const symbol of selected.symbols) symbols.add(symbol);
  }
  return {
    files: [...files].sort(compare),
    symbols: [...symbols].sort(compare),
  };
}
