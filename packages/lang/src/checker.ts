/**
 * Static Checker for the Rufus NL-native language (.rf).
 *
 * Diagnostics:
 * - E001: Undefined identifier (including inside `ask` `{expr}` interpolations) with Levenshtein suggestion
 * - E002: Unknown `spec` or type in `expr is SpecName` and `let x: SpecName = ...`
 * - E005: Pillar 5 — Non-serializable value held across durable `ask human` suspension
 *
 * Also exports `analyzeEffects(program)` for Pillar 2 `read`/`write` tool tracking.
 */

import type {
  Decl,
  Diagnostic,
  Expr,
  FnDecl,
  Program,
  Span,
  Stmt,
  TypeRef,
} from './ast';

export interface EffectAnalysis {
  readTools: Set<string>;
  writeTools: Set<string>;
}

export const KNOWN_GLOBALS: ReadonlySet<string> = new Set([
  'github',
  'gmail',
  'calendar',
  'telegram',
  'repo',
  'ai',
  'Ok',
  'Err',
  'Stale',
  'fast',
  'reasoning',
  'human',
  'self',
  'console',
  'Math',
  'JSON',
  'Date',
  'Array',
  'Object',
  'String',
  'Number',
  'Boolean',
  'Promise',
  'Error',
  'Session',
  'VerifyFail',
  'null',
  'true',
  'false',
  'undefined',
]);

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  'String',
  'Number',
  'Int',
  'Float',
  'Bool',
  'Boolean',
  'Void',
  'Any',
  'Unknown',
  'Never',
  'Null',
  'Array',
  'List',
  'Map',
  'Set',
  'Record',
  'Result',
  'Option',
  'Promise',
  'Date',
  'Object',
  'Json',
  'JSON',
  'Bytes',
  'Buffer',
  'Error',
  'VerifyFail',
  'Session',
  'Stream',
  'Socket',
  'FileHandle',
  'Connection',
  'string',
  'number',
  'int',
  'float',
  'bool',
  'boolean',
  'void',
  'any',
  'unknown',
  'null',
  'never',
]);

export const NON_SERIALIZABLE_TYPES: ReadonlySet<string> = new Set([
  'Stream',
  'Socket',
  'FileHandle',
  'Connection',
]);

const NON_SERIALIZABLE_METHODS: ReadonlySet<string> = new Set([
  'stream',
  'open',
]);

const ASK_BUILTIN_TARGETS: ReadonlySet<string> = new Set([
  'default',
  'fast',
  'reasoning',
  'human',
]);

/**
 * Compute Levenshtein edit distance between two strings.
 */
export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

