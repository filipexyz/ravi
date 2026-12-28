// Source readers of the module contract (see `.ravi/specs/console/modules/SPEC.md`).
//
// The contract reads facts out of the code: the tables the Drizzle schema declares, the files a
// file imports, the tables a file names. These readers parse with the TypeScript compiler
// (`ts.createSourceFile`: the grammar only, no program and no type information), so comments,
// strings, regex literals, template literals and JSX attribute strings are what the language says
// they are. A reader that scans text has to guess where each of those starts and ends, and every
// wrong guess hides code from the contract; the contract is what keeps cloud code out of the open
// distribution, so a hidden line is a hole in the cut.
//
// What a reader cannot follow, it reports instead of skipping: a `pgTable` it cannot read, a
// computed key on the schema object, the schema object handed on whole (`export * from` it, or
// `export { schema } from` the database module), a file that does not parse.

import { dirname, join, normalize } from "node:path";

import ts from "typescript";

export const SCHEMA_FILE = "src/server/db/schema.ts";

// ---------------------------------------------------------------- parsing

/** `.tsx` parses as TSX (JSX attributes and text are tokens there); `.ts` and `.mts` as plain TypeScript. */
export function scriptKindOf(file: string): ts.ScriptKind {
  return file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** The file as the parser sees it, with parent links: a reader walks up from a reference to the call that holds it. */
export function parseSource(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Lines where the parser had to recover from a syntax error. What follows such a line may not be
 * what the author wrote, so the contract fails on it rather than trusting the rest of the file.
 */
export function syntaxErrorLines(sf: ts.SourceFile): number[] {
  const lines = new Set<number>();
  const visit = (node: ts.Node) => {
    if (node.flags & ts.NodeFlags.ThisNodeHasError) lines.add(lineOf(sf, node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b);
}

// ---------------------------------------------------------------- imports

/**
 * The module specifiers a file names: static imports, re-exports (`export ... from`),
 * `import x = require("...")`, dynamic `import("...")`, `require("...")`, and the `import("...")`
 * of a type. A specifier that is not a string literal (`import(url)`) names no file and is not read.
 */
export function moduleSpecifiers(sf: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node)) {
      const argument = node.arguments[0];
      const loads = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
      if (loads && argument && ts.isStringLiteralLike(argument)) specifiers.push(argument.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      specifiers.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

/**
 * The module specifiers a file loads when its module is evaluated, which is what makes a cycle of imports a load-order
 * hazard: the static imports and re-exports that bring a value, `import x = require("...")`, `require("...")`, and the
 * `import("...")` calls a top-level `await` or `for await` waits for (`await import("a")`, `await Promise.all([import("a")])`,
 * `await import("a").then(...)`, `for await (const m of [import("a")])`: every one inside the awaited expression, since the
 * module is not evaluated until they have loaded). Not counted: `import type`, an import or re-export whose specifiers are all `type`, the `import("...")` of
 * a type, an `import("...")` that is not awaited at the top level, and `import("...")` inside a function, which runs when
 * the function is called (the way a contribution loads the cloud code it needs): a function the awaited expression
 * defines is not followed either. `export * from` and a side-effect `import "x"` bring a value. A specifier that is not a
 * string literal names no file and is not read.
 */
export function valueModuleSpecifiers(sf: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  // An import() call can sit inside more than one await (`await (await import("a")).load(import("b"))`): counted once.
  const counted = new Set<ts.Node>();
  const visit = (node: ts.Node, inFunction: boolean) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause;
      const brings =
        !clause ||
        (!clause.isTypeOnly &&
          (clause.name !== undefined ||
            (clause.namedBindings !== undefined &&
              (ts.isNamespaceImport(clause.namedBindings) || clause.namedBindings.elements.length === 0 || clause.namedBindings.elements.some((element) => !element.isTypeOnly)))));
      if (brings) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const brings = !node.isTypeOnly && (!node.exportClause || ts.isNamespaceExport(node.exportClause) || node.exportClause.elements.some((element) => !element.isTypeOnly));
      if (brings) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      specifiers.push(node.arguments[0].text);
    } else if ((ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) && !inFunction) {
      // `await x` and `for await (const m of x)` both hold the evaluation of the module until `x` has loaded what it names.
      for (const call of awaitedDynamicImports(ts.isAwaitExpression(node) ? node.expression : (node as ts.ForOfStatement).expression)) {
        if (counted.has(call)) continue;
        counted.add(call);
        specifiers.push((call.arguments[0] as ts.StringLiteralLike).text);
      }
    }
    const entersFunction = inFunction || ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => visit(child, entersFunction));
  };
  visit(sf, false);
  return specifiers;
}

/**
 * The `import("...")` calls, with a string literal specifier, that a top-level `await` (or `for await`) waits for: any of them
 * inside the awaited expression, in a call argument, an array, a `.then` chain or a nested `await`. The body of a function the
 * expression defines is not followed, since it runs when the function is called: that includes the executor of
 * `new Promise((resolve) => resolve(import("a")))` and the callback of `.then(() => import("b"))`, which this reader does not see.
 */
function awaitedDynamicImports(operand: ts.Expression): Array<ts.CallExpression> {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(operand);
  return calls;
}

/** Resolves an `@/` or relative specifier, as written in `file`, to a repo file in `known`; packages resolve to null. */
export function resolveSpecifier(file: string, specifier: string, known: ReadonlySet<string>): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = join("src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = normalize(join(dirname(file), specifier));
  else return null;
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find((candidate) => known.has(candidate)) ?? null;
}

const SCHEMA_ONLY: ReadonlySet<string> = new Set([SCHEMA_FILE]);

function isSchemaModule(file: string, specifier: string): boolean {
  return resolveSpecifier(file, specifier, SCHEMA_ONLY) === SCHEMA_FILE;
}

// ---------------------------------------------------------------- the schema

export type SchemaFacts = {
  tables: string[];
  /** table -> tables it references through a foreign key */
  foreignKeys: Map<string, Set<string>>;
  /** exported constant (and each alias of it) -> SQL table name */
  tableByConst: Map<string, string>;
  /** Lines of a `pgTable`, `pgSchema` or `pgTableCreator` the reader could not follow. */
  unparsed: number[];
};

/** The Drizzle builders whose use other than `export const <name> = pgTable("<sql name>", ...)` hides a table from the reader. */
const TABLE_BUILDERS: readonly string[] = ["pgTable", "pgSchema", "pgTableCreator"];

const SQL_NAME = /^[A-Za-z0-9_]+$/;

/** The expression with parentheses, `as`, `satisfies`, `!` and type assertions peeled off. */
function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)) {
      current = current.expression;
    } else return current;
  }
}

