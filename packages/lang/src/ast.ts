/**
 * Core AST, Type, and Rust/Elm-grade Diagnostic definitions for the Rufus NL-native language (.rf).
 */

export interface Span {
  file: string;
  line: number;
  col: number;
  endCol: number;
}

export interface Diagnostic {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  span: Span;
  sourceLine?: string;
  hint?: string;
  fix?: string;
}

export function formatDiagnostic(d: Diagnostic): string {
  const head = `${d.severity}[${d.code}]: ${d.message}`;
  const loc = `  --> ${d.span.file}:${d.span.line}:${d.span.col}`;
  const lines = [head, loc];
  if (d.sourceLine !== undefined) {
    const pad = String(d.span.line).length;
    const gutter = ' '.repeat(pad);
    const caretOffset = Math.max(0, d.span.col - 1);
    const caretLen = Math.max(1, d.span.endCol - d.span.col);
    lines.push(`${gutter} |`);
    lines.push(`${d.span.line} | ${d.sourceLine}`);
    lines.push(`${gutter} | ${' '.repeat(caretOffset)}${'^'.repeat(caretLen)}`);
  }
  if (d.hint) lines.push(`  = hint: ${d.hint}`);
  if (d.fix) lines.push(`  = fix: ${d.fix}`);
  return lines.join('\n');
}

export interface Program {
  file: string;
  source: string;
  decls: Decl[];
}

export type Decl = StructDecl | SpecDecl | ToolDecl | FnDecl;

export interface FieldDecl {
  name: string;
  type: TypeRef;
  span: Span;
}

export interface StructDecl {
  kind: 'StructDecl';
  name: string;
  fields: FieldDecl[];
  span: Span;
}

export interface SpecDecl {
  kind: 'SpecDecl';
  name: string;
  meaning: string;
  whereExpr?: Expr;
  span: Span;
}

export interface ToolDecl {
  kind: 'ToolDecl';
  effect: 'read' | 'write';
  name: string;
  params: FieldDecl[];
  returnType?: TypeRef;
  span: Span;
}

export interface FnDecl {
  kind: 'FnDecl';
  name: string;
  params: FieldDecl[];
  returnType?: TypeRef;
  body: Stmt[];
  span: Span;
}

export interface TypeRef {
  name: string;
  optional?: boolean;
  generic?: TypeRef[];
  span: Span;
}

// ------------------------------------------------------------------ Statements
export type Stmt =
  | LetStmt
  | AssignStmt
  | ReturnStmt
  | IfStmt
  | ForStmt
  | MatchStmt
  | GoStmt
  | TryCatchStmt
  | ExprStmt;

export interface LetStmt {
  kind: 'LetStmt';
  mutable: boolean;
  name: string;
  type?: TypeRef;
  value: Expr;
  span: Span;
}

export interface AssignStmt {
  kind: 'AssignStmt';
  name: string;
  value: Expr;
  span: Span;
}

export interface ReturnStmt {
  kind: 'ReturnStmt';
  value?: Expr;
  span: Span;
}

export interface IfStmt {
  kind: 'IfStmt';
  cond: Expr;
  thenBody: Stmt[];
  elseBody?: Stmt[];
  span: Span;
}

export interface ForStmt {
  kind: 'ForStmt';
  varName: string;
  iter: Expr;
  body: Stmt[];
  span: Span;
}

export interface MatchArm {
  pattern:
    | { kind: 'Wildcard' }
    | { kind: 'SpecOrIdent'; name: string }
    | { kind: 'Variant'; tag: string; binding?: string }
    | { kind: 'Literal'; value: string | number | boolean };
  body: Stmt[];
  span: Span;
}

export interface MatchStmt {
  kind: 'MatchStmt';
  subject: Expr;
  arms: MatchArm[];
  span: Span;
}

export interface GoStmt {
  kind: 'GoStmt';
  expr: Expr;
  span: Span;
}

export interface TryCatchStmt {
  kind: 'TryCatchStmt';
  tryBody: Stmt[];
  catchType: string;
  catchVar: string;
  catchBody: Stmt[];
  span: Span;
}

export interface ExprStmt {
  kind: 'ExprStmt';
  expr: Expr;
  span: Span;
}

// ------------------------------------------------------------------ Expressions
export type Expr =
  | AskExpr
  | SessionExpr
  | IsSpecExpr
  | UnaryExpr
  | BinaryExpr
  | CallExpr
  | MemberExpr
  | IndexExpr
  | TryUnwrapExpr
  | ArrayExpr
  | ObjectExpr
  | RangeExpr
  | IdentExpr
  | LiteralExpr;

export type TemplatePart =
  | { kind: 'Text'; value: string }
  | { kind: 'Interp'; expr: Expr };

export interface AskExpr {
  kind: 'AskExpr';
  /** 'default' | 'fast' | 'reasoning' | 'human' | session variable name */
  target: string;
  parts: TemplatePart[];
  span: Span;
}

export interface SessionExpr {
  kind: 'SessionExpr';
  tier: string;
  tools: Expr[];
  maxTurns?: Expr;
  maxCost?: Expr;
  span: Span;
}

export interface IsSpecExpr {
  kind: 'IsSpecExpr';
  expr: Expr;
  specName: string;
  span: Span;
}

export interface UnaryExpr {
  kind: 'UnaryExpr';
  op: '!' | '-';
  expr: Expr;
  span: Span;
}

export interface BinaryExpr {
  kind: 'BinaryExpr';
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '+' | '-' | '*' | '/';
  left: Expr;
  right: Expr;
  span: Span;
}

export interface CallExpr {
  kind: 'CallExpr';
  callee: Expr;
  args: Expr[];
  span: Span;
}

export interface MemberExpr {
  kind: 'MemberExpr';
  object: Expr;
  property: string;
  span: Span;
}

export interface IndexExpr {
  kind: 'IndexExpr';
  object: Expr;
  index: Expr;
  span: Span;
}

export interface TryUnwrapExpr {
  kind: 'TryUnwrapExpr';
  expr: Expr;
  span: Span;
}

export interface ArrayExpr {
  kind: 'ArrayExpr';
  items: Expr[];
  span: Span;
}

export interface ObjectExpr {
  kind: 'ObjectExpr';
  entries: Array<{ key: string; value: Expr }>;
  span: Span;
}

export interface RangeExpr {
  kind: 'RangeExpr';
  start: Expr;
  end: Expr;
  span: Span;
}

export interface IdentExpr {
  kind: 'IdentExpr';
  name: string;
  span: Span;
}

export interface LiteralExpr {
  kind: 'LiteralExpr';
  value: string | number | boolean | null;
  span: Span;
}
