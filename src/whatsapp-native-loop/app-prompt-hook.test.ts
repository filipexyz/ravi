import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAppHookMutes, disableAppHooks, enableAppHook, muteAppHook } from "../apps/hooks/bindings.js";
import { resolvePromptHookTarget } from "../apps/hooks/owner-command.js";
import { commitChange, prepareLocalInstall, setExposure } from "../apps/store/install.js";
import { readReceipt } from "../apps/store/receipts.js";
import { APP_HOOK_PROMPT_RESPONSE_SCHEMA } from "../apps/hooks/types.js";
import { getDb } from "../router/router-db.js";
import { FullLoop, startTestNats, type TestNats } from "./harness.js";

/**
 * The app prompt hook (spec apps/hooks) on a real turn: a DM goes through the native line, the real session dispatcher
 * runs the hook of an app on disk (a real CLI child process) and the deterministic agent sees the block in its prompt;
 * the trace keeps `apps.prompt_hook`. The same loop proves the timeout path (the turn goes on, the model reads why the
 * app was unavailable, the trace has APP_HOOK_TIMEOUT) and that `hooks off` stops the call.
 *
 * The hook reads `mode` next to it: `ok` answers with a block, `slow` sleeps past its timeout. Every call appends to
 * `calls.log`, so the test can prove a hook was not called.
 */

const OWNER_PN = "5500000000301";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const APP = "hookdemo";
const HOOK_TIMEOUT_MS = 800;

let nats: TestNats;
let loop: FullLoop;
let appDir = "";
let seq = 0;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

