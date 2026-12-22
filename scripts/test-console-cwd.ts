/**
 * Runs the Console tests that read files through `process.cwd()` from the Console root (apps/console), where they
 * were written to run. CI runs every other Console test from the repository root (`test:console`); from there these
 * four resolve paths that do not exist. `src/ci/test-discovery.ts` lists the same files under this script, and its
 * test checks that the script still names each one.
 *
 * Fails closed: a missing file, a non-zero exit of `bun test`, or a summary that does not show every file run with no
 * failure ends the script with a non-zero exit.
 */
import { spawnSync } from "bun";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const app = join(repo, "apps/console");
const files = [
  "apps/console/src/lib/auth/public-paths.test.ts",
  "apps/console/src/server/console/bug-report-follow.test.ts",
  "apps/console/src/server/console/operations/handlers.test.ts",
  "apps/console/src/server/mcp/scopes.test.ts",
];

for (const file of files) {
  if (!existsSync(join(repo, file))) {
    console.error(`test-console-cwd: ${file} does not exist; update this script and src/ci/test-discovery.ts`);
    process.exit(1);
  }
}

const relative = files.map((file) => `./${file.slice("apps/console/".length)}`);
const child = spawnSync([process.execPath, "test", "--no-env-file", ...relative], {
  cwd: app,
  stdout: "inherit",
  stderr: "pipe",
  env: process.env,
});
const stderr = child.stderr.toString();
process.stderr.write(stderr);

const count = (name: string) => Number([...stderr.matchAll(new RegExp(`^\\s*(\\d+) ${name}\\s*$`, "gm"))].at(-1)?.[1] ?? -1);
const ran = stderr.match(/^Ran (\d+) tests? across (\d+) files?\./m);
const problems: string[] = [];
if (child.exitCode !== 0) problems.push(`bun test exited with ${child.exitCode}`);
if (count("fail") !== 0) problems.push(`fail count ${count("fail")}`);
if (count("pass") < 1) problems.push("no test passed");
if (!ran || Number(ran[2]) !== files.length) problems.push(`expected ${files.length} files, summary says ${ran?.[2] ?? "nothing"}`);
if (problems.length > 0) {
  console.error(`test-console-cwd: ${problems.join("; ")}`);
  process.exit(1);
}
