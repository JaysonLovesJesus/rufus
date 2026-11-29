/**
 * TypeScript/JavaScript Code Generator for the Rufus NL-native language (.rf).
 *
 * Compiles a `.rf` Program AST into:
 * - `moduleBody`: plain JS body executable via `new Function('rt', 'env', moduleBody)(rt, env)`
 * - `code`: standalone ESM module exporting `createModule(rt, env)`
 * - `diagnostics`: static checker diagnostics (`check(program)`)
 *
 * `compileEsm` instead emits a standalone ES module with real `import` / `export`
 * statements whose functions pick up the active runtime from `runtime.ts`.
 */

import {
  walkAst,
  type ArrowExpr,
  type AskExpr,
  type AssignStmt,
  type CallExpr,
  type Diagnostic,
  type Expr,
  type FnDecl,
  type ImportDecl,
  type LetStmt,
  type MatchArm,
  type Program,
  type SessionExpr,
  type SpecDecl,
  type Stmt,
  type StructDecl,
  type TemplatePart,
  type TypeRef,
} from './ast';
import {
  analyzeEffects,
  check,
  importBindings,
  isImportedSpec,
  isRfSpecifier,
  type CheckOptions,
  type EffectAnalysis,
  type ImportBinding,
} from './checker';

export interface CompileResult {
  code: string;
  moduleBody: string;
  diagnostics: Diagnostic[];
}

export interface EsmCompileOptions extends CheckOptions {
  /** Module specifier the output imports the runtime helpers from. */
  runtimeImportPath: string;
  /** Stable module name used in step ids and traces (e.g. `brains/bouncer.rf`). */
  moduleId: string;
  /** Map an import specifier as written to the one emitted. Defaults to `.rf` -> `.mjs`. */
  rewriteSpecifier?: (source: string) => string;
  /** Runtime registry names for specs/structs that would otherwise collide across modules. */
  registryNames?: ReadonlyMap<string, string>;
}

export interface EsmCompileResult {
  code: string;
  diagnostics: Diagnostic[];
}

/** First words of every emitted module; `buildProject` only overwrites files that have them. */
export const ESM_HEADER = '// Compiled from';

export const DEFAULT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'calendar.update',
  'telegram.send',
  'github.comment',
  'repo.apply',
  'gmail.archive',
]);

const RESULT_HELPERS: Readonly<Record<string, string>> = {
  Ok: '(value) => ({ ok: true, value })',
  Err: '(error, detail) => ({ ok: false, error, detail })',
  Stale: '(reason) => ({ ok: false, error: "Stale", reason })',
};

const BUILTIN_ENV_ROOTS: ReadonlySet<string> = new Set([
  'github',
  'gmail',
  'calendar',
  'telegram',
  'repo',
  'ai',
  'Ok',
  'Err',
  'Stale',
]);

const ASK_BUILTIN_TARGETS: ReadonlySet<string> = new Set([
  'default',
  'fast',
  'reasoning',
  'human',
]);

const SYNC_CALLEES: ReadonlySet<string> = new Set([
  'Ok',
  'Err',
  'Stale',
]);

const SYNC_CALLEE_PREFIXES = ['console.', 'Math.', 'JSON.'];

function getCalleeName(expr: Expr): string | null {
  if (expr.kind === 'IdentExpr') return expr.name;
  if (expr.kind === 'MemberExpr') {
    const obj = getCalleeName(expr.object);
    return obj ? `${obj}.${expr.property}` : null;
  }
  return null;
}