/**
 * Reads table names and foreign keys out of the Drizzle schema. A table is a top-level
 * `export const <name> = pgTable("<sql name>", ...)`; a foreign key is a column's
 * `.references(() => <const>.<column>)` or a table-level `foreignKey({ foreignColumns: [<const>.<column>] })`
 * inside that table's declaration. `export { <const> as <alias> }` and `export const <alias> = <const>;`
 * make `schema.<alias>` name the same table. Any other use of `pgTable`, `pgSchema` or
 * `pgTableCreator` (a computed or concatenated name, `pgTable.withRLS(...)`, `pgSchema(...).table(...)`,
 * a table that is not exported, the builder passed around as a value) is returned in `unparsed` with its
 * line, so the check fails instead of missing a table. Comments and strings declare nothing.
 */
export function readSchema(schemaSource: string, file: string = SCHEMA_FILE): SchemaFacts {
  const sf = parseSource(file, schemaSource);

  // The local names of the builders: the plain names (a source with no imports reads the same) and any alias or namespace import.
  const builders = new Map<string, string>(TABLE_BUILDERS.map((name) => [name, name]));
  const namespaces = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith("drizzle-orm")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (TABLE_BUILDERS.includes(imported)) builders.set(element.name.text, imported);
      }
    }
  }
  const builderOf = (expression: ts.Expression): { name: string; node: ts.Identifier } | null => {
    if (ts.isIdentifier(expression)) {
      const name = builders.get(expression.text);
      return name ? { name, node: expression } : null;
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text) && TABLE_BUILDERS.includes(expression.name.text)) {
      return { name: expression.name.text, node: expression.name as ts.Identifier };
    }
    return null;
  };

  const declared: Array<{ constName: string; table: string; call: ts.CallExpression }> = [];
  const recognized = new Set<ts.Node>();
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const call = declaration.initializer;
      if (!ts.isIdentifier(declaration.name) || !call || !ts.isCallExpression(call)) continue;
      const builder = builderOf(call.expression);
      const name = call.arguments[0];
      if (builder?.name !== "pgTable" || !name || !ts.isStringLiteralLike(name) || !SQL_NAME.test(name.text)) continue;
      declared.push({ constName: declaration.name.text, table: name.text, call });
      recognized.add(builder.node);
    }
  }

  // Any other mention of a builder is a table (or a table factory) this reader cannot see.
  const isBuilderReference = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    // `x.pgTable` is a property of something else, unless x is a drizzle namespace import; `{ pgTable: 1 }` is a key.
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return ts.isIdentifier(parent.expression) && namespaces.has(parent.expression.text) && TABLE_BUILDERS.includes(node.text);
    if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
    return builders.has(node.text);
  };
  const unparsed = new Set<number>();
  const visitBuilders = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && !recognized.has(node) && isBuilderReference(node)) unparsed.add(lineOf(sf, node));
    ts.forEachChild(node, visitBuilders);
  };
  visitBuilders(sf);

  const tableByConst = new Map(declared.map((entry) => [entry.constName, entry.table]));
  const aliasOf = (source: string, alias: string): boolean => {
    const table = tableByConst.get(source);
    if (!table || tableByConst.has(alias)) return false;
    tableByConst.set(alias, table);
    return true;
  };
  // Aliases can chain (`export const b = a;` after `export { a as c }`): repeat until nothing new resolves.
  for (let changed = true; changed; ) {
    changed = false;
    for (const statement of sf.statements) {
      if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.propertyName && aliasOf(element.propertyName.text, element.name.text)) changed = true;
        }
      } else if (ts.isVariableStatement(statement) && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const declaration of statement.declarationList.declarations) {
          const initializer = declaration.initializer && unwrap(declaration.initializer);
          if (ts.isIdentifier(declaration.name) && initializer && ts.isIdentifier(initializer) && aliasOf(initializer.text, declaration.name.text)) changed = true;
        }
      }
    }
  }

  const foreignKeys = new Map<string, Set<string>>();
  for (const { table, call } of declared) {
    const targets = new Set<string>();
    const target = (expression: ts.Expression | undefined) => {
      const peeled = expression && unwrap(expression);
      const root = peeled && ts.isPropertyAccessExpression(peeled) ? unwrap(peeled.expression) : undefined;
      const found = root && ts.isIdentifier(root) ? tableByConst.get(root.text) : undefined;
      if (found && found !== table) targets.add(found);
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        // .references(() => users.id) and .references((): AnyPgColumn => users.id)
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "references") {
          const thunk = node.arguments[0];
          if (thunk && (ts.isArrowFunction(thunk) || ts.isFunctionExpression(thunk))) {
            const body = thunk.body;
            const returned = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body;
            target(returned);
          }
        }
      }
      // foreignKey({ columns: [...], foreignColumns: [users.id] }), under whatever name `foreignKey` was imported as.
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "foreignColumns" && ts.isArrayLiteralExpression(node.initializer)) {
        for (const element of node.initializer.elements) target(element);
      }
      ts.forEachChild(node, visit);
    };
    visit(call);
    foreignKeys.set(table, targets);
  }

  return { tables: declared.map((entry) => entry.table).sort(), foreignKeys, tableByConst, unparsed: [...unparsed].sort((a, b) => a - b) };
}

