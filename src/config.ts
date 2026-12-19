import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BoundariesConfig, BoundaryRule } from './boundaries.ts';
import { assertFrameworkPreset, type FrameworkPreset } from './framework-entries.ts';

export interface ProjectConfig {
  $schema?: string;
  projects?: string[];
  exclude?: string[];
  scopes?: {
    test?: string[];
    tooling?: string[];
    production?: string[];
  };
  entries?: string[];
  entryGlobs?: string[];
  entrySymbols?: string[];
  entryExports?: boolean;
  includeReads?: boolean;
  packageEntries?: boolean;
  workspaceEntries?: boolean;
  nextRoutes?: boolean;
  nextApp?: boolean;
  presets?: FrameworkPreset[];
  skipTypecheck?: boolean;
  strict?: boolean;
  boundaries?: BoundariesConfig;
}

const STRING_ARRAY_KEYS = ['projects', 'exclude', 'entries', 'entryGlobs', 'entrySymbols'] as const;
const BOOLEAN_KEYS = [
  'entryExports',
  'includeReads',
  'packageEntries',
  'workspaceEntries',
  'nextRoutes',
  'nextApp',
  'skipTypecheck',
  'strict',
] as const;
const SCOPE_KEYS = ['test', 'tooling', 'production'] as const;

type StringArrayKey = (typeof STRING_ARRAY_KEYS)[number];
type BooleanKey = (typeof BOOLEAN_KEYS)[number];
type ScopeKey = (typeof SCOPE_KEYS)[number];

const STRING_ARRAY_KEY_SET = new Set<string>(STRING_ARRAY_KEYS);
const BOOLEAN_KEY_SET = new Set<string>(BOOLEAN_KEYS);
const SCOPE_KEY_SET = new Set<string>(SCOPE_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validateBoundaries(value: unknown, filePath: string): BoundariesConfig {
  if (!isRecord(value)) {
    throw new Error(`Invalid config option "boundaries" in ${filePath}: expected an object.`);
  }
  const boundaries: BoundariesConfig = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'noCycles' || key === 'includeTypeOnlyCycles') {
      if (typeof entry !== 'boolean') {
        throw new Error(`Invalid config option "boundaries.${key}" in ${filePath}: expected a boolean.`);
      }
      boundaries[key] = entry;
      continue;
    }
    if (key === 'rules') {
      if (!Array.isArray(entry)) {
        throw new Error(`Invalid config option "boundaries.rules" in ${filePath}: expected an array.`);
      }
      const rules: BoundaryRule[] = [];
      const seenNames = new Set<string>();
      for (let i = 0; i < entry.length; i++) {
        const rawRule = entry[i];
        if (!isRecord(rawRule)) {
          throw new Error(`Invalid config option "boundaries.rules[${i}]" in ${filePath}: expected an object.`);
        }
        const allowedKeys = new Set(['name', 'from', 'disallow', 'allowTypeOnly', 'message']);
        for (const ruleKey of Object.keys(rawRule)) {
          if (!allowedKeys.has(ruleKey)) {
            throw new Error(`Unknown boundaries rule option "${ruleKey}" in ${filePath}.`);
          }
        }
        if (typeof rawRule.name !== 'string' || !rawRule.name.trim()) {
          throw new Error(
            `Invalid config option "boundaries.rules[${i}].name" in ${filePath}: expected a non-empty string.`,
          );
        }
        if (seenNames.has(rawRule.name)) {
          throw new Error(`Duplicate boundary rule name "${rawRule.name}" in ${filePath}.`);
        }
        seenNames.add(rawRule.name);
        if (!isStringArray(rawRule.from) || !rawRule.from.length || rawRule.from.some((item) => !item.trim())) {
          throw new Error(
            `Invalid config option "boundaries.rules[${i}].from" in ${filePath}: expected a non-empty array of non-empty strings.`,
          );
        }
        if (
          !isStringArray(rawRule.disallow) ||
          !rawRule.disallow.length ||
          rawRule.disallow.some((item) => !item.trim())
        ) {
          throw new Error(
            `Invalid config option "boundaries.rules[${i}].disallow" in ${filePath}: expected a non-empty array of non-empty strings.`,
          );
        }
        if (rawRule.allowTypeOnly !== undefined && typeof rawRule.allowTypeOnly !== 'boolean') {
          throw new Error(
            `Invalid config option "boundaries.rules[${i}].allowTypeOnly" in ${filePath}: expected a boolean.`,
          );
        }
        if (rawRule.message !== undefined && typeof rawRule.message !== 'string') {
          throw new Error(`Invalid config option "boundaries.rules[${i}].message" in ${filePath}: expected a string.`);
        }
        rules.push({
          name: rawRule.name,
          from: [...rawRule.from],
          disallow: [...rawRule.disallow],
          ...(rawRule.allowTypeOnly !== undefined ? { allowTypeOnly: rawRule.allowTypeOnly } : {}),
          ...(rawRule.message !== undefined ? { message: rawRule.message } : {}),
        });
      }
      boundaries.rules = rules;
      continue;
    }
    throw new Error(`Unknown boundaries option "${key}" in ${filePath}.`);
  }
  if (boundaries.noCycles && boundaries.rules?.some((rule) => rule.name === 'no-cycles')) {
    throw new Error(`Boundary rule name "no-cycles" is reserved when "noCycles" is enabled in ${filePath}.`);
  }
  return boundaries;
}