function findClosest(target: string, candidates: Iterable<string>): string | undefined {
  const maxDist = target.length <= 2 ? 1 : Math.max(2, Math.floor(target.length / 2));
  let best: string | undefined;
  let bestDist = Infinity;

  for (const cand of candidates) {
    if (cand === target) continue;
    const d = levenshtein(target, cand);
    if (d <= maxDist && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

/**
 * Pillar 2: Collect declared `read` and `write` tools in the program.
 */
export function analyzeEffects(program: Program): EffectAnalysis {
  const readTools = new Set<string>();
  const writeTools = new Set<string>();

  for (const decl of program.decls) {
    if (decl.kind === 'ToolDecl') {
      if (decl.effect === 'read') {
        readTools.add(decl.name);
      } else {
        writeTools.add(decl.name);
      }
    }
  }

  return { readTools, writeTools };
}

interface Scope {
  vars: Set<string>;
  nonSerializable: Set<string>;
}

class Checker {
  private readonly program: Program;
  private readonly sourceLines: string[];
  private readonly diagnostics: Diagnostic[] = [];

  private readonly structs = new Set<string>();
  private readonly specs = new Set<string>();
  private readonly tools = new Set<string>();
  private readonly toolRoots = new Set<string>();
  private readonly fns = new Set<string>();

  private readonly scopes: Scope[] = [];
  private inGoTask = false;

  constructor(program: Program) {
    this.program = program;
    this.sourceLines = program.source.split(/\r?\n/);
  }

  run(): Diagnostic[] {
    // Pass 1: collect all top-level declarations
    for (const decl of this.program.decls) {
      this.collectDecl(decl);
    }

    // Pass 2: check `spec` where clauses and `fn` bodies
    for (const decl of this.program.decls) {
      if (decl.kind === 'SpecDecl' && decl.whereExpr) {
        this.pushScope();
        this.declareVar('self', false);
        this.checkExpr(decl.whereExpr);
        this.popScope();
      } else if (decl.kind === 'FnDecl') {
        this.checkFn(decl);
      }
    }

    return this.diagnostics;
  }

  private collectDecl(decl: Decl): void {
    switch (decl.kind) {
      case 'StructDecl':
        this.structs.add(decl.name);
        break;
      case 'SpecDecl':
        this.specs.add(decl.name);
        break;
      case 'ToolDecl': {
        this.tools.add(decl.name);
        const dotIdx = decl.name.indexOf('.');
        if (dotIdx > 0) {
          this.toolRoots.add(decl.name.slice(0, dotIdx));
        } else {
          this.toolRoots.add(decl.name);
        }
        break;
      }
      case 'FnDecl':
        this.fns.add(decl.name);
        break;
    }
  }

  private pushScope(): void {
    this.scopes.push({ vars: new Set(), nonSerializable: new Set() });
  }

  private popScope(): void {
    this.scopes.pop();
  }

  private declareVar(name: string, nonSerializable: boolean): void {
    const top = this.scopes[this.scopes.length - 1];
    if (!top) return;
    top.vars.add(name);
    if (nonSerializable) {
      top.nonSerializable.add(name);
    } else {
      top.nonSerializable.delete(name);
    }
  }

  private markClosed(name: string): void {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].nonSerializable.has(name)) {
        this.scopes[i].nonSerializable.delete(name);
        return;
      }
    }
  }

  private isNonSerializableVar(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].vars.has(name)) {
        return this.scopes[i].nonSerializable.has(name);
      }
    }
    return false;
  }

  private liveNonSerializableVars(): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      for (const v of this.scopes[i].nonSerializable) {
        if (!seen.has(v)) {
          seen.add(v);
          result.push(v);
        }
      }
    }
    return result;
  }

  private isInScope(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].vars.has(name)) return true;
    }
    return (
      this.fns.has(name) ||
      this.tools.has(name) ||
      this.toolRoots.has(name) ||
      this.structs.has(name) ||
      this.specs.has(name) ||
      KNOWN_GLOBALS.has(name)
    );
  }

  private allVisibleNames(): Set<string> {
    const names = new Set<string>();
    for (const s of this.scopes) {
      for (const v of s.vars) names.add(v);
    }
    for (const n of this.fns) names.add(n);
    for (const n of this.tools) names.add(n);
    for (const n of this.toolRoots) names.add(n);
    for (const n of this.structs) names.add(n);
    for (const n of this.specs) names.add(n);
    for (const n of KNOWN_GLOBALS) names.add(n);
    return names;
  }

  private sourceLineAt(line: number): string | undefined {
    if (line >= 1 && line <= this.sourceLines.length) {
      return this.sourceLines[line - 1];
    }
    return undefined;
  }

  private emitUndefinedIdent(name: string, span: Span): void {
    const suggestion = findClosest(name, this.allVisibleNames());
    this.diagnostics.push({
      code: 'E001',
      severity: 'error',
      message: `undefined identifier '${name}'`,
      span,
      sourceLine: this.sourceLineAt(span.line),
      hint: suggestion ? `did you mean '${suggestion}'?` : undefined,
    });
  }

  private emitUnknownSpec(name: string, span: Span, includeStructs: boolean): void {
    const candidates = new Set<string>(this.specs);
    if (includeStructs) {
      for (const s of this.structs) candidates.add(s);
    }
    const suggestion = findClosest(name, candidates);
    this.diagnostics.push({
      code: 'E002',
      severity: 'error',
      message: `unknown spec '${name}'`,
      span,
      sourceLine: this.sourceLineAt(span.line),
      hint: suggestion
        ? `did you mean '${suggestion}'?`
        : `declare \`spec ${name} = "..."\` before using it`,
    });
  }

  private isNonSerializableType(typeRef?: TypeRef): boolean {
    if (!typeRef) return false;
    return NON_SERIALIZABLE_TYPES.has(typeRef.name);
  }

  private isNonSerializableExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case 'TryUnwrapExpr':
        return this.isNonSerializableExpr(expr.expr);
      case 'IdentExpr':
        return this.isNonSerializableVar(expr.name);
      case 'CallExpr': {
        if (expr.callee.kind === 'MemberExpr') {
          if (NON_SERIALIZABLE_METHODS.has(expr.callee.property)) {
            return true;
          }
        } else if (expr.callee.kind === 'IdentExpr') {
          if (
            NON_SERIALIZABLE_METHODS.has(expr.callee.name) ||
            NON_SERIALIZABLE_TYPES.has(expr.callee.name)
          ) {
            return true;
          }
        }
        return false;
      }
      default:
        return false;
    }
  }

  private checkTypeRef(typeRef: TypeRef): void {
    const name = typeRef.name;
    const isCapitalized = name.length > 0 && name[0] >= 'A' && name[0] <= 'Z';
    if (
      isCapitalized &&
      !KNOWN_TYPES.has(name) &&
      !this.structs.has(name) &&
      !this.specs.has(name)
    ) {
      this.emitUnknownSpec(name, typeRef.span, true);
    }
    if (typeRef.generic) {
      for (const g of typeRef.generic) {
        this.checkTypeRef(g);
      }
    }
  }

  private checkFn(fn: FnDecl): void {
    this.pushScope();
    for (const param of fn.params) {
      this.declareVar(param.name, this.isNonSerializableType(param.type));
    }
    this.checkBlock(fn.body, false);
    this.popScope();
  }

  private checkBlock(stmts: Stmt[], pushNewScope = true): void {
    if (pushNewScope) this.pushScope();
    for (const stmt of stmts) {
      this.checkStmt(stmt);
    }
    if (pushNewScope) this.popScope();
  }

  private checkStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case 'LetStmt': {
        if (stmt.type) {
          this.checkTypeRef(stmt.type);
        }
        this.checkExpr(stmt.value);
        const nonSer =
          this.isNonSerializableType(stmt.type) ||
          this.isNonSerializableExpr(stmt.value);
        this.declareVar(stmt.name, nonSer);
        break;
      }
      case 'AssignStmt': {
        if (!this.isInScope(stmt.name)) {
          this.emitUndefinedIdent(stmt.name, stmt.span);
        }
        this.checkExpr(stmt.value);
        const nonSer = this.isNonSerializableExpr(stmt.value);
        if (nonSer) {
          for (let i = this.scopes.length - 1; i >= 0; i--) {
            if (this.scopes[i].vars.has(stmt.name)) {
              this.scopes[i].nonSerializable.add(stmt.name);
              break;
            }
          }
        }
        break;
      }
      case 'ReturnStmt': {
        if (stmt.value) this.checkExpr(stmt.value);
        break;
      }
      case 'IfStmt': {
        this.checkExpr(stmt.cond);
        this.checkBlock(stmt.thenBody, true);
        if (stmt.elseBody) {
          this.checkBlock(stmt.elseBody, true);
        }
        break;
      }
      case 'ForStmt': {
        this.checkExpr(stmt.iter);
        this.pushScope();
        this.declareVar(stmt.varName, false);
        this.checkBlock(stmt.body, false);
        this.popScope();
        break;
      }
      case 'MatchStmt': {
        this.checkExpr(stmt.subject);
        for (const arm of stmt.arms) {
          this.pushScope();
          if (arm.pattern.kind === 'Variant' && arm.pattern.binding) {
            this.declareVar(arm.pattern.binding, false);
          } else if (arm.pattern.kind === 'SpecOrIdent') {
            const pName = arm.pattern.name;
            const isCap = pName.length > 0 && pName[0] >= 'A' && pName[0] <= 'Z';
            if (
              isCap &&
              !this.specs.has(pName) &&
              !this.structs.has(pName) &&
              !KNOWN_GLOBALS.has(pName)
            ) {
              this.emitUnknownSpec(pName, arm.span, false);
            }
          }
          this.checkBlock(arm.body, false);
          this.popScope();
        }
        break;
      }
      case 'GoStmt': {
        const prevInGo = this.inGoTask;
        this.inGoTask = true;
        this.checkExpr(stmt.expr);
        this.inGoTask = prevInGo;
        break;
      }
      case 'TryCatchStmt': {
        this.checkBlock(stmt.tryBody, true);
        this.pushScope();
        this.declareVar(stmt.catchVar, false);
        this.checkBlock(stmt.catchBody, false);
        this.popScope();
        break;
      }
      case 'ExprStmt': {
        this.checkExpr(stmt.expr);
        break;
      }
    }
  }

  private checkExpr(expr: Expr): void {
    switch (expr.kind) {
      case 'IdentExpr': {
        if (!this.isInScope(expr.name)) {
          this.emitUndefinedIdent(expr.name, expr.span);
        }
        break;
      }
      case 'LiteralExpr':
        break;
      case 'AskExpr': {
        // Validate session target variable if not a built-in tier/human/default
        if (!ASK_BUILTIN_TARGETS.has(expr.target) && !this.isInScope(expr.target)) {
          this.emitUndefinedIdent(expr.target, expr.span);
        }
        // Check all `{expr}` interpolations
        for (const part of expr.parts) {
          if (part.kind === 'Interp') {
            this.checkExpr(part.expr);
          }
        }
        // Pillar 5: check non-serializable values across `ask human`
        if (expr.target === 'human' && !this.inGoTask) {
          const live = this.liveNonSerializableVars();
          for (const varName of live) {
            this.diagnostics.push({
              code: 'E005',
              severity: 'error',
              message: `non-serializable value '${varName}' cannot be held across durable \`ask human\` suspension`,
              span: expr.span,
              sourceLine: this.sourceLineAt(expr.span.line),
              hint: `'${varName}' is live in this function scope when \`ask human\` suspends`,
              fix: 'close or extract plain data before calling `ask human`, or run inside a `go` task',
            });
          }
        }
        break;
      }
      case 'SessionExpr': {
        for (const tool of expr.tools) {
          this.checkExpr(tool);
        }
        if (expr.maxTurns) this.checkExpr(expr.maxTurns);
        if (expr.maxCost) this.checkExpr(expr.maxCost);
        break;
      }
      case 'IsSpecExpr': {
        this.checkExpr(expr.expr);
        if (!this.specs.has(expr.specName)) {
          this.emitUnknownSpec(expr.specName, expr.span, false);
        }
        break;
      }
      case 'UnaryExpr': {
        this.checkExpr(expr.expr);
        break;
      }
      case 'BinaryExpr': {
        this.checkExpr(expr.left);
        this.checkExpr(expr.right);
        break;
      }
      case 'CallExpr': {
        this.checkExpr(expr.callee);
        for (const arg of expr.args) {
          this.checkExpr(arg);
        }
        // If calling `x.close()`, mark `x` as closed for Pillar 5 tracking
        if (
          expr.callee.kind === 'MemberExpr' &&
          expr.callee.property === 'close' &&
          expr.callee.object.kind === 'IdentExpr'
        ) {
          this.markClosed(expr.callee.object.name);
        }
        break;
      }
      case 'MemberExpr': {
        this.checkExpr(expr.object);
        break;
      }
      case 'IndexExpr': {
        this.checkExpr(expr.object);
        this.checkExpr(expr.index);
        break;
      }
      case 'TryUnwrapExpr': {
        this.checkExpr(expr.expr);
        break;
      }
      case 'ArrayExpr': {
        for (const item of expr.items) {
          this.checkExpr(item);
        }
        break;
      }
      case 'ObjectExpr': {
        for (const entry of expr.entries) {
          this.checkExpr(entry.value);
        }
        break;
      }
      case 'RangeExpr': {
        this.checkExpr(expr.start);
        this.checkExpr(expr.end);
        break;
      }
    }
  }
}

export function check(program: Program): Diagnostic[] {
  return new Checker(program).run();
}
