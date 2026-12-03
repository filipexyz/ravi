/**
 * AST scanner behind the daemon-side file read ratchet (spec cli/context). It counts, per READ and not per
 * file, the filesystem reads of a command file that are not covered by the caller's file authority
 * (`resolveCallerPath` / `assertCallerFileAccess`, caller-cwd.ts). A read is covered when a function that
 * encloses it (the handler or a helper it sits in) calls the check. Comments and strings never count as a
 * call, and an aliased import or `const check = resolveCallerPath` still does.
 */

import ts from "typescript";

export const CALLER_CHECK_NAMES = new Set(["resolveCallerPath", "assertCallerFileAccess"]);

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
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
]);

export interface FileRead {
  /** `<file>::<enclosing function>`: the unit the baseline counts. */
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly call: string;
  readonly covered: boolean;
}

interface ImportInfo {
  /** local name -> imported name, for bindings from an fs module. */
  readonly fsNames: Map<string, string>;
  /** local names bound to the whole fs module (`import fs`, `import * as fs`, `import { promises as fsp }`). */
  readonly fsNamespaces: Set<string>;
  /** local names that stand for the caller check. */
  readonly checkNames: Set<string>;
}

function collectImports(sf: ts.SourceFile): ImportInfo {
  const fsNames = new Map<string, string>();
  const fsNamespaces = new Set<string>();
  const checkNames = new Set<string>(CALLER_CHECK_NAMES);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      const bindings = stmt.importClause?.namedBindings;
      if (FS_MODULES.has(mod)) {
        if (stmt.importClause?.name) fsNamespaces.add(stmt.importClause.name.text);
        if (bindings && ts.isNamespaceImport(bindings)) fsNamespaces.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (imported === "promises") fsNamespaces.add(el.name.text);
            else fsNames.set(el.name.text, imported);
          }
        }
      }
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (CALLER_CHECK_NAMES.has((el.propertyName ?? el.name).text)) checkNames.add(el.name.text);
        }
      }
    }
  }
  // `const check = resolveCallerPath` / `const { resolveCallerPath: check } = ...` aliases.
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
      if (ts.isIdentifier(n.initializer) && checkNames.has(n.initializer.text)) checkNames.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { fsNames, fsNamespaces, checkNames };
}

function receiverName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return receiverName(expr.expression);
  return undefined;
}

/** The read this call performs, or undefined. */
function readOf(call: ts.CallExpression, imports: ImportInfo): string | undefined {
  const callee = call.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) {
    const arg = call.arguments[0];
    if (arg && ts.isStringLiteralLike(arg) && FS_MODULES.has(arg.text)) return `import("${arg.text}")`;
    return undefined;
  }
  if (ts.isIdentifier(callee)) {
    const imported = imports.fsNames.get(callee.text);
    return imported && FS_READ_NAMES.has(imported) ? imported : undefined;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text;
    const root = receiverName(callee.expression);
    if (root === "Bun" && name === "file") return "Bun.file";
    if (root && imports.fsNamespaces.has(root) && FS_READ_NAMES.has(name)) return name;
  }
  return undefined;
}

function isCheckCall(node: ts.Node, imports: ImportInfo): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return imports.checkNames.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) return CALLER_CHECK_NAMES.has(callee.name.text);
  return false;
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

function isFunctionLike(node: ts.Node): boolean {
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

export function scanFileReads(file: string, source: string): FileRead[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = collectImports(sf);
  const reads: FileRead[] = [];
  const stack: ts.Node[] = [];
  const checkCache = new Map<ts.Node, boolean>();
  const covers = (fn: ts.Node) => {
    let value = checkCache.get(fn);
    if (value === undefined) {
      value = containsCheck(fn, imports);
      checkCache.set(fn, value);
    }
    return value;
  };
  const visit = (n: ts.Node) => {
    const fn = isFunctionLike(n);
    if (fn) stack.push(n);
    if (ts.isCallExpression(n)) {
      const call = readOf(n, imports);
      if (call) {
        let name = "<module>";
        for (let i = stack.length - 1; i >= 0; i--) {
          const named = functionName(stack[i] as ts.Node);
          if (named) {
            name = named;
            break;
          }
        }
        if (name === "<module>" && stack.length > 0) name = "<anonymous>";
        reads.push({
          key: `${file}::${name}`,
          file,
          line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
          call,
          covered: stack.some(covers),
        });
      }
    }
    ts.forEachChild(n, visit);
    if (fn) stack.pop();
  };
  visit(sf);
  return reads;
}

/** Uncovered reads per `<file>::<function>`. */
export function countUncovered(reads: readonly FileRead[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const read of reads) if (!read.covered) counts[read.key] = (counts[read.key] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}