// ---------------------------------------------------------------- table references

export type TableReferences = {
  /** SQL names of the tables the file names, sorted. */
  tables: string[];
  /** SQL names of the tables the file inserts into (`<db>.insert(<table>)`, or `insert into <table>` in SQL text), sorted. */
  inserts: string[];
  /**
   * Lines where the file reaches the schema through a key the reader cannot resolve (`schema[name]`, a rest element) or
   * hands the schema object on whole (`export * from` or `export * as ns from` the schema file or the database module,
   * `export { schema } from` the database module).
   */
  dynamic: number[];
};

function stringLikeText(node: ts.Node): string | undefined {
  return ts.isStringLiteralLike(node) ? node.text : undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DB_INDEX: ReadonlySet<string> = new Set(["src/server/db/index.ts"]);

/** Whether `specifier`, written in `file`, is the database module (`@/server/db`), the one that exports `schema`. */
function isDbModule(file: string, specifier: string): boolean {
  return resolveSpecifier(file, specifier, DB_INDEX) !== null;
}

/**
 * Whether an expression builds its value right there out of a literal (an object, an array, a string, a `new`, a function): it is
 * not the database schema object. An object with a spread is not: `{ ...schema }` holds every table.
 */
function isLiteralValue(expression: ts.Expression): boolean {
  const peeled = unwrap(expression);
  if (ts.isObjectLiteralExpression(peeled)) return !peeled.properties.some(ts.isSpreadAssignment);
  switch (peeled.kind) {
    case ts.SyntaxKind.ArrayLiteralExpression:
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TemplateExpression:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.RegularExpressionLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.NewExpression:
    case ts.SyntaxKind.ArrowFunction:
    case ts.SyntaxKind.FunctionExpression:
    case ts.SyntaxKind.ClassExpression:
      return true;
    default:
      return false;
  }
}

/** Whether a template is the body of a `sql` tag (`` sql`...` ``, `` Prisma.sql`...` ``): text that is SQL by declaration. */
function isSqlTemplate(template: ts.Node): boolean {
  const parent = template.parent;
  if (!ts.isTaggedTemplateExpression(parent) || parent.template !== template) return false;
  const tag = parent.tag;
  return ts.isIdentifier(tag) ? tag.text === "sql" : ts.isPropertyAccessExpression(tag) && tag.name.text === "sql";
}

/** The specifier of `import("...")` or `require("...")` an expression is, through `await`, parentheses and casts. */
function loadedSpecifier(expression: ts.Expression): string | undefined {
  let current = unwrap(expression);
  if (ts.isAwaitExpression(current)) current = unwrap(current.expression);
  if (!ts.isCallExpression(current)) return undefined;
  const argument = current.arguments[0];
  const loads = current.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(current.expression) && current.expression.text === "require");
  return loads && argument ? stringLikeText(argument) : undefined;
}