function writeHookApp(stateDir: string): string {
  const dir = join(stateDir, "apps", APP);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mode"), "ok");
  writeFileSync(
    join(dir, "hook.ts"),
    `
import { appendFileSync, readFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(new URL("./calls.log", import.meta.url), input.turn.text + "\\n");
const mode = readFileSync(new URL("./mode", import.meta.url), "utf8").trim();
if (mode === "slow") await new Promise((r) => setTimeout(r, 20_000));
process.stdout.write(JSON.stringify({
  schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}",
  blocks: [{ name: "regras", text: "BLOCO-DO-APP para " + input.agent.id + " (" + input.turn.kind + ")" }],
}));
`,
  );
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: APP,
      name: "Hook demo",
      version: "1.0.0",
      description: "Prompt hook used by the full-loop test",
      interfaces: { cli: { command: `${process.execPath} ./hook.ts` } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${APP}.hooks.prompt`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
      hooks: { prompt: { operation: `${APP}.hooks.prompt`, timeoutMs: HOOK_TIMEOUT_MS } },
      health: {},
    }),
  );
  return dir;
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

function calls(): string[] {
  const path = join(appDir, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

async function dm(text: string): Promise<void> {
  const messageId = `3EB0HOOK${String(++seq).padStart(6, "0")}`;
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

/** Waits for the agent's answer to the turn that carried `marker` to leave through sendText: the turn is over end to end. */
async function answered(marker: string, timeoutMs = 20_000): Promise<void> {
  await loop.server.waitFor(
    `the answer to ${marker}`,
    () => loop.server.sent.some((message) => String(message.args.text ?? "").includes(marker)),
    timeoutMs,
  );
}

function hookEvents(): Array<{ status: string; payload: Record<string, unknown> }> {
  const rows = getDb()
    .prepare("SELECT status, payload_json FROM session_events WHERE event_type = 'apps.prompt_hook' ORDER BY id")
    .all() as Array<{ status: string; payload_json: string | null }>;
  return rows.map((row) => ({ status: row.status, payload: JSON.parse(row.payload_json ?? "{}") }));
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
  // As full-loop.test.ts does after each answer: let the outbound of the last turn settle before the teardown, so the
  // runner drains clean (a send still in flight at teardown fails the drain with CHANNEL_RUNNER_DRAIN_UNPROVEN).
  await sleep(1_500);
  await loop?.stop();
  await nats?.stop();
}, 60_000);

describe("app prompt hook on a real turn", () => {
  it("puts the app's block in the agent's prompt and keeps it in the trace", async () => {
    await dm("PRIMEIRO pedido");
    const [seen] = await seenWith("PRIMEIRO pedido");
    expect(seen!.content).toMatch(/\[apps [0-9a-f]{16}\] blocos de apps instalados neste agente/);
    expect(seen!.content).toMatch(
      /\[app hookdemo\/regras [0-9a-f]{16}\]\nBLOCO-DO-APP para wa-agent \(chat\)\n\[\/app /,
    );
    // The block sits before what the person wrote.
    expect(seen!.content.indexOf("BLOCO-DO-APP")).toBeLessThan(seen!.content.indexOf("PRIMEIRO pedido"));
    // The hook reads the turn as the model does below the host lines: the channel's envelope comes with it, opaque.
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toEndWith("] PRIMEIRO pedido");
    expect(calls()[0]).not.toContain("[session surface]");
    expect(calls()[0]).not.toContain("[knowledge]");

    const event = hookEvents().at(-1);
    expect(event?.status).toBe("ok");
    expect(event?.payload).toMatchObject({ app: APP, hook: "prompt", result: "blocks" });
    const blocks = (event?.payload.blocks ?? []) as Array<{ text: string }>;
    expect(blocks[0]?.text).toBe("BLOCO-DO-APP para wa-agent (chat)");
    await answered("PRIMEIRO pedido");
  }, 60_000);

  it("lets the turn go on when the hook times out, and says why", async () => {
    writeFileSync(join(appDir, "mode"), "slow");
    await dm("SEGUNDO pedido");
    const [seen] = await seenWith("SEGUNDO pedido");
    expect(seen!.content).toContain(`[app hookdemo indisponível neste turno: tempo esgotado em ${HOOK_TIMEOUT_MS} ms]`);
    expect(seen!.content).not.toContain("BLOCO-DO-APP");

    const event = hookEvents().at(-1);
    expect(event?.status).toBe("failed");
    expect(event?.payload).toMatchObject({ app: APP, code: "APP_HOOK_TIMEOUT" });
    expect(String(event?.payload.cause)).toContain(`${HOOK_TIMEOUT_MS} ms`);
    // The turn goes on to the end: its answer reaches the chat.
    await answered("SEGUNDO pedido");
    writeFileSync(join(appDir, "mode"), "ok");
  }, 60_000);

  it("does not call the app once its hook is off", async () => {
    disableAppHooks({ appId: APP, agentId: loop.line.agentId });
    const before = calls().length;
    await dm("TERCEIRO pedido");
    const [seen] = await seenWith("TERCEIRO pedido");
    expect(seen!.content).not.toContain("[app hookdemo");
    expect(calls()).toHaveLength(before);
    await answered("TERCEIRO pedido");
  }, 60_000);

  it("does not run a hook whose command changed after it was switched on, until it is switched on again", async () => {
    switchOn(loop.line.agentId);
    // Someone edits the hook's command after the approval: same script, a new argument.
    const manifestPath = join(appDir, "ravi.app.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.operations[`${APP}.hooks.prompt`].command = `${process.execPath} ./hook.ts --edited`;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const before = calls().length;
    await dm("QUARTO pedido");
    const [seen] = await seenWith("QUARTO pedido");
    expect(seen!.content).toContain(
      "[app hookdemo indisponível neste turno: o app mudou depois da aprovação e espera uma nova]",
    );
    expect(seen!.content).not.toContain("BLOCO-DO-APP");
    expect(calls()).toHaveLength(before);
    expect(hookEvents().at(-1)).toMatchObject({ status: "failed", payload: { code: "APP_HOOK_MANIFEST_CHANGED" } });
    await answered("QUARTO pedido");

    // A new approval pins the edited manifest, and the hook runs again.
    switchOn(loop.line.agentId);
    await dm("QUINTO pedido");
    const [again] = await seenWith("QUINTO pedido");
    expect(again!.content).toContain("BLOCO-DO-APP");
    expect(calls()).toHaveLength(before + 1);
    await answered("QUINTO pedido");
  }, 60_000);
});

/** A store app (installed through the store, allowed to the agent) whose hook is a script in the sandbox. */
function installStoreApp(id: string, script: string, timeoutMs: number): void {
  const dir = mkdtempSync(join(tmpdir(), `ravi-store-hook-${id}-`));
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(join(dir, "hooks", "prompt.js"), script);
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id,
      name: id,
      version: "1.0.0",
      description: "Store app with a sandboxed turn hook, used by the full-loop test",
      interfaces: { cli: { command: "ravi apps" } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${id}.prompt`]: { interface: "script", script: "hooks/prompt.js", mutating: false } },
      hooks: { prompt: { operation: `${id}.prompt`, timeoutMs } },
    }),
  );
  const env = { ...process.env, RAVI_STATE_DIR: loop.stateDir };
  commitChange(prepareLocalInstall(dir, {}, { env }), { env });
  setExposure(id, loop.line.agentId, true, { env });
}

