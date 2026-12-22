/**
 * Runs every database suite of the Console app (apps/console, `*.db.test.*`) against a database this script creates
 * for the run and drops afterwards, from the Console root, the way the Console's own CI does.
 *
 * The database: DATABASE_URL must name a Postgres server on this machine, and is only used to reach it. The script
 * creates a fresh database there with a random name, migrates it with the Console's migrations, points every gate the
 * suites read (`<MODULE>_TEST_DATABASE_URL`) and DATABASE_URL at it, clears every other database variable, runs, and
 * drops it, so no test writes into a database that existed before the run.
 *
 * What a run must show, or the script fails: the suites found are exactly the ones in scripts/console-db-suites.json
 * (a new, moved or deleted suite has to be added there by hand), each passes exactly the number of cases listed there,
 * nothing fails, is skipped or `todo`, nothing reports that was not asked for, and the platform-operator suite
 * (apps/console/src/server/console/operators.db.test.ts) passes at least its five cases. `--write-expected` rewrites
 * the list from a run that is green in every other respect.
 */
import { SQL, spawnSync } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { junitProblems, parseJunit } from "./console-junit.js";

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const app = join(repo, "apps/console");
const EXPECTED_FILE = join(repo, "scripts/console-db-suites.json");
const OPERATOR_SUITE = "apps/console/src/server/console/operators.db.test.ts";
const OPERATOR_MIN_PASSED = 5;
const SUITE_PATTERN = /\.db\.test\.[cm]?[jt]sx?$/;
const NOT_SOURCE = new Set(["node_modules", ".next", ".git", ".turbo", ".vercel", ".wrangler"]);
// Every variable the Console reads a database URL from (src/server/db/url.ts); the run clears them all but DATABASE_URL.
const DATABASE_KEYS = ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING"];
const writeExpected = process.argv.includes("--write-expected");

function fail(message: string): never {
  console.error(`test-console-db: ${message}`);
  process.exit(1);
}

const serverUrl = process.env.DATABASE_URL;
if (!serverUrl) fail("DATABASE_URL is not set; point it at a Postgres server on this machine that lets this user create databases");
let server: URL;
try {
  server = new URL(serverUrl);
} catch {
  fail("DATABASE_URL is not a URL");
}
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(server.hostname)) fail("DATABASE_URL must point at a server on this machine");

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (NOT_SOURCE.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (SUITE_PATTERN.test(name)) out.push(relative(repo, path).split("\\").join("/"));
  }
}
const suites: string[] = [];
walk(app, suites);
suites.sort();

const expected = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, number>;
if (!writeExpected) {
  const listProblems = [
    ...suites.filter((suite) => !(suite in expected)).map((suite) => `${suite} is a database suite missing from scripts/console-db-suites.json`),
    ...Object.keys(expected).filter((suite) => !suites.includes(suite)).map((suite) => `${suite} is listed in scripts/console-db-suites.json but was not found`),
  ];
  if (listProblems.length > 0) fail(listProblems.join("; "));
}
if (!suites.includes(OPERATOR_SUITE)) fail(`${OPERATOR_SUITE} is missing`);

const gates = new Set<string>();
for (const suite of suites) {
  const source = readFileSync(join(repo, suite), "utf8");
  for (const match of source.matchAll(/process\.env(?:\.|\[\s*["'`])([A-Z0-9_]+_TEST_DATABASE_URL)/g)) gates.add(match[1]!);
}

const database = `console_db_tests_${Date.now()}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const testUrl = new URL(server.href);
testUrl.pathname = `/${database}`;
const admin = new SQL(server.href);
const problems: string[] = [];
let summary = "";
const out = mkdtempSync(join(tmpdir(), "console-db-tests-"));
const junit = join(out, "junit.xml");
let created = false;
try {
  await admin.unsafe(`CREATE DATABASE "${database}"`);
  created = true;

  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of DATABASE_KEYS) delete env[key];
  for (const key of Object.keys(env)) if (key.endsWith("_TEST_DATABASE_URL")) delete env[key];
  env.DATABASE_URL = testUrl.href;
  env.RAVI_CONSOLE_DISABLE_LOCAL_DB_FALLBACK = "true";

  const migrate = spawnSync([process.execPath, "x", "drizzle-kit", "migrate"], { cwd: app, stdout: "inherit", stderr: "inherit", env });
  if (migrate.exitCode !== 0) throw new Error(`drizzle-kit migrate exited with ${migrate.exitCode}`);
  const journal = JSON.parse(readFileSync(join(app, "drizzle/meta/_journal.json"), "utf8")) as { entries: unknown[] };
  const fresh = new SQL(testUrl.href);
  try {
    const [row] = (await fresh.unsafe("select count(*)::int as n from drizzle.__drizzle_migrations")) as { n: number }[];
    if (row?.n !== journal.entries.length) throw new Error(`${row?.n ?? 0} migrations applied, the journal lists ${journal.entries.length}`);
  } finally {
    await fresh.close();
  }

  for (const gate of gates) env[gate] = testUrl.href;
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
    if (writeExpected) {
      if (problems.length === 0) {
        const counts = Object.fromEntries(suites.map((suite) => [suite, passedIn(suite)]));
        writeFileSync(EXPECTED_FILE, `${JSON.stringify(counts, null, 2)}\n`);
      }
    } else {
      for (const suite of suites) {
        if (passedIn(suite) !== expected[suite]) problems.push(`${suite}: ${passedIn(suite)} passed, scripts/console-db-suites.json expects ${expected[suite]}`);
      }
    }
    const total = cases.filter((entry) => entry.status === "passed").length;
    summary = `test-console-db: ${suites.length} suites, ${total} tests passed as listed, ${gates.size} gates set, none skipped, database ${database} dropped`;
  }
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(out, { recursive: true, force: true });
  if (created) {
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } catch (error) {
      problems.push(`could not drop ${database}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await admin.close();
}
if (problems.length > 0) fail(problems.join("; "));
console.log(writeExpected ? `test-console-db: wrote ${relative(repo, EXPECTED_FILE)} (${suites.length} suites)` : summary);
