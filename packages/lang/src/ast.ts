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

export type Decl = StructDecl | SpecDecl | ToolDecl | FnDecl | ImportDecl | LetStmt;

/** `import def, * as ns from "x";` or `import def, { a, b as c } from "x";` */
export interface ImportDecl {
  kind: 'ImportDecl';
  /** Module specifier: `node:*`, an npm package, or a JS / `.rf` path. */
  source: string;
  defaultName?: string;
  namespace?: string;
  named: ImportSpecifier[];
  span: Span;
}

export interface ImportSpecifier {
  imported: string;
  local: string;
  span: Span;
}

export interface FieldDecl {
  name: string;
  type: TypeRef;
  span: Span;
}

export interface StructDecl {
  kind: 'StructDecl';
  name: string;
  fields: FieldDecl[];
  exported?: boolean;
  span: Span;
}

export interface SpecDecl {
  kind: 'SpecDecl';
  name: string;
  meaning: string;
  whereExpr?: Expr;
  exported?: boolean;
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
  exported?: boolean;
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
  | WhileStmt
  | BreakStmt
  | ContinueStmt
  | ThrowStmt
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
  /** Only meaningful on top-level declarations. */
  exported?: boolean;
  span: Span;
}

export type AssignOp = '=' | '+=' | '-=' | '*=' | '/=' | '++' | '--';

export interface AssignStmt {
  kind: 'AssignStmt';
  /** The assigned variable, or the root variable of `target`. */
  name: string;
  /** Set when assigning into a value: `obj.key = v`, `list[0] = v`. */
  target?: MemberExpr | IndexExpr;
  /** Omitted means `=`. `++` / `--` carry a literal `1` as `value`. */
  op?: AssignOp;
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

export interface WhileStmt {
  kind: 'WhileStmt';
  cond: Expr;
  body: Stmt[];
  span: Span;
}

export interface BreakStmt {
  kind: 'BreakStmt';
  span: Span;
}

export interface ContinueStmt {
  kind: 'ContinueStmt';
  span: Span;
}

export interface ThrowStmt {
  kind: 'ThrowStmt';
  value: Expr;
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
  /** Empty string for a general `catch (err)`. */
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
  | ArrowExpr
  | ConditionalExpr
  | NewExpr
  | AwaitExpr
  | TemplateExpr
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
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '??' | '+' | '-' | '*' | '/' | '%';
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

export interface ArrowParam {
  name: string;
  type?: TypeRef;
  span: Span;
}

/** `x => expr`, `(a, b) => expr`, or `(a, b) => { ... }` — exactly one of `expr` / `body` is set. */
export interface ArrowExpr {
  kind: 'ArrowExpr';
  params: ArrowParam[];
  expr?: Expr;
  body?: Stmt[];
  span: Span;
}

export interface ConditionalExpr {
  kind: 'ConditionalExpr';
  cond: Expr;
  thenExpr: Expr;
  elseExpr: Expr;
  span: Span;
}

export interface NewExpr {
  kind: 'NewExpr';
  callee: Expr;
  args: Expr[];
  span: Span;
}

export interface AwaitExpr {
  kind: 'AwaitExpr';
  expr: Expr;
  span: Span;
}

/** Backtick string with `${expr}` interpolation. */
export interface TemplateExpr {
  kind: 'TemplateExpr';
  parts: TemplatePart[];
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

// ------------------------------------------------------------------ Traversal

/**
 * Depth-first walk over every AST node (anything carrying a string `kind`) under `root`.
 * Return `false` from `visit` to skip that node's children.
 */
export function walkAst(root: unknown, visit: (node: Stmt | Expr) => boolean | void): void {
  if (Array.isArray(root)) {
    for (const item of root) walkAst(item, visit);
    return;
  }
  if (!root || typeof root !== 'object') return;
  if (typeof (root as { kind?: unknown }).kind === 'string') {
    if (visit(root as Stmt | Expr) === false) return;
  }
  for (const [key, child] of Object.entries(root)) {
    if (key !== 'span') walkAst(child, visit);
  }
}
