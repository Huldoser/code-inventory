import { LanguageVariant, SyntaxKind } from 'typescript/ast';
import { createScanner as createAstScanner } from 'typescript/ast/scanner';

/** Parse a JSONC file (comments and trailing commas) using the TypeScript lexer. */
export function parseJsonc(text: string): unknown {
  const scanner = createAstScanner(true, LanguageVariant.Standard, text);
  const tokens: { kind: SyntaxKind; text: string }[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    tokens.push({ kind, text: scanner.getTokenText() });
  }
  if (!tokens.length) return undefined;
  let json = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1];
    if (
      token.kind === SyntaxKind.CommaToken &&
      (next?.kind === SyntaxKind.CloseBraceToken || next?.kind === SyntaxKind.CloseBracketToken)
    ) {
      continue;
    }
    json += token.text;
  }
  return JSON.parse(json);
}
