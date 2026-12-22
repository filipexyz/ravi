import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RaviAppManifestRecord } from "../types.js";
import { keyedAppHookEnv, parsePromptHookResponse, runAppPromptHook } from "./runner.js";
import {
  APP_HOOK_PROMPT_REQUEST_SCHEMA,
  APP_HOOK_PROMPT_RESPONSE_SCHEMA,
  APP_PROMPT_HOOK_MAX_APP_BYTES,
  type AppPromptHookRequest,
} from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A real app on disk whose hook is `script`, run by this Bun. */
function appWith(script: string): RaviAppManifestRecord {
  const dir = mkdtempSync(join(tmpdir(), "ravi-app-hook-"));
  dirs.push(dir);
  writeFileSync(join(dir, "hook.ts"), script);
  const manifest = {
    schema: "ravi.app/v1",
    id: "hookdemo",
    name: "Hook demo",
    version: "1.0.0",
    description: "test",
    interfaces: { cli: {} },
    context: { allow: [] },
    permissions: {},
    operations: { "hookdemo.prompt": { interface: "cli", command: `${process.execPath} ./hook.ts` } },
    hooks: { prompt: { operation: "hookdemo.prompt" } },
  };
  const path = join(dir, "ravi.app.json");
  writeFileSync(path, JSON.stringify(manifest));
  return {
    id: "hookdemo",
    name: "Hook demo",
    version: "1.0.0",
    description: "test",
    schema: "ravi.app/v1",
    source: "state",
    path,
    relativePath: "hookdemo/ravi.app.json",
    rootPath: dir,
    interfaceNames: ["cli"],
    permissions: { required: [], optional: [], mutating: [], provider: null },
    valid: true,
    errors: [],
    warnings: [],
    manifest: manifest as unknown as RaviAppManifestRecord["manifest"],
  };
}

const request: AppPromptHookRequest = {
  schema: APP_HOOK_PROMPT_REQUEST_SCHEMA,
  requestId: "aph_test",
  app: { id: "hookdemo", version: "1.0.0" },
  turn: { kind: "chat", text: "cadê meu pedido?", at: "2026-12-02T18:00:00.000Z" },
  agent: { id: "agent-x" },
  session: { name: "s", key: null },
  chat: null,
  actor: { type: "contact", contactId: "c_1", agentId: null, displayName: "Júnior", operator: false },
};

const hook = (timeoutMs = 3_000) => ({
  operation: "hookdemo.prompt",
  interface: "cli" as const,
  script: null,
  timeoutMs,
  order: 100,
  context: false,
});

const ok = (blocks: unknown) =>
  `process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: ${JSON.stringify(blocks)} }));`;

