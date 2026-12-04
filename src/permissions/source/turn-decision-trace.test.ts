import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { listSessionEventsForTest } from "../../test/session-trace-events.js";
import { capabilitySetHash } from "./canonical.js";
import {
  TURN_PERMISSION_DECISION_EVENT,
  recordTurnPermissionDecisionTrace,
  summarizeTurnPermissionDecision,
} from "./turn-decision-trace.js";

const cap = (permission: string, objectType: string, objectId: string, source?: string) => ({
  permission,
  objectType,
  objectId,
  ...(source ? { source } : {}),
});

describe("summarizeTurnPermissionDecision", () => {
  it("hashes the canonical set, counts grants and denies apart, and reads the authority mode", () => {
    const capabilities = [
      cap("use", "tool", "Bash", "agent"),
      cap("use", "tool", "Bash", "contact"),
      cap("deny_admin", "system", "*", "agent"),
    ];
    const summary = summarizeTurnPermissionDecision(
      {
        capabilities,
        metadata: { authorityMode: "agent-identity", actorResolution: "resolved" },
      },
      { origin: "human" },
    );
    expect(summary.hash).toBe(capabilitySetHash(capabilities));
    expect(summary.capabilityCount).toBe(2);
    expect(summary.denyCount).toBe(1);
    expect(summary.sources).toEqual(["agent", "contact"]);
    expect(summary.breakGlass).toBe("withheld");
    expect(summary.authorityMode).toBe("agent-identity");
    expect(summary.actorResolution).toBe("resolved");
    expect(summary.turnOrigin).toBe("human");
  });

  it("says break-glass is held, none, and tolerates missing metadata", () => {
    expect(summarizeTurnPermissionDecision({ capabilities: [cap("admin", "system", "*")] }).breakGlass).toBe("held");
    const empty = summarizeTurnPermissionDecision({ capabilities: [], metadata: null });
    expect(empty).toMatchObject({
      capabilityCount: 0,
      denyCount: 0,
      breakGlass: "none",
      authorityMode: null,
      turnOrigin: null,
    });
    expect(empty.hash).toBe(capabilitySetHash([]));
  });

  it("marks a turn that carried a task's capabilities, so the replay can leave it out", () => {
    expect(summarizeTurnPermissionDecision({ capabilities: [], metadata: { taskSelfTaskId: "task-1" } }).taskSelf).toBe(
      true,
    );
    expect(summarizeTurnPermissionDecision({ capabilities: [], metadata: {} }).taskSelf).toBe(false);
    expect(summarizeTurnPermissionDecision({ capabilities: [], metadata: { taskSelfTaskId: "" } }).taskSelf).toBe(
      false,
    );
    expect(summarizeTurnPermissionDecision({ capabilities: [] }).taskSelf).toBe(false);
  });
});

describe("recordTurnPermissionDecisionTrace", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-turn-decision-trace-test-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("writes one event tied to the turn, with the summary and no capability list", () => {
    const summary = summarizeTurnPermissionDecision({ capabilities: [cap("use", "tool", "Bash", "agent")] });
    recordTurnPermissionDecisionTrace({
      sessionKey: "agent:a:main",
      sessionName: "a-main",
      agentId: "a",
      runId: "run-1",
      turnId: "turn-1",
      provider: "codex",
      model: "gpt-5",
      source: {
        channel: "whatsapp",
        accountId: "main",
        chatId: "raw-chat",
        canonicalChatId: "chat_1",
        contactId: "c1",
      },
      summary,
    });
    const events = listSessionEventsForTest("agent:a:main");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: TURN_PERMISSION_DECISION_EVENT,
      eventGroup: "runtime",
      turnId: "turn-1",
      runId: "run-1",
      status: "ok",
      contactId: "c1",
      canonicalChatId: "chat_1",
    });
    expect(events[0]!.payloadJson).toMatchObject({ hash: summary.hash, capabilityCount: 1, sources: ["agent"] });
    expect(JSON.stringify(events[0]!.payloadJson)).not.toContain("Bash");
  });
});
