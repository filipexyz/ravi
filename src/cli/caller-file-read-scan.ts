/**
 * AST scanner behind the daemon-side file read ratchet (spec cli/context). It counts, per READ and not per
 * file, the filesystem reads of a path that can come from the caller and that are not covered by the caller's
 * file authority (`resolveCallerPath` / `assertCallerFileAccess`, caller-cwd.ts).
 *
 * It follows the VALUE, not the presence of a check (flow, inside one function):
 * - a path is *caller-derived* when it comes from a function parameter, or from a value built from one;
 * - a read is covered only when every caller-derived name in its path argument was checked BEFORE the read:
 *   it is the name `resolveCallerPath` returned (or a value derived only from checked names), or the very name
 *   passed to the check. Checking `p` and reading `q`, or checking in another function, does not cover;
 * - a literal or a module constant is not a caller path, so a read of it is not counted;
 * - a function that is only a local name `resolveCallerPath` is not the check: the name counts only when it is
 *   imported from `caller-cwd`.
 * Reads seen: `node:fs` / `fs/promises` (import, `require`, dynamic import, namespace, destructuring), `Bun.file`
 * (and `import { file } from "bun"`, `const B = Bun`), and the spawn of a reader command (`cat`, `cp`, `head`...).
 * It does NOT follow a value across functions or modules, a path rebuilt from strings, or a read through a
 * library that opens files for you: those need a reason in the baseline or a test of the command.
 */

import ts from "typescript";

export const CALLER_CHECK_NAMES = new Set(["resolveCallerPath", "assertCallerFileAccess"]);
/** The check that returns the path to read (the value is what must flow into the read). */
const RESOLVING_CHECK = "resolveCallerPath";

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const CHILD_MODULES = new Set(["child_process", "node:child_process"]);
const FS_READ_NAMES = new Set([
  "readFileSync",
  "readFile",
  "createReadStream",
  "existsSync",
  "statSync",
  "lstatSync",
  "stat",
  "lstat",
  "readdirSync",
  "readdir",
  "openSync",
  "open",
  "opendirSync",
  "opendir",
  "copyFileSync",
  "copyFile",
  "accessSync",
  "access",
  "realpathSync",
  "realpath",
  "readlinkSync",
  "readlink",
  "cpSync",
  "cp",
  "linkSync",
  "link",
  "symlinkSync",
  "symlink",
]);
/** Two-path operations: both arguments name a file. */
const TWO_PATH_NAMES = new Set([
  "copyFileSync",
  "copyFile",
  "cpSync",
  "cp",
  "linkSync",
  "link",
  "symlinkSync",
  "symlink",
]);
const SPAWN_NAMES = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);
/** Commands that read a file named in their arguments. */
const READER_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "cp",
  "less",
  "more",
  "sed",
  "awk",
  "xxd",
  "base64",
  "od",
  "strings",
  "tar",
  "zip",
  "unzip",
  "rsync",
  "scp",
  "curl",
  "wc",
  "grep",
  "file",
  "ln",
]);

export interface FileRead {
  /** `<file>::<enclosing function>`: the unit the baseline counts. */
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly call: string;
  readonly covered: boolean;
  /** The path of the read comes from a function parameter: the only reads the ratchet counts. */
  readonly callerDerived: boolean;
}

interface ImportInfo {
  /** local name -> imported name, for bindings from an fs module. */
  readonly fsNames: Map<string, string>;
  /** local names bound to the whole fs module (`import fs`, `import * as fs`, `require("fs")`, `promises`). */
  readonly fsNamespaces: Set<string>;
  /** local names that stand for the caller check, mapped to the check they are. */
  readonly checkNames: Map<string, string>;
  /** local names of a spawn function from child_process / Bun. */
  readonly spawnNames: Set<string>;
  /** local names that stand for `Bun.file`. */
  readonly bunFileNames: Set<string>;
  /** local names that stand for the `Bun` global. */
  readonly bunNames: Set<string>;
}

