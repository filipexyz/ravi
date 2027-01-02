import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// The launcher of `managed-console-router.parity.ts`, the two tests that call the real root Console router for the
// managed runtime's forms. That file replaces modules with `mock.module`, which outlives the file in a shared `bun test`
// process, so it has no ".test." in its name and runs here in a process of its own. This launcher is a normal test file,
// so the command that runs the managed runtime's tests (`test:console` in the cloud job) runs it, and a parity failure
// fails that job instead of a suite nobody runs.
describe("router parity of the managed runtime, in its own process", () => {
  test("both parity tests run and pass", async () => {
    const run = Bun.spawn([process.execPath, "test", "./src/server/console/managed-console-router.parity.ts"], {
      // Resolved from this file and run from the Console root, so it works from the repository root too (where CI runs it).
      cwd: join(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DATABASE_URL: "postgres://parity:parity@127.0.0.1:1/parity" },
    });
    const [code, out, err] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    const output = out + err;
    expect(code, output).toBe(0);
    // Exactly the two tests of the file: a renamed or emptied suite that runs nothing exits 0 too.
    expect(output).toMatch(/\b2 pass\b/);
    expect(output).toMatch(/\b0 fail\b/);
  }, 60000);
});
