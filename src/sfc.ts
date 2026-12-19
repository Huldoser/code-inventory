import { sfcExtension } from './discovery.ts';

export const SFC_VIRTUAL_TOKEN = '.__ci_sfc__';
export const SFC_VIRTUAL_MARKER = `${SFC_VIRTUAL_TOKEN}.`;

const VIRTUAL_SFC_SUFFIX_GLOBAL = /\.__ci_sfc__(?:\.[jt]sx?)?/g;

const ALLOWED_SCRIPT_TYPES = new Set([
  'module',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'text/typescript',
  'application/typescript',
  'text/jsx',
  'text/tsx',
]);

export type VirtualSfcExtension = 'ts' | 'tsx' | 'js' | 'jsx';

export interface SfcScriptRange {
  start: number;
  end: number;
  lang: VirtualSfcExtension;
}

export interface ExtractedSfc {
  realPath: string;
  virtualPath: string;
  extension: VirtualSfcExtension;
  virtualText: string;
  blockCount: number;
}

/** Return true if a path ends with a supported Single File Component extension (.vue, .svelte, .astro). */
export function isSfcFile(path: string): boolean {
  return sfcExtension.test(path);
}

/** Construct the internal virtual TS/JS path for an SFC file. */
export function virtualSfcPath(realPath: string, extension: VirtualSfcExtension): string {
  return `${realPath}${SFC_VIRTUAL_MARKER}${extension}`;
}

/** Remove internal virtual SFC markers from diagnostic messages and paths. */
export function stripVirtualSfcSuffixes(text: string): string {
  return text.includes(SFC_VIRTUAL_TOKEN) ? text.replace(VIRTUAL_SFC_SUFFIX_GLOBAL, '') : text;
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function matchTagName(source: string, index: number, lowerTag: string): boolean {
  const end = index + lowerTag.length;
  if (end > source.length) return false;
  for (let i = 0; i < lowerTag.length; i++) {
    let ch = source.charCodeAt(index + i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== lowerTag.charCodeAt(i)) return false;
  }
  if (end === source.length) return true;
  const next = source.charCodeAt(end);
  return isWhitespaceCode(next) || next === 47 /* / */ || next === 62; /* > */
}

/** Find the closing '>' of an opening tag starting after `<tagName`, respecting quotes and `{...}` expressions. */
function findTagEnd(source: string, start: number): { end: number; selfClosing: boolean } {
  let quote = 0;
  let braceDepth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source.charCodeAt(i);
    if (quote !== 0) {
      if (braceDepth > 0 && ch === 92 /* \ */) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = 0;
      i++;
      continue;
    }
    if (ch === 34 /* " */ || ch === 39 /* ' */ || (braceDepth > 0 && ch === 96) /* ` */) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === 123 /* { */) {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === 125 /* } */ && braceDepth > 0) {
      braceDepth--;
      i++;
      continue;
    }
    if (braceDepth === 0 && ch === 62 /* > */) {
      let prev = i - 1;
      while (prev >= start && isWhitespaceCode(source.charCodeAt(prev))) prev--;
      return { end: i, selfClosing: prev >= start && source.charCodeAt(prev) === 47 /* / */ };
    }
    i++;
  }
  return { end: source.length, selfClosing: false };
}

/** Linearly parse HTML/SFC opening-tag attributes into a lowercase-keyed map. */
function parseTagAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    while (i < len && (isWhitespaceCode(rawAttrs.charCodeAt(i)) || rawAttrs.charCodeAt(i) === 47) /* / */) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len) {
      const ch = rawAttrs.charCodeAt(i);
      if (isWhitespaceCode(ch) || ch === 61 /* = */ || ch === 47 /* / */ || ch === 62 /* > */) break;
      i++;
    }
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && isWhitespaceCode(rawAttrs.charCodeAt(i))) i++;
    if (i < len && rawAttrs.charCodeAt(i) === 61 /* = */) {
      i++;
      while (i < len && isWhitespaceCode(rawAttrs.charCodeAt(i))) i++;
      if (i >= len) {
        attrs.set(name, '');
        break;
      }
      const ch = rawAttrs.charCodeAt(i);
      if (ch === 34 /* " */ || ch === 39 /* ' */) {
        const quote = ch;
        i++;
        const valStart = i;
        while (i < len && rawAttrs.charCodeAt(i) !== quote) i++;
        attrs.set(name, rawAttrs.slice(valStart, i));
        if (i < len) i++;
      } else if (ch === 123 /* { */) {
        const valStart = i;
        let depth = 0;
        let innerQuote = 0;
        while (i < len) {
          const c = rawAttrs.charCodeAt(i);
          if (innerQuote !== 0) {
            if (c === 92 /* \ */) {
              i += 2;
              continue;
            }
            if (c === innerQuote) innerQuote = 0;
          } else if (c === 34 || c === 39 || c === 96) {
            innerQuote = c;
          } else if (c === 123) {
            depth++;
          } else if (c === 125) {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
          i++;
        }
        attrs.set(name, rawAttrs.slice(valStart, i));
      } else {
        const valStart = i;
        while (i < len) {
          const c = rawAttrs.charCodeAt(i);
          if (isWhitespaceCode(c) || c === 62 /* > */) break;
          i++;
        }
        attrs.set(name, rawAttrs.slice(valStart, i));
      }
    } else {
      attrs.set(name, '');
    }
  }
  return attrs;
}

