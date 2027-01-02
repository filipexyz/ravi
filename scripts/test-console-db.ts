/**
 * Runs every database suite of the Console app (apps/console, `*.db.test.*`) against databases this script creates for
 * the run and drops afterwards, from the Console root, the way the Console's own CI does.
 *
 * The databases: DATABASE_URL must name a Postgres server on this machine, and is only used to reach it. The script
 * creates a template database there with a random name and migrates it with the Console's migrations; then each suite
 * runs alone, in its own copy of that template, with DATABASE_URL and every gate the suites read
 * (`<MODULE>_TEST_DATABASE_URL`) pointed at the copy and every other database variable cleared. Each database is created
 * with an OID the run picks (CREATE DATABASE ... OID), and dropped at the end only if the database under its name still
 * carries that OID: a name that already existed is refused before anything is created, and a database the run cannot
 * prove it created is left alone and reported. No test writes into a database that existed before the run.
 *
 * What a run must show, or the script fails:
 * - the suites found are exactly the ones in scripts/console-db-suites.json (a new, moved or deleted suite has to be
 *   added there by hand), and each has the shape the Console's module contract requires (scripts/modules/db-suites.ts:
 *   a literal gate, `describeDb`, no test outside it);
 * - each suite passes exactly the number of cases listed, nothing fails, is skipped or `todo`, and nothing reports that
 *   was not asked for;
 * - each case reaches the database: a preload (scripts/console-db-probe.ts) counts the queries the Console's Postgres
 *   client sends during each test, outside `beforeAll`, and the cases that send none must be exactly the ones the list
 *   names under `casesWithoutQueries`; so a case that starts returning early fails even when its suite's setup still
 *   uses the database. Each suite's own database must also show transactions after it ran;
 * - the platform-operator suite (apps/console/src/server/console/operators.db.test.ts) passes at least its five cases.
 *
 * `--write-expected` rewrites the list from a run that is green in every other respect.
 *
 * Distributions: the suites of the cloud modules (the manifests in apps/console/modules with `"distribution": "cloud"`)
 * need the cloud composition. `--distribution oss` (the default) runs every suite no cloud module owns, against the list
 * in scripts/console-db-suites.json, as the open distribution has them after `modules:prune`; `--distribution cloud`
 * runs every suite, the open ones included, against scripts/console-cloud-db-suites.json, and refuses to start unless
 * the generated composition is the cloud one (`bun scripts/modules/generate.ts --distribution cloud` in apps/console).
 * A suite belongs to a cloud module when its path matches one of that module's `sources` globs.
 *
 * Stopping: on SIGTERM, SIGINT or SIGHUP the script stops the `bun test` it started (and only that process), waits for
 * it, drops every database it can prove it created (including one whose CREATE was in flight), and exits with 143. It
 * never looks for other processes or databases by name pattern.
 */
import { SQL, type Subprocess } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { junitProblems, parseJunit } from "./console-junit.js";

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const app = join(repo, "apps/console");
// Only the spaced form, once: `--distribution=cloud` or a second flag would otherwise be ignored and the open suites
// would run under a name that says cloud.
const distributionFlags = process.argv.filter((arg) => arg === "--distribution" || arg.startsWith("--distribution="));
if (distributionFlags.length > 1 || distributionFlags.some((arg) => arg !== "--distribution")) {
  console.error("test-console-db: pass --distribution once, as `--distribution oss` or `--distribution cloud`");
  process.exit(1);
}
const distributionFlag = process.argv.indexOf("--distribution");
const distribution = distributionFlag >= 0 ? process.argv[distributionFlag + 1] : "oss";
if (distribution !== "oss" && distribution !== "cloud") {
  console.error("test-console-db: --distribution must be oss or cloud");
  process.exit(1);
}
const EXPECTED_FILE = join(repo, distribution === "cloud" ? "scripts/console-cloud-db-suites.json" : "scripts/console-db-suites.json");
const PROBE = join(repo, "scripts/console-db-probe.ts");
const OPERATOR_SUITE = "apps/console/src/server/console/operators.db.test.ts";
const OPERATOR_MIN_PASSED = 5;
// Suites that assert the open composition itself (no platform module installed); the cloud run installs it.
const OSS_ONLY_SUITES = new Set([OPERATOR_SUITE]);
const SUITE_PATTERN = /\.db\.test\.[cm]?[jt]sx?$/;
const NOT_SOURCE = new Set(["node_modules", ".next", ".git", ".turbo", ".vercel", ".wrangler"]);
// Every variable the Console reads a database URL from (src/server/db/url.ts); the run clears them all but DATABASE_URL.
const DATABASE_KEYS = ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING"];
const KILL_GRACE_MS = 5_000;
const writeExpected = process.argv.includes("--write-expected");

