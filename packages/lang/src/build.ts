/**
 * Multi-file `.rf` -> ESM (`.mjs`) project builder.
 *
 * Output mirrors the source tree under `outDir`, so each emitted module can be
 * loaded with a plain `import()`. Compiled functions have ordinary signatures and
 * pick up the runtime from `setRuntime(rt, env)` / `runWithRuntime(rt, fn, env)`.
 * The default runtime import is this package's `runtime.ts`, which needs a Node
 * that strips types (22.18+) or a TypeScript loader such as `tsx`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { walkAst, type Diagnostic, type ImportDecl, type Program, type Span } from './ast';
import { check, isRfSpecifier, moduleInterface, type ModuleInterface } from './checker';
import { compileEsm, ESM_HEADER, type EsmCompileResult } from './codegen';
import { parse } from './parser';

export const DEFAULT_RUNTIME_IMPORT = new URL('./runtime.ts', import.meta.url).href;

export interface ProjectModule {
  /** Absolute path of the `.rf` source. */
  path: string;
  /** Path relative to the entry's directory; used in step ids and traces. */
  id: string;
  program: Program;
}

export interface ProjectCheckResult {
  /** The entry first, then imports in discovery order. */
  modules: ProjectModule[];
  diagnostics: Diagnostic[];
}

export interface BuiltFile {
  source: string;
  output: string;
}

export interface BuildProjectOptions {
  entry: string;
  outDir: string;
  /** Specifier the emitted modules import the runtime from. Absolute paths become file URLs. */
  runtimeImportPath?: string;
}

export interface BuildProjectResult {
  /** Emitted modules, entry first. Empty when any diagnostic is an error. */
  files: BuiltFile[];
  diagnostics: Diagnostic[];
}

/** Only relative and absolute paths can name a `.rf` module. */
function resolveRfImport(fromFile: string, source: string): string | undefined {
  if (source.startsWith('file:')) return fileURLToPath(source);
  if (!source.startsWith('.') && !path.isAbsolute(source)) return undefined;
  return path.resolve(path.dirname(fromFile), source);
}

function rfImports(program: Program): ImportDecl[] {
  return program.decls.filter(
    (d): d is ImportDecl => d.kind === 'ImportDecl' && isRfSpecifier(d.source),
  );
}

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function toPosix(file: string): string {
  return file.split(path.sep).join('/');
}

function fileError(code: string, message: string, span: Span, program?: Program): Diagnostic {
  return {
    code,
    severity: 'error',
    message,
    span,
    sourceLine: program?.source.split(/\r?\n/)[span.line - 1],
  };
}

function wholeFile(file: string): Span {
  return { file, line: 1, col: 1, endCol: 2 };
}

/** Interfaces of the `.rf` modules `program` imports, keyed by specifier. */
function interfacesFor(
  program: Program,
  file: string,
  load: (target: string) => Program | undefined,
): Map<string, ModuleInterface> {
  const interfaces = new Map<string, ModuleInterface>();
  for (const decl of rfImports(program)) {
    const target = resolveRfImport(file, decl.source);
    const imported = target ? load(target) : undefined;
    if (imported) interfaces.set(decl.source, moduleInterface(imported));
  }
  return interfaces;
}

/**
 * Compile one `.rf` source to a standalone ES module. Imported `.rf` files that
 * exist next to `filePath` are read so their exports can be checked.
 */
export function compileFileToEsm(
  source: string,
  filePath: string,
  runtimeImportPath: string = DEFAULT_RUNTIME_IMPORT,
): EsmCompileResult {
  const parsed = parse(source, filePath);
  const modules = interfacesFor(parsed.program, path.resolve(filePath), (target) =>
    isFile(target) ? parse(fs.readFileSync(target, 'utf8'), target).program : undefined,
  );
  const compiled = compileEsm(parsed.program, {
    runtimeImportPath,
    moduleId: path.basename(filePath),
    modules,
  });
  return { code: compiled.code, diagnostics: [...parsed.diagnostics, ...compiled.diagnostics] };
}

/** Discover every `.rf` file reachable from `entry`, then parse and check the whole graph. */
export function checkProject(entry: string): ProjectCheckResult {
  const entryPath = path.resolve(entry);
  const diagnostics: Diagnostic[] = [];
  const modules: ProjectModule[] = [];
  const programs = new Map<string, Program>();

  if (!isFile(entryPath)) {
    diagnostics.push(fileError('E009', `cannot find entry file '${entry}'`, wholeFile(entry)));
    return { modules, diagnostics };
  }

  const queue = [entryPath];
  const seen = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    const parsed = parse(fs.readFileSync(file, 'utf8'), file);
    diagnostics.push(...parsed.diagnostics);
    programs.set(file, parsed.program);
    modules.push({
      path: file,
      id: toPosix(path.relative(path.dirname(entryPath), file)),
      program: parsed.program,
    });

    for (const decl of rfImports(parsed.program)) {
      const target = resolveRfImport(file, decl.source);
      if (!target || !isFile(target)) {
        diagnostics.push(
          fileError(
            'E009',
            target
              ? `cannot find module '${decl.source}'`
              : `'.rf' imports must use a relative or absolute path, got '${decl.source}'`,
            decl.span,
            parsed.program,
          ),
        );
      } else if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }

  for (const mod of modules) {
    const interfaces = interfacesFor(mod.program, mod.path, (target) => programs.get(target));
    diagnostics.push(...check(mod.program, { modules: interfaces }));
  }

  return { modules, diagnostics };
}

