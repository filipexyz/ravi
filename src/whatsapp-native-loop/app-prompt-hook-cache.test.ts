import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { disableAppHooks, enableAppHook } from "../apps/hooks/bindings.js";
import { resolvePromptHookTarget } from "../apps/hooks/owner-command.js";
import { APP_HOOK_PROMPT_RESPONSE_SCHEMA } from "../apps/hooks/types.js";
import { getDb } from "../router/router-db.js";
import { FullLoop, startTestNats, type TestNats } from "./harness.js";

/**
 * The cache and the "same as last turn" line of the app prompt hook (spec apps/hooks) on real turns: the real session
 * dispatcher, a real CLI child as the hook and the deterministic agent. The app asks for `cache: { scope: "chat" }`:
 * the second turn must not call the app and must still carry the block, and the hook is called again once its hooks
 * were switched off and on. The trace says `miss` then `hit`.
 *
 * Every call of the hook appends to `calls.log`, so the test can prove the app was not called.
 */

const OWNER_PN = "5500000000302";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const APP = "cachedemo";
const BLOCK_TEXT = "REGRA-CACHEADA-DO-APP";

let nats: TestNats;
let loop: FullLoop;
let appDir = "";
let seq = 0;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

function writeHookApp(stateDir: string): string {
  const dir = join(stateDir, "apps", APP);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "hook.ts"),
    `
import { appendFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(new URL("./calls.log", import.meta.url), input.turn.text + "\\n");
process.stdout.write(JSON.stringify({
  schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}",
  blocks: [{ name: "regras", text: "${BLOCK_TEXT}" }],
  cache: { scope: "chat", ttlSec: 300 },
}));
`,
  );
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: APP,
      name: "Cache demo",
      version: "1.0.0",
      description: "Prompt hook with a cache, used by the full-loop test",
      interfaces: { cli: { command: `${process.execPath} ./hook.ts` } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${APP}.hooks.prompt`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
      hooks: { prompt: { operation: `${APP}.hooks.prompt`, timeoutMs: 5000 } },
      health: {},
    }),
  );
  return dir;
}

function calls(): string[] {
  const path = join(appDir, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

async function dm(text: string): Promise<void> {
  const messageId = `3EB0CACH${String(++seq).padStart(6, "0")}`;
  const eventId = loop.server.emitMessage({
    instance: loop.line.instance,
    chat: OWNER,
    sender: { jid: OWNER, pn: OWNER },
    messageId,
    pushName: "Owner",
    addressingMode: "pn",
    body: { type: "text", text },
  });
  await loop.server.waitFor(`the ack of ${messageId}`, () => loop.server.acksFor(eventId).length > 0);
}

async function seenWith(marker: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = loop.agent.seen.filter((prompt) => prompt.content.includes(marker));
    if (seen.length > 0) return seen;
    if (Date.now() > deadline) throw new Error(`the agent never saw ${marker}`);
    await sleep(50);
  }
}

function hookEvents(): Array<{ status: string; payload: Record<string, unknown> }> {
  const rows = getDb()
    .prepare("SELECT status, payload_json FROM session_events WHERE event_type = 'apps.prompt_hook' ORDER BY id")
    .all() as Array<{ status: string; payload_json: string | null }>;
  return rows.map((row) => ({ status: row.status, payload: JSON.parse(row.payload_json ?? "{}") }));
}

/** Switches the hook on the way `ravi apps hooks on` does: pinned to the manifest and command on disk now. */
function switchOn(agentId: string): void {
  const target = resolvePromptHookTarget(APP, agentId);
  enableAppHook({
    appId: APP,
    agentId,
    hook: "prompt",
    enabledBy: "operator",
    manifestSha256: target.manifestSha256,
    command: target.command,
  });
}

beforeAll(async () => {
  nats = await startTestNats();
  loop = new FullLoop(nats);
  await loop.start((booted) => {
    appDir = writeHookApp(booted.stateDir);
    switchOn(booted.line.agentId);
  });
}, 180_000);

afterAll(async () => {
  await loop?.stop();
  await nats?.stop();
}, 60_000);

describe("app prompt hook cache on real turns", () => {
  it("calls the app once, then serves the cached block to the same chat without calling it", async () => {
    await dm("CACHE um");
    const [first] = await seenWith("CACHE um");
    expect(first!.content).toContain(BLOCK_TEXT);
    expect(calls()).toHaveLength(1);
    expect(hookEvents().at(-1)?.payload).toMatchObject({ app: APP, cache: "miss" });

    await dm("CACHE dois");
    const [second] = await seenWith("CACHE dois");
    expect(second!.content).toContain(BLOCK_TEXT);
    // The app was not called again: the core served the answer it kept.
    expect(calls()).toHaveLength(1);
    expect(hookEvents().at(-1)?.payload).toMatchObject({ app: APP, cache: "hit" });
  }, 90_000);

  it("sends one line instead of the text when the live runtime already read the block", async () => {
    await dm("CACHE dois-b");
    const [third] = await seenWith("CACHE dois-b");
    expect(third!.content).toMatch(/\[app cachedemo\/regras [0-9a-f]{16}\] \(igual ao turno anterior\)/);
    expect(third!.content).not.toContain(BLOCK_TEXT);
    expect(hookEvents().at(-1)?.payload).toMatchObject({ cache: "hit", collapsed: ["cachedemo/regras"] });
    expect(calls()).toHaveLength(1);
  }, 90_000);

  it("asks the app again once its hook was switched off and on", async () => {
    disableAppHooks({ appId: APP, agentId: loop.line.agentId });
    switchOn(loop.line.agentId);
    await dm("CACHE tres");
    const [third] = await seenWith("CACHE tres");
    // Switching the hook off and on starts from nothing: the text goes whole again.
    expect(third!.content).toContain(BLOCK_TEXT);
    expect(calls()).toHaveLength(2);
    expect(hookEvents().at(-1)?.payload).toMatchObject({ cache: "miss" });
  }, 90_000);
});