function classifyScriptTag(attrs: Map<string, string>): VirtualSfcExtension | null {
  if (attrs.has('src')) return null;

  let mime = '';
  const rawType = attrs.get('type');
  if (rawType !== undefined) {
    mime = rawType.split(';', 1)[0]!.trim().toLowerCase();
    if (mime !== '' && !ALLOWED_SCRIPT_TYPES.has(mime)) return null;
  }

  const rawLang = attrs.get('lang');
  if (rawLang !== undefined) {
    const lang = rawLang.trim().toLowerCase();
    if (lang === 'ts' || lang === 'typescript') return 'ts';
    if (lang === 'tsx') return 'tsx';
    if (lang === 'jsx') return 'jsx';
    if (lang === 'js' || lang === 'javascript' || lang === '') return 'js';
    return null;
  }

  if (mime === 'text/typescript' || mime === 'application/typescript') return 'ts';
  if (mime === 'text/tsx') return 'tsx';
  if (mime === 'text/jsx') return 'jsx';
  return 'js';
}

function findClosingRawTag(source: string, start: number, lowerTag: string): { contentEnd: number; tagEnd: number } {
  let i = start;
  while (i < source.length) {
    const lt = source.indexOf('</', i);
    if (lt === -1) return { contentEnd: source.length, tagEnd: source.length };
    if (matchTagName(source, lt + 2, lowerTag)) {
      const afterName = lt + 2 + lowerTag.length;
      if (
        afterName === source.length ||
        isWhitespaceCode(source.charCodeAt(afterName)) ||
        source.charCodeAt(afterName) === 62
      ) {
        const gt = source.indexOf('>', afterName);
        return { contentEnd: lt, tagEnd: gt === -1 ? source.length : gt + 1 };
      }
    }
    i = lt + 2;
  }
  return { contentEnd: source.length, tagEnd: source.length };
}

function skipVueTemplate(source: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) return source.length;
    if (source.startsWith('<!--', lt)) {
      const endComment = source.indexOf('-->', lt + 4);
      if (endComment === -1) return source.length;
      i = endComment + 3;
      continue;
    }
    if (source.charCodeAt(lt + 1) === 47 /* / */) {
      if (matchTagName(source, lt + 2, 'template')) {
        const gt = source.indexOf('>', lt + 10);
        depth--;
        i = gt === -1 ? source.length : gt + 1;
        if (depth === 0) return i;
        continue;
      }
      i = lt + 2;
      continue;
    }
    if (matchTagName(source, lt + 1, 'template')) {
      const { end, selfClosing } = findTagEnd(source, lt + 9);
      if (!selfClosing) depth++;
      i = end < source.length ? end + 1 : source.length;
      continue;
    }
    if (lt + 1 < source.length && isAsciiAlpha(source.charCodeAt(lt + 1))) {
      const { end } = findTagEnd(source, lt + 2);
      i = end < source.length ? end + 1 : source.length;
      continue;
    }
    i = lt + 1;
  }
  return source.length;
}