function isCallerCwdModule(spec: string): boolean {
  return /(^|\/)caller-cwd(\.js|\.ts)?$/.test(spec);
}

function requireModule(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "require") return undefined;
  const arg = node.arguments[0];
  return arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

function collectImports(sf: ts.SourceFile): ImportInfo {
  const fsNames = new Map<string, string>();
  const fsNamespaces = new Set<string>();
  const checkNames = new Map<string, string>();
  const spawnNames = new Set<string>();
  const bunFileNames = new Set<string>();
  const bunNames = new Set<string>(["Bun"]);
  const bindModule = (mod: string, bindings: ts.NamedImportBindings | undefined, def: ts.Identifier | undefined) => {
    if (FS_MODULES.has(mod)) {
      if (def) fsNamespaces.add(def.text);
      if (bindings && ts.isNamespaceImport(bindings)) fsNamespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "promises") fsNamespaces.add(el.name.text);
          else fsNames.set(el.name.text, imported);
        }
      }
    }
    if (CHILD_MODULES.has(mod) && bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (SPAWN_NAMES.has((el.propertyName ?? el.name).text)) spawnNames.add(el.name.text);
      }
    }
    if (mod === "bun" && bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "file") bunFileNames.add(el.name.text);
        if (imported === "spawn" || imported === "spawnSync") spawnNames.add(el.name.text);
      }
    }
    if (isCallerCwdModule(mod) && bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (CALLER_CHECK_NAMES.has(imported)) checkNames.set(el.name.text, imported);
      }
    }
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      bindModule(stmt.moduleSpecifier.text, stmt.importClause?.namedBindings, stmt.importClause?.name);
    }
  }
  // `const fs = require("node:fs")`, `const { readFileSync } = require("fs")`, `const B = Bun`,
  // `const check = resolveCallerPath` and `const { file } = Bun`: bound names of the same kinds.
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const init = ts.isAwaitExpression(n.initializer) ? n.initializer.expression : n.initializer;
      const mod = requireModule(init);
      if (mod && ts.isIdentifier(n.name)) {
        if (FS_MODULES.has(mod)) fsNamespaces.add(n.name.text);
      } else if (mod && ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (FS_MODULES.has(mod)) fsNames.set(el.name.text, imported);
          if (CHILD_MODULES.has(mod) && SPAWN_NAMES.has(imported)) spawnNames.add(el.name.text);
        }
      }
      if (ts.isIdentifier(n.name) && ts.isIdentifier(init)) {
        if (init.text === "Bun" || bunNames.has(init.text)) bunNames.add(n.name.text);
        if (checkNames.has(init.text)) checkNames.set(n.name.text, checkNames.get(init.text) as string);
      }
      if (ts.isObjectBindingPattern(n.name) && ts.isIdentifier(init) && bunNames.has(init.text)) {
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (imported === "file") bunFileNames.add(el.name.text);
          if (imported === "spawn" || imported === "spawnSync") spawnNames.add(el.name.text);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { fsNames, fsNamespaces, checkNames, spawnNames, bunFileNames, bunNames };
}

function receiverName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return receiverName(expr.expression);
  return undefined;
}

interface ReadInfo {
  readonly call: string;
  /** The expressions that name the path read. */
  readonly paths: readonly ts.Expression[];
}

function pathArgs(name: string, call: ts.CallExpression): ts.Expression[] {
  return call.arguments.slice(0, TWO_PATH_NAMES.has(name) ? 2 : 1);
}

function stringArg(expr: ts.Expression | undefined): string | undefined {
  return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined;
}

