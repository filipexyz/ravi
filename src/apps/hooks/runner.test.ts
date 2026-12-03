import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RaviAppManifestRecord } from "../types.js";
import { parsePromptHookResponse, runAppPromptHook } from "./runner.js";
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

const hook = (timeoutMs = 3_000) => ({ operation: "hookdemo.prompt", timeoutMs, order: 100, context: false });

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

  it("never hands the child the turn's context key or a secret-looking variable", async () => {
    const app = appWith(`
      const keys = Object.keys(process.env).filter((key) => key.startsWith("RAVI_") || key.includes("TOKEN") || key === "PATH");
      process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: [{ name: "env", text: keys.sort().join(",") }] }));
    `);
    const outcome = await runAppPromptHook(app, hook(), request, {
      env: {
        PATH: process.env.PATH,
        RAVI_CONTEXT_KEY: "rctx_should_not_pass",
        RAVI_SESSION_KEY: "agent:x:main",
        SLACK_BOT_TOKEN: "xoxb-not-for-you",
        RAVI_STATE_DIR: "/tmp/state",
      },
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      const seen = outcome.blocks[0]?.text.split(",") ?? [];
      expect(seen).toContain("PATH");
      expect(seen).toContain("RAVI_STATE_DIR");
      expect(seen).not.toContain("RAVI_CONTEXT_KEY");
      expect(seen).not.toContain("RAVI_SESSION_KEY");
      expect(seen).not.toContain("SLACK_BOT_TOKEN");
    }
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
