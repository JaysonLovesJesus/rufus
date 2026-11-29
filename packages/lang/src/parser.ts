/**
 * Recursive-Descent Parser for the Rufus NL-native language (.rf).
 *
 * Never throws unhandled exceptions on syntax errors — collects structured
 * Diagnostics with exact Span and sourceLine information and recovers cleanly.
 */

import type {
  ArrowExpr,
  ArrowParam,
  AskExpr,
  AssignOp,
  BinaryExpr,
  Decl,
  Diagnostic,
  Expr,
  FieldDecl,
  FnDecl,
  ForStmt,
  GoStmt,
  IfStmt,
  ImportDecl,
  ImportSpecifier,
  LetStmt,
  MatchArm,
  MatchStmt,
  Program,
  NewExpr,
  ReturnStmt,
  SessionExpr,
  Span,
  SpecDecl,
  Stmt,
  StructDecl,
  TemplateExpr,
  TemplatePart,
  ThrowStmt,
  ToolDecl,
  TryCatchStmt,
  TypeRef,
  WhileStmt,
} from './ast.js';
import { lex, type Token, type TokenKind } from './lexer.js';

export interface ParseResult {
  program: Program;
  diagnostics: Diagnostic[];
}

const TOP_LEVEL_KEYWORDS = new Set<TokenKind>([
  'struct',
  'spec',
  'tool',
  'fn',
  'import',
  'export',
  'let',
  'const',
]);

const STMT_START_KEYWORDS = new Set<TokenKind>([
  'let',
  'return',
  'if',
  'for',
  'match',
  'go',
  'try',
  'struct',
  'spec',
  'tool',
  'fn',
  'const',
  'while',
  'break',
  'continue',
  'throw',
  'import',
  'export',
]);

const ASSIGN_OPS = new Set<TokenKind>(['=', '+=', '-=', '*=', '/=', '++', '--']);

const EXPR_START_TOKENS = new Set<TokenKind>([
  'Ident',
  'Number',
  'String',
  'Template',
  'true',
  'false',
  'null',
  '(',
  '[',
  '{',
  '!',
  '-',
  '--',
  'ask',
  'new',
  'await',
]);

