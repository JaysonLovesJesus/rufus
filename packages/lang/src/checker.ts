/**
 * Static Checker for the Rufus NL-native language (.rf).
 *
 * Diagnostics:
 * - E001: Undefined identifier (including inside `ask` `{expr}` interpolations) with Levenshtein suggestion
 * - E002: Unknown `spec` or type in `expr is SpecName` and `let x: SpecName = ...`
 * - E005: Pillar 5 — Non-serializable value held across durable `ask human` suspension
 * - E006: Duplicate top-level declaration or import name
 * - E007: JavaScript reserved word used as a name
 * - E008: Importing a name a `.rf` module does not export
 * - E010: `ask` / `is` / `await` / `Session` where no function is running (top-level value, `where`)
 * - E011: `break` / `continue` outside a loop
 *
 * Also exports `analyzeEffects(program)` for Pillar 2 `read`/`write` tool tracking.
 */

import {
  walkAst,
  type Decl,
  type Diagnostic,
  type Expr,
  type FnDecl,
  type ImportDecl,
  type Program,
  type Span,
  type Stmt,
  type TypeRef,
} from './ast';

export interface EffectAnalysis {
  readTools: Set<string>;
  writeTools: Set<string>;
}

export type ExportKind = 'fn' | 'struct' | 'spec' | 'let';

/** What a `.rf` module offers to its importers. */
export interface ModuleInterface {
  exports: Map<string, ExportKind>;
  /** Every top-level name, exported or not (used for hints). */
  declared: Set<string>;
}

export interface CheckOptions {
  /** Interfaces of imported `.rf` modules, keyed by the import specifier as written. */
  modules?: ReadonlyMap<string, ModuleInterface>;
  /**
   * Sandbox mode for LLM-synthesized `.rf` programs:
   * forbids `import` declarations and host-escape globals (`process`, `fetch`, `globalThis`, etc.)
   * so synthesized programs can only invoke declared `tool read` / `tool write` capabilities.
   */
  sandbox?: boolean;
}

const SANDBOX_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set([
  'process',
  'globalThis',
  'Buffer',
  'fetch',
  'Request',
  'Response',
  'Headers',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'Function',
  'eval',
  'crypto',
  'performance',
]);

/**
 * What an imported local name refers to. `unknown` is a named import from a `.rf`
 * module whose interface was not provided, so it may be a spec, struct, fn or value.
 */
export interface ImportBinding {
  source: string;
  imported?: string;
  kind: ExportKind | 'js' | 'namespace' | 'rf-namespace' | 'unknown';
}

export function isRfSpecifier(source: string): boolean {
  return source.endsWith('.rf');
}

export function moduleInterface(program: Program): ModuleInterface {
  const exports = new Map<string, ExportKind>();
  const declared = new Set<string>();
  for (const decl of program.decls) {
    if (decl.kind === 'ImportDecl' || decl.kind === 'ToolDecl') continue;
    declared.add(decl.name);
    if (!decl.exported) continue;
    const kind: ExportKind =
      decl.kind === 'FnDecl'
        ? 'fn'
        : decl.kind === 'StructDecl'
          ? 'struct'
          : decl.kind === 'SpecDecl'
            ? 'spec'
            : 'let';
    exports.set(decl.name, kind);
  }
  return { exports, declared };
}

export function importBindings(
  decl: ImportDecl,
  modules?: CheckOptions['modules'],
): Array<[string, ImportBinding]> {
  const rf = isRfSpecifier(decl.source);
  const iface = modules?.get(decl.source);
  const out: Array<[string, ImportBinding]> = [];
  const { source } = decl;
  if (decl.defaultName !== undefined) {
    out.push([decl.defaultName, { source, imported: 'default', kind: rf ? 'unknown' : 'js' }]);
  }
  if (decl.namespace !== undefined) {
    out.push([decl.namespace, { source, kind: rf ? 'rf-namespace' : 'namespace' }]);
  }
  for (const spec of decl.named) {
    const kind = rf ? (iface?.exports.get(spec.imported) ?? 'unknown') : 'js';
    out.push([spec.local, { source, imported: spec.imported, kind }]);
  }
  return out;
}

/**
 * Does `name` (possibly `namespace.Name`) refer to a spec imported from a `.rf` module?
 * Without module interfaces, capitalized `.rf` imports are assumed to be specs.
 */