/**
 * The runtime keys specs and structs by name. When two modules declare different
 * definitions under one name, later ones are registered as `Name@module.rf`.
 */
function assignRegistryNames(modules: ProjectModule[]): Map<ProjectModule, Map<string, string>> {
  const taken = new Map<string, Map<string, string>>();
  const result = new Map<ProjectModule, Map<string, string>>();

  for (const mod of modules) {
    const names = new Map<string, string>();
    result.set(mod, names);
    const userTypes = new Set<string>();
    for (const decl of mod.program.decls) {
      if (decl.kind === 'StructDecl' || decl.kind === 'SpecDecl') userTypes.add(decl.name);
      if (decl.kind === 'ImportDecl') {
        for (const spec of decl.named) userTypes.add(spec.local);
        if (decl.namespace) userTypes.add(decl.namespace);
      }
    }

    for (const decl of mod.program.decls) {
      if (decl.kind !== 'StructDecl' && decl.kind !== 'SpecDecl') continue;
      // A definition that depends on other names in its module is unique to that module.
      let isLocal = false;
      if (decl.kind === 'StructDecl') {
        const mentions = JSON.stringify(decl.fields, (key, v) => (key === 'span' ? undefined : v));
        isLocal = [...userTypes].some(
          (t) => mentions.includes(`"name":"${t}"`) || mentions.includes(`"name":"${t}.`),
        );
      } else {
        walkAst(decl.whereExpr, (node) => {
          if (node.kind === 'IdentExpr' && node.name !== 'self') isLocal = true;
        });
      }
      const shape =
        decl.kind === 'StructDecl' ? decl.fields : [decl.meaning, decl.whereExpr ?? null];
      const signature = JSON.stringify([decl.kind, shape, isLocal ? mod.id : ''], (key, v) =>
        key === 'span' ? undefined : v,
      );

      let variants = taken.get(decl.name);
      if (!variants) taken.set(decl.name, (variants = new Map()));
      let registered = variants.get(signature);
      if (registered === undefined) {
        registered = variants.size === 0 ? decl.name : `${decl.name}@${mod.id}`;
        variants.set(signature, registered);
      }
      names.set(decl.name, registered);
    }
  }

  return result;
}

function commonDir(files: string[]): string {
  let dir = path.dirname(files[0]);
  for (const file of files) {
    while (path.relative(dir, file).startsWith(`..${path.sep}`) && path.dirname(dir) !== dir) {
      dir = path.dirname(dir);
    }
  }
  return dir;
}

function relativeSpecifier(fromFile: string, toFile: string): string {
  const relative = toPosix(path.relative(path.dirname(fromFile), toFile))
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  return relative.startsWith('../') ? relative : `./${relative}`;
}

/**
 * Build `entry` and every `.rf` file it imports into `.mjs` modules under `outDir`.
 * Nothing is written if the graph has errors.
 */
export function buildProject(options: BuildProjectOptions): BuildProjectResult {
  const { modules, diagnostics } = checkProject(options.entry);
  const failed = () => diagnostics.some((d) => d.severity === 'error');
  if (failed()) return { files: [], diagnostics };

  const outDir = path.resolve(options.outDir);
  const root = commonDir(modules.map((m) => m.path));
  const outputs = new Map<string, string>();
  for (const mod of modules) {
    const relative = path.relative(root, mod.path).replace(/\.rf$/, '');
    outputs.set(mod.path, path.join(outDir, `${relative}.mjs`));
  }

  const runtime = options.runtimeImportPath ?? DEFAULT_RUNTIME_IMPORT;
  const runtimeImportPath = path.isAbsolute(runtime) ? pathToFileURL(runtime).href : runtime;
  const registryNames = assignRegistryNames(modules);
  const programs = new Map(modules.map((m) => [m.path, m.program]));
  const emitted: Array<BuiltFile & { code: string }> = [];

  for (const mod of modules) {
    const output = outputs.get(mod.path)!;
    if (isFile(output) && !fs.readFileSync(output, 'utf8').startsWith(ESM_HEADER)) {
      diagnostics.push(
        fileError(
          'E012',
          `refusing to overwrite '${output}', which was not generated by Rufus`,
          wholeFile(mod.path),
        ),
      );
      continue;
    }
    const compiled = compileEsm(mod.program, {
      runtimeImportPath,
      moduleId: mod.id,
      modules: interfacesFor(mod.program, mod.path, (target) => programs.get(target)),
      registryNames: registryNames.get(mod),
      rewriteSpecifier: (source) => {
        if (isRfSpecifier(source)) {
          return relativeSpecifier(output, outputs.get(resolveRfImport(mod.path, source)!)!);
        }
        // Relative JS imports must keep pointing at the file next to the source.
        return source.startsWith('./') || source.startsWith('../')
          ? relativeSpecifier(output, path.resolve(path.dirname(mod.path), source))
          : source;
      },
    });
    emitted.push({ source: mod.path, output, code: compiled.code });
  }

  if (failed()) return { files: [], diagnostics };

  for (const file of emitted) {
    fs.mkdirSync(path.dirname(file.output), { recursive: true });
    fs.writeFileSync(file.output, file.code, 'utf8');
  }
  return { files: emitted.map(({ source, output }) => ({ source, output })), diagnostics };
}