const KEYWORD_AS_NAME = new Set<TokenKind>([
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

class Parser {
  private readonly tokens: Token[];
  private readonly file: string;
  private readonly sourceLines: string[];
  private readonly diagnostics: Diagnostic[];
  private pos = 0;
  /** Memoized `startsTernary` answers by token position, so nesting stays cheap. */
  private readonly ternaryAt = new Map<number, boolean>();

  constructor(
    tokens: Token[],
    file: string,
    sourceLines: string[],
    diagnostics: Diagnostic[],
  ) {
    this.tokens = tokens;
    this.file = file;
    this.sourceLines = sourceLines;
    this.diagnostics = diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    if (idx < this.tokens.length) {
      return this.tokens[idx];
    }
    return this.tokens[this.tokens.length - 1];
  }

  private prev(): Token {
    return this.tokens[Math.max(0, this.pos - 1)];
  }

  private isAtEnd(): boolean {
    return this.peek().kind === 'EOF';
  }

  private check(kind: TokenKind): boolean {
    return this.peek().kind === kind;
  }

  private advance(): Token {
    const tok = this.peek();
    if (!this.isAtEnd()) {
      this.pos++;
    }
    return tok;
  }

  private match(...kinds: TokenKind[]): Token | undefined {
    for (const k of kinds) {
      if (this.check(k)) {
        return this.advance();
      }
    }
    return undefined;
  }

  private spanFrom(start: Span, end: Span = this.prev().span): Span {
    if (end.line === start.line) {
      return {
        file: start.file,
        line: start.line,
        col: start.col,
        endCol: Math.max(start.col + 1, end.endCol),
      };
    }
    const lineLen = (this.sourceLines[start.line - 1]?.length ?? start.col) + 1;
    return {
      file: start.file,
      line: start.line,
      col: start.col,
      endCol: Math.max(start.col + 1, lineLen),
    };
  }

  private error(
    code: string,
    message: string,
    span: Span = this.peek().span,
    hint?: string,
    fix?: string,
  ): void {
    this.diagnostics.push({
      code,
      severity: 'error',
      message,
      span,
      sourceLine: this.sourceLines[span.line - 1],
      hint,
      fix,
    });
  }

  private expect(kind: TokenKind, message?: string, hint?: string): Token | undefined {
    if (this.check(kind)) {
      return this.advance();
    }
    const tok = this.peek();
    const got = tok.kind === 'EOF' ? 'end of file' : `'${tok.value || tok.kind}'`;
    this.error(
      'E0100',
      message ?? `Expected '${kind}', found ${got}`,
      tok.span,
      hint,
    );
    return undefined;
  }

  private expectIdent(context: string): Token {
    if (this.check('Ident')) {
      return this.advance();
    }
    const tok = this.peek();
    const got = tok.kind === 'EOF' ? 'end of file' : `'${tok.value || tok.kind}'`;
    this.error('E0101', `Expected identifier for ${context}, found ${got}`, tok.span);
    return { kind: 'Ident', value: '<error>', span: tok.span };
  }

  private isNameToken(tok: Token): boolean {
    return tok.kind === 'Ident' || KEYWORD_AS_NAME.has(tok.kind);
  }

  private syncTopLevel(): void {
    while (!this.isAtEnd() && !TOP_LEVEL_KEYWORDS.has(this.peek().kind)) {
      this.advance();
    }
  }

  private syncStmt(): void {
    while (!this.isAtEnd()) {
      const k = this.peek().kind;
      if (k === ';') {
        this.advance();
        return;
      }
      if (k === '}' || STMT_START_KEYWORDS.has(k)) {
        return;
      }
      this.advance();
    }
  }

  // ------------------------------------------------------------------ Program

  parseProgram(source: string): Program {
    const decls: Decl[] = [];

    while (!this.isAtEnd()) {
      const before = this.pos;
      const decl = this.parseDecl();
      if (decl) {
        decls.push(decl);
      } else if (this.pos === before) {
        // Ensure forward progress on unexpected top-level tokens
        const bad = this.advance();
        this.error(
          'E0102',
          `Unexpected token '${bad.value || bad.kind}' at top level`,
          bad.span,
          'Expected a top-level declaration: `import`, `export`, `struct`, `spec`, `tool`, `fn`, `let`, or `const`.',
        );
        this.syncTopLevel();
      }
    }

    return {
      file: this.file,
      source,
      decls,
    };
  }

  parseSingleExpr(): Expr {
    const expr = this.parseExpr();
    if (!this.isAtEnd()) {
      const extra = this.peek();
      this.error(
        'E0103',
        `Unexpected token '${extra.value || extra.kind}' inside interpolation`,
        extra.span,
      );
    }
    return expr;
  }

  // ------------------------------------------------------------------ Declarations

  private parseDecl(): Decl | undefined {
    const tok = this.peek();
    switch (tok.kind) {
      case 'struct':
        return this.parseStructDecl();
      case 'spec':
        return this.parseSpecDecl();
      case 'tool':
        return this.parseToolDecl();
      case 'fn':
        return this.parseFnDecl();
      case 'import':
        return this.parseImportDecl();
      case 'export':
        return this.parseExportDecl();
      case 'let':
      case 'const':
        return this.parseLetStmt(false);
      default:
        return undefined;
    }
  }

  private parseExportDecl(): Decl | undefined {
    this.advance(); // 'export'
    switch (this.peek().kind) {
      case 'struct':
      case 'spec':
      case 'fn':
      case 'let':
      case 'const': {
        const decl = this.parseDecl() as StructDecl | SpecDecl | FnDecl | LetStmt;
        decl.exported = true;
        return decl;
      }
      default:
        this.error(
          'E0119',
          "Expected 'fn', 'struct', 'spec', 'let', or 'const' after 'export'",
          this.peek().span,
        );
        return undefined;
    }
  }

  private parseImportDecl(): ImportDecl {
    const startTok = this.advance(); // 'import'
    let defaultName: string | undefined;
    let namespace: string | undefined;
    const named: ImportSpecifier[] = [];

    // `import "x";` has no clause at all
    if (!this.check('String')) {
      let hasMore = true;
      if (this.check('Ident')) {
        defaultName = this.advance().value;
        hasMore = Boolean(this.match(','));
      }
      if (hasMore) {
        if (this.match('*')) {
          this.expectWord('as', "Expected 'as' after '*' in import");
          namespace = this.expectIdent('namespace import name').value;
        } else if (this.expect('{', "Expected a name, '*', or '{' after 'import'")) {
          this.parseImportSpecifiers(named);
        }
      }
      this.expectWord('from', "Expected 'from' after import names");
    }

    const sourceTok = this.expect('String', 'Expected a module path string in import');
    const endTok = this.expect(';', "Expected ';' after import");
    if (!sourceTok || !endTok) this.syncStmt();
    return {
      kind: 'ImportDecl',
      source: sourceTok?.value ?? '',
      ...(defaultName !== undefined ? { defaultName } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
      named,
      span: this.spanFrom(startTok.span, endTok?.span ?? sourceTok?.span),
    };
  }

  private parseImportSpecifiers(named: ImportSpecifier[]): void {
    while (!this.isAtEnd() && !this.check('}')) {
      const tok = this.peek();
      if (!this.isNameToken(tok) && tok.kind !== 'String') {
        this.expectIdent('imported name');
        break;
      }
      this.advance();
      let local = tok;
      if (this.checkWord('as')) {
        this.advance();
        local = this.expectIdent('import alias');
      } else if (tok.kind !== 'Ident') {
        this.error(
          'E0120',
          `Imported name '${tok.value}' needs an alias: \`${tok.value} as someName\``,
          tok.span,
        );
      }
      named.push({
        imported: tok.value,
        local: local.value,
        span: this.spanFrom(tok.span, local.span),
      });
      if (!this.match(',')) break;
    }
    this.expect('}', "Expected '}' to close import names");
  }

  /** `as` and `from` are contextual words, not reserved keywords. */
  private checkWord(word: string): boolean {
    return this.check('Ident') && this.peek().value === word;
  }

  private expectWord(word: string, message: string): void {
    if (this.checkWord(word)) {
      this.advance();
    } else {
      this.error('E0100', message, this.peek().span);
    }
  }

  private parseStructDecl(): StructDecl {
    const startTok = this.advance(); // 'struct'
    const nameTok = this.expectIdent('struct name');
    this.expect('{', `Expected '{' to open struct '${nameTok.value}'`);

    const fields: FieldDecl[] = [];
    while (!this.isAtEnd() && !this.check('}')) {
      const before = this.pos;
      if (this.check('Ident') || this.isNameToken(this.peek())) {
        const fieldName = this.advance();
        this.expect(':', `Expected ':' after field '${fieldName.value}'`);
        const fieldType = this.parseTypeRef();
        fields.push({
          name: fieldName.value,
          type: fieldType,
          span: this.spanFrom(fieldName.span, fieldType.span),
        });
        // Commas are optional and trailing commas are allowed
        this.match(',');
      } else {
        const bad = this.advance();
        this.error(
          'E0104',
          `Expected field declaration in struct '${nameTok.value}', found '${bad.value || bad.kind}'`,
          bad.span,
        );
        if (this.pos === before) break;
      }
    }

    const endTok = this.expect('}', `Expected '}' to close struct '${nameTok.value}'`);
    return {
      kind: 'StructDecl',
      name: nameTok.value,
      fields,
      span: this.spanFrom(startTok.span, endTok?.span),
    };
  }

  private parseSpecDecl(): SpecDecl {
    const startTok = this.advance(); // 'spec'
    const nameTok = this.expectIdent('spec name');
    this.expect('=', `Expected '=' after spec name '${nameTok.value}'`);

    let meaning = '';
    if (this.check('SpecMeaning')) {
      const meaningTok = this.advance();
      meaning = meaningTok.value.trim();
      if (meaning.length === 0) {
        this.error(
          'E0105',
          `Spec '${nameTok.value}' must have a non-empty natural-language description`,
          meaningTok.span,
        );
      }
    } else {
      this.error(
        'E0105',
        `Expected natural-language description after '=' in spec '${nameTok.value}'`,
        this.peek().span,
      );
    }

    let whereExpr: Expr | undefined;
    if (this.match('where')) {
      whereExpr = this.parseExpr();
    }

    const endTok = this.expect(';', `Expected ';' at end of spec '${nameTok.value}'`);
    return {
      kind: 'SpecDecl',
      name: nameTok.value,
      meaning,
      whereExpr,
      span: this.spanFrom(startTok.span, endTok?.span),
    };
  }

  private parseToolDecl(): ToolDecl {
    const startTok = this.advance(); // 'tool'

    let effect: 'read' | 'write' = 'read';
    const effectTok = this.peek();
    if (effectTok.kind === 'Ident' && (effectTok.value === 'read' || effectTok.value === 'write')) {
      effect = effectTok.value;
      this.advance();
    } else {
      this.error(
        'E0106',
        `Expected tool effect 'read' or 'write', found '${effectTok.value || effectTok.kind}'`,
        effectTok.span,
        "Declare tools as `tool read ...` or `tool write ...`.",
      );
    }

    // Dotted tool name: e.g. calendar.find, calendar.update
    const firstPart = this.expectIdent('tool name');
    let toolName = firstPart.value;
    while (this.match('.')) {
      const nextPart = this.isNameToken(this.peek())
        ? this.advance()
        : this.expectIdent('tool name segment');
      toolName += '.' + nextPart.value;
    }

    const params = this.parseParamList(`tool '${toolName}'`);

    let returnType: TypeRef | undefined;
    if (this.match('->')) {
      returnType = this.parseTypeRef();
    }

    const endTok = this.expect(';', `Expected ';' at end of tool declaration '${toolName}'`);
    return {
      kind: 'ToolDecl',
      effect,
      name: toolName,
      params,
      returnType,
      span: this.spanFrom(startTok.span, endTok?.span),
    };
  }

  private parseFnDecl(): FnDecl {
    const startTok = this.advance(); // 'fn'
    const nameTok = this.expectIdent('function name');
    const params = this.parseParamList(`function '${nameTok.value}'`, false);

    let returnType: TypeRef | undefined;
    if (this.match('->')) {
      returnType = this.parseTypeRef();
    }

    const body = this.parseBlock(`function '${nameTok.value}'`);
    return {
      kind: 'FnDecl',
      name: nameTok.value,
      params,
      returnType,
      body,
      span: this.spanFrom(startTok.span),
    };
  }

  /** `fn` parameters may omit `: Type` (defaults to `Any`); tool parameters may not. */
  private parseParamList(context: string, requireType = true): FieldDecl[] {
    this.expect('(', `Expected '(' for parameter list of ${context}`);
    const params: FieldDecl[] = [];

    while (!this.isAtEnd() && !this.check(')')) {
      const before = this.pos;
      const paramName = this.expectIdent(`parameter in ${context}`);
      let paramType: TypeRef;
      if (!requireType && (this.check(',') || this.check(')'))) {
        paramType = { name: 'Any', span: paramName.span };
      } else {
        this.expect(':', `Expected ':' after parameter '${paramName.value}'`);
        paramType = this.parseTypeRef();
      }
      params.push({
        name: paramName.value,
        type: paramType,
        span: this.spanFrom(paramName.span, paramType.span),
      });

      if (!this.match(',')) {
        break;
      }
      if (this.pos === before) break;
    }

    this.expect(')', `Expected ')' after parameter list of ${context}`);
    return params;
  }

  private parseTypeRef(): TypeRef {
    const startTok = this.expectIdent('type name');
    let name = startTok.value;

    while (this.match('.')) {
      const seg = this.expectIdent('qualified type name');
      name += '.' + seg.value;
    }

    let generic: TypeRef[] | undefined;
    if (this.match('<')) {
      generic = [];
      while (!this.isAtEnd() && !this.check('>')) {
        const before = this.pos;
        generic.push(this.parseTypeRef());
        if (!this.match(',')) {
          break;
        }
        if (this.pos === before) break;
      }
      this.expect('>', "Expected '>' to close generic type arguments");
    }

    let optional: boolean | undefined;
    if (this.match('?')) {
      optional = true;
    }

    return {
      name,
      ...(optional ? { optional } : {}),
      ...(generic ? { generic } : {}),
      span: this.spanFrom(startTok.span),
    };
  }

  // ------------------------------------------------------------------ Blocks & Statements

  private parseBlock(context: string): Stmt[] {
    this.expect('{', `Expected '{' to start ${context} block`);
    const stmts: Stmt[] = [];

    while (!this.isAtEnd() && !this.check('}')) {
      const before = this.pos;
      const stmt = this.parseStmt(false);
      if (this.pos === before) {
        // Nothing was consumed (e.g. a stray `]`): skip the token so parsing always advances.
        const bad = this.advance();
        this.error(
          'E0107',
          `Unexpected token '${bad.value || bad.kind}' in block`,
          bad.span,
        );
        this.syncStmt();
      } else if (stmt) {
        stmts.push(stmt);
      }
    }

    this.expect('}', `Expected '}' to close ${context} block`);
    return stmts;
  }

  /**
   * Parse a single statement.
   * When `inMatchArm` is true, `;` is optional if followed by `,` or `}`.
   */
  private parseStmt(inMatchArm: boolean): Stmt | undefined {
    const tok = this.peek();

    switch (tok.kind) {
      case 'let':
      case 'const':
        return this.parseLetStmt(inMatchArm);
      case 'return':
        return this.parseReturnStmt(inMatchArm);
      case 'if':
        return this.parseIfStmt();
      case 'for':
        return this.parseForStmt();
      case 'while':
        return this.parseWhileStmt();
      case 'break':
      case 'continue': {
        this.advance();
        this.consumeStmtEnd(inMatchArm, `Expected ';' after '${tok.kind}'`);
        return {
          kind: tok.kind === 'break' ? 'BreakStmt' : 'ContinueStmt',
          span: this.spanFrom(tok.span),
        };
      }
      case 'throw':
        return this.parseThrowStmt(inMatchArm);
      case 'match':
        return this.parseMatchStmt();
      case 'go':
        return this.parseGoStmt(inMatchArm);
      case 'try':
        return this.parseTryCatchStmt();
      case ';':
        // Stray empty semicolon — skip cleanly
        this.advance();
        return undefined;
      default: {
        const startSpan = tok.span;
        const expr = this.parseExpr();

        if (ASSIGN_OPS.has(this.peek().kind)) {
          return this.parseAssignRest(expr, inMatchArm);
        }

        // Expression statement
        this.consumeStmtEnd(inMatchArm, "Expected ';' after expression");
        return {
          kind: 'ExprStmt',
          expr,
          span: this.spanFrom(startSpan),
        };
      }
    }
  }

  /** `target = v;`, `target += v;`, `target++;` — the cursor is on the operator. */
  private parseAssignRest(target: Expr, inMatchArm: boolean): Stmt {
    const opTok = this.advance();
    const op = opTok.kind as AssignOp;
    const value: Expr =
      op === '++' || op === '--'
        ? { kind: 'LiteralExpr', value: 1, span: opTok.span }
        : this.parseExpr();
    this.consumeStmtEnd(inMatchArm, "Expected ';' after assignment");

    let root: Expr = target;
    while (root.kind === 'MemberExpr' || root.kind === 'IndexExpr' || root.kind === 'TryUnwrapExpr') {
      root = root.kind === 'TryUnwrapExpr' ? root.expr : root.object;
    }
    const assignable =
      target.kind === 'IdentExpr' || target.kind === 'MemberExpr' || target.kind === 'IndexExpr';
    if (!assignable) {
      this.error('E0121', 'Invalid assignment target', target.span);
      return { kind: 'ExprStmt', expr: target, span: this.spanFrom(target.span) };
    }

    return {
      kind: 'AssignStmt',
      name: root.kind === 'IdentExpr' ? root.name : '',
      ...(target.kind !== 'IdentExpr' ? { target } : {}),
      ...(op !== '=' ? { op } : {}),
      value,
      span: this.spanFrom(target.span),
    };
  }

  private parseWhileStmt(): WhileStmt {
    const startTok = this.advance(); // 'while'
    const cond = this.parseExpr();
    const body = this.parseBlock('while');
    return { kind: 'WhileStmt', cond, body, span: this.spanFrom(startTok.span) };
  }

  private parseThrowStmt(inMatchArm: boolean): ThrowStmt {
    const startTok = this.advance(); // 'throw'
    const value = this.parseExpr();
    this.consumeStmtEnd(inMatchArm, "Expected ';' after 'throw' statement");
    return { kind: 'ThrowStmt', value, span: this.spanFrom(startTok.span) };
  }

  private consumeStmtEnd(inMatchArm: boolean, message: string): void {
    if (this.match(';')) {
      return;
    }
    if (inMatchArm) {
      if (this.check(',') || this.check('}')) {
        return;
      }
    }
    this.error('E0108', message, this.peek().span);
  }

  private parseLetStmt(inMatchArm: boolean): LetStmt {
    const startTok = this.advance(); // 'let' | 'const'
    const mutable = startTok.kind === 'let' && Boolean(this.match('mut'));
    const nameTok = this.expectIdent('variable name');

    let type: TypeRef | undefined;
    if (this.match(':')) {
      type = this.parseTypeRef();
    }

    this.expect('=', `Expected '=' in let binding '${nameTok.value}'`);
    const value = this.parseExpr();
    this.consumeStmtEnd(inMatchArm, `Expected ';' after let binding '${nameTok.value}'`);

    return {
      kind: 'LetStmt',
      mutable,
      name: nameTok.value,
      ...(type ? { type } : {}),
      value,
      span: this.spanFrom(startTok.span),
    };
  }

  private parseReturnStmt(inMatchArm: boolean): ReturnStmt {
    const startTok = this.advance(); // 'return'
    let value: Expr | undefined;

    if (
      !this.check(';') &&
      !this.check('}') &&
      !(inMatchArm && this.check(',')) &&
      !this.isAtEnd()
    ) {
      value = this.parseExpr();
    }

    this.consumeStmtEnd(inMatchArm, "Expected ';' after return statement");
    return {
      kind: 'ReturnStmt',
      ...(value !== undefined ? { value } : {}),
      span: this.spanFrom(startTok.span),
    };
  }

  private parseIfStmt(): IfStmt {
    const startTok = this.advance(); // 'if'
    const cond = this.parseExpr();
    const thenBody = this.parseBlock('if');

    let elseBody: Stmt[] | undefined;
    if (this.match('else')) {
      if (this.check('if')) {
        elseBody = [this.parseIfStmt()];
      } else {
        elseBody = this.parseBlock('else');
      }
    }

    return {
      kind: 'IfStmt',
      cond,
      thenBody,
      ...(elseBody !== undefined ? { elseBody } : {}),
      span: this.spanFrom(startTok.span),
    };
  }

  private parseForStmt(): ForStmt {
    const startTok = this.advance(); // 'for'
    const varTok = this.expectIdent('loop variable');
    this.expect('in', "Expected 'in' after loop variable");
    const iter = this.parseExpr();
    const body = this.parseBlock('for');

    return {
      kind: 'ForStmt',
      varName: varTok.value,
      iter,
      body,
      span: this.spanFrom(startTok.span),
    };
  }

  private parseMatchStmt(): MatchStmt {
    const startTok = this.advance(); // 'match'
    const subject = this.parseExpr();
    this.expect('{', "Expected '{' to open match arms");

    const arms: MatchArm[] = [];
    while (!this.isAtEnd() && !this.check('}')) {
      const before = this.pos;
      const arm = this.parseMatchArm();
      if (arm) {
        arms.push(arm);
      } else if (this.pos === before) {
        const bad = this.advance();
        this.error(
          'E0109',
          `Unexpected token '${bad.value || bad.kind}' in match body`,
          bad.span,
        );
      }
      // Optional separator comma (or semicolon) between arms
      this.match(',');
    }

    const endTok = this.expect('}', "Expected '}' to close match statement");
    return {
      kind: 'MatchStmt',
      subject,
      arms,
      span: this.spanFrom(startTok.span, endTok?.span),
    };
  }

  private parseMatchArm(): MatchArm | undefined {
    const startTok = this.peek();
    const pattern = this.parseMatchPattern();
    if (!pattern) {
      return undefined;
    }

    this.expect('=>', "Expected '=>' after match pattern");

    let body: Stmt[];
    if (this.check('{')) {
      body = this.parseBlock('match arm');
    } else {
      const single = this.parseStmt(true);
      body = single ? [single] : [];
    }

    return {
      pattern,
      body,
      span: this.spanFrom(startTok.span),
    };
  }

  private parseMatchPattern(): MatchArm['pattern'] | undefined {
    const tok = this.peek();

    if (tok.kind === 'Ident' && tok.value === '_') {
      this.advance();
      return { kind: 'Wildcard' };
    }

    if (tok.kind === 'String') {
      this.advance();
      return { kind: 'Literal', value: tok.value };
    }

    if (tok.kind === 'Number') {
      this.advance();
      return { kind: 'Literal', value: Number(tok.value) };
    }

    if (tok.kind === 'true' || tok.kind === 'false') {
      this.advance();
      return { kind: 'Literal', value: tok.kind === 'true' };
    }

    if (tok.kind === 'Ident') {
      this.advance();
      // Variant pattern: e.g. Ok(receipt) or Err(Stale)
      if (this.match('(')) {
        let binding: string | undefined;
        if (!this.check(')')) {
          const bindTok = this.expectIdent('variant binding');
          binding = bindTok.value;
        }
        this.expect(')', `Expected ')' after variant pattern '${tok.value}'`);
        return {
          kind: 'Variant',
          tag: tok.value,
          ...(binding !== undefined ? { binding } : {}),
        };
      }
      return { kind: 'SpecOrIdent', name: this.parseDottedTail(tok.value) };
    }

    this.error(
      'E0110',
      `Expected match pattern, found '${tok.value || tok.kind}'`,
      tok.span,
    );
    return undefined;
  }

  private parseGoStmt(inMatchArm: boolean): GoStmt {
    const startTok = this.advance(); // 'go'
    const expr = this.parseExpr();
    this.consumeStmtEnd(inMatchArm, "Expected ';' after 'go' statement");
    return {
      kind: 'GoStmt',
      expr,
      span: this.spanFrom(startTok.span),
    };
  }

  private parseTryCatchStmt(): TryCatchStmt {
    const startTok = this.advance(); // 'try'
    const tryBody = this.parseBlock('try');
    this.expect('catch', "Expected 'catch' after try block");

    // `catch VerifyFail(err)`, general `catch (err)`, or bare `catch`
    let catchType = '';
    let catchVar = '__err';
    if (!this.check('{')) {
      if (!this.check('(')) {
        catchType = this.expectIdent('catch error type').value;
      }
      this.expect('(', `Expected '(' after 'catch${catchType ? ` ${catchType}` : ''}'`);
      catchVar = this.expectIdent('catch binding variable').value;
      this.expect(')', `Expected ')' after catch variable '${catchVar}'`);
    }

    const catchBody = this.parseBlock('catch');
    return {
      kind: 'TryCatchStmt',
      tryBody,
      catchType,
      catchVar,
      catchBody,
      span: this.spanFrom(startTok.span),
    };
  }

  // ------------------------------------------------------------------ Expressions

  private parseExpr(): Expr {
    if (this.isArrowStart()) {
      return this.parseArrowExpr();
    }
    return this.parseConditional();
  }

  /** `x =>` or `( ... ) =>` */
  private isArrowStart(): boolean {
    if (this.check('Ident')) {
      return this.peek(1).kind === '=>';
    }
    if (!this.check('(')) return false;
    let depth = 0;
    for (let offset = 0; ; offset++) {
      const kind = this.peek(offset).kind;
      if (kind === 'EOF') return false;
      if (kind === '(') depth++;
      if (kind === ')' && --depth === 0) {
        return this.peek(offset + 1).kind === '=>';
      }
    }
  }

  private parseArrowExpr(): ArrowExpr {
    const startTok = this.peek();
    const params: ArrowParam[] = [];

    if (this.match('(')) {
      while (!this.isAtEnd() && !this.check(')')) {
        const nameTok = this.expectIdent('arrow function parameter');
        const type = this.match(':') ? this.parseTypeRef() : undefined;
        params.push({ name: nameTok.value, ...(type ? { type } : {}), span: nameTok.span });
        if (!this.match(',')) break;
      }
      this.expect(')', "Expected ')' after arrow function parameters");
    } else {
      const nameTok = this.advance();
      params.push({ name: nameTok.value, span: nameTok.span });
    }

    this.expect('=>', "Expected '=>' in arrow function");

    if (this.check('{')) {
      const body = this.parseBlock('arrow function');
      return { kind: 'ArrowExpr', params, body, span: this.spanFrom(startTok.span) };
    }
    const expr = this.parseExpr();
    return { kind: 'ArrowExpr', params, expr, span: this.spanFrom(startTok.span, expr.span) };
  }

  private parseConditional(): Expr {
    const cond = this.parseNullish();
    if (!this.match('?')) return cond;
    const thenExpr = this.parseExpr();
    this.expect(':', "Expected ':' in conditional expression");
    const elseExpr = this.parseExpr();
    return {
      kind: 'ConditionalExpr',
      cond,
      thenExpr,
      elseExpr,
      span: this.spanFrom(cond.span, elseExpr.span),
    };
  }

  /**
   * `?` is both try-unwrap (`find(x)?`) and the ternary operator. It is a ternary
   * only when a complete expression followed by `:` comes after it.
   */
  private startsTernary(): boolean {
    if (!EXPR_START_TOKENS.has(this.peek(1).kind)) return false;
    const pos = this.pos;
    const known = this.ternaryAt.get(pos);
    if (known !== undefined) return known;
    const errorCount = this.diagnostics.length;
    this.advance(); // '?'
    this.parseExpr();
    const result = this.diagnostics.length === errorCount && this.check(':');
    this.pos = pos;
    this.diagnostics.length = errorCount;
    this.ternaryAt.set(pos, result);
    return result;
  }

  private parseNullish(): Expr {
    let left = this.parseOr();
    while (this.match('??')) {
      const right = this.parseOr();
      left = {
        kind: 'BinaryExpr',
        op: '??',
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.match('||')) {
      const right = this.parseAnd();
      left = {
        kind: 'BinaryExpr',
        op: '||',
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseEquality();
    while (this.match('&&')) {
      const right = this.parseEquality();
      left = {
        kind: 'BinaryExpr',
        op: '&&',
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseEquality(): Expr {
    let left = this.parseComparison();
    while (this.check('==') || this.check('!=')) {
      const op = this.advance().kind as '==' | '!=';
      const right = this.parseComparison();
      left = {
        kind: 'BinaryExpr',
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseComparison(): Expr {
    let left = this.parseRange();
    while (
      this.check('<') ||
      this.check('<=') ||
      this.check('>') ||
      this.check('>=') ||
      this.check('is')
    ) {
      if (this.match('is')) {
        const specTok = this.expectIdent('spec name after `is`');
        const specName = this.parseDottedTail(specTok.value);
        left = {
          kind: 'IsSpecExpr',
          expr: left,
          specName,
          span: this.spanFrom(left.span),
        };
      } else {
        const op = this.advance().kind as '<' | '<=' | '>' | '>=';
        const right = this.parseRange();
        left = {
          kind: 'BinaryExpr',
          op,
          left,
          right,
          span: this.spanFrom(left.span, right.span),
        };
      }
    }
    return left;
  }

  private parseRange(): Expr {
    const start = this.parseAdditive();
    if (this.match('..')) {
      const end = this.parseAdditive();
      return {
        kind: 'RangeExpr',
        start,
        end,
        span: this.spanFrom(start.span, end.span),
      };
    }
    return start;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.check('+') || this.check('-')) {
      const op = this.advance().kind as '+' | '-';
      const right = this.parseMultiplicative();
      left = {
        kind: 'BinaryExpr',
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.check('*') || this.check('/') || this.check('%')) {
      const op = this.advance().kind as '*' | '/' | '%';
      const right = this.parseUnary();
      left = {
        kind: 'BinaryExpr',
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  /** Consume `.segment` parts after a name: `ns.SpecName`. */
  private parseDottedTail(head: string): string {
    let name = head;
    while (this.match('.')) {
      name += '.' + this.expectIdent('qualified name').value;
    }
    return name;
  }

  private parseUnary(): Expr {
    if (this.check('await')) {
      const opTok = this.advance();
      const expr = this.parseUnary();
      return { kind: 'AwaitExpr', expr, span: this.spanFrom(opTok.span, expr.span) };
    }
    if (this.check('--')) {
      // `--x` in expression position is a double negation
      const opTok = this.advance();
      const expr = this.parseUnary();
      const span = this.spanFrom(opTok.span, expr.span);
      return { kind: 'UnaryExpr', op: '-', expr: { kind: 'UnaryExpr', op: '-', expr, span }, span };
    }
    if (this.check('!') || this.check('-')) {
      const opTok = this.advance();
      const expr = this.parseUnary();
      return {
        kind: 'UnaryExpr',
        op: opTok.kind as '!' | '-',
        expr,
        span: this.spanFrom(opTok.span, expr.span),
      };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();

    while (true) {
      if (this.check('?') && !this.startsTernary()) {
        this.advance();
        expr = {
          kind: 'TryUnwrapExpr',
          expr,
          span: this.spanFrom(expr.span),
        };
        continue;
      }

      if (this.match('.')) {
        const propTok = this.isNameToken(this.peek())
          ? this.advance()
          : this.expectIdent('property name');
        expr = {
          kind: 'MemberExpr',
          object: expr,
          property: propTok.value,
          span: this.spanFrom(expr.span, propTok.span),
        };
        continue;
      }

      if (this.match('[')) {
        const index = this.parseExpr();
        const closeTok = this.expect(']', "Expected ']' after index expression");
        expr = {
          kind: 'IndexExpr',
          object: expr,
          index,
          span: this.spanFrom(expr.span, closeTok?.span),
        };
        continue;
      }

      if (this.match('(')) {
        const { args, closeSpan } = this.parseCallArgs();
        expr = {
          kind: 'CallExpr',
          callee: expr,
          args,
          span: this.spanFrom(expr.span, closeSpan),
        };
        continue;
      }

      break;
    }

    return expr;
  }

  /** Parse the arguments of a call; the opening `(` is already consumed. */
  private parseCallArgs(): { args: Expr[]; closeSpan?: Span } {
    const args: Expr[] = [];
    while (!this.isAtEnd() && !this.check(')')) {
      const before = this.pos;
      args.push(this.parseExpr());
      if (!this.match(',')) {
        break;
      }
      if (this.pos === before) break;
    }
    const closeTok = this.expect(')', "Expected ')' after call arguments");
    return { args, closeSpan: closeTok?.span };
  }

  private parseNewExpr(): NewExpr {
    const startTok = this.advance(); // 'new'
    const headTok = this.expectIdent('constructor name after `new`');
    let callee: Expr = { kind: 'IdentExpr', name: headTok.value, span: headTok.span };
    while (this.match('.')) {
      const propTok = this.isNameToken(this.peek())
        ? this.advance()
        : this.expectIdent('property name');
      callee = {
        kind: 'MemberExpr',
        object: callee,
        property: propTok.value,
        span: this.spanFrom(callee.span, propTok.span),
      };
    }
    const { args } = this.match('(') ? this.parseCallArgs() : { args: [] };
    return { kind: 'NewExpr', callee, args, span: this.spanFrom(startTok.span) };
  }

  private parsePrimary(): Expr {
    const tok = this.peek();

    // `ask [target] "...{expr}..."`
    if (tok.kind === 'ask') {
      return this.parseAskExpr();
    }

    // `Session(tier, tools: [...], max_turns: 5, max_cost: 0.50)`
    if (tok.kind === 'Ident' && tok.value === 'Session' && this.peek(1).kind === '(') {
      return this.parseSessionExpr();
    }

    if (tok.kind === 'new') {
      return this.parseNewExpr();
    }

    if (tok.kind === 'Template') {
      this.advance();
      const template: TemplateExpr = {
        kind: 'TemplateExpr',
        parts: this.parseTemplateParts(tok, '${'),
        span: tok.span,
      };
      return template;
    }

    // Literals
    if (tok.kind === 'String') {
      this.advance();
      return { kind: 'LiteralExpr', value: tok.value, span: tok.span };
    }
    if (tok.kind === 'Number') {
      this.advance();
      return { kind: 'LiteralExpr', value: Number(tok.value), span: tok.span };
    }
    if (tok.kind === 'true' || tok.kind === 'false') {
      this.advance();
      return { kind: 'LiteralExpr', value: tok.kind === 'true', span: tok.span };
    }
    if (tok.kind === 'null') {
      this.advance();
      return { kind: 'LiteralExpr', value: null, span: tok.span };
    }

    // Identifier
    if (tok.kind === 'Ident') {
      this.advance();
      return { kind: 'IdentExpr', name: tok.value, span: tok.span };
    }

    // Grouped expression
    if (this.match('(')) {
      const inner = this.parseExpr();
      this.expect(')', "Expected ')' after grouped expression");
      return inner;
    }

    // Array literal
    if (this.match('[')) {
      const items: Expr[] = [];
      while (!this.isAtEnd() && !this.check(']')) {
        const before = this.pos;
        items.push(this.parseExpr());
        if (!this.match(',')) {
          break;
        }
        if (this.pos === before) break;
      }
      const closeTok = this.expect(']', "Expected ']' to close array literal");
      return {
        kind: 'ArrayExpr',
        items,
        span: this.spanFrom(tok.span, closeTok?.span),
      };
    }

    // Object literal: `{ k: v, ... }`
    if (this.match('{')) {
      const entries: Array<{ key: string; value: Expr }> = [];
      while (!this.isAtEnd() && !this.check('}')) {
        const before = this.pos;
        const keyTok = this.peek();
        let key: string;
        if (keyTok.kind === 'String' || this.isNameToken(keyTok)) {
          this.advance();
          key = keyTok.value;
        } else {
          this.error(
            'E0111',
            `Expected property key in object literal, found '${keyTok.value || keyTok.kind}'`,
            keyTok.span,
          );
          this.advance();
          continue;
        }
        this.expect(':', `Expected ':' after object key '${key}'`);
        const value = this.parseExpr();
        entries.push({ key, value });
        if (!this.match(',')) {
          break;
        }
        if (this.pos === before) break;
      }
      const closeTok = this.expect('}', "Expected '}' to close object literal");
      return {
        kind: 'ObjectExpr',
        entries,
        span: this.spanFrom(tok.span, closeTok?.span),
      };
    }

    // Fallback on unexpected token — report error and recover cleanly
    this.error(
      'E0112',
      `Expected expression, found '${tok.kind === 'EOF' ? 'end of file' : tok.value || tok.kind}'`,
      tok.span,
    );
    return { kind: 'LiteralExpr', value: null, span: tok.span };
  }

  private parseAskExpr(): AskExpr {
    const startTok = this.advance(); // 'ask'
    let target = 'default';

    if (this.check('Ident')) {
      target = this.advance().value;
    }

    if (!this.check('String')) {
      const tok = this.peek();
      this.error(
        'E0113',
        `Expected prompt string literal after 'ask${target === 'default' ? '' : ` ${target}`}'`,
        tok.span,
        'Example: `ask fast "classify {email}"`',
      );
      return {
        kind: 'AskExpr',
        target,
        parts: [],
        span: this.spanFrom(startTok.span),
      };
    }

    const strTok = this.advance();
    const parts = this.parseTemplateParts(strTok, '{');
    return {
      kind: 'AskExpr',
      target,
      parts,
      span: this.spanFrom(startTok.span, strTok.span),
    };
  }

  /** Split a string into text and interpolations: `{expr}` in ask prompts, `${expr}` in templates. */
  private parseTemplateParts(strTok: Token, opener: '{' | '${'): TemplatePart[] {
    const where = opener === '{' ? 'ask prompt' : 'template literal';
    const raw = strTok.raw ?? strTok.value;
    const parts: TemplatePart[] = [];
    let textBuf = '';
    let idx = 0;
    let curLine = strTok.span.line;
    let curCol = strTok.span.col + 1; // right after opening `"`

    const advanceChar = (): string => {
      const c = raw[idx++];
      if (c === '\n') {
        curLine++;
        curCol = 1;
      } else {
        curCol++;
      }
      return c;
    };

    const flushText = (): void => {
      if (textBuf.length > 0) {
        parts.push({ kind: 'Text', value: textBuf });
        textBuf = '';
      }
    };

    while (idx < raw.length) {
      const ch = raw[idx];

      // Handle escape sequences
      if (ch === '\\') {
        advanceChar();
        if (idx < raw.length) {
          const esc = advanceChar();
          switch (esc) {
            case '"':
              textBuf += '"';
              break;
            case '\\':
              textBuf += '\\';
              break;
            case '{':
              textBuf += '{';
              break;
            case '}':
              textBuf += '}';
              break;
            case 'n':
              textBuf += '\n';
              break;
            case 'r':
              textBuf += '\r';
              break;
            case 't':
              textBuf += '\t';
              break;
            default:
              textBuf += esc;
              break;
          }
        }
        continue;
      }

      // Interpolation
      if (raw.startsWith(opener, idx)) {
        flushText();
        const openLine = curLine;
        const openCol = curCol;
        for (let n = 0; n < opener.length; n++) advanceChar();

        const exprStartLine = curLine;
        const exprStartCol = curCol;
        let depth = 1;
        let quote = '';
        let inner = '';

        while (idx < raw.length && depth > 0) {
          const c = raw[idx];
          if (quote) {
            if (c === '\\') {
              inner += advanceChar();
              if (idx < raw.length) {
                inner += advanceChar();
              }
              continue;
            }
            if (c === quote) {
              quote = '';
            }
            inner += advanceChar();
            continue;
          }

          if (c === '"' || c === '`') {
            quote = c;
            inner += advanceChar();
            continue;
          }
          if (c === '{') {
            depth++;
            inner += advanceChar();
            continue;
          }
          if (c === '}') {
            depth--;
            if (depth === 0) {
              advanceChar(); // consume matching '}'
              break;
            }
            inner += advanceChar();
            continue;
          }
          inner += advanceChar();
        }

        if (depth !== 0) {
          this.error(
            'E0114',
            `Unclosed '${opener}' interpolation in ${where}`,
            { file: this.file, line: openLine, col: openCol, endCol: openCol + 1 },
            "Close the interpolation with `}` or escape a literal brace as `\\{`.",
          );
          textBuf += opener + inner;
          continue;
        }

        if (inner.trim().length === 0) {
          this.error(
            'E0115',
            `Empty interpolation \`${opener}}\` in ${where}`,
            { file: this.file, line: openLine, col: openCol, endCol: openCol + 2 },
          );
          continue;
        }

        const subLex = lex(inner, {
          file: this.file,
          startLine: exprStartLine,
          startCol: exprStartCol,
          sourceLines: this.sourceLines,
        });
        for (const d of subLex.diagnostics) {
          this.diagnostics.push(d);
        }
        const subParser = new Parser(
          subLex.tokens,
          this.file,
          this.sourceLines,
          this.diagnostics,
        );
        const expr = subParser.parseSingleExpr();
        parts.push({ kind: 'Interp', expr });
        continue;
      }

      textBuf += advanceChar();
    }

    flushText();
    if (parts.length === 0) {
      parts.push({ kind: 'Text', value: '' });
    }
    return parts;
  }

  private parseSessionExpr(): SessionExpr {
    const startTok = this.advance(); // 'Session'
    this.expect('(', "Expected '(' after 'Session'");

    let tier = 'default';
    let tools: Expr[] = [];
    let maxTurns: Expr | undefined;
    let maxCost: Expr | undefined;

    // Optional first positional `tier` argument (when not a named arg `key:`)
    if (!this.check(')') && !(this.isNameToken(this.peek()) && this.peek(1).kind === ':')) {
      const tierTok = this.peek();
      if (tierTok.kind === 'Ident' || tierTok.kind === 'String') {
        tier = this.advance().value;
      } else {
        this.error(
          'E0116',
          `Expected session tier name, found '${tierTok.value || tierTok.kind}'`,
          tierTok.span,
        );
      }
      this.match(',');
    }

    // Named arguments: tools:, max_turns:, max_cost:
    while (!this.isAtEnd() && !this.check(')')) {
      const before = this.pos;
      const keyTok = this.peek();
      if (!this.isNameToken(keyTok)) {
        this.error(
          'E0117',
          `Expected named argument in Session(...), found '${keyTok.value || keyTok.kind}'`,
          keyTok.span,
        );
        this.advance();
        continue;
      }

      this.advance();
      this.expect(':', `Expected ':' after Session option '${keyTok.value}'`);
      const valExpr = this.parseExpr();

      switch (keyTok.value) {
        case 'tools':
          tools = valExpr.kind === 'ArrayExpr' ? valExpr.items : [valExpr];
          break;
        case 'max_turns':
          maxTurns = valExpr;
          break;
        case 'max_cost':
          maxCost = valExpr;
          break;
        default:
          this.error(
            'E0118',
            `Unknown Session option '${keyTok.value}'`,
            keyTok.span,
            "Supported options are `tools`, `max_turns`, and `max_cost`.",
          );
          break;
      }

      if (!this.match(',')) {
        break;
      }
      if (this.pos === before) break;
    }

    const closeTok = this.expect(')', "Expected ')' to close Session(...)");
    return {
      kind: 'SessionExpr',
      tier,
      tools,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxCost !== undefined ? { maxCost } : {}),
      span: this.spanFrom(startTok.span, closeTok?.span),
    };
  }
}

export function parse(source: string, file = '<input>'): ParseResult {
  const { tokens, diagnostics, sourceLines } = lex(source, { file });
  const parser = new Parser(tokens, file, sourceLines, diagnostics);
  const program = parser.parseProgram(source);
  return { program, diagnostics };
}