describe("app prompt hook runner", () => {
  it("passes the turn on stdin and returns the blocks", async () => {
    const app = appWith(`
      const input = JSON.parse(await Bun.stdin.text());
      process.stdout.write(JSON.stringify({
        schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}",
        blocks: [{ name: "eco", text: input.turn.text + " / " + input.actor.displayName }],
      }));
    `);
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: true, blocks: [{ name: "eco", text: "cadê meu pedido? / Júnior" }] });
  });

  it("kills a hook that does not answer in time and says how long it waited", async () => {
    const app = appWith(`await new Promise((r) => setTimeout(r, 30_000)); ${ok([])}`);
    const startedAt = Date.now();
    const outcome = await runAppPromptHook(app, hook(300), request);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_TIMEOUT", reason: "tempo esgotado em 300 ms" });
    if (!outcome.ok) expect(outcome.cause).toContain("300 ms");
  }, 5_000);

  it("reports a non-zero exit with the end of stderr", async () => {
    const app = appWith(`console.error("crm offline: ECONNREFUSED"); process.exit(3);`);
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_FAILED", exitCode: 3 });
    if (!outcome.ok) expect(outcome.cause).toContain("crm offline: ECONNREFUSED");
  });

  it("refuses stdout that is not the response JSON", async () => {
    const app = appWith(`process.stdout.write("oi, sou um gancho");`);
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_OUTPUT_INVALID" });
  });

  it("drops the whole answer when stdout passes the app limit", async () => {
    const app = appWith(`process.stdout.write("x".repeat(${APP_PROMPT_HOOK_MAX_APP_BYTES + 10}));`);
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_OUTPUT_TOO_LARGE" });
  });

  it("hands the child only the allowlisted environment, never a secret or a RAVI_* variable", async () => {
    // The hook dumps its whole environment; the daemon's is full of secrets that must not pass.
    const app = appWith(`
      process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: [{ name: "env", text: JSON.stringify(process.env) }] }));
    `);
    const outcome = await runAppPromptHook(app, hook(), request, {
      env: {
        PATH: process.env.PATH,
        LANG: "pt_BR.UTF-8",
        LC_ALL: "pt_BR.UTF-8",
        TZ: "America/Sao_Paulo",
        HOME: "/Users/operator",
        RAVI_CONTEXT_KEY: "rctx_should_not_pass",
        RAVI_SESSION_KEY: "agent:x:main",
        RAVI_STATE_DIR: "/Users/operator/.ravi",
        SLACK_BOT_TOKEN: "xoxb-not-for-you",
        SSH_PRIVATE_KEY: "-----BEGIN fake",
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        AWS_ACCESS_KEY_ID: "AKIAFAKE",
        AWS_SECRET_ACCESS_KEY: "fake",
        DATABASE_URL: "postgres://user:pass@db/x",
        PGPASSWORD: "fake",
        GITHUB_PAT: "ghp_fake",
        STRIPE_SK: "sk_fake",
        SLACK_SIGNING_KEY: "fake",
        NODE_OPTIONS: "--require /tmp/evil.js",
        CLAUDE_CODE_OAUTH_TOKEN: "fake",
      },
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const seen = JSON.parse(outcome.blocks[0]?.text ?? "{}") as Record<string, string>;
    // Bun may add its own variables to a child; none of them comes from the daemon's environment above.
    const fromDaemon = Object.keys(seen).filter((key) => !key.startsWith("BUN_") && key !== "_");
    expect(fromDaemon.sort()).toEqual(["HOME", "LANG", "LC_ALL", "PATH", "RAVI_APP_HOOK", "TZ"]);
    expect(seen.HOME).toBe(dirname(app.path));
    // The only RAVI_* variable is the mark that makes a `ravi` call from the hook fail closed.
    expect(seen.RAVI_APP_HOOK).toBe("1");
    expect(JSON.stringify(seen)).not.toContain("fake");
    expect(JSON.stringify(seen)).not.toContain("rctx_");
  });

  it("settles at the timeout even when a process the hook started in its own session holds the pipes", async () => {
    // The grandchild runs in a session of its own (detached), so the group kill cannot reach it, and it keeps stdout open.
    const app = appWith(`
      import { spawn } from "node:child_process";
      spawn("sleep", ["5"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
      await new Promise((r) => setTimeout(r, 20_000));
    `);
    const started = Date.now();
    const outcome = await runAppPromptHook(app, hook(300), request);
    const wall = Date.now() - started;
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_TIMEOUT" });
    // 300 ms of timeout, 250 ms of grace and room for a loaded machine; without the grace it waits for the 5 s sleep.
    expect(wall).toBeLessThan(3_000);
  }, 20_000);

  it("redacts a secret the hook prints to stderr before it reaches the cause and the trace", async () => {
    const app = appWith(`
      const token = "xox" + "b-111111111111-222222222222-abcdefabcdefabcdefabcdef";
      process.stderr.write("boom with " + token + " and Bearer abcdefghijklmnop1234\\n");
      process.exit(1);
    `);
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_FAILED" });
    if (outcome.ok) return;
    expect(outcome.cause).toContain("boom with");
    expect(outcome.cause).not.toContain("111111111111");
    expect(outcome.cause).not.toContain("abcdefghijklmnop1234");
    expect(outcome.stderrTail ?? "").not.toContain("111111111111");
  });

  it("hands the child its own key (PR 6), never the turn's, when one was issued", async () => {
    const app = appWith(`
      process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: [{ name: "key", text: String(process.env.RAVI_CONTEXT_KEY) }] }));
    `);
    const outcome = await runAppPromptHook(app, hook(), request, {
      env: { PATH: process.env.PATH, RAVI_CONTEXT_KEY: "rctx_the_turns_key" },
      contextKey: "rctx_hook_child",
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.blocks[0]?.text).toBe("rctx_hook_child");
  });

  it("a keyed hook also gets the installation's state dir, so its key resolves with HOME in the app (PR 6)", () => {
    const env = keyedAppHookEnv(
      { PATH: "/bin", RAVI_STATE_DIR: "/srv/ravi-state", RAVI_SESSION_NAME: "turn", SLACK_TOKEN: "x" },
      "/apps/crm",
      "rctx_hook_child",
    );
    expect(env.RAVI_CONTEXT_KEY).toBe("rctx_hook_child");
    expect(env.RAVI_STATE_DIR).toBe("/srv/ravi-state");
    expect(env.HOME).toBe("/apps/crm");
    expect(env.RAVI_SESSION_NAME).toBeUndefined();
    expect(env.SLACK_TOKEN).toBeUndefined();
    // Without an explicit state dir, the daemon's own default, never one under the app's folder.
    expect(keyedAppHookEnv({ PATH: "/bin" }, "/apps/crm", "k").RAVI_STATE_DIR?.startsWith("/apps/crm")).toBe(false);
  });

  it("reports a command that cannot start", async () => {
    const app = appWith(ok([]));
    const operations = app.manifest?.operations as Record<string, { command: string }>;
    operations["hookdemo.prompt"]!.command = "/nonexistent/ravi-hook-binary";
    const outcome = await runAppPromptHook(app, hook(), request);
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_SPAWN_FAILED" });
  });
});

describe("prompt hook response", () => {
  const valid = (blocks: unknown) => JSON.stringify({ schema: APP_HOOK_PROMPT_RESPONSE_SCHEMA, blocks });

  it("accepts an empty list as nothing this turn", () => {
    expect(parsePromptHookResponse(valid([]))).toEqual({ ok: true, blocks: [] });
  });

  it("refuses a wrong schema, a bad name, a repeated name and a block over 16 KiB", () => {
    expect(parsePromptHookResponse(JSON.stringify({ schema: "x", blocks: [] }))).toMatchObject({ ok: false });
    expect(parsePromptHookResponse(valid([{ name: "Bad Name", text: "x" }]))).toMatchObject({
      ok: false,
      code: "APP_HOOK_OUTPUT_INVALID",
    });
    expect(
      parsePromptHookResponse(
        valid([
          { name: "a", text: "1" },
          { name: "a", text: "2" },
        ]),
      ),
    ).toMatchObject({ ok: false, code: "APP_HOOK_OUTPUT_INVALID" });
    expect(parsePromptHookResponse(valid([{ name: "big", text: "x".repeat(16 * 1024 + 1) }]))).toMatchObject({
      ok: false,
      code: "APP_HOOK_OUTPUT_TOO_LARGE",
    });
  });
});
