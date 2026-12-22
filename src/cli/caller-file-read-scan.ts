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
  "openAsBlob",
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
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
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
      // `const r = fs.readFileSync` and `const file = Bun.file`: a member alias is the same read under another name.
      if (ts.isIdentifier(n.name) && ts.isPropertyAccessExpression(init)) {
        const root = receiverName(init.expression);
        if (root && fsNamespaces.has(root) && FS_READ_NAMES.has(init.name.text))
          fsNames.set(n.name.text, init.name.text);
        if (root && bunNames.has(root) && init.name.text === "file") bunFileNames.add(n.name.text);
      }
      // `const { readFileSync: r } = fs`: namespace destructuring.
      if (ts.isObjectBindingPattern(n.name) && ts.isIdentifier(init) && fsNamespaces.has(init.text)) {
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (FS_READ_NAMES.has(imported)) fsNames.set(el.name.text, imported);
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
    if (arg && !ts.isStringLiteralLike(arg)) return { call: "import(<dynamic>)", paths: [arg] };
    return undefined;
  }
  const first = call.arguments[0];
  // `require(name)` / `import(name)` of a module named by a value: the module may be fs.
  if (ts.isIdentifier(callee) && callee.text === "require" && first && !ts.isStringLiteralLike(first)) {
    return { call: "require(<dynamic>)", paths: [first] };
  }
  // `readFileSync.call(this, p)` and `.apply(this, [p])` are the same read.
  if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "call" || callee.name.text === "apply")) {
    const target = callee.expression;
    const name = ts.isIdentifier(target)
      ? imports.fsNames.get(target.text)
      : ts.isPropertyAccessExpression(target) && imports.fsNamespaces.has(receiverName(target.expression) ?? "")
        ? target.name.text
        : undefined;
    if (name && FS_READ_NAMES.has(name)) {
      const arg = call.arguments[1];
      const paths =
        callee.name.text === "apply" && arg && ts.isArrayLiteralExpression(arg)
          ? arg.elements.slice(0, TWO_PATH_NAMES.has(name) ? 2 : 1)
          : call.arguments.slice(1, TWO_PATH_NAMES.has(name) ? 3 : 2);
      return { call: `${name}.${callee.name.text}`, paths };
    }
  }
  // `fs["readFile" + "Sync"](p)`: a computed member of the fs namespace is a read whatever its name.
  if (ts.isElementAccessExpression(callee)) {
    const root = receiverName(callee.expression);
    if (root && imports.fsNamespaces.has(root)) return { call: "fs[<computed>]", paths: call.arguments.slice(0, 2) };
  }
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
    const shell = stringArg(a.elements[0]);
    if (shell && SHELLS.has(shell.split("/").pop() as string)) {
      const dash = a.elements.findIndex((el) => stringArg(el) === "-c" || stringArg(el) === "-lc");
      const script = dash >= 0 ? a.elements[dash + 1] : undefined;
      if (script) return { call: `${name}(${shell} -c)`, paths: [script] };
    }
    const cmd = stringArg(a.elements[0]);
    return cmd && READER_COMMANDS.has(cmd.split("/").pop() as string)
      ? { call: `${name}(${cmd})`, paths: a.elements.slice(1) }
      : undefined;
  }
  const cmd = stringArg(a);
  // `sh -c "cat " + p`: a shell runs a string that may hold a reader; count the string as the read.
  if (cmd && SHELLS.has(cmd.split("/").pop() as string) && b && ts.isArrayLiteralExpression(b)) {
    const dash = b.elements.findIndex((el) => stringArg(el) === "-c" || stringArg(el) === "-lc");
    const script = dash >= 0 ? b.elements[dash + 1] : undefined;
    if (script) return { call: `${name}(${cmd} -c)`, paths: [script] };
  }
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

/** `opts.a`, `opts["a"]`, `p`: the access path a value is known by (a property is a different value from its parent). */
function keyOf(expr: ts.Node): string | undefined {
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr)) {
    return keyOf(expr.expression);
  }
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const base = keyOf(expr.expression);
    return base ? `${base}.${expr.name.text}` : undefined;
  }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    const base = keyOf(expr.expression);
    return base ? `${base}.${expr.argumentExpression.text}` : undefined;
  }
  return undefined;
}

function rootOf(key: string): string {
  const dot = key.indexOf(".");
  return dot === -1 ? key : key.slice(0, dot);
}

