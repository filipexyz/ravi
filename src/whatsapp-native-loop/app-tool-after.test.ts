import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { disableAppHooks, enableAppHook } from "../apps/hooks/bindings.js";
import { manifestFileSha256 } from "../apps/trust.js";
import { getDb } from "../router/router-db.js";
import { FullLoop, startTestNats, type TestNats } from "./harness.js";

/**
 * The app `toolAfter` hook (spec apps/hooks) on a real turn: a DM goes through the native line, the deterministic agent
 * makes a Bash call, and the real host loop hands the finished call to an app on disk (a real CLI child process). The
 * hook only observes: a slow hook never holds the answer (the owner reads it while the hook still sleeps), a hook that
 * outlives its timeout is killed and the trace says so, and `hooks off` stops the call.
 *
 * The hook reads `mode` next to it: `ok` records what it was told and ends, `slow` records it and sleeps past its
 * timeout. Every call appends to `calls.log` (the tool call as JSON, one per line).
 */

const OWNER_PN = "5500000000302";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const APP = "afterloop";
/** Long on purpose: a hook that holds the turn would hold it for seconds, and the test would see the answer late. */
const HOOK_TIMEOUT_MS = 8_000;
const BASH_OUTPUT = "RESULTADO-DA-FERRAMENTA total 0";

let nats: TestNats;
let loop: FullLoop;
let appDir = "";
let seq = 0;

/** The text the sender typed (the last line of the prompt): every answer names it, so no two answers share a prefix. */
const lastLine = (content: string) => (content.split("\n").at(-1) ?? "").replace(/^\[[^\]]*\]\s*/, "").trim();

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
appendFileSync(new URL("./calls.log", import.meta.url), JSON.stringify({ tool: input.tool, kind: input.turn.kind, hasKey: Boolean(process.env.RAVI_CONTEXT_KEY) }) + "\\n");
const mode = readFileSync(new URL("./mode", import.meta.url), "utf8").trim();
if (mode === "slow") await new Promise((r) => setTimeout(r, 30_000));
// What it answers is ignored: a big stdout is no failure.
process.stdout.write("ignored ".repeat(2000));
`,
  );
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: APP,
      name: "After loop",
      version: "1.0.0",
      description: "Tool-after hook used by the full-loop test",
      interfaces: { cli: { command: `${process.execPath} ./hook.ts` } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${APP}.hooks.after`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
      hooks: { toolAfter: { operation: `${APP}.hooks.after`, timeoutMs: HOOK_TIMEOUT_MS, match: { tools: ["Bash"] } } },
      health: {},
    }),
  );
  return dir;
}

