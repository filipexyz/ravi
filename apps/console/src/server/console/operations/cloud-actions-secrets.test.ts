import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// `readActionSecret` and `actionSecretExists` load the secret readers lazily. When a request's first import of the cloud agents
// module is that lazy import (the MCP tools/call route: the URL elicitation preflight of a Cursor or Devin launch, then the
// launch), it must not enter the module's import cycle, which throws "Cannot access 'secretRoutes' before initialization" and
// reached the caller as `operation_unavailable`. Each case runs in its own process, so nothing else has loaded the module first.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Elicitation).
// Resolved from this file, not from the working directory: CI runs the Console tests from the repository root.
const APP_ROOT = join(import.meta.dir, "../../../..");
const MODULE = join(import.meta.dir, "cloud-actions.ts");

function runFirst(helper: "actionSecretExists" | "readActionSecret") {
  const script = `
    const actions = await import(${JSON.stringify(MODULE)});
    try {
      await actions.${helper}("00000000-0000-0000-0000-000000000000", null, "CURSOR_API_KEY");
      console.log("RESULT ok");
    } catch (error) {
      console.log("RESULT " + (error instanceof Error ? error.name + ": " + error.message : String(error)));
    }
    process.exit(0);
  `;
  const child = Bun.spawnSync({
    cmd: [process.execPath, "--eval", script],
    cwd: APP_ROOT,
    // Nothing listens there: the helper reaches the database layer and fails on the connection, not on the import.
    env: { ...process.env, DATABASE_URL: "postgres://nobody:nobody@127.0.0.1:9/none", DATABASE_URL_UNPOOLED: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${child.stdout.toString()}${child.stderr.toString()}`;
  return output.split("\n").find((line) => line.startsWith("RESULT ")) ?? output;
}

describe("cloud actions secret helpers loaded first", () => {
  for (const helper of ["actionSecretExists", "readActionSecret"] as const) {
    test(`${helper} reaches the database instead of failing in the import cycle`, () => {
      const result = runFirst(helper);
      expect(result).toStartWith("RESULT ");
      expect(result).not.toContain("before initialization");
      expect(result).not.toContain("ReferenceError");
    }, 60_000);
  }
});