function matchFenceLineEnd(source: string, index: number): { valid: boolean; nextLineStart: number } {
  if (!source.startsWith('---', index)) return { valid: false, nextLineStart: index };
  let j = index + 3;
  while (j < source.length && isHorizontalWhitespace(source.charCodeAt(j))) j++;
  if (j === source.length) return { valid: true, nextLineStart: j };
  const ch = source.charCodeAt(j);
  if (ch === 10 /* \n */) return { valid: true, nextLineStart: j + 1 };
  if (ch === 13 /* \r */) {
    return { valid: true, nextLineStart: j + 1 < source.length && source.charCodeAt(j + 1) === 10 ? j + 2 : j + 1 };
  }
  return { valid: false, nextLineStart: index };
}

/** Extract leading `--- ... ---` TypeScript frontmatter from an `.astro` file in O(n). */
function extractAstroFrontmatter(source: string): { range: SfcScriptRange; nextIndex: number } | null {
  let i = 0;
  if (source.charCodeAt(0) === 0xfeff) i = 1;
  while (i < source.length && isWhitespaceCode(source.charCodeAt(i))) i++;
  const open = matchFenceLineEnd(source, i);
  if (!open.valid || open.nextLineStart >= source.length) return null;

  const bodyStart = open.nextLineStart;
  let j = bodyStart;
  let atLineStart = true;
  type State = 'code' | 'lineComment' | 'blockComment' | 'singleQuote' | 'doubleQuote' | 'template';
  let state: State = 'code';
  const templateBraceDepths: number[] = [];

  while (j < source.length) {
    if (state === 'code' && templateBraceDepths.length === 0 && atLineStart) {
      const close = matchFenceLineEnd(source, j);
      if (close.valid) {
        return {
          range: { start: bodyStart, end: j, lang: 'ts' },
          nextIndex: close.nextLineStart,
        };
      }
    }

    const ch = source.charCodeAt(j);
    if (ch === 10 /* \n */ || ch === 13 /* \r */) {
      if (state === 'lineComment' || state === 'singleQuote' || state === 'doubleQuote') {
        state = 'code';
      }
      atLineStart = true;
      if (ch === 13 && j + 1 < source.length && source.charCodeAt(j + 1) === 10) j += 2;
      else j++;
      continue;
    }

    if (state === 'lineComment') {
      j++;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === 42 /* * */ && j + 1 < source.length && source.charCodeAt(j + 1) === 47 /* / */) {
        state = 'code';
        j += 2;
        atLineStart = false;
        continue;
      }
      j++;
      continue;
    }

    if (state === 'singleQuote' || state === 'doubleQuote') {
      const quote = state === 'singleQuote' ? 39 : 34;
      if (ch === 92 /* \ */) {
        j += 2;
        atLineStart = false;
        continue;
      }
      if (ch === quote) state = 'code';
      j++;
      atLineStart = false;
      continue;
    }

    if (state === 'template') {
      if (ch === 92 /* \ */) {
        j += 2;
        atLineStart = false;
        continue;
      }
      if (ch === 96 /* ` */) {
        state = 'code';
        j++;
        atLineStart = false;
        continue;
      }
      if (ch === 36 /* $ */ && j + 1 < source.length && source.charCodeAt(j + 1) === 123 /* { */) {
        templateBraceDepths.push(1);
        state = 'code';
        j += 2;
        atLineStart = false;
        continue;
      }
      j++;
      atLineStart = false;
      continue;
    }

    // state === 'code'
    if (ch === 47 /* / */ && j + 1 < source.length) {
      const next = source.charCodeAt(j + 1);
      if (next === 47 /* / */) {
        state = 'lineComment';
        j += 2;
        atLineStart = false;
        continue;
      }
      if (next === 42 /* * */) {
        state = 'blockComment';
        j += 2;
        atLineStart = false;
        continue;
      }
    } else if (ch === 39 /* ' */) {
      state = 'singleQuote';
    } else if (ch === 34 /* " */) {
      state = 'doubleQuote';
    } else if (ch === 96 /* ` */) {
      state = 'template';
    } else if (templateBraceDepths.length > 0) {
      if (ch === 123 /* { */) {
        templateBraceDepths[templateBraceDepths.length - 1]!++;
      } else if (ch === 125 /* } */) {
        const remaining = templateBraceDepths[templateBraceDepths.length - 1]! - 1;
        if (remaining === 0) {
          templateBraceDepths.pop();
          state = 'template';
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] = remaining;
        }
      }
    }
    atLineStart = false;
    j++;
  }

  return null;
}