export function isImportedSpec(
  name: string,
  imports: ReadonlyMap<string, ImportBinding>,
  modules?: CheckOptions['modules'],
): boolean {
  const [root, member, ...rest] = name.split('.');
  const binding = imports.get(root);
  if (!binding || rest.length > 0) return false;
  if (member === undefined) {
    return binding.kind === 'spec' || (binding.kind === 'unknown' && /^[A-Z]/.test(root));
  }
  if (binding.kind !== 'rf-namespace') return false;
  const iface = modules?.get(binding.source);
  return iface ? iface.exports.get(member) === 'spec' : /^[A-Z]/.test(member);
}

/** Words that are legal `.rf` identifiers but would produce invalid JavaScript. */
const JS_RESERVED: ReadonlySet<string> = new Set(
  ('arguments case class debugger default delete do enum eval extends finally function ' +
    'implements instanceof interface package private protected public static super switch ' +
    'this typeof var void with yield').split(' '),
);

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
  'TypeError',
  'RangeError',
  'SyntaxError',
  'Session',
  'VerifyFail',
  'null',
  'true',
  'false',
  'undefined',
  ...('process Buffer globalThis crypto performance Intl structuredClone queueMicrotask ' +
    'setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate ' +
    'fetch Request Response Headers URL URLSearchParams AbortController AbortSignal ' +
    'TextEncoder TextDecoder atob btoa Map Set WeakMap WeakSet RegExp Symbol BigInt ' +
    'Uint8Array Infinity NaN parseInt parseFloat isNaN isFinite ' +
    'encodeURI encodeURIComponent decodeURI decodeURIComponent').split(' '),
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
  'TypeError',
  'RangeError',
  'SyntaxError',
  'Function',
  'RegExp',
  'URL',
  'URLSearchParams',
  'Uint8Array',
  'WeakMap',
  'WeakSet',
  'Symbol',
  'BigInt',
  'Request',
  'Response',
  'Headers',
  'AbortSignal',
  'AbortController',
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
  immutable: Set<string>;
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
  private readonly lets = new Set<string>();
  private readonly imports = new Map<string, ImportBinding>();
  private readonly modules: CheckOptions['modules'];
  private readonly sandbox: boolean;

  private readonly scopes: Scope[] = [];
  private inGoTask = false;
  private loopDepth = 0;

  constructor(program: Program, options: CheckOptions = {}) {
    this.program = program;
    this.modules = options.modules;
    this.sandbox = options.sandbox === true;
    this.sourceLines = program.source.split(/\r?\n/);
  }

  run(): Diagnostic[] {
    // Pass 1: collect all top-level declarations
    const taken = new Set<string>();
    for (const decl of this.program.decls) {
      this.collectDecl(decl);
      this.checkDeclaredNames(decl, taken);
    }

    // Pass 2: check `spec` where clauses, top-level values and `fn` bodies
    for (const decl of this.program.decls) {
      if (decl.kind === 'SpecDecl' && decl.whereExpr) {
        this.pushScope();
        this.declareVar('self', false);
        this.checkExpr(decl.whereExpr);
        this.popScope();
        this.checkNoRuntime(decl.whereExpr, 'a `where` clause');
      } else if (decl.kind === 'LetStmt') {
        if (decl.type) this.checkTypeRef(decl.type);
        this.pushScope();
        this.checkExpr(decl.value);
        this.popScope();
        this.checkNoRuntime(decl.value, 'a top-level value');
      } else if (decl.kind === 'FnDecl') {
        this.checkFn(decl);
      } else if (decl.kind === 'ImportDecl') {
        this.checkImport(decl);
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
      case 'LetStmt':
        this.lets.add(decl.name);
        break;
      case 'ImportDecl':
        for (const [local, binding] of importBindings(decl, this.modules)) {
          this.imports.set(local, binding);
        }
        break;
    }
  }

  private report(code: string, message: string, span: Span, hint?: string): void {
    this.diagnostics.push({
      code,
      severity: 'error',
      message,
      span,
      sourceLine: this.sourceLineAt(span.line),
      hint,
    });
  }

  private checkName(name: string, span: Span): void {
    if (JS_RESERVED.has(name)) {
      this.report('E007', `'${name}' is a reserved word and cannot be used as a name`, span);
    }
  }

  /** Top-level names become JavaScript bindings, so each may be declared only once. */
  private checkDeclaredNames(decl: Decl, taken: Set<string>): void {
    const declare = (name: string, span: Span) => {
      if (taken.has(name)) {
        this.report('E006', `'${name}' is declared more than once`, span, 'rename one of them');
      }
      taken.add(name);
      this.checkName(name, span);
    };
    if (decl.kind === 'ImportDecl') {
      for (const [local] of importBindings(decl)) declare(local, decl.span);
    } else if (decl.kind !== 'ToolDecl') {
      declare(decl.name, decl.span);
    } else if (!decl.name.includes('.')) {
      declare(decl.name, decl.span);
    }
  }

  private checkImport(decl: ImportDecl): void {
    if (this.sandbox) {
      this.report(
        'E012',
        '`import` is not allowed in sandboxed `.rf` programs',
        decl.span,
        'use declared `tool read` / `tool write` capabilities instead',
      );
      return;
    }
    const iface = this.modules?.get(decl.source);
    if (!iface) return;
    if (decl.defaultName !== undefined) {
      this.report(
        'E008',
        `'${decl.source}' has no default export`,
        decl.span,
        `use \`import * as ${decl.defaultName} from "${decl.source}";\``,
      );
    }
    for (const spec of decl.named) {
      if (!iface.exports.has(spec.imported)) {
        this.emitNotExported(spec.imported, decl.source, spec.span, iface);
      }
    }
  }

  private emitNotExported(name: string, source: string, span: Span, iface: ModuleInterface): void {
    const suggestion = findClosest(name, iface.exports.keys());
    this.report(
      'E008',
      `'${name}' is not exported by '${source}'`,
      span,
      iface.declared.has(name)
        ? `add \`export\` to the declaration of '${name}'`
        : suggestion
          ? `did you mean '${suggestion}'?`
          : undefined,
    );
  }

  /** `ns.member` on a `.rf` namespace import must name a real export. */
  private checkNamespaceMember(root: string, member: string, span: Span): void {
    const binding = this.imports.get(root);
    if (binding?.kind !== 'rf-namespace' || this.isLocalVar(root)) return;
    const iface = this.modules?.get(binding.source);
    if (iface && !iface.exports.has(member) && !member.startsWith('__')) {
      this.emitNotExported(member, binding.source, span, iface);
    }
  }

  private checkNoRuntime(expr: Expr, where: string): void {
    walkAst(expr, (node) => {
      if (node.kind === 'ArrowExpr') return false;
      const what =
        node.kind === 'AskExpr'
          ? 'ask'
          : node.kind === 'IsSpecExpr'
            ? 'is'
            : node.kind === 'AwaitExpr'
              ? 'await'
              : node.kind === 'SessionExpr'
                ? 'Session'
                : undefined;
      if (what) {
        this.report('E010', `\`${what}\` is not allowed in ${where}`, node.span, 'move it into a `fn`');
      }
      return true;
    });
  }

  private pushScope(): void {
    this.scopes.push({ vars: new Set(), nonSerializable: new Set(), immutable: new Set() });
  }

  private popScope(): void {
    this.scopes.pop();
  }

  private declareVar(name: string, nonSerializable: boolean, immutable = false): void {
    const top = this.scopes[this.scopes.length - 1];
    if (!top) return;
    top.vars.add(name);
    if (nonSerializable) {
      top.nonSerializable.add(name);
    } else {
      top.nonSerializable.delete(name);
    }
    if (immutable) {
      top.immutable.add(name);
    } else {
      top.immutable.delete(name);
    }
  }

  private isImmutableVar(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].vars.has(name)) {
        return this.scopes[i].immutable.has(name);
      }
    }
    return false;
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

  private isLocalVar(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].vars.has(name)) return true;
    }
    return false;
  }

  private isInScope(name: string): boolean {
    if (this.isLocalVar(name)) return true;
    return (
      this.lets.has(name) ||
      this.imports.has(name) ||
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
    for (const n of this.lets) names.add(n);
    for (const n of this.imports.keys()) names.add(n);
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
    for (const local of this.imports.keys()) {
      if (isImportedSpec(local, this.imports, this.modules)) candidates.add(local);
    }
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
      !this.specs.has(name) &&
      !this.imports.has(name.split('.')[0])
    ) {
      this.emitUnknownSpec(name, typeRef.span, true);
    }
    const [root, member] = name.split('.');
    if (member !== undefined) this.checkNamespaceMember(root, member, typeRef.span);
    if (typeRef.generic) {
      for (const g of typeRef.generic) {
        this.checkTypeRef(g);
      }
    }
  }

  private checkFn(fn: FnDecl): void {
    this.pushScope();
    for (const param of fn.params) {
      this.checkName(param.name, param.span);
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
        this.checkName(stmt.name, stmt.span);
        if (this.toolRoots.has(stmt.name)) {
          this.report(
            'E013',
            `local variable '${stmt.name}' shadows declared tool namespace '${stmt.name}'`,
            stmt.span,
            `rename the variable (e.g. '${stmt.name}Data') so '${stmt.name}.*' remains accessible`,
          );
        }
        const nonSer =
          this.isNonSerializableType(stmt.type) ||
          this.isNonSerializableExpr(stmt.value);
        this.declareVar(stmt.name, nonSer, !stmt.mutable);
        break;
      }
      case 'AssignStmt': {
        if (stmt.target) {
          this.checkExpr(stmt.target);
          this.checkExpr(stmt.value);
          break;
        }
        if (!this.isInScope(stmt.name)) {
          this.emitUndefinedIdent(stmt.name, stmt.span);
        } else if (this.isImmutableVar(stmt.name)) {
          this.report(
            'E014',
            `cannot assign to immutable variable '${stmt.name}'`,
            stmt.span,
            `declare it as \`let mut ${stmt.name} = ...\` if you need to reassign it`,
          );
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
        this.checkName(stmt.varName, stmt.span);
        this.declareVar(stmt.varName, false);
        this.loopDepth++;
        this.checkBlock(stmt.body, false);
        this.loopDepth--;
        this.popScope();
        break;
      }
      case 'WhileStmt': {
        this.checkExpr(stmt.cond);
        this.loopDepth++;
        this.checkBlock(stmt.body, true);
        this.loopDepth--;
        break;
      }
      case 'BreakStmt':
      case 'ContinueStmt': {
        if (this.loopDepth === 0) {
          const word = stmt.kind === 'BreakStmt' ? 'break' : 'continue';
          this.report('E011', `\`${word}\` outside of a loop`, stmt.span);
        }
        break;
      }
      case 'ThrowStmt': {
        this.checkExpr(stmt.value);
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
            const [root, member] = pName.split('.');
            if (member !== undefined) {
              if (!this.isInScope(root)) this.emitUndefinedIdent(root, arm.span);
              this.checkNamespaceMember(root, member, arm.span);
            } else if (
              isCap &&
              !this.specs.has(pName) &&
              !this.structs.has(pName) &&
              !this.lets.has(pName) &&
              !this.imports.has(pName) &&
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
        this.checkName(stmt.catchVar, stmt.span);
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
        if (this.sandbox && SANDBOX_FORBIDDEN_GLOBALS.has(expr.name) && !this.isLocalVar(expr.name)) {
          this.report(
            'E012',
            `'${expr.name}' is not allowed in sandboxed \`.rf\` programs`,
            expr.span,
            'use declared `tool read` / `tool write` capabilities instead',
          );
          break;
        }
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
        if (
          !this.specs.has(expr.specName) &&
          !isImportedSpec(expr.specName, this.imports, this.modules)
        ) {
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
        if (expr.object.kind === 'IdentExpr') {
          this.checkNamespaceMember(expr.object.name, expr.property, expr.span);
        }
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
      case 'ArrowExpr': {
        this.pushScope();
        for (const param of expr.params) {
          if (param.type) this.checkTypeRef(param.type);
          this.checkName(param.name, param.span);
          this.declareVar(param.name, this.isNonSerializableType(param.type));
        }
        const outerLoopDepth = this.loopDepth;
        this.loopDepth = 0;
        if (expr.body) this.checkBlock(expr.body, false);
        if (expr.expr) this.checkExpr(expr.expr);
        this.loopDepth = outerLoopDepth;
        this.popScope();
        break;
      }
      case 'ConditionalExpr': {
        this.checkExpr(expr.cond);
        this.checkExpr(expr.thenExpr);
        this.checkExpr(expr.elseExpr);
        break;
      }
      case 'NewExpr': {
        this.checkExpr(expr.callee);
        for (const arg of expr.args) this.checkExpr(arg);
        break;
      }
      case 'AwaitExpr': {
        this.checkExpr(expr.expr);
        break;
      }
      case 'TemplateExpr': {
        for (const part of expr.parts) {
          if (part.kind === 'Interp') this.checkExpr(part.expr);
        }
        break;
      }
    }
  }
}

export function check(program: Program, options?: CheckOptions): Diagnostic[] {
  return new Checker(program, options).run();
}
