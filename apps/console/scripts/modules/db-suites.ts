// What a database suite (`*.db.test.ts`) has to look like for the CI job that runs it to see that it did not run.
//
// The job "Database tests" (`.github/workflows/ci.yml`) finds the gates by grep (`process.env.<MODULE>_TEST_DATABASE_URL`
// in the suites), points them all at the job's database, and fails if the output of `bun test` counts a skipped suite.
// A suite is skipped when its gate is missing: `const describeDb = url ? describe : describe.skip;`. A suite that guards
// itself some other way (an early return inside each test, a gate read through a helper or `process.env["X"]`) passes
// without touching the database, and nothing says so. `contract.test.ts` holds every suite in the repository to this shape.
//
// Read with the TypeScript parser, like the other readers of the contract: a comment that names a gate or shows the
// guard is not code.

import ts from "typescript";

import { parseSource } from "./readers";

/** The pattern of the grep in the step "Gates of the database suites": the workflow and this file have to agree (a test checks it). */
export const DATABASE_GATE_PATTERN = String.raw`process\.env\.[A-Z_]+_TEST_DATABASE_URL`;

const GATE_NAME = /^[A-Z_]+_TEST_DATABASE_URL$/;
const SUITE_FILE = "suite.db.test.ts";

function isProcessEnv(expression: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(expression) && expression.name.text === "env" && ts.isIdentifier(expression.expression) && expression.expression.text === "process";
}

function isDescribeSkip(expression: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(expression) && expression.name.text === "skip" && ts.isIdentifier(expression.expression) && expression.expression.text === "describe";
}

/** The gates the code of a suite reads as `process.env.<MODULE>_TEST_DATABASE_URL`, the form the workflow's grep finds; once each, sorted. */
export function databaseSuiteGates(source: string): string[] {
  const gates = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && GATE_NAME.test(node.name.text) && isProcessEnv(node.expression)) gates.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(parseSource(SUITE_FILE, source));
  return [...gates].sort();
}

/** The suite's own `const describeDb = <condition> ? describe : describe.skip`, or null. */
function describeDbDeclaration(sf: ts.SourceFile): ts.ConditionalExpression | null {
  let found: ts.ConditionalExpression | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "describeDb" && node.initializer && ts.isConditionalExpression(node.initializer)) {
      const { whenTrue, whenFalse } = node.initializer;
      if (ts.isIdentifier(whenTrue) && whenTrue.text === "describe" && isDescribeSkip(whenFalse)) found = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Names the suite binds to a gate (`const url = process.env.X_TEST_DATABASE_URL`). */
function gateVariables(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (ts.isPropertyAccessExpression(init) && GATE_NAME.test(init.name.text) && isProcessEnv(init.expression)) names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** True when the condition reads a gate: `process.env.X_TEST_DATABASE_URL` itself, or a name the suite bound to one. */
function conditionReadsGate(condition: ts.Expression, variables: ReadonlySet<string>): boolean {
  let reads = false;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && GATE_NAME.test(node.name.text) && isProcessEnv(node.expression)) reads = true;
    if (ts.isIdentifier(node) && variables.has(node.text)) reads = true;
    ts.forEachChild(node, visit);
  };
  visit(condition);
  return reads;
}

/** `test(...)`, `it(...)` or `describe(...)`, also `.each`, `.skip` and the like, as the callee of a call. */
function isTestCall(node: ts.CallExpression): boolean {
  let callee: ts.Expression = node.expression;
  while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee)) callee = ts.isCallExpression(callee) ? callee.expression : callee.expression;
  return ts.isIdentifier(callee) && ["test", "it", "describe"].includes(callee.text);
}

/** Lines of the tests (and describes) declared outside a `describeDb(...)` call, and whether `describeDb` is called at all. */
function describeDbUsage(sf: ts.SourceFile): { outside: number[]; called: boolean } {
  const outside: number[] = [];
  let called = false;
  const visit = (node: ts.Node, inside: boolean) => {
    let nowInside = inside;
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "describeDb") {
        called = true;
        nowInside = true;
      } else if (!inside && isTestCall(node)) {
        outside.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nowInside));
  };
  visit(sf, false);
  return { outside, called };
}

/** What keeps the CI job from seeing a skipped suite, one sentence each; empty when the suite has the shape the job needs. */
export function databaseSuiteProblems(source: string): string[] {
  const problems: string[] = [];
  const sf = parseSource(SUITE_FILE, source);
  if (databaseSuiteGates(source).length === 0) {
    problems.push("reads no gate as a literal `process.env.<MODULE>_TEST_DATABASE_URL`, so the workflow's grep never sets it");
  }
  const declaration = describeDbDeclaration(sf);
  if (!declaration) {
    problems.push("does not choose `describe` or `describe.skip` with its gate (`const describeDb = url ? describe : describe.skip;`), so a missing gate is not counted as a skipped suite");
    return problems;
  }
  if (!conditionReadsGate(declaration.condition, gateVariables(sf))) {
    problems.push("chooses `describe` or `describe.skip` with a condition that reads none of its gates, so a missing gate does not skip the suite");
  }
  const { outside, called } = describeDbUsage(sf);
  if (!called) problems.push("never calls `describeDb`, so none of its tests is skipped when the gate is missing");
  if (outside.length > 0) {
    problems.push(`declares tests outside \`describeDb(...)\` (line ${outside.join(", ")}), which run and pass without a database`);
  }
  return problems;
}

/**
 * The `<MODULE>_TEST_DATABASE_URL` names a job of the workflow sets in its env: the keys under the job, read as text from
 * its header to the next job. Empty when the job does not exist.
 */
export function workflowJobGates(workflow: string, job: string): string[] {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start === -1) return [];
  const gates: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) break;
    const key = /^\s+([A-Z_]+_TEST_DATABASE_URL):/.exec(line)?.[1];
    if (key) gates.push(key);
  }
  return gates.sort();
}
