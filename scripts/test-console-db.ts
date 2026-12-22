/**
 * Runs every database suite of the Console app (apps/console, `*.db.test.ts`) against a migrated, disposable Postgres,
 * from the Console root, the way the Console's own CI does. A suite is `describe.skip` unless its
 * `<MODULE>_TEST_DATABASE_URL` is set, so this script sets every gate the suites name to DATABASE_URL and then fails on
 * any skipped test: a suite whose gate it missed cannot pass silently.
 *
 * Fails closed: no DATABASE_URL, a database that is not on this machine, a missing suite file, a non-zero exit of
 * `bun test`, a failed, skipped or `todo` test, a suite that did not report or has nothing passing, a file in the report
 * that is not one of the suites found, or the platform-operator suite
 * (apps/console/src/server/console/operators.db.test.ts) with fewer than its five cases passing.
 */
import { spawnSync } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { junitProblems, parseJunit } from "./console-junit.js";

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const app = join(repo, "apps/console");
const OPERATOR_SUITE = "apps/console/src/server/console/operators.db.test.ts";
const OPERATOR_MIN_PASSED = 5;

function fail(message: string): never {
  console.error(`test-console-db: ${message}`);
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail("DATABASE_URL is not set; point it at a migrated, disposable Postgres");
let host: string;
try {
  host = new URL(databaseUrl).hostname;
} catch {
  fail("DATABASE_URL is not a URL");
}
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) fail("DATABASE_URL must point at a database on this machine");

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.db\.test\.tsx?$/.test(name)) out.push(relative(repo, path).split("\\").join("/"));
  }
}
const suites: string[] = [];
for (const root of ["src", "workers", "scripts"]) if (existsSync(join(app, root))) walk(join(app, root), suites);
suites.sort();
if (!suites.includes(OPERATOR_SUITE)) fail(`${OPERATOR_SUITE} is missing`);

const gates = new Set<string>();
for (const suite of suites) {
  for (const match of readFileSync(join(repo, suite), "utf8").matchAll(/process\.env\.([A-Z_]+_TEST_DATABASE_URL)/g)) gates.add(match[1]!);
}
const env: Record<string, string | undefined> = { ...process.env };
for (const gate of gates) env[gate] = databaseUrl;

const out = mkdtempSync(join(tmpdir(), "console-db-tests-"));
const junit = join(out, "junit.xml");
const problems: string[] = [];
let summary = "";
try {
  const child = spawnSync(
    [process.execPath, "test", "--no-env-file", "--reporter=junit", `--reporter-outfile=${junit}`, ...suites.map((suite) => `./${suite.slice("apps/console/".length)}`)],
    { cwd: app, stdout: "inherit", stderr: "inherit", env },
  );
  if (child.exitCode !== 0) problems.push(`bun test exited with ${child.exitCode}`);
  if (!existsSync(junit)) {
    problems.push("bun test wrote no report");
  } else {
    const cases = parseJunit(readFileSync(junit, "utf8"));
    // No skip is expected: a skipped database test means its gate was not set.
    problems.push(...junitProblems(cases, suites, []));
    const passedIn = (file: string) => cases.filter((entry) => entry.file === file && entry.status === "passed").length;
    if (passedIn(OPERATOR_SUITE) < OPERATOR_MIN_PASSED) {
      problems.push(`${OPERATOR_SUITE}: ${passedIn(OPERATOR_SUITE)} passed, expected at least ${OPERATOR_MIN_PASSED}`);
    }
    const total = cases.filter((entry) => entry.status === "passed").length;
    summary = `test-console-db: ${suites.length} suites, ${total} tests passed, ${gates.size} gates set, none skipped`;
  }
} catch (error) {
  problems.push(`could not read the report: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(out, { recursive: true, force: true });
}
if (problems.length > 0) fail(problems.join("; "));
console.log(summary);