function unwrap(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAwaitExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isTypeAssertionExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

/** Is a name or one of its parents in the set (`opts.a` is covered by a check of `opts.a`, not by one of `opts.b`). */
function inSet(key: string, set: ReadonlySet<string>): boolean {
  for (let k: string | undefined = key; k; k = k.includes(".") ? k.slice(0, k.lastIndexOf(".")) : undefined) {
    if (set.has(k)) return true;
  }
  return false;
}

interface FlowState {
  /** Roots that carry a caller-derived value at the read. */
  readonly tainted: Set<string>;
  /** Access paths that carry a checked value at the read (set only by statements that dominate the read). */
  readonly checked: Set<string>;
}

/**
 * The value of an expression is CHECKED when it is what the resolving check returned, an alias of a checked value, or
 * a conditional/`||`/`??` whose every branch is checked; a comma expression is its last operand. Anything built from
 * a checked value (`join(checked, rel)`, a template) is not: the result is a new value.
 */
function isCheckedValue(
  expr: ts.Expression,
  checked: ReadonlySet<string>,
  tainted: ReadonlySet<string>,
  imports: ImportInfo,
): boolean {
  const e = unwrap(expr);
  if (isCheckCall(e, imports)) return checkKind(e, imports) === RESOLVING_CHECK;
  // a value with no caller-derived name in it (a literal, `null`, a constant) carries nothing of the caller.
  if (![...identifiersOf(e)].some((id) => tainted.has(id))) return true;
  const key = keyOf(e);
  if (key) return inSet(key, checked);
  if (ts.isConditionalExpression(e)) {
    return (
      isCheckedValue(e.whenTrue, checked, tainted, imports) && isCheckedValue(e.whenFalse, checked, tainted, imports)
    );
  }
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind;
    if (op === ts.SyntaxKind.CommaToken) return isCheckedValue(e.right, checked, tainted, imports);
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return isCheckedValue(e.left, checked, tainted, imports) && isCheckedValue(e.right, checked, tainted, imports);
    }
  }
  // `resolve(checked)`, `join(checked, "file.md")`: a pure path function of a checked value and parts that carry
  // nothing of the caller is still the checked path (a caller-derived part, `join(checked, rel)`, is not).
  if (ts.isCallExpression(e) && isPurePathCall(e)) {
    const [first, ...rest] = e.arguments;
    if (!first || !isCheckedValue(first, checked, tainted, imports)) return false;
    return rest.every((arg) => ![...identifiersOf(arg)].some((id) => tainted.has(id)));
  }
  return false;
}

const PURE_PATH_FUNCTIONS = new Set(["resolve", "join", "normalize"]);

function isPurePathCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return PURE_PATH_FUNCTIONS.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    const root = receiverName(callee.expression);
    return PURE_PATH_FUNCTIONS.has(callee.name.text) && (root === "path" || root === "posix" || root === "nodePath");
  }
  return false;
}

/** The names a binding pattern declares, each paired with the element of an array-literal initializer it receives. */
function bindTargets(name: ts.BindingName, init: ts.Expression): Array<{ name: string; value: ts.Expression }> {
  if (ts.isIdentifier(name)) return [{ name: name.text, value: init }];
  const e = unwrap(init);
  const out: Array<{ name: string; value: ts.Expression }> = [];
  if (ts.isArrayBindingPattern(name) && ts.isArrayLiteralExpression(e)) {
    name.elements.forEach((el, i) => {
      const value = e.elements[i];
      if (ts.isBindingElement(el) && value) out.push(...bindTargets(el.name, value));
    });
    return out;
  }
  // an object or an unmatched array pattern: every name takes the whole initializer (conservative for "checked").
  for (const n of boundNames(name)) out.push({ name: n, value: init });
  return out;
}

/**
 * The names tainted (derived from a parameter of an enclosing function) and the access paths checked at `readPos`.
 * Taint over-approximates: every earlier declaration or assignment counts. Checked is exact: only a statement that
 * DOMINATES the read counts (a statement of a block that encloses the read, before the statement that holds it, not
 * a conditional one), the returned value of the check is the checked value, and a reassignment recomputes it.
 */