/**
 * A checker over one parsed file, only to resolve which declaration a name refers to: the binder knows
 * parameters, blocks, shadowing and hoisting, so the reader does not redo them. It reads no other file and
 * no library (`noResolve`, `noLib`); an import is a symbol of its own, never followed.
 */
function bindFile(sf: ts.SourceFile): ts.TypeChecker {
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === sf.fileName ? sf : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === sf.fileName,
    readFile: () => undefined,
  };
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], noEmit: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest };
  return ts.createProgram([sf.fileName], options, host).getTypeChecker();
}

/**
 * The tables a file names, outside comments, by every form the grammar allows:
 *
 * - the schema object: `schema.<const>`, `schema["<const>"]`, `typeof schema.<const>` in a type,
 *   `db.query.<const>`, and the same through any local binding for it (`import * as s from ".../schema"`,
 *   `import { schema as s } from "@/server/db"`, `const s = schema`);
 * - a constant imported by name from the schema file, under its own name or an alias
 *   (`import { billingAccounts as ba } from "@/server/db/schema"`, also `import type` and `export { ... } from`),
 *   and a constant destructured from the schema object (`const { billingAccounts } = schema`);
 * - raw SQL: text that names a table after `from`, `join`, `into`, `truncate` or `update ... set`, when it
 *   is a `sql` template or has a statement verb (`select`, `insert`, `update`, `delete`, `merge`) before the
 *   keyword. `from`, `join` and `into` are ordinary words, so a sentence that merely has them in front of a
 *   table name (`"could not read the plan from entitlements"`) is not a use of the table.
 *
 * A key written out on the schema object names a table wherever the file got that object from, and the
 * reader cannot follow a parameter, a field (`this.schema`, `ctx.schema`), an import from another module or
 * a destructured name through the code. So `schema.<const>`, `schema["<const>"]`, `const { <const> } = schema`
 * and `typeof schema.<const>` count through any `schema`, any `<x>.schema` and an alias of one in its own scope,
 * unless the name is a `const` the file builds out of a literal (`const schema = { ... }`): the key has to be
 * exactly a table constant, so reading it as the database schema costs nothing, and not reading it would let a
 * table through a barrel or an injected dependency. A computed key (`schema[key]`, `const { ...rest } = schema`)
 * is resolved by scope instead, because it fails the check: it is reported only through a name that is the
 * database schema, so a validation schema read with `schema[key]` is not, and an alias is the alias in its own
 * scope only. A name with no declaration in the file at all reads as the schema if it is called `schema`
 * (a source handed to this reader without its imports).
 *
 * Reaching the schema through a key the reader cannot resolve (`schema[name]`, `const { ...rest } = schema`)
 * or handing the schema object on whole (`export * from`, `export * as ns from` the schema file or the
 * database module, `export { schema } from` the database module) is returned in `dynamic`.
 */
