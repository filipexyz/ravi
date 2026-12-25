/**
 * Runs the Console tests that read files through `process.cwd()` from the Console root (apps/console), where they
 * were written to run. CI runs every other Console test from the repository root (`test:console`); from there these
 * three resolve paths that do not exist. `src/ci/test-discovery.ts` lists the same files under this script, and its
 * test checks that the script still names each one.
 *
 * Fails closed: a missing file, a non-zero exit of `bun test`, or a JUnit report that is not exactly the three files with
 * at least one test passing in each, no failure, no `todo` and no skip but the one named in EXPECTED_SKIPS. That one is
 * the parity test of handlers.test.ts, which regenerates a fixture only when UPDATE_OPERATIONS_PARITY=1; this script
 * clears that variable so CI never rewrites the fixture, and refuses the run if that test ran, went missing, or another
 * test was skipped in its place.
 */
import { spawnSync } from "bun";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type ExpectedSkip, junitProblems, parseJunit } from "./console-junit.js";

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const app = join(repo, "apps/console");
const files = [
  "apps/console/src/server/console/bug-report-follow.test.ts",
  "apps/console/src/server/console/operations/handlers.test.ts",
  "apps/console/src/server/mcp/scopes.test.ts",
];
const EXPECTED_SKIPS: ExpectedSkip[] = [
  {
    file: "apps/console/src/server/console/operations/handlers.test.ts",
    classname: "the operations of this distribution are the ones of main before they were contributed",
    name: "regenerates the fixture from the cloud root",
  },
];

for (const file of files) {
  if (!existsSync(join(repo, file))) {
    console.error(`test-console-cwd: ${file} does not exist; update this script and src/ci/test-discovery.ts`);
    process.exit(1);
  }
}

const relative = files.map((file) => `./${file.slice("apps/console/".length)}`);
const env: Record<string, string | undefined> = { ...process.env };
delete env.UPDATE_OPERATIONS_PARITY;
const out = mkdtempSync(join(tmpdir(), "console-cwd-tests-"));
const junit = join(out, "junit.xml");
let problems: string[] = [];
try {
  const child = spawnSync([process.execPath, "test", "--no-env-file", "--reporter=junit", `--reporter-outfile=${junit}`, ...relative], {
    cwd: app,
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  if (child.exitCode !== 0) problems.push(`bun test exited with ${child.exitCode}`);
  if (!existsSync(junit)) problems.push("bun test wrote no report");
  else problems.push(...junitProblems(parseJunit(readFileSync(junit, "utf8")), files, EXPECTED_SKIPS));
} catch (error) {
  problems = [...problems, `could not read the report: ${error instanceof Error ? error.message : String(error)}`];
} finally {
  rmSync(out, { recursive: true, force: true });
}
if (problems.length > 0) {
  console.error(`test-console-cwd: ${problems.join("; ")}`);
  process.exit(1);
}
console.log(`test-console-cwd: ${files.length} files, each with a passing test; no failure, no todo, only the expected skip`);