function validateConfig(data: unknown, filePath: string): ProjectConfig {
  if (!isRecord(data)) {
    throw new Error(`Config file ${filePath} must contain a JSON object.`);
  }
  const config: ProjectConfig = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === '$schema') {
      if (typeof value !== 'string') {
        throw new Error(`Invalid config option "$schema" in ${filePath}: expected a string.`);
      }
      continue;
    }
    if (STRING_ARRAY_KEY_SET.has(key)) {
      if (!isStringArray(value)) {
        throw new Error(`Invalid config option "${key}" in ${filePath}: expected an array of strings.`);
      }
      config[key as StringArrayKey] = [...value];
      continue;
    }
    if (BOOLEAN_KEY_SET.has(key)) {
      if (typeof value !== 'boolean') {
        throw new Error(`Invalid config option "${key}" in ${filePath}: expected a boolean.`);
      }
      config[key as BooleanKey] = value;
      continue;
    }
    if (key === 'scopes') {
      if (!isRecord(value)) {
        throw new Error(`Invalid config option "scopes" in ${filePath}: expected an object.`);
      }
      const scopes: NonNullable<ProjectConfig['scopes']> = {};
      for (const [scopeKey, scopeValue] of Object.entries(value)) {
        if (!SCOPE_KEY_SET.has(scopeKey)) {
          throw new Error(`Unknown scopes option "${scopeKey}" in ${filePath}.`);
        }
        if (!isStringArray(scopeValue)) {
          throw new Error(`Invalid config option "scopes.${scopeKey}" in ${filePath}: expected an array of strings.`);
        }
        scopes[scopeKey as ScopeKey] = [...scopeValue];
      }
      config.scopes = scopes;
      continue;
    }
    if (key === 'presets') {
      if (!isStringArray(value)) {
        throw new Error(`Invalid config option "presets" in ${filePath}: expected an array of strings.`);
      }
      config.presets = value.map((item) => assertFrameworkPreset(item));
      continue;
    }
    if (key === 'boundaries') {
      config.boundaries = validateBoundaries(value, filePath);
      continue;
    }
    throw new Error(`Unknown config option "${key}" in ${filePath}.`);
  }
  return config;
}

/**
 * Load a static JSON `code-inventory` project configuration without executing code.
 *
 * When `explicitPath` is provided, it is resolved relative to `process.cwd()` (matching `--from`, `--diff`, and
 * `--output`) and must exist. Otherwise, `code-inventory.json` is looked up in `directory` and `null` is returned when
 * absent.
 */
export function loadConfig(directory: string, explicitPath?: string): { path: string; config: ProjectConfig } | null {
  let filePath: string;
  if (explicitPath !== undefined) {
    if (explicitPath.trim() === '') {
      throw new Error('Config path must not be empty.');
    }
    filePath = resolve(explicitPath);
    if (!existsSync(filePath)) {
      throw new Error(`Config file does not exist: ${explicitPath}`);
    }
  } else {
    filePath = resolve(directory, 'code-inventory.json');
    if (!existsSync(filePath)) {
      return null;
    }
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `Could not read config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { path: filePath, config: validateConfig(data, filePath) };
}
