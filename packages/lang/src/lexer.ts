/**
 * Lexer for the Rufus NL-native language (.rf).
 *
 * Produces a flat stream of positioned tokens with zero unhandled exceptions.
 * Handles `spec Name = <raw natural language> [where <expr>];` by capturing
 * the unquoted natural-language meaning as a single `SpecMeaning` token.
 * Backtick strings become a single `Template` token holding their raw content.
 */

import type { Diagnostic, Span } from './ast.js';

export type TokenKind =
  // Keywords
  | 'struct'
  | 'spec'
  | 'where'
  | 'tool'
  | 'fn'
  | 'let'
  | 'mut'
  | 'return'
  | 'if'
  | 'else'
  | 'for'
  | 'in'
  | 'match'
  | 'go'
  | 'try'
  | 'catch'
  | 'ask'
  | 'is'
  | 'true'
  | 'false'
  | 'null'
  | 'import'
  | 'export'
  | 'const'
  | 'while'
  | 'break'
  | 'continue'
  | 'throw'
  | 'new'
  | 'await'
  // Literals & identifiers
  | 'Ident'
  | 'Number'
  | 'String'
  | 'Template'
  | 'SpecMeaning'
  // Punctuation & delimiters
  | '('
  | ')'
  | '{'
  | '}'
  | '['
  | ']'
  | ','
  | ':'
  | ';'
  | '.'
  | '..'
  | '?'
  | '??'
  | '->'
  | '=>'
  // Operators
  | '='
  | '=='
  | '!='
  | '!'
  | '<'
  | '<='
  | '>'
  | '>='
  | '&&'
  | '||'
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '+='
  | '-='
  | '*='
  | '/='
  | '++'
  | '--'
  // End of input
  | 'EOF';

export interface Token {
  kind: TokenKind;
  value: string;
  /** Raw content inside quotes for String / Template tokens (preserves escapes like `\{`). */
  raw?: string;
  span: Span;
}

export interface LexResult {
  tokens: Token[];
  diagnostics: Diagnostic[];
  sourceLines: string[];
}

export interface LexOptions {
  file?: string;
  startLine?: number;
  startCol?: number;
  sourceLines?: string[];
}

const KEYWORDS = new Set<TokenKind>([
  'struct',
  'spec',
  'where',
  'tool',
  'fn',
  'let',
  'mut',
  'return',
  'if',
  'else',
  'for',
  'in',
  'match',
  'go',
  'try',
  'catch',
  'ask',
  'is',
  'true',
  'false',
  'null',
  'import',
  'export',
  'const',
  'while',
  'break',
  'continue',
  'throw',
  'new',
  'await',
]);

const TWO_CHAR_TOKENS = new Set<string>([
  '==', '!=', '<=', '>=', '&&', '||', '->', '=>', '..',
  '??', '+=', '-=', '*=', '/=', '++', '--',
]);

const ONE_CHAR_TOKENS = new Set<string>([
  '(', ')', '{', '}', '[', ']', ',', ':', ';', '.', '?',
  '=', '!', '<', '>', '+', '-', '*', '/', '%',
]);

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_'
  );
}