/** The read this call performs, or undefined. */
function readOf(call: ts.CallExpression, imports: ImportInfo): ReadInfo | undefined {
  const callee = call.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) {
    const arg = call.arguments[0];
    if (arg && ts.isStringLiteralLike(arg) && FS_MODULES.has(arg.text))
      return { call: `import("${arg.text}")`, paths: [] };
    return undefined;
  }
  const first = call.arguments[0];
  if (ts.isIdentifier(callee)) {
    const imported = imports.fsNames.get(callee.text);
    if (imported && FS_READ_NAMES.has(imported)) return { call: imported, paths: pathArgs(imported, call) };
    if (imports.bunFileNames.has(callee.text)) return { call: "Bun.file", paths: first ? [first] : [] };
    if (imports.spawnNames.has(callee.text)) return spawnRead(callee.text, call);
    return undefined;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text;
    const root = receiverName(callee.expression);
    if (root && imports.bunNames.has(root) && name === "file") return { call: "Bun.file", paths: first ? [first] : [] };
    if (root && imports.bunNames.has(root) && (name === "spawn" || name === "spawnSync"))
      return spawnRead(`Bun.${name}`, call);
    if (root && imports.fsNamespaces.has(root) && FS_READ_NAMES.has(name))
      return { call: name, paths: pathArgs(name, call) };
  }
  return undefined;
}

/** `spawn("cat", [p])`, `spawn(["cat", p])` (Bun), `exec("cat " + p)`: a reader command is a file read. */
function spawnRead(name: string, call: ts.CallExpression): ReadInfo | undefined {
  const [a, b] = call.arguments;
  if (!a) return undefined;
  if (ts.isArrayLiteralExpression(a)) {
    const cmd = stringArg(a.elements[0]);
    return cmd && READER_COMMANDS.has(cmd.split("/").pop() as string)
      ? { call: `${name}(${cmd})`, paths: a.elements.slice(1) }
      : undefined;
  }
  const cmd = stringArg(a);
  if (cmd) {
    const head = cmd.trim().split(/\s+/)[0] ?? "";
    if (!READER_COMMANDS.has(head.split("/").pop() as string)) return undefined;
    const rest = b && ts.isArrayLiteralExpression(b) ? b.elements : [];
    return { call: `${name}(${head})`, paths: rest.length > 0 ? rest : [a] };
  }
  // A command built from a value: a reader could be behind it; count it as a read of that value.
  return { call: `${name}(<dynamic>)`, paths: [a] };
}

function isCheckCall(node: ts.Node, imports: ImportInfo): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return imports.checkNames.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    return (
      CALLER_CHECK_NAMES.has(callee.name.text) &&
      receiverName(callee.expression) !== undefined &&
      imports.checkNames.size > 0
    );
  }
  return false;
}

function checkKind(node: ts.CallExpression, imports: ImportInfo): string {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return imports.checkNames.get(callee.text) ?? RESOLVING_CHECK;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return RESOLVING_CHECK;
}

function containsCheck(node: ts.Node, imports: ImportInfo): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (isCheckCall(n, imports)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** Identifier names read by an expression (skips property names and object keys). */
function identifiersOf(expr: ts.Node): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isKey =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isPropertySignature(p) && p.name === n);
      if (!isKey) out.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const el of name.elements) if (ts.isBindingElement(el)) out.push(...boundNames(el.name));
  return out;
}

function functionName(node: ts.Node): string | undefined {
  if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.getText();
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) return parent.name.getText();
  }
  return undefined;
}

type FunctionLike =
  | ts.MethodDeclaration
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isMethodDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

interface FlowState {
  /** Names that carry a caller-derived value at the read. */
  readonly tainted: Set<string>;
  /** Names that carry a checked value at the read. */
  readonly checked: Set<string>;
}

/**
 * The names tainted (derived from a parameter of an enclosing function) and checked (returned by the check, or the
 * argument of a check, or derived only from checked names) at `readPos`, following the declarations and the
 * assignments of the enclosing functions in source order.
 */
