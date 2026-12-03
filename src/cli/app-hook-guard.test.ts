import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAppHookEnv } from "../apps/hooks/runner.js";
import { appHookNoRaviAccessError, runsInsideAppHook, runsInsideAppHookWithoutKey } from "./app-hook-guard.js";

const CLI = join(import.meta.dir, "index.ts");

/** Runs the real CLI entry with the environment an app hook child gets (no RAVI_* but the mark, HOME in the app). */
function ravi(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
}

describe("a ravi command from inside an app hook", () => {
  const appDir = mkdtempSync(join(tmpdir(), "ravi-app-hook-guard-"));
  const hookEnv = buildAppHookEnv({ PATH: process.env.PATH, RAVI_CONTEXT_KEY: "rctx_not_for_hooks" }, appDir);

  it("fails closed before any command runs: no default credential, no operator terminal path", () => {
    // `--version` touches no state, so the mutant without the guard proves itself by printing the version.
    const run = ravi(["--version"], hookEnv);
    expect(run.status).toBe(3);
    const out = `${run.stdout}${run.stderr}`;
    expect(out).toContain("An app hook without its own context key cannot call Ravi.");
    expect(out).toContain("RAVI_APP_HOOK=1");
    expect(out).not.toMatch(/^\d+\.\d+/m);
  }, 90_000);

  it("names the refusal with a stable code", () => {
    const refusal = appHookNoRaviAccessError(["apps", "hooks", "on"]);
    expect(refusal.code).toBe("APP_HOOK_NO_RAVI_ACCESS");
    expect(refusal.exitCode).toBe(3);
    expect(runsInsideAppHook(hookEnv)).toBe(true);
    expect(runsInsideAppHook({})).toBe(false);
  });

  it("lets a hook holding its own key reach the CLI, and only that key: the runner strips any other (PR 6)", () => {
    // The turn's key in the daemon env never reaches the child; the hook's own key is added by the runner afterwards.
    expect(hookEnv.RAVI_CONTEXT_KEY).toBeUndefined();
    expect(runsInsideAppHookWithoutKey(hookEnv)).toBe(true);
    const keyed = { ...hookEnv, RAVI_CONTEXT_KEY: "rctx_hook_own" };
    expect(runsInsideAppHookWithoutKey(keyed)).toBe(false);
    const run = ravi(["--version"], keyed);
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toMatch(/^\d+\.\d+/);
  }, 90_000);

  it("leaves a CLI outside a hook alone", () => {
    const { RAVI_APP_HOOK: _mark, ...outside } = hookEnv;
    const run = ravi(["--version"], outside);
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toMatch(/^\d+\.\d+/);
  }, 90_000);
});