function isValidJsIdent(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function escapeTemplateText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function defaultRewrite(source: string): string {
  return isRfSpecifier(source) ? source.replace(/\.rf$/, '.mjs') : source;
}

function emitImport(decl: ImportDecl, specifier: string): string {
  const clauses: string[] = [];
  if (decl.defaultName !== undefined) clauses.push(decl.defaultName);
  if (decl.namespace !== undefined) clauses.push(`* as ${decl.namespace}`);
  if (decl.named.length > 0) {
    const names = decl.named.map(({ imported, local }) => {
      if (imported === local) return local;
      return `${isValidJsIdent(imported) ? imported : JSON.stringify(imported)} as ${local}`;
    });
    clauses.push(`{ ${names.join(', ')} }`);
  }
  const from = clauses.length > 0 ? `${clauses.join(', ')} from ` : '';
  return `import ${from}${JSON.stringify(specifier)};`;
}

function isSyncCallee(calleeName: string | null): boolean {
  if (!calleeName) return false;
  if (SYNC_CALLEES.has(calleeName)) return true;
  return SYNC_CALLEE_PREFIXES.some((p) => calleeName.startsWith(p));
}

class Codegen {
  private readonly program: Program;
  private readonly effects: EffectAnalysis;
  private readonly specNames = new Set<string>();
  private readonly structs: StructDecl[] = [];
  private readonly specs: SpecDecl[] = [];
  private readonly fns: FnDecl[] = [];
  private readonly extraEnvRoots = new Set<string>();
  private readonly standaloneTools = new Set<string>();
  private readonly lets: LetStmt[] = [];
  private readonly importDecls: ImportDecl[] = [];
  private readonly imports = new Map<string, ImportBinding>();
  private readonly toolNames = new Set<string>();
  /** Every identifier the program reads, used to emit only the bindings it needs. */
  private readonly referenced = new Set<string>();
  /** Names known to be async functions: calling one from an arrow makes the arrow async. */
  private asyncNames = new Set<string>();
  private readonly asyncCandidates: LetStmt[] = [];

  private currentFn = '<top>';
  private currentFnIsVoid = true;
  private inAsync = true;
  private varTypes = new Map<string, TypeRef>();
  private tempCounter = 0;
  private indent = '';
  private insideFn = false;
  private usesRuntime = false;

  private readonly modules: CheckOptions['modules'];
  private readonly esm?: EsmCompileOptions;

  constructor(
    program: Program,
    effects: EffectAnalysis,
    options: CheckOptions = {},
    esm?: EsmCompileOptions,
  ) {
    this.program = program;
    this.effects = effects;
    this.modules = options.modules;
    this.esm = esm;

    for (const decl of program.decls) {
      switch (decl.kind) {
        case 'StructDecl':
          this.structs.push(decl);
          break;
        case 'SpecDecl':
          this.specs.push(decl);
          this.specNames.add(decl.name);
          break;
        case 'ToolDecl': {
          this.toolNames.add(decl.name);
          this.asyncNames.add(decl.name);
          const dotIdx = decl.name.indexOf('.');
          if (dotIdx > 0) {
            const root = decl.name.slice(0, dotIdx);
            if (!BUILTIN_ENV_ROOTS.has(root)) {
              this.extraEnvRoots.add(root);
            }
          } else if (!BUILTIN_ENV_ROOTS.has(decl.name)) {
            this.standaloneTools.add(decl.name);
          }
          break;
        }
        case 'FnDecl':
          this.fns.push(decl);
          this.asyncNames.add(decl.name);
          break;
        case 'LetStmt':
          this.lets.push(decl);
          if (decl.value.kind === 'ArrowExpr') this.asyncCandidates.push(decl);
          break;
        case 'ImportDecl':
          this.importDecls.push(decl);
          for (const [local, binding] of importBindings(decl, this.modules)) {
            this.imports.set(local, binding);
            if (isRfSpecifier(binding.source) && (binding.kind === 'fn' || binding.kind === 'unknown')) {
              this.asyncNames.add(local);
            }
          }
          break;
      }
    }

    walkAst(program.decls, (node) => {
      if (node.kind === 'IdentExpr') this.referenced.add(node.name);
    });
    for (const decl of this.asyncCandidates) {
      if (this.arrowNeedsAsync(decl.value as ArrowExpr)) this.asyncNames.add(decl.name);
    }
  }

  // ------------------------------------------------------------------ Names

  /** The expression that reaches the runtime from the code being emitted. */
  private rt(): string {
    if (!this.esm) return 'rt';
    if (!this.insideFn) return '__rfRuntime()';
    this.usesRuntime = true;
    return '__rt';
  }

  /** `file:` metadata and step ids use a stable module name in ESM output. */
  private sourceName(): string {
    return this.esm?.moduleId ?? this.program.file;
  }

  private stepId(line: number, col: number): string {
    const prefix = this.esm ? `${this.esm.moduleId}#` : '';
    return `${prefix}${this.currentFn}:${line}:${col}`;
  }

  private registryName(name: string): string {
    return this.esm?.registryNames?.get(name) ?? name;
  }

  private isSpecName(name: string): boolean {
    return this.specNames.has(name) || isImportedSpec(name, this.imports, this.modules);
  }

  /** JS expression for the runtime registry name of a local or imported spec. */
  private specNameJs(name: string): string {
    if (!this.specNames.has(name) && this.imports.has(name.split('.')[0])) {
      return `${name}.name`;
    }
    return JSON.stringify(this.registryName(name));
  }

  /** JS expression for a type string; imported specs/structs resolve to their registry names. */
  private typeJs(type: TypeRef): string {
    let dynamic = false;
    const render = (t: TypeRef): Array<{ text: string } | { js: string }> => {
      const [root, member] = t.name.split('.');
      const binding = this.imports.get(root);
      const isImportedType =
        binding !== undefined &&
        (member !== undefined
          ? binding.kind === 'rf-namespace'
          : binding.kind === 'spec' || binding.kind === 'struct' || binding.kind === 'unknown');
      if (isImportedType) dynamic = true;
      const parts: Array<{ text: string } | { js: string }> = [
        isImportedType ? { js: `${t.name}.name` } : { text: this.registryName(t.name) },
      ];
      if (t.generic && t.generic.length > 0) {
        parts.push({ text: '<' });
        t.generic.forEach((g, i) => {
          if (i > 0) parts.push({ text: ', ' });
          parts.push(...render(g));
        });
        parts.push({ text: '>' });
      }
      if (t.optional) parts.push({ text: '?' });
      return parts;
    };
    const parts = render(type);
    if (!dynamic) {
      return JSON.stringify(parts.map((p) => ('text' in p ? p.text : '')).join(''));
    }
    const body = parts
      .map((p) => ('text' in p ? escapeTemplateText(p.text) : `\${${p.js}}`))
      .join('');
    return `\`${body}\``;
  }

  private nextTemp(prefix: string): string {
    this.tempCounter += 1;
    return `__${prefix}_${this.tempCounter}`;
  }

  private isWriteTool(calleeName: string | null): boolean {
    if (!calleeName) return false;
    if (this.effects.writeTools.has(calleeName)) return true;
    if (this.effects.readTools.has(calleeName)) return false;
    // The module's own imports and declarations are not the host's tools.
    const root = calleeName.split('.')[0];
    if (this.imports.has(root) || this.lets.some((l) => l.name === root)) return false;
    return DEFAULT_WRITE_TOOLS.has(calleeName);
  }

  private isAsyncCallee(callee: Expr): boolean {
    const name = getCalleeName(callee);
    if (!name) return false;
    if (this.asyncNames.has(name) || this.isWriteTool(name)) return true;
    const [root, member] = name.split('.');
    const binding = this.imports.get(root);
    if (binding?.kind !== 'rf-namespace' || member === undefined) return false;
    const kind = this.modules?.get(binding.source)?.exports.get(member);
    return kind === undefined || kind === 'fn';
  }

  /** Arrows stay synchronous (so `map` / `filter` / `sort` work) unless they must await. */
  private arrowNeedsAsync(arrow: ArrowExpr): boolean {
    let needed = false;
    walkAst([arrow.expr, arrow.body], (node) => {
      if (node.kind === 'ArrowExpr' || node.kind === 'GoStmt') return false;
      if (
        node.kind === 'AskExpr' ||
        node.kind === 'AwaitExpr' ||
        node.kind === 'IsSpecExpr' ||
        (node.kind === 'CallExpr' && this.isAsyncCallee(node.callee)) ||
        (node.kind === 'MatchStmt' &&
          node.arms.some((a) => a.pattern.kind === 'SpecOrIdent' && this.isSpecName(a.pattern.name)))
      ) {
        needed = true;
      }
      return true;
    });
    return needed;
  }

  generateModuleBody(): string {
    const lines: string[] = [];

    // The module's own imports and declarations replace same-named host bindings.
    const declared = new Set<string>([
      ...this.imports.keys(),
      ...this.fns.map((f) => f.name),
      ...this.lets.map((l) => l.name),
    ]);
    const hostRoots = ['github', 'gmail', 'calendar', 'telegram', 'repo', 'ai'].filter(
      (root) => !declared.has(root),
    );
    lines.push('const __env = env ?? {};');
    lines.push(`const { ${hostRoots.join(', ')} } = __env;`);
    for (const [name, js] of Object.entries(RESULT_HELPERS)) {
      if (!declared.has(name)) lines.push(`const ${name} = __env.${name} ?? (${js});`);
    }

    for (const root of this.extraEnvRoots) {
      if (!declared.has(root)) lines.push(`const ${root} = __env[${JSON.stringify(root)}];`);
    }
    for (const tool of this.standaloneTools) {
      lines.push(
        `const ${tool} = __env[${JSON.stringify(tool)}] ?? ((...args) => rt.callTool(${JSON.stringify(tool)}, args));`,
      );
    }

    lines.push(...this.emitHostImports());
    lines.push('');

    // Register structs
    lines.push(...this.emitStructs('const'));
    lines.push('if (typeof rt?.registerStruct === "function") {');
    lines.push('  for (const __s of Object.values(__structs)) rt.registerStruct(__s);');
    lines.push('}');
    lines.push('');

    // Register specs (with $0 synchronous `where` predicate if present)
    lines.push(...this.emitSpecs('const'));
    lines.push('if (typeof rt?.registerSpec === "function") {');
    lines.push('  for (const __sp of Object.values(__specs)) rt.registerSpec(__sp);');
    lines.push('}');
    lines.push('');

    // Bindings for specs/structs used as values, then top-level values
    const reserved = new Set([...BUILTIN_ENV_ROOTS, ...this.extraEnvRoots, ...this.standaloneTools]);
    for (const [name, table] of this.typeEntries()) {
      if (this.referenced.has(name) && !reserved.has(name)) {
        lines.push(`const ${name} = ${table}.${name};`);
      }
    }
    // `createModule` is synchronous, so top-level values are not awaited here.
    this.inAsync = false;
    for (const decl of this.lets) lines.push(...this.emitTopLet(decl, ''));

    // Emit functions
    for (const fn of this.fns) {
      lines.push(...this.emitFn(fn));
      lines.push('');
    }

    // Return exported module object
    const exported = [
      '__specs',
      '__structs',
      ...this.typeEntries()
        .filter(([, , isExported]) => isExported)
        .map(([name, table]) => `${name}: ${table}.${name}`),
      ...this.lets.filter((l) => l.exported).map((l) => l.name),
      ...this.fns.map((f) => f.name),
    ];
    lines.push(`return { ${exported.join(', ')} };`);

    return lines.join('\n');
  }

  generateEsm(): string {
    const esm = this.esm!;
    const rewrite = esm.rewriteSpecifier ?? defaultRewrite;
    const lines: string[] = [
      `import { getActiveRuntime as __rfActiveRuntime, envRef as __rfEnvRef } from ${JSON.stringify(esm.runtimeImportPath)};`,
    ];
    const dependencies: string[] = [];
    for (const decl of this.importDecls) {
      const specifier = rewrite(decl.source);
      lines.push(emitImport(decl, specifier));
      if (isRfSpecifier(decl.source)) {
        const alias = `__rfDep${dependencies.length}`;
        lines.push(`import { __rfRegister as ${alias} } from ${JSON.stringify(specifier)};`);
        dependencies.push(alias);
      }
    }
    lines.push('');

    // Host helpers and tools this module refers to without declaring or importing them
    const declared = new Set<string>([
      ...this.imports.keys(),
      ...this.fns.map((f) => f.name),
      ...this.lets.map((l) => l.name),
      ...this.typeEntries().map(([name]) => name),
    ]);
    for (const [name, js] of Object.entries(RESULT_HELPERS)) {
      if (this.referenced.has(name) && !declared.has(name)) lines.push(`const ${name} = ${js};`);
    }
    const envRoots = [...BUILTIN_ENV_ROOTS, ...this.extraEnvRoots, ...this.standaloneTools];
    for (const root of new Set(envRoots)) {
      if (root in RESULT_HELPERS || declared.has(root) || !this.referenced.has(root)) continue;
      lines.push(`const ${root} = __rfEnvRef(${JSON.stringify(root)});`);
    }
    lines.push('');

    lines.push(...this.emitStructs('export const'));
    lines.push(...this.emitSpecs('export const'));
    for (const [name, table, isExported] of this.typeEntries()) {
      if (isExported || this.referenced.has(name)) {
        lines.push(`${isExported ? 'export ' : ''}const ${name} = ${table}.${name};`);
      }
    }
    lines.push('');

    lines.push('const __rfRegistered = new WeakSet();');
    lines.push('export function __rfRegister(rt) {');
    lines.push('  if (__rfRegistered.has(rt)) return rt;');
    lines.push('  __rfRegistered.add(rt);');
    for (const alias of dependencies) lines.push(`  ${alias}(rt);`);
    lines.push('  for (const s of Object.values(__structs)) rt.registerStruct?.(s);');
    lines.push('  for (const s of Object.values(__specs)) rt.registerSpec?.(s);');
    lines.push('  return rt;');
    lines.push('}');
    lines.push('function __rfRuntime() {');
    lines.push('  return __rfRegister(__rfActiveRuntime());');
    lines.push('}');
    lines.push('');

    this.inAsync = true;
    for (const decl of this.lets) {
      lines.push(...this.emitTopLet(decl, decl.exported ? 'export ' : ''));
    }
    for (const fn of this.fns) {
      lines.push('');
      lines.push(...this.emitFn(fn));
    }

    return lines.join('\n');
  }

  /** `[name, metadata table, exported]` for every struct and spec. */
  private typeEntries(): Array<[string, '__structs' | '__specs', boolean]> {
    return [
      ...this.structs.map((s) => [s.name, '__structs', Boolean(s.exported)] as [string, '__structs', boolean]),
      ...this.specs.map((s) => [s.name, '__specs', Boolean(s.exported)] as [string, '__specs', boolean]),
    ];
  }

  private emitStructs(keyword: string): string[] {
    const lines = [`${keyword} __structs = {`];
    for (const st of this.structs) {
      const fields = st.fields
        .map((f) => `{ name: ${JSON.stringify(f.name)}, type: ${this.typeJs(f.type)} }`)
        .join(', ');
      lines.push(
        `  ${st.name}: { name: ${JSON.stringify(this.registryName(st.name))}, fields: [${fields}] },`,
      );
    }
    lines.push('};');
    return lines;
  }

  private emitSpecs(keyword: string): string[] {
    const lines = [`${keyword} __specs = {`];
    for (const sp of this.specs) {
      const props: string[] = [
        `name: ${JSON.stringify(this.registryName(sp.name))}`,
        `meaning: ${JSON.stringify(sp.meaning)}`,
      ];
      if (sp.whereExpr) {
        const prevAsync = this.inAsync;
        this.inAsync = false;
        const whereJs = this.emitExpr(sp.whereExpr);
        this.inAsync = prevAsync;
        props.push(`where: (self) => (${whereJs})`);
      }
      lines.push(`  ${sp.name}: { ${props.join(', ')} },`);
    }
    lines.push('};');
    return lines;
  }

  private emitTopLet(decl: LetStmt, prefix: string): string[] {
    this.currentFn = decl.name;
    const keyword = decl.mutable ? 'let' : 'const';
    return [`${prefix}${keyword} ${decl.name} = ${this.emitExpr(decl.value)};`];
  }

  /** In the `createModule` target, imports are supplied by the host via `env.imports`. */
  private emitHostImports(): string[] {
    if (this.importDecls.length === 0) return [];
    const lines = [
      'const __import = (source) => {',
      '  const mod = __env.imports?.[source];',
      '  if (mod === undefined) throw new Error(`Missing import "${source}": pass env.imports[source], or compile with buildProject`);',
      '  return mod;',
      '};',
    ];
    for (const decl of this.importDecls) {
      const load = `__import(${JSON.stringify(decl.source)})`;
      if (decl.defaultName !== undefined) {
        lines.push(`const ${decl.defaultName} = ${load}.default ?? ${load};`);
      }
      if (decl.namespace !== undefined) lines.push(`const ${decl.namespace} = ${load};`);
      for (const { imported, local } of decl.named) {
        lines.push(`const ${local} = ${load}[${JSON.stringify(imported)}];`);
      }
      if (decl.defaultName === undefined && !decl.namespace && decl.named.length === 0) {
        lines.push(`${load};`);
      }
    }
    return lines;
  }

  private emitFn(fn: FnDecl): string[] {
    this.currentFn = fn.name;
    this.currentFnIsVoid =
      !fn.returnType ||
      fn.returnType.name === 'Void' ||
      fn.returnType.name === 'void';
    this.inAsync = true;
    this.insideFn = true;
    this.usesRuntime = false;
    this.varTypes = new Map();
    // Async arrows bound inside this function are only known inside it.
    const moduleAsyncNames = this.asyncNames;
    this.asyncNames = new Set(moduleAsyncNames);

    const params = fn.params.map((p) => p.name).join(', ');
    const body = this.emitBlock(fn.body, '  ');
    const prelude = this.usesRuntime ? ['  const __rt = __rfRuntime();'] : [];
    this.insideFn = false;
    this.asyncNames = moduleAsyncNames;

    const prefix = this.esm && fn.exported ? 'export ' : '';
    return [`${prefix}async function ${fn.name}(${params}) {`, ...prelude, ...body, '}'];
  }

  private emitBlock(stmts: Stmt[], indent: string): string[] {
    return stmts.flatMap((s) => this.emitStmt(s, indent));
  }

  private emitStmt(stmt: Stmt, indent: string): string[] {
    const outer = this.indent;
    this.indent = indent;
    const lines = this.emitStmtLines(stmt, indent);
    this.indent = outer;
    return lines;
  }

  /** Right-hand side of a binding; `ask` picks up the declared type. */
  private emitValue(value: Expr, expectedType?: TypeRef): string {
    return value.kind === 'AskExpr' ? this.emitAsk(value, expectedType) : this.emitExpr(value);
  }

  /** Statements that early-return from the function when a `value?` is null or an error. */
  private emitGuard(inner: Expr, indent: string, expectedType?: TypeRef): [string, string[]] {
    const tmp = this.nextTemp('unwrap');
    const rhs = this.emitValue(inner, expectedType);
    const retVal = this.currentFnIsVoid ? '' : ' null';
    return [
      tmp,
      [
        `${indent}const ${tmp} = ${rhs};`,
        `${indent}if (${tmp} == null) return${retVal};`,
        `${indent}if (typeof ${tmp} === "object" && ${tmp}.ok === false) return ${tmp};`,
      ],
    ];
  }

  private unwrapped(tmp: string): string {
    return `(typeof ${tmp} === "object" && ${tmp}.ok === true && "value" in ${tmp}) ? ${tmp}.value : ${tmp}`;
  }

  private emitAssign(stmt: AssignStmt, indent: string): string[] {
    const op = stmt.op ?? '=';
    const lhs = (): string => (stmt.target ? this.emitExpr(stmt.target) : stmt.name);
    if (op === '++' || op === '--') return [`${indent}${lhs()}${op};`];

    const expectedType = stmt.target ? undefined : this.varTypes.get(stmt.name);
    if (stmt.value.kind === 'TryUnwrapExpr') {
      const [tmp, guard] = this.emitGuard(stmt.value.expr, indent, expectedType);
      return [...guard, `${indent}${lhs()} ${op} ${this.unwrapped(tmp)};`];
    }
    const rhs = this.emitValue(stmt.value, expectedType);
    return [`${indent}${lhs()} ${op} ${rhs};`];
  }

  private emitStmtLines(stmt: Stmt, indent: string): string[] {
    switch (stmt.kind) {
      case 'LetStmt': {
        const keyword = stmt.mutable ? 'let' : 'const';
        if (stmt.type) this.varTypes.set(stmt.name, stmt.type);
        if (stmt.value.kind === 'ArrowExpr' && this.arrowNeedsAsync(stmt.value)) {
          this.asyncNames.add(stmt.name);
        }

        if (stmt.value.kind === 'TryUnwrapExpr') {
          const [tmp, guard] = this.emitGuard(stmt.value.expr, indent, stmt.type);
          return [...guard, `${indent}${keyword} ${stmt.name} = ${this.unwrapped(tmp)};`];
        }

        return [`${indent}${keyword} ${stmt.name} = ${this.emitValue(stmt.value, stmt.type)};`];
      }

      case 'AssignStmt':
        return this.emitAssign(stmt, indent);

      case 'ReturnStmt': {
        if (!stmt.value) return [`${indent}return;`];
        if (stmt.value.kind === 'TryUnwrapExpr') {
          const [tmp, guard] = this.emitGuard(stmt.value.expr, indent);
          return [...guard, `${indent}return ${this.unwrapped(tmp)};`];
        }
        return [`${indent}return ${this.emitExpr(stmt.value)};`];
      }

      case 'IfStmt': {
        const lines: string[] = [`${indent}if (${this.emitExpr(stmt.cond)}) {`];
        lines.push(...this.emitBlock(stmt.thenBody, indent + '  '));
        if (stmt.elseBody && stmt.elseBody.length > 0) {
          lines.push(`${indent}} else {`);
          lines.push(...this.emitBlock(stmt.elseBody, indent + '  '));
        }
        lines.push(`${indent}}`);
        return lines;
      }

      case 'ForStmt': {
        const lines: string[] = [];
        if (stmt.iter.kind === 'RangeExpr') {
          const startJs = this.emitExpr(stmt.iter.start);
          const endJs = this.emitExpr(stmt.iter.end);
          const endVar = this.nextTemp('end');
          lines.push(`${indent}const ${endVar} = ${endJs};`);
          lines.push(
            `${indent}for (let ${stmt.varName} = ${startJs}; ${stmt.varName} < ${endVar}; ${stmt.varName}++) {`,
          );
        } else {
          const iterJs = this.emitExpr(stmt.iter);
          const iterVar = this.nextTemp('iter');
          const loop = this.inAsync ? 'for await' : 'for';
          lines.push(`${indent}const ${iterVar} = ${iterJs};`);
          lines.push(
            `${indent}${loop} (const ${stmt.varName} of (${iterVar} != null && (typeof ${iterVar}[Symbol.iterator] === 'function' || typeof ${iterVar}[Symbol.asyncIterator] === 'function') ? ${iterVar} : [])) {`,
          );
        }
        lines.push(...this.emitBlock(stmt.body, indent + '  '));
        lines.push(`${indent}}`);
        return lines;
      }

      case 'WhileStmt': {
        const cond = this.emitExpr(stmt.cond);
        return [
          `${indent}while (${cond}) {`,
          ...this.emitBlock(stmt.body, indent + '  '),
          `${indent}}`,
        ];
      }

      case 'BreakStmt':
        return [`${indent}break;`];

      case 'ContinueStmt':
        return [`${indent}continue;`];

      case 'ThrowStmt':
        return [`${indent}throw ${this.emitExpr(stmt.value)};`];

      case 'MatchStmt': {
        return this.emitMatch(stmt.subject, stmt.arms, indent);
      }

      case 'GoStmt': {
        const spawn = `${this.rt()}.spawn`;
        const prevAsync = this.inAsync;
        this.inAsync = true;
        const body = this.emitExpr(stmt.expr);
        this.inAsync = prevAsync;
        return [`${indent}${spawn}(async () => ${body});`];
      }

      case 'TryCatchStmt': {
        const lines: string[] = [`${indent}try {`];
        lines.push(...this.emitBlock(stmt.tryBody, indent + '  '));
        lines.push(`${indent}} catch (${stmt.catchVar}) {`);
        const catchAll =
          !stmt.catchType ||
          stmt.catchType === 'Error' ||
          stmt.catchType === 'Any' ||
          stmt.catchType === '*';
        if (catchAll) {
          // A durable `ask human` suspension is control flow, not a failure to swallow.
          lines.push(`${indent}  if (${stmt.catchVar}?.name === "HumanSuspendError") throw ${stmt.catchVar};`);
          lines.push(...this.emitBlock(stmt.catchBody, indent + '  '));
        } else {
          const errName = stmt.catchType.endsWith('Error')
            ? stmt.catchType
            : `${stmt.catchType}Error`;
          lines.push(
            `${indent}  if (${stmt.catchVar}?.name === ${JSON.stringify(errName)} || ${stmt.catchVar}?.name === ${JSON.stringify(stmt.catchType)} || ${stmt.catchVar}?.code === ${JSON.stringify(stmt.catchType)}) {`,
          );
          lines.push(...this.emitBlock(stmt.catchBody, indent + '    '));
          lines.push(`${indent}  } else {`);
          lines.push(`${indent}    throw ${stmt.catchVar};`);
          lines.push(`${indent}  }`);
        }
        lines.push(`${indent}}`);
        return lines;
      }

      case 'ExprStmt': {
        if (stmt.expr.kind === 'TryUnwrapExpr') {
          return this.emitGuard(stmt.expr.expr, indent)[1];
        }
        const js = this.emitExpr(stmt.expr);
        // A leading `{` or arrow would otherwise parse as a block or a declaration.
        const wrap = js.startsWith('{') || stmt.expr.kind === 'ArrowExpr';
        return [`${indent}${wrap ? `(${js})` : js};`];
      }
    }
  }

  private emitMatch(subject: Expr, arms: MatchArm[], indent: string): string[] {
    const subjVar = this.nextTemp('match');
    const lines: string[] = [`${indent}const ${subjVar} = ${this.emitExpr(subject)};`];

    arms.forEach((arm, idx) => {
      const prefix = idx === 0 ? `${indent}if` : `${indent}} else if`;
      const pat = arm.pattern;

      if (pat.kind === 'Wildcard') {
        if (idx === 0) {
          lines.push(`${indent}{`);
        } else {
          lines.push(`${indent}} else {`);
        }
        for (const s of arm.body) {
          lines.push(...this.emitStmt(s, indent + '  '));
        }
        return;
      }

      let cond: string;
      let bindingLine: string | undefined;

      if (pat.kind === 'SpecOrIdent') {
        if (this.isSpecName(pat.name)) {
          cond = `await ${this.rt()}.isSpec(${subjVar}, ${this.specNameJs(pat.name)}, { file: ${JSON.stringify(this.sourceName())}, line: ${arm.span.line} })`;
        } else if (pat.name === 'Stale') {
          cond = `${subjVar}?.ok === false && ${subjVar}?.error === "Stale"`;
        } else {
          cond = `${subjVar} === ${pat.name}`;
        }
      } else if (pat.kind === 'Variant') {
        if (pat.tag === 'Ok') {
          cond = `${subjVar}?.ok === true`;
          if (pat.binding) {
            bindingLine = `${indent}  const ${pat.binding} = ${subjVar}.value;`;
          }
        } else if (pat.tag === 'Err') {
          const isCapitalizedTag =
            pat.binding !== undefined &&
            pat.binding.length > 0 &&
            pat.binding[0] >= 'A' &&
            pat.binding[0] <= 'Z';
          if (isCapitalizedTag) {
            cond = `${subjVar}?.ok === false && ${subjVar}?.error === ${JSON.stringify(pat.binding)}`;
          } else {
            cond = `${subjVar}?.ok === false`;
            if (pat.binding) {
              bindingLine = `${indent}  const ${pat.binding} = ${subjVar}.error ?? ${subjVar};`;
            }
          }
        } else {
          cond = `(${subjVar}?.ok === false && ${subjVar}?.error === ${JSON.stringify(pat.tag)}) || ${subjVar}?.tag === ${JSON.stringify(pat.tag)} || ${subjVar}?.kind === ${JSON.stringify(pat.tag)}`;
          if (pat.binding) {
            bindingLine = `${indent}  const ${pat.binding} = ${subjVar}.detail ?? ${subjVar}.value ?? ${subjVar};`;
          }
        }
      } else {
        // Literal
        cond = `${subjVar} === ${JSON.stringify(pat.value)}`;
      }

      lines.push(`${prefix} (${cond}) {`);
      if (bindingLine) lines.push(bindingLine);
      for (const s of arm.body) {
        lines.push(...this.emitStmt(s, indent + '  '));
      }
    });

    if (arms.length > 0) {
      lines.push(`${indent}}`);
    }

    return lines;
  }

  private emitAsk(expr: AskExpr, expectedType?: TypeRef): string {
    const runtime = this.rt();
    const stepId = this.stepId(expr.span.line, expr.span.col);
    const targetJs = ASK_BUILTIN_TARGETS.has(expr.target)
      ? JSON.stringify(expr.target)
      : expr.target;

    let template = '';
    const refEntries: string[] = [];
    const seenKeys = new Set<string>();
    let interpIdx = 0;

    for (const part of expr.parts) {
      if (part.kind === 'Text') {
        template += part.value;
      } else {
        const key = getCalleeName(part.expr) ?? `expr_${interpIdx}`;
        interpIdx += 1;
        template += `{${key}}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const valJs = this.emitExpr(part.expr);
          if (isValidJsIdent(key) && key === valJs) {
            refEntries.push(key);
          } else if (isValidJsIdent(key)) {
            refEntries.push(`${key}: ${valJs}`);
          } else {
            refEntries.push(`${JSON.stringify(key)}: ${valJs}`);
          }
        }
      }
    }

    const fields: string[] = [
      `stepId: ${JSON.stringify(stepId)}`,
      `target: ${targetJs}`,
      `template: ${JSON.stringify(template)}`,
      `refs: { ${refEntries.join(', ')} }`,
    ];
    if (expectedType !== undefined) {
      fields.push(`expectedType: ${this.typeJs(expectedType)}`);
    }
    fields.push(`file: ${JSON.stringify(this.sourceName())}`);
    fields.push(`line: ${expr.span.line}`);

    return `await ${runtime}.ask({ ${fields.join(', ')} })`;
  }

  private emitSession(expr: SessionExpr): string {
    const fields: string[] = [
      `tier: ${JSON.stringify(expr.tier)}`,
      `tools: [${expr.tools.map((t) => this.emitExpr(t)).join(', ')}]`,
    ];
    if (expr.maxTurns) {
      fields.push(`maxTurns: ${this.emitExpr(expr.maxTurns)}`);
    }
    if (expr.maxCost) {
      fields.push(`maxCost: ${this.emitExpr(expr.maxCost)}`);
    }
    return `${this.rt()}.session({ ${fields.join(', ')} })`;
  }

  private emitCall(expr: CallExpr): string {
    const calleeName = getCalleeName(expr.callee);
    const calleeJs = this.emitSubExpr(expr.callee);
    const argsJs = expr.args.map((a) => this.emitExpr(a)).join(', ');
    const rawCall = `${calleeJs}(${argsJs})`;

    if (!this.inAsync) {
      return rawCall;
    }

    if (this.isWriteTool(calleeName)) {
      const stepId = this.stepId(expr.span.line, expr.span.col);
      return `await (async () => { const __a = [${argsJs}]; return ${this.rt()}.writeStep(${JSON.stringify(stepId)}, ${JSON.stringify(calleeName)}, async () => ${calleeJs}(...__a), { refs: { args: __a } }); })()`;
    }

    if (isSyncCallee(calleeName)) {
      return rawCall;
    }

    return `await ${rawCall}`;
  }

  /**
   * Emit an expression wrapped in parentheses if it produces a leading `await`
   * or binary op, so member/index/call chaining is always syntactically valid.
   */
  private emitSubExpr(expr: Expr): string {
    const js = this.emitExpr(expr);
    if (
      js.startsWith('await ') ||
      expr.kind === 'BinaryExpr' ||
      expr.kind === 'UnaryExpr' ||
      expr.kind === 'ArrowExpr' ||
      (expr.kind === 'LiteralExpr' && typeof expr.value === 'number')
    ) {
      return `(${js})`;
    }
    return js;
  }

  private emitExpr(expr: Expr): string {
    switch (expr.kind) {
      case 'AskExpr':
        return this.emitAsk(expr);

      case 'SessionExpr':
        return this.emitSession(expr);

      case 'IsSpecExpr': {
        const inner = this.emitExpr(expr.expr);
        const call = `${this.rt()}.isSpec(${inner}, ${this.specNameJs(expr.specName)}, { file: ${JSON.stringify(this.sourceName())}, line: ${expr.span.line} })`;
        return this.inAsync ? `await ${call}` : call;
      }

      case 'UnaryExpr':
        return `${expr.op}${this.emitSubExpr(expr.expr)}`;

      case 'BinaryExpr': {
        const left = this.emitSubExpr(expr.left);
        const right = this.emitSubExpr(expr.right);
        const isNullCmp =
          (expr.left.kind === 'LiteralExpr' && expr.left.value === null) ||
          (expr.right.kind === 'LiteralExpr' && expr.right.value === null);
        let op: string = expr.op;
        if (!isNullCmp) {
          if (op === '==') op = '===';
          else if (op === '!=') op = '!==';
        }
        return `(${left} ${op} ${right})`;
      }

      case 'CallExpr':
        return this.emitCall(expr);

      case 'MemberExpr':
        return `${this.emitSubExpr(expr.object)}.${expr.property}`;

      case 'IndexExpr':
        return `${this.emitSubExpr(expr.object)}[${this.emitExpr(expr.index)}]`;

      case 'TryUnwrapExpr': {
        const inner = this.emitExpr(expr.expr);
        return `((__v) => (__v != null && typeof __v === "object" && __v.ok === true && "value" in __v ? __v.value : __v))(${inner})`;
      }

      case 'ArrayExpr':
        return `[${expr.items.map((i) => this.emitExpr(i)).join(', ')}]`;

      case 'ObjectExpr': {
        const entries = expr.entries.map((e) => {
          const keyJs = isValidJsIdent(e.key) ? e.key : JSON.stringify(e.key);
          const valJs = this.emitExpr(e.value);
          return keyJs === valJs ? keyJs : `${keyJs}: ${valJs}`;
        });
        return `{ ${entries.join(', ')} }`;
      }

      case 'RangeExpr': {
        const start = this.emitExpr(expr.start);
        const end = this.emitExpr(expr.end);
        return `Array.from({ length: Math.max(0, (${end}) - (${start})) }, (_, __i) => (${start}) + __i)`;
      }

      case 'ArrowExpr':
        return this.emitArrow(expr);

      case 'ConditionalExpr':
        return `(${this.emitSubExpr(expr.cond)} ? ${this.emitExpr(expr.thenExpr)} : ${this.emitExpr(expr.elseExpr)})`;

      case 'NewExpr': {
        const callee = getCalleeName(expr.callee) ?? this.emitSubExpr(expr.callee);
        return `new ${callee}(${expr.args.map((a) => this.emitExpr(a)).join(', ')})`;
      }

      case 'AwaitExpr':
        return `await ${this.emitSubExpr(expr.expr)}`;

      case 'TemplateExpr':
        return this.emitTemplate(expr.parts);

      case 'IdentExpr':
        return expr.name;

      case 'LiteralExpr':
        return JSON.stringify(expr.value);
    }
  }

  private emitTemplate(parts: TemplatePart[]): string {
    const body = parts
      .map((p) => {
        if (p.kind === 'Text') return escapeTemplateText(p.value);
        const e = this.emitExpr(p.expr);
        return `\${((__v) => __v != null && typeof __v === 'object' ? (Array.isArray(__v) ? __v.map((__i) => __i != null && typeof __i === 'object' ? (__i.title ?? __i.summary ?? __i.action ?? __i.text ?? JSON.stringify(__i)) : String(__i ?? '')).join(', ') : (__v.title ?? __v.summary ?? __v.action ?? __v.text ?? JSON.stringify(__v))) : String(__v ?? ''))(${e})}`;
      })
      .join('');
    return `\`${body}\``;
  }

  private emitArrow(expr: ArrowExpr): string {
    const prevAsync = this.inAsync;
    const prevVoid = this.currentFnIsVoid;
    const indent = this.indent;
    const isAsync = this.arrowNeedsAsync(expr);
    this.inAsync = isAsync;
    this.currentFnIsVoid = false;

    let body: string;
    if (expr.body) {
      body = ['{', ...this.emitBlock(expr.body, indent + '  '), `${indent}}`].join('\n');
    } else {
      const js = this.emitExpr(expr.expr!);
      body = js.startsWith('{') ? `(${js})` : js;
    }

    this.inAsync = prevAsync;
    this.currentFnIsVoid = prevVoid;
    const params = expr.params.map((p) => p.name).join(', ');
    return `${isAsync ? 'async ' : ''}(${params}) => ${body}`;
  }
}

export function compile(program: Program, options?: CheckOptions): CompileResult {
  const diagnostics = check(program, options);
  const effects = analyzeEffects(program);
  const moduleBody = new Codegen(program, effects).generateModuleBody();

  const indentedBody = moduleBody
    .split('\n')
    .map((line) => (line.length > 0 ? `  ${line}` : ''))
    .join('\n');

  const code = [
    `// Compiled from ${program.file} by Rufus (.rf)`,
    'export function createModule(rt, env = {}) {',
    indentedBody,
    '}',
    '',
  ].join('\n');

  return { code, moduleBody, diagnostics };
}

/** Compile a `.rf` Program into a standalone ES module (see `build.ts`). */
export function compileEsm(program: Program, options: EsmCompileOptions): EsmCompileResult {
  const diagnostics = check(program, options);
  const effects = analyzeEffects(program);
  const body = new Codegen(program, effects, options, options).generateEsm();
  const code = [`${ESM_HEADER} ${options.moduleId} by Rufus (.rf)`, body, ''].join('\n');
  return { code, diagnostics };
}
