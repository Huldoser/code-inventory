/**
 * Parse the top-level `packages` list from a `pnpm-workspace.yaml` file.
 * Supports block sequences and inline flow sequences with quoted or plain scalars,
 * comments, YAML document markers, UTF-8 BOM, and LF/CRLF line endings.
 */
export function parsePnpmWorkspacePackages(content: string): string[] {
  const normalized = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const lines = normalized.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isBlankOrComment(line)) continue;
    if (/^\s/.test(line)) continue;
    if (isDocumentStart(line)) continue;
    if (isDocumentEnd(line)) break;

    const match = /^(?:packages[ \t]*:(?=$|[ \t])|'packages'[ \t]*:|"packages"[ \t]*:)(.*)$/.exec(line);
    if (!match) continue;

    const rest = match[1]!.trimStart();
    if (rest === '' || rest.startsWith('#')) {
      return parseBlockSequence(lines, i + 1);
    }
    if (rest.startsWith('[')) {
      return parseFlowSequence(rest);
    }
    rejectUnsupportedStart(rest);
    throw new Error('Expected a packages list in pnpm-workspace.yaml.');
  }

  throw new Error('Expected a packages list in pnpm-workspace.yaml.');
}

function isBlankOrComment(line: string): boolean {
  return /^[ \t]*(?:#.*)?$/.test(line);
}

function isDocumentStart(line: string): boolean {
  return /^---(?=$|[ \t])/.test(line);
}

function isDocumentEnd(line: string): boolean {
  return /^\.\.\.(?=$|[ \t])/.test(line);
}

function parseBlockSequence(lines: string[], startIndex: number): string[] {
  const items: string[] = [];
  let itemIndent: number | null = null;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i]!;
    if (isBlankOrComment(line)) continue;
    if (isDocumentStart(line) || isDocumentEnd(line)) break;

    const leading = /^[ \t]*/.exec(line)![0];
    if (leading.includes('\t')) {
      throw new Error('Tabs are not supported for indentation in pnpm-workspace.yaml.');
    }
    const indent = leading.length;
    const trimmed = line.slice(indent);

    const itemMatch = /^-(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmed);
    if (itemMatch) {
      if (itemIndent === null) {
        itemIndent = indent;
      } else if (indent !== itemIndent) {
        throw new Error('Inconsistent indentation in pnpm-workspace.yaml packages list.');
      }
      const rawValue = (itemMatch[1] ?? '').trimStart();
      items.push(parseBlockScalar(rawValue));
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (items.length === 0 && trimmed.startsWith('[')) {
      const flowItems = parseFlowSequence(trimmed);
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j]!;
        if (isBlankOrComment(nextLine)) continue;
        if (isDocumentStart(nextLine) || isDocumentEnd(nextLine) || !/^\s/.test(nextLine)) break;
        throw new Error('Unexpected indented content after packages list in pnpm-workspace.yaml.');
      }
      return flowItems;
    }

    if (items.length === 0) {
      rejectUnsupportedStart(trimmed);
      throw new Error('Expected a packages list in pnpm-workspace.yaml.');
    }
    throw new Error('Nested mappings or multi-line entries are not supported in pnpm-workspace.yaml packages.');
  }

  if (items.length === 0) {
    throw new Error('Expected a non-empty packages list in pnpm-workspace.yaml.');
  }
  return items;
}

function parseBlockScalar(raw: string): string {
  if (raw === '' || raw.startsWith('#')) {
    throw new Error('Empty or unsupported entry in pnpm-workspace.yaml packages list.');
  }
  if (raw.startsWith("'")) {
    const { value, nextPos } = parseSingleQuoted(raw, 0);
    assertOnlyTrailingComment(raw, nextPos);
    return value;
  }
  if (raw.startsWith('"')) {
    const { value, nextPos } = parseDoubleQuoted(raw, 0);
    assertOnlyTrailingComment(raw, nextPos);
    return value;
  }
  rejectUnsupportedStart(raw);
  const value = stripPlainComment(raw).trimEnd();
  if (!value) {
    throw new Error('Empty or unsupported entry in pnpm-workspace.yaml packages list.');
  }
  if (/:(?:\s|$)/.test(value)) {
    throw new Error('Nested mappings are not supported in pnpm-workspace.yaml packages.');
  }
  return value;
}