interface SuiteExpectation {
  cases: number;
  casesWithoutQueries: string[];
}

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
/** Turns a manifest `sources` glob (`**` any path, `*` within one segment) into a regular expression. */
function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*" && glob[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") source += "[^/]*";
    else source += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/** The `sources` globs of every module whose manifest says `"distribution": "cloud"`, relative to apps/console. */
function cloudSourcePatterns(): RegExp[] {
  const modulesDir = join(app, "modules");
  const patterns: RegExp[] = [];
  for (const name of readdirSync(modulesDir)) {
    const manifestPath = join(modulesDir, name, "module.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { distribution?: string; sources?: unknown };
    if (manifest.distribution !== "cloud") continue;
    if (!Array.isArray(manifest.sources)) fail(`${relative(repo, manifestPath)} is a cloud module without a sources list`);
    for (const glob of manifest.sources) {
      if (typeof glob !== "string") fail(`${relative(repo, manifestPath)} has a source that is not a string`);
      patterns.push(globToRegExp(glob));
    }
  }
  return patterns;
}

const cloudPatterns = cloudSourcePatterns();
const isCloudSuite = (suite: string) => {
  const inApp = suite.slice("apps/console/".length);
  return cloudPatterns.some((pattern) => pattern.test(inApp));
};
const found: string[] = [];
walk(app, found);
// The cloud composition is a superset: under it every suite runs, the open ones included (they are written for both
// roots). The open distribution runs only the suites no cloud module owns, the way the pruned tree has them.
const suites = (
  distribution === "cloud"
    ? found.filter((suite) => !OSS_ONLY_SUITES.has(suite))
    : found.filter((suite) => !isCloudSuite(suite))
).sort();

if (distribution === "cloud") {
  const check = Bun.spawnSync(["bun", "scripts/modules/generate.ts", "--distribution", "cloud", "--check"], { cwd: app, stdout: "pipe", stderr: "pipe" });
  if (check.exitCode !== 0) {
    fail("the generated composition is not the cloud one; run `bun scripts/modules/generate.ts --distribution cloud` in apps/console first");
  }
}

const listName = relative(repo, EXPECTED_FILE);
const expected = (writeExpected && !existsSync(EXPECTED_FILE) ? {} : JSON.parse(readFileSync(EXPECTED_FILE, "utf8"))) as Record<string, SuiteExpectation>;
if (!writeExpected) {
  const listProblems = [
    ...suites.filter((suite) => !(suite in expected)).map((suite) => `${suite} is a database suite missing from ${listName}`),
    ...Object.keys(expected).filter((suite) => !suites.includes(suite)).map((suite) => `${suite} is listed in ${listName} but was not found`),
  ];
  if (listProblems.length > 0) fail(listProblems.join("; "));
}
if (distribution === "oss" && !suites.includes(OPERATOR_SUITE)) fail(`${OPERATOR_SUITE} is missing`);

const gates = new Set<string>();
for (const suite of suites) {
  const source = readFileSync(join(repo, suite), "utf8");
  for (const match of source.matchAll(/process\.env(?:\.|\[\s*["'`])([A-Z0-9_]+_TEST_DATABASE_URL)/g)) gates.add(match[1]!);
}

// CONSOLE_DB_TEST_RUN_ID fixes the prefix, only so the controls can stage a collision; it must keep the runner's shape.
const forcedRunId = process.env.CONSOLE_DB_TEST_RUN_ID;
if (forcedRunId !== undefined && !/^console_db_tests_[a-z0-9_]{1,40}$/.test(forcedRunId)) fail("CONSOLE_DB_TEST_RUN_ID must look like console_db_tests_<letters, digits, _>");
const runId = forcedRunId ?? `console_db_tests_${Date.now()}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const urlFor = (name: string) => {
  const url = new URL(server.href);
  url.pathname = `/${name}`;
  return url.href;
};
const admin = new SQL(server.href);
const problems: string[] = [];
let summary = "";
const out = mkdtempSync(join(tmpdir(), "console-db-tests-"));
/**
 * Databases this run asked for, by name, with the OID it chose for each. The OID goes into CREATE DATABASE ... OID, so
 * a database under that name is this run's only when its OID is the one recorded here: a database that already had the
 * name (another run's, an operator's) keeps its own OID and is never dropped, whatever happened to our CREATE (failed,
 * cut by a signal, or unknown). An entry goes on the list before the CREATE, so a stop in between is still settled.
 */
const reserved = new Map<string, number>();
const leftAlone: string[] = [];

let child: Subprocess | undefined;
let stoppedBy: string | undefined;
class Stopped extends Error {}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (stoppedBy) return;
    stoppedBy = signal;
    // Only the process this script started; the run's own `finally` drops the databases once it has exited.
    const running = child;
    if (running && running.exitCode === null) {
      running.kill("SIGTERM");
      const force = setTimeout(() => running.kill("SIGKILL"), KILL_GRACE_MS);
      void running.exited.finally(() => clearTimeout(force));
    }
  });
}
function checkStopped(): void {
  if (stoppedBy) throw new Stopped(`stopped by ${stoppedBy}`);
}

/** Runs a command to its end, as the one child a signal stops. */
async function run(command: string[], env: Record<string, string | undefined>): Promise<number> {
  checkStopped();
  child = Bun.spawn(command, { cwd: app, stdout: "inherit", stderr: "inherit", env });
  const code = await child.exited;
  child = undefined;
  checkStopped();
  return code;
}

async function createDatabase(name: string, template?: string): Promise<void> {
  checkStopped();
  const [taken] = (await admin.unsafe(`select oid::bigint as oid from pg_database where datname = '${name}'`)) as { oid: number }[];
  if (taken) throw new Error(`a database named ${name} already exists and is not this run's; nothing was created or dropped under that name`);
  let oid = 0;
  for (let attempt = 0; attempt < 20 && oid === 0; attempt++) {
    const candidate = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
    const [used] = (await admin.unsafe(`select 1 from pg_database where oid = ${candidate}`)) as unknown[];
    if (!used) oid = candidate;
  }
  if (oid === 0) throw new Error("found no free database OID");
  reserved.set(name, oid);
  await admin.unsafe(template ? `CREATE DATABASE "${name}" TEMPLATE "${template}" OID ${oid}` : `CREATE DATABASE "${name}" OID ${oid}`);
  checkStopped();
}

/** Drops a database only when the one under that name carries the OID this run gave it; leaves anything else alone. */
async function dropDatabase(name: string): Promise<void> {
  const oid = reserved.get(name);
  if (oid === undefined) return;
  const [row] = (await admin.unsafe(`select oid::bigint as oid from pg_database where datname = '${name}'`)) as { oid: number | string }[];
  if (!row) {
    reserved.delete(name);
    return;
  }
  if (Number(row.oid) !== oid) {
    reserved.delete(name);
    leftAlone.push(name);
    return;
  }
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  reserved.delete(name);
}

/** Committed plus rolled-back transactions Postgres counts for a database, read once no session is left in it. */
async function transactionsIn(name: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = (await admin.unsafe(
      `select numbackends::int as backends, (xact_commit + xact_rollback)::bigint as xacts from pg_stat_database where datname = '${name}'`,
    )) as { backends: number; xacts: string | number }[];
    if (row && row.backends === 0) return Number(row.xacts);
    await Bun.sleep(100);
  }
  throw new Error(`${name} still has sessions open after its suite ended`);
}

const sameList = (left: string[], right: string[]) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

try {
  const { databaseSuiteProblems } = (await import(join(app, "scripts/modules/db-suites.ts"))) as {
    databaseSuiteProblems: (source: string) => string[];
  };
  for (const suite of suites) {
    for (const problem of databaseSuiteProblems(readFileSync(join(repo, suite), "utf8"))) problems.push(`${suite}: ${problem}`);
  }
  if (problems.length > 0) throw new Error("database suites without the shape scripts/modules/db-suites.ts requires");

  const template = `${runId}_template`;
  await createDatabase(template);

  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of DATABASE_KEYS) delete baseEnv[key];
  for (const key of Object.keys(baseEnv)) if (key.endsWith("_TEST_DATABASE_URL")) delete baseEnv[key];
  baseEnv.RAVI_CONSOLE_DISABLE_LOCAL_DB_FALLBACK = "true";

  const migrated = await run([process.execPath, "x", "drizzle-kit", "migrate"], { ...baseEnv, DATABASE_URL: urlFor(template) });
  if (migrated !== 0) throw new Error(`drizzle-kit migrate exited with ${migrated}`);
  const journal = JSON.parse(readFileSync(join(app, "drizzle/meta/_journal.json"), "utf8")) as { entries: unknown[] };
  const fresh = new SQL(urlFor(template));
  try {
    const [row] = (await fresh.unsafe("select count(*)::int as n from drizzle.__drizzle_migrations")) as { n: number }[];
    if (row?.n !== journal.entries.length) throw new Error(`${row?.n ?? 0} migrations applied, the journal lists ${journal.entries.length}`);
  } finally {
    await fresh.close();
  }

  const written: Record<string, SuiteExpectation> = {};
  let total = 0;
  for (const [index, suite] of suites.entries()) {
    const name = `${runId}_${index}`;
    await createDatabase(name, template);
    const env: Record<string, string | undefined> = { ...baseEnv, DATABASE_URL: urlFor(name) };
    for (const gate of gates) env[gate] = urlFor(name);
    const junit = join(out, `junit-${index}.xml`);
    const probe = join(out, `probe-${index}.json`);
    env.CONSOLE_DB_PROBE_OUT = probe;
    const code = await run(
      [process.execPath, "test", "--no-env-file", "--preload", PROBE, "--reporter=junit", `--reporter-outfile=${junit}`, `./${suite.slice("apps/console/".length)}`],
      env,
    );
    if (code !== 0) problems.push(`${suite}: bun test exited with ${code}`);
    if (!existsSync(junit)) {
      problems.push(`${suite}: bun test wrote no report`);
      continue;
    }
    const cases = parseJunit(readFileSync(junit, "utf8"));
    // No skip is expected: a skipped database test means its gate was not set.
    problems.push(...junitProblems(cases, [suite], []));
    const passed = cases.filter((entry) => entry.status === "passed").length;
    total += passed;
    if (suite === OPERATOR_SUITE && passed < OPERATOR_MIN_PASSED) {
      problems.push(`${OPERATOR_SUITE}: ${passed} passed, expected at least ${OPERATOR_MIN_PASSED}`);
    }

    // The probe records one count per test, in the order the tests ran, which is the order of the report.
    const counts = existsSync(probe) ? (JSON.parse(readFileSync(probe, "utf8")) as number[]) : null;
    let withoutQueries: string[] = [];
    if (!counts) problems.push(`${suite}: the query probe wrote nothing`);
    else if (counts.length !== cases.length) problems.push(`${suite}: the query probe saw ${counts.length} tests, the report has ${cases.length}`);
    else withoutQueries = cases.filter((_, at) => counts[at] === 0).map((entry) => `${entry.classname} > ${entry.name}`);

    if (writeExpected) {
      written[suite] = { cases: passed, casesWithoutQueries: [...withoutQueries].sort() };
    } else {
      const want = expected[suite]!;
      if (passed !== want.cases) problems.push(`${suite}: ${passed} passed, ${listName} expects ${want.cases}`);
      if (counts && counts.length === cases.length && !sameList(withoutQueries, want.casesWithoutQueries)) {
        for (const name of withoutQueries.filter((entry) => !want.casesWithoutQueries.includes(entry))) {
          problems.push(`${suite}: "${name}" passed without sending a query to the database`);
        }
        for (const name of want.casesWithoutQueries.filter((entry) => !withoutQueries.includes(entry))) {
          problems.push(`${suite}: "${name}" is listed as sending no query but now sends some (update ${listName})`);
        }
      }
    }
    if ((await transactionsIn(name)) === 0) problems.push(`${suite}: passed without a single transaction in its database`);
    await dropDatabase(name);
  }
  if (writeExpected && problems.length === 0) writeFileSync(EXPECTED_FILE, `${JSON.stringify(written, null, 2)}\n`);
  summary = `test-console-db: ${suites.length} suites, each in its own database, ${total} tests passed as listed, every case that should reach the database did, ${gates.size} gates set, none skipped, databases dropped`;
} catch (error) {
  if (!(error instanceof Stopped)) problems.push(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(out, { recursive: true, force: true });
  for (const name of [...reserved.keys()].reverse()) {
    try {
      await dropDatabase(name);
    } catch (error) {
      problems.push(`could not drop ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await admin.close();
}
if (leftAlone.length > 0) problems.push(`left alone, not created by this run: ${leftAlone.join(", ")}`);
if (stoppedBy) {
  console.error(`test-console-db: stopped by ${stoppedBy}; stopped its bun test and dropped every database it created${problems.length > 0 ? `; ${problems.join("; ")}` : ""}`);
  process.exit(143);
}
if (problems.length > 0) fail(problems.join("; "));
console.log(writeExpected ? `test-console-db: wrote ${relative(repo, EXPECTED_FILE)} (${suites.length} suites)` : summary);
