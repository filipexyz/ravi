/**
 * The step every channel runs on a person's text before it becomes an agent prompt
 * (src/commands/inbound.ts). It knows no channel: what these tests feed it is the raw text
 * and what they read is the text to format, the metadata, the trace and the failure.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { sleep, spawn } from "bun";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nats } from "../nats.js";
import { getDb } from "../router/router-db.js";
import type { AgentConfig } from "../router/types.js";
import type { MessageContext, MessageTarget } from "../runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  emitInboundRaviCommandFailure,
  expandInboundRaviCommand,
  prepareInboundRaviCommand,
  traceInboundRaviCommand,
} from "./inbound.js";

describe("shared inbound command step", () => {
  let stateDir: string | null = null;
  let cwd: string;
  let agent: AgentConfig;
  let emitSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-commands-inbound-");
    cwd = mkdtempSync(join(tmpdir(), "ravi-commands-inbound-ws-"));
    agent = { id: "alpha", cwd };
    const dir = join(cwd, ".ravi", "commands");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "resumo.md"), "Resuma: $ARGUMENTS");
    writeFileSync(join(dir, "fechado.md"), "---\ndisabled: true\n---\nNunca: $ARGUMENTS");
    emitSpy = spyOn(nats, "emit").mockResolvedValue(undefined as never);
  });

  afterEach(async () => {
    emitSpy?.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const source = { channel: "any", accountId: "a", chatId: "c" } as unknown as MessageTarget;
  const context = { messageId: "m1", chatId: "c" } as unknown as MessageContext;
  const input = (rawText: string) => ({
    rawText,
    sessionName: "alpha",
    sessionKey: "agent:alpha:main",
    agent,
    source,
    context,
  });
  /**
   * Two processes of one installation decide the same message at the same time. The window between "is there a trace?"
   * and the INSERT is held open by a write lock the test keeps: the two processes pass their check (nothing is there),
   * and only a check and an insert in ONE write transaction leave a single row.
   */
  for (const kind of ["command.failed", "command.invoked"] as const) {
    it(`serializes two process writers of the same command trace (${kind})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ravi-trace-race-"));
      const script = join(dir, "writer.ts");
      writeFileSync(
        script,
        `import { existsSync, writeFileSync } from "node:fs";
const [inboundPath, indexPath, routerDbPath, kind, ready, go, cwd] = process.argv.slice(2);
const inbound = await import(inboundPath);
const { RaviCommandError } = await import(indexPath);
const { getDb } = await import(routerDbPath);
getDb();
const source = { channel: "any", accountId: "a", chatId: "c" };
const trace = (messageId) => {
  const context = { messageId, chatId: "c" };
  if (kind === "command.failed") {
    inbound.traceInboundRaviCommandOnce(
      { rawText: "#fechado x", sessionName: "alpha", sessionKey: "agent:alpha:race", agent: { id: "alpha", cwd }, source, context },
      { status: "failed", failure: new RaviCommandError("Command is disabled.", "disabled_command", "fechado") },
    );
  } else {
    inbound.traceAcceptedRaviCommand({
      sessionKey: "agent:alpha:race",
      sessionName: "alpha",
      agentId: "alpha",
      prompt: { commands: [{ id: "resumo", scope: "agent", originalText: "#resumo x" }], source, context },
    });
  }
};
// One write of a message of its own first: whatever the first write of a process sets up is done before the race.
trace("m-warm-" + process.pid);
writeFileSync(ready, "1");
while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
trace("m-race");
`,
      );
      const procs: Array<ReturnType<typeof spawn>> = [];
      const readyFiles = [join(dir, "ready-1"), join(dir, "ready-2")];
      const go = join(dir, "go");
      const database = getDb();
      let locked = false;
      try {
        for (const ready of readyFiles) {
          procs.push(
            spawn(
              [
                "bun",
                script,
                join(import.meta.dir, "inbound.ts"),
                join(import.meta.dir, "index.ts"),
                join(import.meta.dir, "..", "router", "router-db.ts"),
                kind,
                ready,
                go,
                cwd,
              ],
              { env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
            ),
          );
        }
        const deadline = Date.now() + 40_000;
        while (!readyFiles.every((file) => existsSync(file))) {
          if (Date.now() > deadline) throw new Error("the writers did not start");
          await sleep(50);
        }
        // The window: from here the write lock is held, so both pass their check and both wait to write.
        database.exec("BEGIN IMMEDIATE");
        locked = true;
        writeFileSync(go, "1");
        await sleep(1_500);
        database.exec("COMMIT");
        locked = false;
        const results = await Promise.all(
          procs.map(async (proc) => ({
            code: await proc.exited,
            stderr: await new Response(proc.stderr as ReadableStream).text(),
          })),
        );
        for (const result of results)
          expect({ code: result.code, stderr: result.stderr.slice(0, 400) }).toEqual({
            code: 0,
            stderr: expect.any(String),
          });
      } finally {
        if (locked) database.exec("ROLLBACK");
        for (const proc of procs) proc.kill();
        rmSync(dir, { recursive: true, force: true });
      }
      const rows = database
        .prepare("SELECT COUNT(*) AS n FROM session_events WHERE event_type = ? AND message_id = 'm-race'")
        .get(kind) as { n: number };
      expect(rows.n).toBe(1);
    }, 90_000);
  }

  const events = (type: string) =>
    getDb().prepare("SELECT status, error FROM session_events WHERE event_type = ?").all(type) as Array<{
      status: string;
      error: string | null;
    }>;

  it("renders a command of the agent, returns its metadata and traces the invocation", () => {
    const result = expandInboundRaviCommand(input("#resumo a reuniao"));
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.content).toContain("Resuma: a reuniao");
    expect(result.commands).toHaveLength(1);
    expect(result.commands?.[0]).toMatchObject({ id: "resumo", scope: "agent", originalText: "#resumo a reuniao" });
    expect(events("command.invoked")).toEqual([{ status: "expanded", error: null }]);
  });

  it("leaves text that is not an invocation, or names no command, as it is", () => {
    for (const text of ["ola", "olha o #resumo", "#semcomando x", ""]) {
      expect(expandInboundRaviCommand(input(text))).toEqual({ status: "ready" });
    }
    expect(events("command.invoked")).toEqual([]);
  });

  it("fails a disabled command and a bad name, traces the failure and says nothing by itself", () => {
    for (const text of ["#fechado a", "#nome_ruim x"]) {
      const result = expandInboundRaviCommand(input(text));
      expect(result.status).toBe("failed");
    }
    expect(events("command.failed")).toHaveLength(2);
    expect(events("command.invoked")).toEqual([]);
    // Where a failure is said depends on how the text arrived: the caller decides.
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("says a failure in the chat the text came from: a runtime event and a response for the session", async () => {
    const result = expandInboundRaviCommand(input("#fechado a"));
    if (result.status !== "failed") throw new Error("expected a failure");
    await emitInboundRaviCommandFailure(input("#fechado a"), result.failure);

    const calls = (emitSpy?.mock.calls ?? []) as unknown[][];
    expect(calls.map((call) => String(call[0]))).toEqual(["ravi.session.alpha.runtime", "ravi.session.alpha.response"]);
    expect(calls[1]?.[1]).toMatchObject({ error: result.failure.message, target: source });
  });

  describe("prepareInboundRaviCommand", () => {
    it("reads and renders, and records nothing: a channel traces when its turn is accepted", () => {
      const prepared = prepareInboundRaviCommand({ rawText: "#resumo a reuniao", agent });
      expect(prepared.status).toBe("ready");
      if (prepared.status !== "ready") return;
      expect(prepared.content).toContain("Resuma: a reuniao");
      expect(events("command.invoked")).toEqual([]);
      traceInboundRaviCommand(input("#resumo a reuniao"), prepared);
      expect(events("command.invoked")).toHaveLength(1);
    });

    it("tells a command, a disabled one and an unknown name", () => {
      expect(prepareInboundRaviCommand({ rawText: "#RESUMO x", agent }).status).toBe("ready");
      const disabled = prepareInboundRaviCommand({ rawText: "#fechado x", agent });
      expect(disabled.status === "failed" && disabled.failure.code).toBe("disabled_command");
      expect(prepareInboundRaviCommand({ rawText: "#naoexiste x", agent })).toEqual({ status: "ready" });
    });

    it("refuses a name that cannot be one by default and leaves it as text when the channel says so", () => {
      for (const rawText of ["#nome_ruim x", "#urgente! x", "#é-isso"]) {
        const refused = prepareInboundRaviCommand({ rawText, agent });
        expect(refused.status === "failed" && refused.failure.code).toBe("invalid_command_name");
        expect(prepareInboundRaviCommand({ rawText, agent, invalidName: "text" })).toEqual({ status: "ready" });
      }
      // The exception is only for a name that cannot be one: a disabled command still fails.
      expect(prepareInboundRaviCommand({ rawText: "#fechado x", agent, invalidName: "text" }).status).toBe("failed");
    });

    it("keeps the text it was given, character for character", () => {
      const rawText = "#resumo  a   b \n  c  ";
      const prepared = prepareInboundRaviCommand({ rawText, agent });
      if (prepared.status !== "ready") throw new Error("expected a command");
      expect(prepared.commands?.[0]).toMatchObject({ originalText: rawText, arguments: "a   b \n  c  " });
    });
  });
});