function parseFlowSequence(text: string): string[] {
  const items: string[] = [];
  let pos = 1;
  const skipWs = () => {
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos++;
  };

  skipWs();
  if (pos >= text.length) {
    throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
  }
  if (text[pos] === ']') {
    pos++;
    assertOnlyTrailingComment(text, pos);
    throw new Error('Expected a non-empty packages list in pnpm-workspace.yaml.');
  }

  while (true) {
    skipWs();
    if (pos >= text.length) {
      throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
    }
    const ch = text[pos]!;
    if (ch === ']') {
      pos++;
      break;
    }
    if (ch === ',') {
      throw new Error('Empty entry in pnpm-workspace.yaml packages list.');
    }
    if (ch === '#') {
      throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
    }

    let value: string;
    if (ch === "'") {
      const parsed = parseSingleQuoted(text, pos);
      value = parsed.value;
      pos = parsed.nextPos;
    } else if (ch === '"') {
      const parsed = parseDoubleQuoted(text, pos);
      value = parsed.value;
      pos = parsed.nextPos;
    } else {
      rejectUnsupportedStart(text.slice(pos));
      const start = pos;
      while (pos < text.length) {
        const current = text[pos]!;
        if (current === ',' || current === ']') break;
        if (current === '#' && (text[pos - 1] === ' ' || text[pos - 1] === '\t')) {
          throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
        }
        if (current === '[' || current === '{' || current === '}') {
          throw new Error('Nested collections are not supported in pnpm-workspace.yaml packages.');
        }
        pos++;
      }
      if (pos >= text.length) {
        throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
      }
      value = text.slice(start, pos).trimEnd();
      if (!value) {
        throw new Error('Empty entry in pnpm-workspace.yaml packages list.');
      }
      if (/:(?:\s|$)/.test(value)) {
        throw new Error('Nested mappings are not supported in pnpm-workspace.yaml packages.');
      }
    }

    items.push(value);
    skipWs();
    if (pos >= text.length) {
      throw new Error('Unclosed flow sequence in pnpm-workspace.yaml.');
    }
    if (text[pos] === ',') {
      pos++;
      skipWs();
      if (pos < text.length && text[pos] === ']') {
        pos++;
        break;
      }
      continue;
    }
    if (text[pos] === ']') {
      pos++;
      break;
    }
    if (text[pos] === ':') {
      throw new Error('Nested mappings are not supported in pnpm-workspace.yaml packages.');
    }
    throw new Error('Expected "," or "]" in pnpm-workspace.yaml packages list.');
  }

  assertOnlyTrailingComment(text, pos);
  if (items.length === 0) {
    throw new Error('Expected a non-empty packages list in pnpm-workspace.yaml.');
  }
  return items;
}

function parseSingleQuoted(text: string, start: number): { value: string; nextPos: number } {
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i++;
        continue;
      }
      return { value, nextPos: i + 1 };
    }
    value += ch;
  }
  throw new Error('Unclosed single-quoted string in pnpm-workspace.yaml.');
}

function parseDoubleQuoted(text: string, start: number): { value: string; nextPos: number } {
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      return { value, nextPos: i + 1 };
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        throw new Error('Unclosed double-quoted string in pnpm-workspace.yaml.');
      }
      i++;
      switch (next) {
        case '"':
          value += '"';
          break;
        case '\\':
          value += '\\';
          break;
        case '/':
          value += '/';
          break;
        case 'n':
          value += '\n';
          break;
        case 'r':
          value += '\r';
          break;
        case 't':
          value += '\t';
          break;
        case 'b':
          value += '\b';
          break;
        case 'f':
          value += '\f';
          break;
        case '0':
          value += '\0';
          break;
        case 'a':
          value += '\x07';
          break;
        case 'v':
          value += '\v';
          break;
        case 'e':
          value += '\x1b';
          break;
        case ' ':
          value += ' ';
          break;
        case 'x': {
          const hex = text.slice(i + 1, i + 3);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
            throw new Error('Invalid hex escape sequence in pnpm-workspace.yaml.');
          }
          value += String.fromCharCode(parseInt(hex, 16));
          i += 2;
          break;
        }
        case 'u': {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error('Invalid unicode escape sequence in pnpm-workspace.yaml.');
          }
          value += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        case 'U': {
          const hex = text.slice(i + 1, i + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
            throw new Error('Invalid unicode escape sequence in pnpm-workspace.yaml.');
          }
          const codePoint = parseInt(hex, 16);
          if (codePoint > 0x10ffff) {
            throw new Error('Invalid unicode code point in pnpm-workspace.yaml.');
          }
          value += String.fromCodePoint(codePoint);
          i += 8;
          break;
        }
        default:
          throw new Error(`Invalid escape sequence "\\${next}" in pnpm-workspace.yaml.`);
      }
      continue;
    }
    value += ch;
  }
  throw new Error('Unclosed double-quoted string in pnpm-workspace.yaml.');
}

function rejectUnsupportedStart(text: string): void {
  const first = text[0];
  if (first === '|' || first === '>') {
    throw new Error('Block scalars are not supported in pnpm-workspace.yaml.');
  }
  if (first === '&' || first === '*') {
    throw new Error('YAML anchors and aliases are not supported in pnpm-workspace.yaml.');
  }
  if (first === '[' || first === '{') {
    throw new Error('Nested collections are not supported in pnpm-workspace.yaml packages.');
  }
  if (text.startsWith('!!')) {
    throw new Error('YAML tags are not supported in pnpm-workspace.yaml.');
  }
  if ((first === '-' || first === '?') && (text.length === 1 || text[1] === ' ' || text[1] === '\t')) {
    throw new Error('Nested collections or complex keys are not supported in pnpm-workspace.yaml packages.');
  }
}

function stripPlainComment(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i);
    }
  }
  return text;
}

function assertOnlyTrailingComment(text: string, startPos: number): void {
  let pos = startPos;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos++;
  if (pos === text.length) return;
  if (text[pos] === '#' && pos > startPos) return;
  throw new Error('Unexpected trailing content in pnpm-workspace.yaml.');
}
