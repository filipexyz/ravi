/**
 * The step every channel runs on a person's text before it becomes an agent prompt
 * (src/commands/inbound.ts). It knows no channel: what these tests feed it is the raw text
 * and what they read is the text to format, the metadata, the trace and the failure.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nats } from "../nats.js";
import { getDb } from "../router/router-db.js";
import type { AgentConfig } from "../router/types.js";
import type { MessageContext, MessageTarget } from "../runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { emitInboundRaviCommandFailure, expandInboundRaviCommand, lookupAgentRaviCommand } from "./inbound.js";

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

  describe("lookupAgentRaviCommand", () => {
    it("tells a command, a disabled one and an unknown name, and renders nothing", () => {
      expect(lookupAgentRaviCommand(agent, "resumo")).toEqual({ kind: "found", id: "resumo", disabled: false });
      expect(lookupAgentRaviCommand(agent, "RESUMO")).toEqual({ kind: "found", id: "resumo", disabled: false });
      expect(lookupAgentRaviCommand(agent, "fechado")).toEqual({ kind: "found", id: "fechado", disabled: true });
      expect(lookupAgentRaviCommand(agent, "naoexiste")).toEqual({ kind: "unknown" });
      expect(lookupAgentRaviCommand(agent, "nome_ruim")).toEqual({ kind: "unknown" });
      expect(events("command.invoked")).toEqual([]);
    });
  });
});