function flowAt(stack: readonly ts.Node[], readPos: number, imports: ImportInfo): FlowState {
  const tainted = new Set<string>();
  const checked = new Set<string>();
  for (const fn of stack) {
    if (!isFunctionLike(fn)) continue;
    for (const param of fn.parameters) for (const n of boundNames(param.name)) tainted.add(n);
  }
  const apply = (name: string, init: ts.Node) => {
    const ids = identifiersOf(init);
    const hasCheck = containsCheck(init, imports);
    const taintedIds = [...ids].filter((id) => tainted.has(id));
    if (taintedIds.length > 0 || hasCheck) tainted.add(name);
    if (hasCheck && taintedIds.every((id) => checked.has(id) || true)) {
      // the value that the resolving check returned is checked.
      let resolves = false;
      const visit = (n: ts.Node) => {
        if (isCheckCall(n, imports) && checkKind(n, imports) === RESOLVING_CHECK) resolves = true;
        ts.forEachChild(n, visit);
      };
      visit(init);
      if (resolves) checked.add(name);
    } else if (!hasCheck && taintedIds.length > 0 && taintedIds.every((id) => checked.has(id))) {
      checked.add(name);
    }
  };
  for (const fn of stack) {
    if (!isFunctionLike(fn) || !fn.body) continue;
    const visit = (n: ts.Node) => {
      if (n.getStart() >= readPos) return;
      if (isFunctionLike(n) && n !== fn) {
        // a nested function declares its own scope; its parameters are tainted only when the read is inside it.
        if (!stack.includes(n)) return;
      }
      if (ts.isVariableDeclaration(n) && n.initializer) {
        for (const name of boundNames(n.name)) apply(name, n.initializer);
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.getEnd() <= readPos
      ) {
        apply(n.left.text, n.right);
      }
      if (isCheckCall(n, imports) && n.getEnd() <= readPos) {
        // the very name passed to the check is the name that was checked (`assert(p); read(p)`).
        const arg = n.arguments[0];
        if (arg) for (const id of identifiersOf(arg)) if (tainted.has(id)) checked.add(id);
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
  }
  return { tainted, checked };
}

export function scanFileReads(file: string, source: string): FileRead[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = collectImports(sf);
  const reads: FileRead[] = [];
  const stack: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    const fn = isFunctionLike(n);
    if (fn) stack.push(n);
    if (ts.isCallExpression(n)) {
      const read = readOf(n, imports);
      if (read) {
        let name = "<module>";
        for (let i = stack.length - 1; i >= 0; i--) {
          const named = functionName(stack[i] as ts.Node);
          if (named) {
            name = named;
            break;
          }
        }
        if (name === "<module>" && stack.length > 0) name = "<anonymous>";
        const flow = flowAt(stack, n.getStart(), imports);
        const paths = read.paths.length > 0 ? read.paths : [n];
        // a path argument that holds the check call itself is covered inline.
        const pathIds = new Set<string>();
        let inlineCovered = read.paths.length > 0;
        for (const expr of paths) {
          for (const id of identifiersOf(expr)) pathIds.add(id);
          if (!containsCheck(expr, imports)) inlineCovered = false;
        }
        const taintedIds = [...pathIds].filter((id) => flow.tainted.has(id));
        const dynamicImport = read.paths.length === 0;
        const callerDerived = dynamicImport || taintedIds.length > 0;
        const covered =
          !dynamicImport &&
          (inlineCovered || (taintedIds.length > 0 && taintedIds.every((id) => flow.checked.has(id))));
        reads.push({
          key: `${file}::${name}`,
          file,
          line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
          call: read.call,
          covered,
          callerDerived,
        });
      }
    }
    ts.forEachChild(n, visit);
    if (fn) stack.pop();
  };
  visit(sf);
  return reads;
}

/** Uncovered reads of a caller-derived path, per `<file>::<function>`. */
export function countUncovered(reads: readonly FileRead[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const read of reads) {
    if (read.covered || !read.callerDerived) continue;
    counts[read.key] = (counts[read.key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}
