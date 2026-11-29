/**
 * TypeScript/JavaScript Code Generator for the Rufus NL-native language (.rf).
 *
 * Compiles a `.rf` Program AST into:
 * - `moduleBody`: plain JS body executable via `new Function('rt', 'env', moduleBody)(rt, env)`
 * - `code`: standalone ESM module exporting `createModule(rt, env)`
 * - `diagnostics`: static checker diagnostics (`check(program)`)
 */

import type {
  AskExpr,
  CallExpr,
  Diagnostic,
  Expr,
  FnDecl,
  MatchArm,
  Program,
  SessionExpr,
  SpecDecl,
  Stmt,
  StructDecl,
  TypeRef,
} from './ast';
import { analyzeEffects, check, type EffectAnalysis } from './checker';

export interface CompileResult {
  code: string;
  moduleBody: string;
  diagnostics: Diagnostic[];
}

export const DEFAULT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'calendar.update',
  'telegram.send',
  'github.comment',
  'repo.apply',
  'gmail.archive',
]);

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

function formatTypeRef(t: TypeRef): string {
  const generic =
    t.generic && t.generic.length > 0
      ? `<${t.generic.map(formatTypeRef).join(', ')}>`
      : '';
  const opt = t.optional ? '?' : '';
  return `${t.name}${generic}${opt}`;
}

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

  private currentFn = '<top>';
  private currentFnIsVoid = true;
  private inAsync = true;
  private varTypes = new Map<string, string>();
  private tempCounter = 0;

  constructor(program: Program, effects: EffectAnalysis) {
    this.program = program;
    this.effects = effects;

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
          break;
      }
    }
  }

  private nextTemp(prefix: string): string {
    this.tempCounter += 1;
    return `__${prefix}_${this.tempCounter}`;
  }

  private isWriteTool(calleeName: string | null): boolean {
    if (!calleeName) return false;
    if (this.effects.writeTools.has(calleeName)) return true;
    if (this.effects.readTools.has(calleeName)) return false;
    return DEFAULT_WRITE_TOOLS.has(calleeName);
  }

  generateModuleBody(): string {
    const lines: string[] = [];

    lines.push('const __env = env ?? {};');
    lines.push('const { github, gmail, calendar, telegram, repo, ai } = __env;');
    lines.push('const Ok = __env.Ok ?? ((value) => ({ ok: true, value }));');
    lines.push('const Err = __env.Err ?? ((error, detail) => ({ ok: false, error, detail }));');
    lines.push('const Stale = __env.Stale ?? ((reason) => ({ ok: false, error: "Stale", reason }));');

    for (const root of this.extraEnvRoots) {
      lines.push(`const ${root} = __env[${JSON.stringify(root)}];`);
    }
    for (const tool of this.standaloneTools) {
      lines.push(
        `const ${tool} = __env[${JSON.stringify(tool)}] ?? ((...args) => rt.callTool(${JSON.stringify(tool)}, args));`,
      );
    }

    lines.push('');

    // Register structs
    lines.push('const __structs = {');
    for (const st of this.structs) {
      const fields = st.fields
        .map((f) => `{ name: ${JSON.stringify(f.name)}, type: ${JSON.stringify(formatTypeRef(f.type))} }`)
        .join(', ');
      lines.push(
        `  ${st.name}: { name: ${JSON.stringify(st.name)}, fields: [${fields}] },`,
      );
    }
    lines.push('};');
    lines.push('if (typeof rt?.registerStruct === "function") {');
    lines.push('  for (const __s of Object.values(__structs)) rt.registerStruct(__s);');
    lines.push('}');
    lines.push('');

    // Register specs (with $0 synchronous `where` predicate if present)
    lines.push('const __specs = {');
    for (const sp of this.specs) {
      const props: string[] = [
        `name: ${JSON.stringify(sp.name)}`,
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
    lines.push('if (typeof rt?.registerSpec === "function") {');
    lines.push('  for (const __sp of Object.values(__specs)) rt.registerSpec(__sp);');
    lines.push('}');
    lines.push('');

    // Emit functions
    for (const fn of this.fns) {
      lines.push(...this.emitFn(fn));
      lines.push('');
    }

    // Return exported module object
    const exported = ['__specs', '__structs', ...this.fns.map((f) => f.name)];
    lines.push(`return { ${exported.join(', ')} };`);

    return lines.join('\n');
  }

  private emitFn(fn: FnDecl): string[] {
    this.currentFn = fn.name;
    this.currentFnIsVoid =
      !fn.returnType ||
      fn.returnType.name === 'Void' ||
      fn.returnType.name === 'void';
    this.inAsync = true;

    const params = fn.params.map((p) => p.name).join(', ');
    const lines: string[] = [`async function ${fn.name}(${params}) {`];
    for (const stmt of fn.body) {
      lines.push(...this.emitStmt(stmt, '  '));
    }
    lines.push('}');
    return lines;
  }

  private emitStmt(stmt: Stmt, indent: string): string[] {
    switch (stmt.kind) {
      case 'LetStmt': {
        const keyword = stmt.mutable ? 'let' : 'const';
        const expectedType = stmt.type ? formatTypeRef(stmt.type) : undefined;
        if (expectedType) this.varTypes.set(stmt.name, expectedType);

        if (stmt.value.kind === 'TryUnwrapExpr') {
          const inner = stmt.value.expr;
          const tmp = this.nextTemp('unwrap');
          const rhs =
            inner.kind === 'AskExpr'
              ? this.emitAsk(inner, expectedType)
              : this.emitExpr(inner);
          const retVal = this.currentFnIsVoid ? '' : ' null';
          return [
            `${indent}const ${tmp} = ${rhs};`,
            `${indent}if (${tmp} == null) return${retVal};`,
            `${indent}if (typeof ${tmp} === "object" && ${tmp}.ok === false) return ${tmp};`,
            `${indent}${keyword} ${stmt.name} = (typeof ${tmp} === "object" && ${tmp}.ok === true && "value" in ${tmp}) ? ${tmp}.value : ${tmp};`,
          ];
        }

        const rhs =
          stmt.value.kind === 'AskExpr'
            ? this.emitAsk(stmt.value, expectedType)
            : this.emitExpr(stmt.value);
        return [`${indent}${keyword} ${stmt.name} = ${rhs};`];
      }

      case 'AssignStmt': {
        const expectedType = this.varTypes.get(stmt.name);
        if (stmt.value.kind === 'TryUnwrapExpr') {
          const inner = stmt.value.expr;
          const tmp = this.nextTemp('unwrap');
          const rhs = inner.kind === 'AskExpr' ? this.emitAsk(inner, expectedType) : this.emitExpr(inner);
          const retVal = this.currentFnIsVoid ? '' : ' null';
          return [
            `${indent}const ${tmp} = ${rhs};`,
            `${indent}if (${tmp} == null) return${retVal};`,
            `${indent}if (typeof ${tmp} === "object" && ${tmp}.ok === false) return ${tmp};`,
            `${indent}${stmt.name} = (typeof ${tmp} === "object" && ${tmp}.ok === true && "value" in ${tmp}) ? ${tmp}.value : ${tmp};`,
          ];
        }
        const rhs = stmt.value.kind === 'AskExpr' ? this.emitAsk(stmt.value, expectedType) : this.emitExpr(stmt.value);
        return [`${indent}${stmt.name} = ${rhs};`];
      }

      case 'ReturnStmt': {
        if (!stmt.value) return [`${indent}return;`];
        if (stmt.value.kind === 'TryUnwrapExpr') {
          const tmp = this.nextTemp('unwrap');
          const rhs = this.emitExpr(stmt.value.expr);
          const retVal = this.currentFnIsVoid ? '' : ' null';
          return [
            `${indent}const ${tmp} = ${rhs};`,
            `${indent}if (${tmp} == null) return${retVal};`,
            `${indent}if (typeof ${tmp} === "object" && ${tmp}.ok === false) return ${tmp};`,
            `${indent}return (typeof ${tmp} === "object" && ${tmp}.ok === true && "value" in ${tmp}) ? ${tmp}.value : ${tmp};`,
          ];
        }
        return [`${indent}return ${this.emitExpr(stmt.value)};`];
      }

      case 'IfStmt': {
        const lines: string[] = [`${indent}if (${this.emitExpr(stmt.cond)}) {`];
        for (const s of stmt.thenBody) {
          lines.push(...this.emitStmt(s, indent + '  '));
        }
        if (stmt.elseBody && stmt.elseBody.length > 0) {
          lines.push(`${indent}} else {`);
          for (const s of stmt.elseBody) {
            lines.push(...this.emitStmt(s, indent + '  '));
          }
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
          lines.push(`${indent}for await (const ${stmt.varName} of ${iterJs}) {`);
        }
        for (const s of stmt.body) {
          lines.push(...this.emitStmt(s, indent + '  '));
        }
        lines.push(`${indent}}`);
        return lines;
      }

      case 'MatchStmt': {
        return this.emitMatch(stmt.subject, stmt.arms, indent);
      }

      case 'GoStmt': {
        return [`${indent}rt.spawn(async () => ${this.emitExpr(stmt.expr)});`];
      }

      case 'TryCatchStmt': {
        const lines: string[] = [`${indent}try {`];
        for (const s of stmt.tryBody) {
          lines.push(...this.emitStmt(s, indent + '  '));
        }
        lines.push(`${indent}} catch (${stmt.catchVar}) {`);
        const catchAll =
          !stmt.catchType ||
          stmt.catchType === 'Error' ||
          stmt.catchType === 'Any' ||
          stmt.catchType === '*';
        if (catchAll) {
          for (const s of stmt.catchBody) {
            lines.push(...this.emitStmt(s, indent + '  '));
          }
        } else {
          const errName = stmt.catchType.endsWith('Error')
            ? stmt.catchType
            : `${stmt.catchType}Error`;
          lines.push(
            `${indent}  if (${stmt.catchVar}?.name === ${JSON.stringify(errName)} || ${stmt.catchVar}?.name === ${JSON.stringify(stmt.catchType)} || ${stmt.catchVar}?.code === ${JSON.stringify(stmt.catchType)}) {`,
          );
          for (const s of stmt.catchBody) {
            lines.push(...this.emitStmt(s, indent + '    '));
          }
          lines.push(`${indent}  } else {`);
          lines.push(`${indent}    throw ${stmt.catchVar};`);
          lines.push(`${indent}  }`);
        }
        lines.push(`${indent}}`);
        return lines;
      }

      case 'ExprStmt': {
        if (stmt.expr.kind === 'TryUnwrapExpr') {
          const tmp = this.nextTemp('unwrap');
          const rhs = this.emitExpr(stmt.expr.expr);
          const retVal = this.currentFnIsVoid ? '' : ' null';
          return [
            `${indent}const ${tmp} = ${rhs};`,
            `${indent}if (${tmp} == null) return${retVal};`,
            `${indent}if (typeof ${tmp} === "object" && ${tmp}.ok === false) return ${tmp};`,
          ];
        }
        return [`${indent}${this.emitExpr(stmt.expr)};`];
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
        if (this.specNames.has(pat.name)) {
          cond = `await rt.isSpec(${subjVar}, ${JSON.stringify(pat.name)}, { file: ${JSON.stringify(this.program.file)}, line: ${arm.span.line} })`;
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

  private emitAsk(expr: AskExpr, expectedType?: string): string {
    const stepId = `${this.currentFn}:${expr.span.line}:${expr.span.col}`;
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
      fields.push(`expectedType: ${JSON.stringify(expectedType)}`);
    }
    fields.push(`file: ${JSON.stringify(this.program.file)}`);
    fields.push(`line: ${expr.span.line}`);

    return `await rt.ask({ ${fields.join(', ')} })`;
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
    return `rt.session({ ${fields.join(', ')} })`;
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
      const stepId = `${this.currentFn}:${expr.span.line}:${expr.span.col}`;
      return `await rt.writeStep(${JSON.stringify(stepId)}, ${JSON.stringify(calleeName)}, async () => ${rawCall})`;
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
      expr.kind === 'UnaryExpr'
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
        const call = `rt.isSpec(${inner}, ${JSON.stringify(expr.specName)}, { file: ${JSON.stringify(this.program.file)}, line: ${expr.span.line} })`;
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

      case 'IdentExpr':
        return expr.name;

      case 'LiteralExpr':
        return JSON.stringify(expr.value);
    }
  }
}

export function compile(program: Program): CompileResult {
  const diagnostics = check(program);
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