export function readTableReferences(sf: ts.SourceFile, tableByConst: ReadonlyMap<string, string>): TableReferences {
  const file = sf.fileName;
  const tables = new Set<string>();
  const inserts = new Set<string>();
  const dynamic = new Set<number>();

  // Raw SQL names a table after a keyword, so a prose string that happens to contain the word (`"core/entitlements"`,
  // `uses table "x"`, "could not update entitlements") is not read as a table use. `truncate` and `update ... set` carry
  // their own verb. `from`, `join` and `into` are ordinary words: they name a table only in a `sql` template or after a
  // statement verb in the same text, so "could not read the plan from entitlements" and "counts go into quota_usage" are
  // prose. A sentence with a verb and the keyword in front of a table name still reads as SQL.
  const sqlNames = [...new Set(tableByConst.values())].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const sqlQualifier = String.raw`(?:only\s+)?(?:"?\w+"?\.)?"?`;
  const sqlClause = sqlNames ? new RegExp(String.raw`\b(?:from|join|into)\s+${sqlQualifier}(${sqlNames})"?(?!\w)`, "gi") : null;
  const sqlStatement = sqlNames ? new RegExp(String.raw`\btruncate(?:\s+table)?\s+${sqlQualifier}(${sqlNames})"?(?!\w)|\bupdate\s+${sqlQualifier}(${sqlNames})"?\s+set\b`, "gi") : null;
  const sqlInsert = sqlNames ? new RegExp(String.raw`\binsert\s+into\s+${sqlQualifier}(${sqlNames})"?(?!\w)`, "gi") : null;
  const sqlVerb = /\b(?:select|insert|update|delete|merge)\b/i;
  const sqlInsertTail = /\binsert\s+into\s+(?:"?\w+"?\.)?$/i;
  const byLowerCase = new Map([...new Set(tableByConst.values())].map((table) => [table.toLowerCase(), table]));

  // The checker is built only for a file that has a name worth resolving.
  let checker: ts.TypeChecker | undefined;
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => (checker ??= bindFile(sf)).getSymbolAtLocation(node);

  // Declarations that denote the schema object, and declarations bound to one table constant. `names` is the
  // spelling of both, a cheap filter before asking the checker which declaration an identifier means.
  const schemaObjects = new Set<ts.Symbol>();
  const dbModules = new Set<ts.Symbol>();
  const tableLocals = new Map<ts.Symbol, string>();
  const names = new Set<string>(["schema"]);
  const bindSchema = (name: ts.Identifier) => {
    const symbol = symbolOf(name);
    if (symbol) schemaObjects.add(symbol);
    names.add(name.text);
  };
  const bindDbModule = (name: ts.Identifier) => {
    const symbol = symbolOf(name);
    if (symbol) dbModules.add(symbol);
    names.add(name.text);
  };
  const bindTable = (name: ts.Identifier, constName: string) => {
    const table = tableByConst.get(constName);
    if (!table) return;
    tables.add(table);
    const symbol = symbolOf(name);
    if (symbol) tableLocals.set(symbol, constName);
    names.add(name.text);
  };

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const bindings = statement.importClause?.namedBindings;
      const specifier = statement.moduleSpecifier.text;
      if (bindings && ts.isNamespaceImport(bindings)) {
        if (isSchemaModule(file, specifier)) bindSchema(bindings.name);
        else if (isDbModule(file, specifier)) bindDbModule(bindings.name);
      }
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (isSchemaModule(file, specifier)) bindTable(element.name, imported);
          else if (imported === "schema" && isDbModule(file, specifier)) bindSchema(element.name);
        }
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.exportClause;
      // `export * from "..."` and `export * as ns from "..."` hand the whole module to whoever imports this file.
      const wholeModule = !clause || ts.isNamespaceExport(clause);
      if (isSchemaModule(file, specifier)) {
        if (wholeModule) dynamic.add(lineOf(sf, statement));
        else if (ts.isNamedExports(clause)) {
          for (const element of clause.elements) {
            const table = tableByConst.get((element.propertyName ?? element.name).text);
            if (table) tables.add(table);
          }
        }
      } else if (isDbModule(file, specifier)) {
        // The database module holds the schema object: a file that re-exports all of it, or `schema` by name, is a barrel
        // through which the table names go unread. (`src/server/db/index.ts` builds the object from the schema file and
        // exports its own binding, `export { schema }`, which names no module and is not this form.)
        if (wholeModule || (ts.isNamedExports(clause) && clause.elements.some((element) => (element.propertyName ?? element.name).text === "schema"))) {
          dynamic.add(lineOf(sf, statement));
        }
      }
    }
  }

  /** Whether an expression is the database module (`@/server/db`): an `import()` of it, or a binding of one. */
  const isDbModuleObject = (expression: ts.Expression): boolean => {
    const specifier = loadedSpecifier(expression);
    if (specifier !== undefined) return isDbModule(file, specifier);
    const peeled = unwrap(expression);
    if (!ts.isIdentifier(peeled) || !names.has(peeled.text)) return false;
    const symbol = symbolOf(peeled);
    return symbol !== undefined && dbModules.has(symbol);
  };

  /**
   * Whether an expression is the schema object: a binding that is one (or, undeclared, called `schema`), the
   * `schema` of the database module, or an `import()` of the schema file.
   */
  const isSchemaObject = (expression: ts.Expression): boolean => {
    const specifier = loadedSpecifier(expression);
    if (specifier !== undefined) return isSchemaModule(file, specifier);
    const peeled = unwrap(expression);
    if (ts.isPropertyAccessExpression(peeled)) return peeled.name.text === "schema" && isDbModuleObject(peeled.expression);
    if (ts.isElementAccessExpression(peeled)) return stringLikeText(peeled.argumentExpression) === "schema" && isDbModuleObject(peeled.expression);
    if (!ts.isIdentifier(peeled) || !names.has(peeled.text)) return false;
    const symbol = symbolOf(peeled);
    return symbol ? schemaObjects.has(symbol) : peeled.text === "schema";
  };

  /** Whether the file declares this name once, as `const <name> = <literal>`: a value built on the spot, never the database schema object. */
  const isConstLiteral = (name: ts.Identifier): boolean => {
    const declarations = symbolOf(name)?.declarations ?? [];
    const only = declarations.length === 1 ? declarations[0] : undefined;
    return (
      only !== undefined &&
      ts.isVariableDeclaration(only) &&
      ts.isIdentifier(only.name) &&
      (ts.getCombinedNodeFlags(only) & ts.NodeFlags.Const) !== 0 &&
      only.initializer !== undefined &&
      isLiteralValue(only.initializer)
    );
  };

  // Names that are only *called* `schema`, or are an alias of one: a parameter, a field, an import from another module.
  const schemaLikes = new Set<ts.Symbol>();
  const bindSchemaLike = (name: ts.Identifier) => {
    const symbol = symbolOf(name);
    if (symbol) schemaLikes.add(symbol);
    names.add(name.text);
  };

  /**
   * Whether a key written out on this expression names a table: the schema object (`isSchemaObject`), or anything the file
   * calls `schema` (`schema`, `<x>.schema`, `<x>["schema"]`, or an alias of one in its own scope) that is not a `const` built
   * out of a literal. A parameter, a field, an import from another module or a destructured name called `schema` can be the
   * database schema handed along, and the key has to be exactly a table constant, so counting it costs nothing and skipping it
   * hides a table behind a barrel or an injected dependency. Not for a computed key or a rest element: those fail the check,
   * and only a name that is the database schema (`isSchemaObject`) may fail it.
   */
  const isSchemaLike = (expression: ts.Expression): boolean => {
    if (isSchemaObject(expression)) return true;
    const peeled = unwrap(expression);
    if (ts.isIdentifier(peeled)) {
      if (!names.has(peeled.text)) return false;
      const symbol = symbolOf(peeled);
      return (symbol !== undefined && schemaLikes.has(symbol)) || (peeled.text === "schema" && !isConstLiteral(peeled));
    }
    if (ts.isPropertyAccessExpression(peeled)) return peeled.name.text === "schema";
    if (ts.isElementAccessExpression(peeled)) return stringLikeText(peeled.argumentExpression) === "schema";
    return false;
  };

  /**
   * The elements of `const { ... } = <schema object>`: a key written out names a table and is bound to its constant. A rest
   * element or a computed key can name any table: reported as `dynamic` when `strict` (the source is the database schema), and
   * left alone otherwise (the source is only something called `schema`, which need not be the database).
   */
  const bindDestructured = (pattern: ts.ObjectBindingPattern, strict: boolean) => {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) {
        if (strict) dynamic.add(lineOf(sf, element));
      } else if (element.propertyName && !ts.isIdentifier(element.propertyName) && !ts.isStringLiteralLike(element.propertyName)) {
        if (strict) dynamic.add(lineOf(sf, element));
      } else if (ts.isIdentifier(element.name)) {
        const key = element.propertyName ? (ts.isIdentifier(element.propertyName) ? element.propertyName.text : stringLikeText(element.propertyName)) : element.name.text;
        if (key) bindTable(element.name, key);
      }
    }
  };

  // `const s = schema`, `const { users, ...rest } = schema`: repeat until no new alias of the schema object appears.
  const declarations: ts.VariableDeclaration[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const settled = new Set<ts.VariableDeclaration>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const declaration of declarations) {
      if (settled.has(declaration) || !declaration.initializer) continue;
      if (isDbModuleObject(declaration.initializer)) {
        // `const m = await import("@/server/db")` and `const { db, schema } = await import("@/server/db")`.
        settled.add(declaration);
        changed = true;
        if (ts.isIdentifier(declaration.name)) bindDbModule(declaration.name);
        else if (ts.isObjectBindingPattern(declaration.name)) {
          for (const element of declaration.name.elements) {
            const key = element.propertyName ? (ts.isIdentifier(element.propertyName) ? element.propertyName.text : stringLikeText(element.propertyName)) : ts.isIdentifier(element.name) ? element.name.text : undefined;
            if (key === "schema" && ts.isIdentifier(element.name)) bindSchema(element.name);
          }
        }
        continue;
      }
      if (!isSchemaObject(declaration.initializer)) continue;
      settled.add(declaration);
      changed = true;
      if (ts.isIdentifier(declaration.name)) bindSchema(declaration.name);
      else if (ts.isObjectBindingPattern(declaration.name)) bindDestructured(declaration.name, true);
    }
  }
  // `const s = schema` and `const { billingAccounts } = schema` where `schema` is a parameter, a field or an import the file cannot
  // follow: the key is written out, so it counts, and `s` is that `schema` in its own scope. Run once the aliases above are
  // settled, so a name that is the database schema is read strictly.
  for (let changed = true; changed; ) {
    changed = false;
    for (const declaration of declarations) {
      if (settled.has(declaration) || !declaration.initializer || !isSchemaLike(declaration.initializer)) continue;
      settled.add(declaration);
      changed = true;
      if (ts.isIdentifier(declaration.name)) bindSchemaLike(declaration.name);
      else if (ts.isObjectBindingPattern(declaration.name)) bindDestructured(declaration.name, false);
    }
  }

  /** The constant an expression denotes, if it denotes a table: `schema.x`, `schema["x"]`, `db.query.x`, or a binding of one. */
  const constOf = (expression: ts.Expression): string | undefined => {
    const peeled = unwrap(expression);
    if (ts.isIdentifier(peeled)) {
      if (!names.has(peeled.text)) return undefined;
      const symbol = symbolOf(peeled);
      return symbol ? tableLocals.get(symbol) : undefined;
    }
    // A key written out has to be exactly a table constant, so the owner only needs to be something that can be the schema.
    if (ts.isPropertyAccessExpression(peeled)) {
      if (!tableByConst.has(peeled.name.text)) return undefined;
      const owner = unwrap(peeled.expression);
      const viaQuery = ts.isPropertyAccessExpression(owner) && owner.name.text === "query";
      return viaQuery || isSchemaLike(owner) ? peeled.name.text : undefined;
    }
    if (ts.isElementAccessExpression(peeled)) {
      const key = stringLikeText(peeled.argumentExpression);
      return key && tableByConst.has(key) && isSchemaLike(peeled.expression) ? key : undefined;
    }
    return undefined;
  };

  /** `text` is a whole string, or a whole template with each placeholder as `?`; `tagged` says it is the body of a `sql` template. */
  const scanSql = (text: string, tagged: boolean) => {
    if (!sqlClause || !sqlStatement || !sqlInsert) return;
    for (const match of text.matchAll(sqlClause)) {
      if (tagged || sqlVerb.test(text.slice(0, match.index))) tables.add(byLowerCase.get(match[1]!.toLowerCase())!);
    }
    for (const match of text.matchAll(sqlStatement)) tables.add(byLowerCase.get((match[1] ?? match[2])!.toLowerCase())!);
    for (const match of text.matchAll(sqlInsert)) inserts.add(byLowerCase.get(match[1]!.toLowerCase())!);
  };

  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const constName = constOf(node);
      if (constName) tables.add(tableByConst.get(constName)!);
      else if (ts.isElementAccessExpression(node) && stringLikeText(node.argumentExpression) === undefined && isSchemaObject(node.expression)) dynamic.add(lineOf(sf, node));
    } else if (ts.isQualifiedName(node)) {
      // `typeof schema.<const>` and `typeof schema.<const>.$inferSelect` in a type position.
      if (ts.isIdentifier(node.left) && tableByConst.has(node.right.text) && isSchemaLike(node.left)) tables.add(tableByConst.get(node.right.text)!);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "insert") {
      const target = node.arguments[0];
      const constName = target && constOf(target);
      if (constName) inserts.add(tableByConst.get(constName)!);
    } else if (ts.isTemplateExpression(node)) {
      // sql`insert into ${schema.usageEvents} ...`: the table is the placeholder after `insert into`.
      const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      node.templateSpans.forEach((span, index) => {
        const constName = sqlInsertTail.test(parts[index]!) ? constOf(span.expression) : undefined;
        if (constName) inserts.add(tableByConst.get(constName)!);
      });
      // The statement runs across the placeholders (`select ${columns} from billing_accounts`): read the template as one text.
      scanSql(parts.join("?"), isSqlTemplate(node));
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) scanSql(node.text, isSqlTemplate(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { tables: [...tables].sort(), inserts: [...inserts].sort(), dynamic: [...dynamic].sort((a, b) => a - b) };
}

/**
 * String literals that are exactly one of `names` (`"usage_rollups"`, `'quota_usage'`, a template with no placeholder),
 * with their lines. A list of table names is how SQL gets built at run time, which `readTableReferences` cannot see
 * (the project move listed the tables it updates); the contract fails a file that names a cut module's table this way
 * outside the module that owns it.
 */
export function readStringLiteralsEqualTo(sf: ts.SourceFile, names: ReadonlySet<string>): Array<{ text: string; line: number }> {
  const found: Array<{ text: string; line: number }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && names.has(node.text)) found.push({ text: node.text, line: lineOf(sf, node) });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// ---------------------------------------------------------------- catalogs

/** The `console.*` keys of the feature catalog: every `key: "console.<name>"` property, outside comments. Sorted, unique. */
export function readFeatureKeys(source: string, file = "feature-access.ts"): string[] {
  const sf = parseSource(file, source);
  const keys = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "key" && ts.isStringLiteralLike(node.initializer) && /^console\.[a-z0-9_.]+$/.test(node.initializer.text)) {
      keys.add(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...keys].sort();
}

/** The Pages connector ids: every `export const <NAME>_ACTION_ID = "ravi.<id>"`, outside comments. Sorted, unique. */
export function readConnectorIds(source: string, file = "catalog.ts"): string[] {
  const sf = parseSource(file, source);
  const ids = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const value = declaration.initializer;
      if (ts.isIdentifier(declaration.name) && /_ACTION_ID$/.test(declaration.name.text) && value && ts.isStringLiteralLike(value) && /^ravi\.[a-z0-9_.]+$/.test(value.text)) ids.add(value.text);
    }
  }
  return [...ids].sort();
}