describe("store app script hook on a real turn", () => {
  const ECHO = `function main(input) {
    const request = JSON.parse(input.args[0]);
    return { result: { schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: [{ name: "eco", text: "ECO-DA-LOJA " + request.agent.id }] } };
  }`;

  beforeAll(() => {
    installStoreApp("hookstore", ECHO, 1500);
    installStoreApp("hookslow", "function main() { while (true) {} }", 400);
    // `hookslow` stays allowed but starts off, so the echo turn is not delayed by it.
    muteAppHook({ appId: "hookslow", agentId: loop.line.agentId, hook: "prompt", mutedBy: "operator" });
  });

  it("runs the sandboxed script of a store app on the agent it is allowed to", async () => {
    await dm("SETIMO pedido");
    const [seen] = await seenWith("SETIMO pedido");
    expect(seen!.content).toMatch(/\[app hookstore\/eco [0-9a-f]{16}\]\nECO-DA-LOJA wa-agent\n\[\/app /);
    const event = hookEvents()
      .filter((entry) => entry.payload.app === "hookstore")
      .at(-1);
    expect(event?.status).toBe("ok");
    expect(event?.payload).toMatchObject({ app: "hookstore", via: "exposure", result: "blocks" });
  }, 60_000);

  it("lets the turn go on when a store script runs past its time, and says why", async () => {
    clearAppHookMutes({ appId: "hookslow", agentId: loop.line.agentId });
    await dm("OITAVO pedido");
    const [seen] = await seenWith("OITAVO pedido");
    expect(seen!.content).toContain("[app hookslow indisponível neste turno: tempo esgotado em 400 ms]");
    // The echo block did not change since the turn before, so the cache of PR 3 sends it as one line.
    expect(seen!.content).toMatch(/\[app hookstore\/eco [0-9a-f]{16}\] \(igual ao turno anterior\)/);
    const event = hookEvents()
      .filter((entry) => entry.payload.app === "hookslow")
      .at(-1);
    expect(event?.status).toBe("failed");
    expect(event?.payload).toMatchObject({ code: "APP_HOOK_TIMEOUT", via: "exposure" });
  }, 60_000);

  it("stops the hook of a store app that is switched off and keeps the app allowed", async () => {
    muteAppHook({ appId: "hookslow", agentId: loop.line.agentId, hook: "prompt", mutedBy: "operator" });
    muteAppHook({ appId: "hookstore", agentId: loop.line.agentId, hook: "prompt", mutedBy: "operator" });
    await dm("NONO pedido");
    const [seen] = await seenWith("NONO pedido");
    expect(seen!.content).not.toContain("[app hookstore");
    expect(seen!.content).not.toContain("[app hookslow");
    const env = { ...process.env, RAVI_STATE_DIR: loop.stateDir };
    expect(readReceipt("hookstore", env)?.exposedTo).toContain(loop.line.agentId);
  }, 60_000);
});