function isIdentContinue(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

export function lex(source: string, options: LexOptions = {}): LexResult {
  const file = options.file ?? '<input>';
  const sourceLines = options.sourceLines ?? source.split(/\r?\n/);
  const tokens: Token[] = [];
  const diagnostics: Diagnostic[] = [];

  let i = 0;
  let line = options.startLine ?? 1;
  let col = options.startCol ?? 1;
  const len = source.length;

  const peek = (offset = 0): string => (i + offset < len ? source[i + offset] : '');

  const advance = (): string => {
    const ch = source[i++];
    if (ch === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  const getSourceLine = (lineNum: number): string | undefined => {
    return sourceLines[lineNum - 1];
  };

  const makeSpan = (startLine: number, startCol: number, endLine: number, endCol: number): Span => {
    if (endLine === startLine) {
      return { file, line: startLine, col: startCol, endCol: Math.max(startCol + 1, endCol) };
    }
    const lineLen = (getSourceLine(startLine)?.length ?? startCol) + 1;
    return { file, line: startLine, col: startCol, endCol: Math.max(startCol + 1, lineLen) };
  };

  const pushError = (code: string, message: string, span: Span, hint?: string): void => {
    diagnostics.push({
      code,
      severity: 'error',
      message,
      span,
      sourceLine: getSourceLine(span.line),
      hint,
    });
  };

  const skipWhitespaceAndComments = (): void => {
    while (i < len) {
      const ch = peek();
      if (isWhitespace(ch)) {
        advance();
        continue;
      }
      if (ch === '/' && peek(1) === '/') {
        while (i < len && peek() !== '\n') {
          advance();
        }
        continue;
      }
      break;
    }
  };

  /**
   * After `spec <Ident> =`, scan raw unquoted natural language up to `;`
   * or a word-bounded `where` keyword.
   */
  const scanSpecMeaning = (): void => {
    // Skip leading whitespace before the meaning begins so span points at the text.
    while (i < len && isWhitespace(peek())) {
      advance();
    }

    const startLine = line;
    const startCol = col;
    let buf = '';

    while (i < len) {
      const ch = peek();

      // Stop at statement terminator
      if (ch === ';') {
        break;
      }

      // Stop at line comment (preserve newline behavior by skipping comment)
      if (ch === '/' && peek(1) === '/') {
        while (i < len && peek() !== '\n') {
          advance();
        }
        continue;
      }

      // Stop at word-bounded `where` keyword
      if (
        source.startsWith('where', i) &&
        (buf.length === 0 || !isIdentContinue(buf[buf.length - 1])) &&
        (i + 5 >= len || !isIdentContinue(source[i + 5]))
      ) {
        break;
      }

      buf += advance();
    }

    const trimmed = buf.trim();
    const endLine = line;
    const endCol = col;
    tokens.push({
      kind: 'SpecMeaning',
      value: trimmed,
      span: makeSpan(startLine, startCol, endLine, endCol),
    });
  };

  const isAfterSpecEquals = (): boolean => {
    const n = tokens.length;
    return (
      n >= 3 &&
      tokens[n - 3].kind === 'spec' &&
      tokens[n - 2].kind === 'Ident' &&
      tokens[n - 1].kind === '='
    );
  };

  /**
   * Consume a backtick string (cursor on the opening backtick), including nested
   * strings and templates inside `${...}`. Returns false if it never closes.
   */
  const scanTemplate = (): boolean => {
    advance(); // opening `
    while (i < len) {
      const c = peek();
      if (c === '`') {
        advance();
        return true;
      }
      if (c === '\\') {
        advance();
        if (i < len) advance();
        continue;
      }
      if (c === '$' && peek(1) === '{') {
        advance();
        advance();
        let depth = 1;
        while (i < len && depth > 0) {
          const d = peek();
          if (d === '`') {
            if (!scanTemplate()) return false;
          } else if (d === '"') {
            advance();
            while (i < len && peek() !== '"') {
              if (advance() === '\\' && i < len) advance();
            }
            if (i < len) advance();
          } else {
            if (d === '{') depth++;
            if (d === '}') depth--;
            advance();
          }
        }
        continue;
      }
      advance();
    }
    return false;
  };

  while (i < len) {
    skipWhitespaceAndComments();
    if (i >= len) break;

    const startLine = line;
    const startCol = col;
    const ch = peek();

    // String literal
    if (ch === '"') {
      advance(); // consume opening "
      let value = '';
      let raw = '';
      let closed = false;

      while (i < len) {
        const c = peek();
        if (c === '"') {
          advance();
          closed = true;
          break;
        }
        if (c === '\\') {
          raw += advance();
          if (i < len) {
            const esc = advance();
            raw += esc;
            switch (esc) {
              case '"':
                value += '"';
                break;
              case '\\':
                value += '\\';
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
              case '{':
                value += '{';
                break;
              case '}':
                value += '}';
                break;
              default:
                value += esc;
                break;
            }
          }
          continue;
        }
        const nextCh = advance();
        value += nextCh;
        raw += nextCh;
      }

      const span = makeSpan(startLine, startCol, line, col);
      if (!closed) {
        pushError(
          'E0001',
          'Unterminated string literal',
          span,
          'Add a closing `"` to terminate this string literal.',
        );
      }

      tokens.push({
        kind: 'String',
        value,
        raw,
        span,
      });
      continue;
    }

    // Template literal
    if (ch === '`') {
      const begin = i;
      const closed = scanTemplate();
      const raw = source.slice(begin + 1, closed ? i - 1 : i);
      const span = makeSpan(startLine, startCol, line, col);
      if (!closed) {
        pushError(
          'E0001',
          'Unterminated template literal',
          span,
          'Add a closing backtick to terminate this template literal.',
        );
      }
      tokens.push({ kind: 'Template', value: raw, raw, span });
      continue;
    }

    // Number literal (careful not to consume `..` range operator as decimal point)
    if (isDigit(ch)) {
      let numStr = '';
      while (i < len && isDigit(peek())) {
        numStr += advance();
      }
      if (peek() === '.' && isDigit(peek(1))) {
        numStr += advance(); // '.'
        while (i < len && isDigit(peek())) {
          numStr += advance();
        }
      }
      tokens.push({
        kind: 'Number',
        value: numStr,
        span: makeSpan(startLine, startCol, line, col),
      });
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(ch)) {
      let ident = '';
      while (i < len && isIdentContinue(peek())) {
        ident += advance();
      }
      const kind: TokenKind = KEYWORDS.has(ident as TokenKind)
        ? (ident as TokenKind)
        : 'Ident';
      tokens.push({
        kind,
        value: ident,
        span: makeSpan(startLine, startCol, line, col),
      });
      continue;
    }

    // Two-character operators & punctuation
    const two = ch + peek(1);
    if (TWO_CHAR_TOKENS.has(two)) {
      advance();
      advance();
      tokens.push({
        kind: two as TokenKind,
        value: two,
        span: makeSpan(startLine, startCol, line, col),
      });
      continue;
    }

    // Single-character operators & punctuation
    if (ONE_CHAR_TOKENS.has(ch)) {
      advance();
      tokens.push({
        kind: ch as TokenKind,
        value: ch,
        span: makeSpan(startLine, startCol, line, col),
      });
      if (ch === '=' && isAfterSpecEquals()) {
        scanSpecMeaning();
      }
      continue;
    }

    // Unexpected character
    const bad = advance();
    pushError(
      'E0002',
      `Unexpected character '${bad}'`,
      makeSpan(startLine, startCol, line, col),
      'Remove or escape this character.',
    );
  }

  tokens.push({
    kind: 'EOF',
    value: '',
    span: { file, line, col, endCol: col + 1 },
  });

  return { tokens, diagnostics, sourceLines };
}
