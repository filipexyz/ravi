/**
 * Runs every database suite of the Console app (apps/console, `*.db.test.ts`) against a migrated, disposable Postgres,
 * from the Console root, the way the Console's own CI does. A suite is `describe.skip` unless its
 * `<MODULE>_TEST_DATABASE_URL` is set, so this script sets every gate the suites name to DATABASE_URL and then fails on
 * any skipped test: a suite whose gate it missed cannot pass silently.
 *
 * Fails closed: no DATABASE_URL, a database that is not on this machine, a missing suite file, a non-zero exit of
 * `bun test`, a failed or skipped test, a suite that did not report, or the platform-operator suite
 * (apps/console/src/server/console/operators.db.test.ts) with fewer than its five cases passing.
 */
import { spawnSync } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
try {
  const child = spawnSync(
    [process.execPath, "test", "--no-env-file", "--reporter=junit", `--reporter-outfile=${junit}`, ...suites.map((suite) => `./${suite.slice("apps/console/".length)}`)],
    { cwd: app, stdout: "inherit", stderr: "inherit", env },
  );
  if (!existsSync(junit)) fail(`bun test wrote no report (exit ${child.exitCode})`);
  const report = readFileSync(junit, "utf8");
  const perSuite = new Map<string, { passed: number; failed: number; skipped: number }>();
  // Every <testcase> names its file, whatever describe block it sits in.
  for (const match of report.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const file = match[1]!.match(/\bfile="([^"]+)"/)?.[1];
    if (!file) continue;
    const key = `apps/console/${file.replace(/^\.\//, "")}`;
    const entry = perSuite.get(key) ?? { passed: 0, failed: 0, skipped: 0 };
    const body = match[2] ?? "";
    if (/<failure\b|<error\b/.test(body)) entry.failed++;
    else if (/<skipped\b/.test(body)) entry.skipped++;
    else entry.passed++;
    perSuite.set(key, entry);
  }
  const problems: string[] = [];
  if (child.exitCode !== 0) problems.push(`bun test exited with ${child.exitCode}`);
  for (const suite of suites) {
    const entry = perSuite.get(suite);
    if (!entry) problems.push(`${suite} did not report`);
    else if (entry.failed > 0) problems.push(`${suite}: ${entry.failed} failed`);
    else if (entry.skipped > 0) problems.push(`${suite}: ${entry.skipped} skipped (a gate is not set)`);
    else if (entry.passed === 0) problems.push(`${suite}: no test ran`);
  }
  const operator = perSuite.get(OPERATOR_SUITE);
  if (!operator || operator.passed < OPERATOR_MIN_PASSED) {
    problems.push(`${OPERATOR_SUITE}: ${operator?.passed ?? 0} passed, expected at least ${OPERATOR_MIN_PASSED}`);
  }
  if (problems.length > 0) fail(problems.join("; "));
  const total = [...perSuite.values()].reduce((sum, entry) => sum + entry.passed, 0);
  console.log(`test-console-db: ${suites.length} suites, ${total} tests passed, ${gates.size} gates set, none skipped`);
} finally {
  rmSync(out, { recursive: true, force: true });
}