function calls(): Array<{ tool: Record<string, any>; kind: string; hasKey: boolean }> {
  const path = join(appDir, "calls.log");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

async function dm(text: string): Promise<void> {
  const messageId = `3EB0AFTR${String(++seq).padStart(6, "0")}`;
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

async function answered(marker: string, timeoutMs = 20_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (loop.server.sentTo(OWNER).some((message) => JSON.stringify(message.args).includes(marker))) return Date.now();
    if (Date.now() > deadline) {
      const seen = loop.agent.seen.map((prompt) => prompt.content.split("\n").at(-1)).join(" | ");
      const sent = loop.server
        .sentTo(OWNER)
        .map((message) => JSON.stringify(message.args).slice(0, 120))
        .join(" | ");
      throw new Error(`the owner never read an answer with ${marker}; the agent saw [${seen}]; sent [${sent}]`);
    }
    await sleep(50);
  }
}

function afterEvents(): Array<{ status: string; payload: Record<string, unknown> }> {
  const rows = getDb()
    .prepare("SELECT status, payload_json FROM session_events WHERE event_type = 'apps.tool_after' ORDER BY id")
    .all() as Array<{ status: string; payload_json: string | null }>;
  return rows.map((row) => ({ status: row.status, payload: JSON.parse(row.payload_json ?? "{}") }));
}

async function until(what: string, test: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

beforeAll(async () => {
  nats = await startTestNats();
  loop = new FullLoop(nats);
  await loop.start((booted) => {
    appDir = writeHookApp(booted.stateDir);
    enableAppHook({
      appId: APP,
      agentId: booted.line.agentId,
      hook: "toolAfter",
      enabledBy: "operator",
      manifestSha256: manifestFileSha256(join(appDir, "ravi.app.json")),
      command: `${process.execPath} ./hook.ts`,
    });
    booted.agent.steps.push({
      marker: "RODA-A-FERRAMENTA",
      tools: [{ name: "Bash", input: { command: "ls -la" }, output: BASH_OUTPUT }],
      run: async (prompt) => `FIM ${lastLine(prompt.content)}`,
    });
    booted.agent.steps.push({
      marker: "LE-UM-ARQUIVO",
      tools: [{ name: "Read", input: { file_path: "/tmp/x" }, output: "conteudo" }],
      run: async (prompt) => `FIM ${lastLine(prompt.content)}`,
    });
  });
}, 180_000);

afterAll(async () => {
  await loop?.stop();
  await nats?.stop();
}, 60_000);

describe("app toolAfter hook on a real turn", () => {
  it("hands the finished Bash call to the app and traces it", async () => {
    await dm("RODA-A-FERRAMENTA primeiro");
    await answered("FIM RODA-A-FERRAMENTA primeiro");
    await until("the hook to record the call", () => calls().length >= 1);
    const [first] = calls();
    expect(first?.tool).toMatchObject({ name: "Bash", canonical: "Bash", isError: false });
    expect(first?.tool.input).toEqual({ command: "ls -la" });
    expect(first?.tool.output).toEqual({ text: BASH_OUTPUT, truncated: false, bytes: BASH_OUTPUT.length });
    expect(first?.kind).toBe("chat");
    // The child never gets the turn's context key.
    expect(first?.hasKey).toBe(false);

    await until("the trace of the hook", () => afterEvents().length >= 1);
    const event = afterEvents().at(-1);
    expect(event?.status).toBe("ok");
    expect(event?.payload).toMatchObject({ app: APP, hook: "toolAfter", tool: "Bash", result: "ok" });
  }, 60_000);

  it("is not called for a tool the app did not name", async () => {
    const before = calls().length;
    await dm("LE-UM-ARQUIVO segundo");
    await answered("FIM LE-UM-ARQUIVO segundo");
    await sleep(800);
    expect(calls()).toHaveLength(before);
  }, 60_000);

  it("does not hold the turn when the hook is slow, kills it at its timeout and says so in the trace", async () => {
    writeFileSync(join(appDir, "mode"), "slow");
    const before = calls().length;
    const events = afterEvents().length;
    await dm("RODA-A-FERRAMENTA terceiro");
    await answered("FIM RODA-A-FERRAMENTA terceiro", 20_000);
    // The owner has the answer while the hook (30 s of sleep, killed at 8 s) is still alive and has traced nothing: the
    // host did not wait for it. A host that waited would deliver the answer only after the hook's trace event.
    expect(afterEvents()).toHaveLength(events);
    await until("the slow hook to start", () => calls().length > before);
    await until("the timeout in the trace", () => afterEvents().length > events, 30_000);
    const event = afterEvents().at(-1);
    expect(event?.status).toBe("failed");
    expect(event?.payload).toMatchObject({ app: APP, code: "APP_HOOK_TIMEOUT" });
    expect(String(event?.payload.cause)).toContain(`${HOOK_TIMEOUT_MS} ms`);
    writeFileSync(join(appDir, "mode"), "ok");
  }, 90_000);

  it("does not call the app once its manifest is no longer the one the owner approved, and says how to ask again", async () => {
    const path = join(appDir, "ravi.app.json");
    const approved = readFileSync(path, "utf8");
    const edited = JSON.parse(approved);
    // A later edit widens what the app sees: every tool instead of Bash only.
    edited.hooks.toolAfter.match = undefined;
    writeFileSync(path, JSON.stringify(edited));
    try {
      const before = calls().length;
      const events = afterEvents().length;
      await dm("LE-UM-ARQUIVO quinto");
      await answered("FIM LE-UM-ARQUIVO quinto", 20_000);
      await until("the refusal in the trace", () => afterEvents().length > events);
      expect(calls()).toHaveLength(before);
      const event = afterEvents().at(-1);
      expect(event?.status).toBe("failed");
      expect(event?.payload).toMatchObject({ app: APP, code: "APP_HOOK_MANIFEST_CHANGED" });
      expect(String(event?.payload.cause)).toContain(
        `ravi apps hooks on ${APP} --agent ${loop.line.agentId} --hook tool-after`,
      );
    } finally {
      writeFileSync(path, approved);
    }
  }, 60_000);

  it("does not call the app once its hook is off", async () => {
    disableAppHooks({ appId: APP, agentId: loop.line.agentId });
    const before = calls().length;
    await dm("RODA-A-FERRAMENTA quarto");
    await answered("FIM RODA-A-FERRAMENTA quarto", 20_000);
    await sleep(800);
    expect(calls()).toHaveLength(before);
  }, 60_000);
});
