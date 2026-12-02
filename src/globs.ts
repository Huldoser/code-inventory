import { posix } from 'node:path';
import picomatch from 'picomatch/posix.js';

/**
 * Rewrite a glob option for picomatch so that it keeps the syntax the options have always had: a backslash separates
 * path segments like a slash, `.` and `..` segments and repeated slashes are normalized, and parentheses, `|` and
 * double quotes are literal characters except in extglobs such as `@(a|b)`.
 */
function picomatchGlob(pattern: string): string {
  const normalized = posix.normalize(pattern.replaceAll('\\', '/'));
  const groups: boolean[] = [];
  let glob = '';
  for (let index = 0; index < normalized.length; index++) {
    const character = normalized[index]!;
    if (character === '(') {
      const extglob = index > 0 && '@!+*?'.includes(normalized[index - 1]!);
      groups.push(extglob);
      glob += extglob ? character : '\\(';
    } else if (character === ')') glob += groups.pop() ? character : '\\)';
    else if (character === '|') glob += groups.at(-1) ? character : '\\|';
    else if (character === '"') glob += '\\"';
    else glob += character;
  }
  return glob;
}

/**
 * Match slash-separated paths relative to the scan root against glob options. Matching is case-sensitive on every
 * platform, `*` and `**` skip dot files and folders unless the pattern names them, and a leading `!` is part of the
 * name rather than a negation. An empty pattern matches nothing.
 */
export function globMatcher(patterns: readonly string[]): (path: string) => boolean {
  const globs = patterns.filter((pattern) => pattern !== '').map(picomatchGlob);
  if (!globs.length) return () => false;
  const isMatch = picomatch(globs, { nonegate: true, posix: true });
  return (path) => isMatch(path);
}