function maskGap(source: string, start: number, end: number, separateSameLine: boolean): string {
  if (start >= end) return '';
  const chars: string[] = [];
  let hasNewline = false;
  for (let i = start; i < end; i++) {
    const code = source.charCodeAt(i);
    if (code === 10 || code === 13) {
      hasNewline = true;
      chars.push(source[i]!);
    } else {
      chars.push(' ');
    }
  }
  if (separateSameLine && !hasNewline && chars.length > 0) {
    chars[0] = ';';
  }
  return chars.join('');
}

function chooseVirtualExtension(ranges: readonly SfcScriptRange[]): VirtualSfcExtension {
  let hasTsx = false;
  let hasTs = false;
  let hasJsx = false;
  for (const range of ranges) {
    if (range.lang === 'tsx') hasTsx = true;
    else if (range.lang === 'ts') hasTs = true;
    else if (range.lang === 'jsx') hasJsx = true;
  }
  if (hasTsx || (hasTs && hasJsx)) return 'tsx';
  if (hasTs) return 'ts';
  if (hasJsx) return 'jsx';
  return 'js';
}

/**
 * Extract script blocks from a `.vue`, `.svelte`, or `.astro` Single File Component without executing code,
 * producing virtual TS/JS source with identical UTF-16 offsets and newline layout.
 */
export function extractSfc(realPath: string, source: string): ExtractedSfc {
  const isAstro = realPath.endsWith('.astro');
  const isVue = realPath.endsWith('.vue');
  const isSvelte = realPath.endsWith('.svelte');

  const ranges: SfcScriptRange[] = [];
  let i = 0;

  if (isAstro) {
    const fm = extractAstroFrontmatter(source);
    if (fm) {
      ranges.push(fm.range);
      i = fm.nextIndex;
    }
  }

  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) break;

    if (source.startsWith('<!--', lt)) {
      const endComment = source.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      i = endComment + 3;
      continue;
    }

    if (matchTagName(source, lt + 1, 'script')) {
      const attrStart = lt + 7;
      const { end, selfClosing } = findTagEnd(source, attrStart);
      if (end >= source.length) break;
      if (selfClosing) {
        i = end + 1;
        continue;
      }
      const attrs = parseTagAttributes(source.slice(attrStart, end));
      const lang = classifyScriptTag(attrs);
      const bodyStart = end + 1;
      const { contentEnd, tagEnd } = findClosingRawTag(source, bodyStart, 'script');
      if (lang !== null) {
        ranges.push({ start: bodyStart, end: contentEnd, lang });
      }
      i = tagEnd;
      continue;
    }

    if (matchTagName(source, lt + 1, 'style')) {
      const { end, selfClosing } = findTagEnd(source, lt + 6);
      if (end >= source.length) break;
      if (selfClosing) {
        i = end + 1;
        continue;
      }
      const { tagEnd } = findClosingRawTag(source, end + 1, 'style');
      i = tagEnd;
      continue;
    }

    if (isVue && matchTagName(source, lt + 1, 'template')) {
      const { end, selfClosing } = findTagEnd(source, lt + 9);
      if (end >= source.length) break;
      i = selfClosing ? end + 1 : skipVueTemplate(source, end + 1);
      continue;
    }

    if (isSvelte && matchTagName(source, lt + 1, 'svelte:head')) {
      const { end, selfClosing } = findTagEnd(source, lt + 12);
      if (end >= source.length) break;
      if (selfClosing) {
        i = end + 1;
        continue;
      }
      const { tagEnd } = findClosingRawTag(source, end + 1, 'svelte:head');
      i = tagEnd;
      continue;
    }

    if (lt + 1 < source.length && isAsciiAlpha(source.charCodeAt(lt + 1))) {
      const { end } = findTagEnd(source, lt + 2);
      i = end < source.length ? end + 1 : source.length;
      continue;
    }

    i = lt + 1;
  }

  const extension = chooseVirtualExtension(ranges);
  const chunks: string[] = [];
  let cursor = 0;
  for (let idx = 0; idx < ranges.length; idx++) {
    const range = ranges[idx]!;
    chunks.push(maskGap(source, cursor, range.start, idx > 0));
    chunks.push(source.slice(range.start, range.end));
    cursor = range.end;
  }
  chunks.push(maskGap(source, cursor, source.length, false));

  return {
    realPath,
    virtualPath: virtualSfcPath(realPath, extension),
    extension,
    virtualText: chunks.join(''),
    blockCount: ranges.length,
  };
}