function flowAt(stack: readonly ts.Node[], read: ts.Node, imports: ImportInfo): FlowState {
  const readPos = read.getStart();
  const tainted = new Set<string>();
  const checked = new Set<string>();
  for (const fn of stack) {
    if (!isFunctionLike(fn)) continue;
    for (const param of fn.parameters) for (const n of boundNames(param.name)) tainted.add(n);
  }
  const taintOf = (init: ts.Node): boolean => [...identifiersOf(init)].some((id) => tainted.has(id));
  // taint: any earlier declaration or assignment inside the enclosing functions.
  for (const fn of stack) {
    if (!isFunctionLike(fn) || !fn.body) continue;
    const visit = (n: ts.Node) => {
      if (n.getStart() >= readPos) return;
      if (isFunctionLike(n) && n !== fn && !stack.includes(n)) return;
      if (ts.isVariableDeclaration(n) && n.initializer && taintOf(n.initializer)) {
        for (const name of boundNames(n.name)) tainted.add(name);
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && taintOf(n.right)) {
        const key = keyOf(n.left);
        if (key) tainted.add(rootOf(key));
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
  }
  const assign = (key: string, value: ts.Expression) => {
    const covered = isCheckedValue(value, checked, tainted, imports);
    // a reassignment forgets every checked path under the name first.
    for (const k of [...checked]) if (k === key || k.startsWith(`${key}.`)) checked.delete(k);
    if (covered) checked.add(key);
  };
  const applyStatement = (st: ts.Statement) => {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!d.initializer) continue;
        for (const t of bindTargets(d.name, d.initializer)) assign(t.name, t.value);
      }
      return;
    }
    if (!ts.isExpressionStatement(st)) return;
    const e = unwrap(st.expression);
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const key = keyOf(e.left);
      if (key) assign(key, e.right);
      return;
    }
    // `assertCallerFileAccess(p, mode)` authorizes the exact value it was given; a bare `resolveCallerPath(p)` does not
    // make `p` safe to read (it returns the path to read, resolved against the caller's cwd).
    if (isCheckCall(e, imports) && checkKind(e, imports) !== RESOLVING_CHECK) {
      const arg = e.arguments[0];
      const key = arg ? keyOf(arg) : undefined;
      if (key) checked.add(key);
    }
  };
  // the statements that dominate the read, from the outermost enclosing block inward.
  const chain: ts.Node[] = [];
  for (let n: ts.Node | undefined = read; n; n = n.parent) chain.unshift(n);
  for (let i = 0; i < chain.length - 1; i++) {
    const node = chain[i] as ts.Node;
    const child = chain[i + 1] as ts.Node;
    let statements: readonly ts.Statement[] | undefined;
    if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) statements = node.statements;
    else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) statements = node.statements;
    if (!statements) continue;
    // a function boundary below the stack's innermost function is not entered; statements of outer functions are
    // not dominating statements of an inner function's read either, but names they checked stay checked.
    for (const st of statements) {
      if (st === child || st.getStart() >= child.getStart()) break;
      applyStatement(st);
    }
  }
  return { tainted, checked };
}

/**
 * The caller-derived access paths of a path expression that were NOT checked. A check call inside the expression is a
 * checked value (its arguments are not read as paths); any other call is read through its arguments.
 */
function uncheckedTainted(expr: ts.Node, flow: FlowState, imports: ImportInfo): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (isCheckCall(n, imports) && checkKind(n, imports) === RESOLVING_CHECK) return;
    const key =
      ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? keyOf(n) : undefined;
    if (key) {
      const isKeyName =
        ts.isIdentifier(n) && n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
      if (!isKeyName && flow.tainted.has(rootOf(key)) && !inSet(key, flow.checked)) out.push(key);
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) return;
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

/** Every caller-derived access path in a path expression, a check call included as a checked value (not a path). */
function taintedKeys(expr: ts.Node, flow: FlowState, imports: ImportInfo): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (isCheckCall(n, imports) && checkKind(n, imports) === RESOLVING_CHECK) {
      // the check's argument is the caller's value: the read is caller-derived (and covered by the check).
      for (const arg of n.arguments.slice(0, 1)) {
        const k = keyOf(arg);
        if (k && flow.tainted.has(rootOf(k))) out.push(k);
      }
      return;
    }
    const key =
      ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? keyOf(n) : undefined;
    if (key) {
      const isKeyName =
        ts.isIdentifier(n) && n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
      if (!isKeyName && flow.tainted.has(rootOf(key))) out.push(key);
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) return;
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

export function scanFileReads(file: string, source: string): FileRead[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = collectImports(sf);
  const reads: FileRead[] = [];
  const stack: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    const fn = isFunctionLike(n);
    if (fn) stack.push(n);
    // Bun.$`cat ${p}`: a shell template; the interpolated values are what the shell reads.
    const taggedRead =
      ts.isTaggedTemplateExpression(n) &&
      ts.isPropertyAccessExpression(n.tag) &&
      n.tag.name.text === "$" &&
      imports.bunNames.has(receiverName(n.tag.expression) ?? "")
        ? ({
            call: "Bun.$",
            paths: ts.isTemplateExpression(n.template) ? n.template.templateSpans.map((span) => span.expression) : [],
          } satisfies ReadInfo)
        : undefined;
    if (ts.isCallExpression(n) || taggedRead) {
      const read = taggedRead ?? readOf(n as ts.CallExpression, imports);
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
        const flow = flowAt(stack, n, imports);
        const dynamicImport = read.paths.length === 0;
        const exprs = read.paths.length > 0 ? read.paths : [];
        const unchecked = exprs.flatMap((expr) => uncheckedTainted(expr, flow, imports));
        // caller-derived: some path argument names a value that comes from a parameter (checked or not).
        const derivedKeys = exprs.flatMap((expr) => taintedKeys(expr, flow, imports));
        const callerDerived = dynamicImport || derivedKeys.length > 0;
        const covered = !dynamicImport && unchecked.length === 0 && derivedKeys.length > 0;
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
