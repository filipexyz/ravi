import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { admitThreadAttention } from "../channels/slack/thread-attention-admission.js";
import { reconcileSlackThreadLifecycle } from "../channels/slack/thread-lifecycle.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { recordSessionEvent, upsertSessionTurn } from "../session-trace/session-trace-db.js";
import { closeSlackThreadLifecycle, registerInboundSlackThread } from "../channels/slack/thread-lifecycle-store.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { getThreadReturnWatch, markThreadParentReturn } from "../channels/slack/thread-parent-return.js";
import { getDb } from "./router-db.js";
import { deleteSession, getOrCreateSession, renameSessionName, resolveSession } from "./sessions.js";
import { assessSessionThreadIdentity, findOpenThreadIdentity } from "./thread-identity.js";
import { claimThreadStallNudge, getThreadStallWatch } from "../channels/slack/thread-stall.js";
import {
  getThreadCompletionDelivery,
  markThreadCompletionHandedOff,
  prepareThreadCompletion,
} from "../channels/slack/thread-completion-delivery.js";
import { getChannelOutboundFinalFailure, recordChannelOutboundFinalFailure } from "../channels/outbound-receipts.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-thread-identity-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const PARENT_KEY = "agent:dev:slack:slack-main:group:C0ABC123";
const CHILD_KEY = `${PARENT_KEY}:thread:1712345678.123456`;

function registerThread() {
  return registerInboundSlackThread({
    parentSessionKey: PARENT_KEY,
    parentSessionName: "dev-channel",
    childSessionKey: CHILD_KEY,
    childSessionName: "dev-channel-thread",
    accountId: "slack-main",
    instanceId: "slack-main",
    platformChatId: "C0ABC123",
    threadCanonicalChatId: "chat-thread",
    providerThreadId: "1712345678.123456",
  });
}

describe("channel thread identity", () => {
  it("never admits a frozen attention to a replacement using the original parent name", async () => {
    getOrCreateSession(PARENT_KEY, "main", "/tmp", { name: "dev-channel" });
    getOrCreateSession(CHILD_KEY, "main", "/tmp", { name: "dev-channel-thread" });
    registerThread();
    const startedAt = Date.now() - 20 * 60_000;
    const turnId = "parent-replaced-turn";
    const caller = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionKey: CHILD_KEY,
      capabilities: [],
    });
    upsertSessionTurn({ turnId, sessionKey: CHILD_KEY, startedAt, updatedAt: startedAt, status: "running" });
    recordSessionEvent({
      sessionKey: CHILD_KEY,
      turnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: startedAt,
      payloadJson: { context_id: caller.contextId },
    });
    let captured: RuntimeLaunchPrompt | undefined;
    const result = await reconcileSlackThreadLifecycle({
      publishEvent: async () => {},
      publishPrompt: async (_name, payload) => {
        captured = payload as unknown as RuntimeLaunchPrompt;
      },
    });
    expect(result.failures).toBe(0);
    expect(captured?._slackThreadLifecycle?.parentSessionKey).toBe(PARENT_KEY);
    renameSessionName(PARENT_KEY, "renamed-parent");
    getOrCreateSession("replacement-parent", "main", "/tmp", { name: "dev-channel" });
    const handle = mock(async () => {});
    await expect(admitThreadAttention("dev-channel", captured!, handle)).rejects.toThrow("target differs");
    expect(handle).not.toHaveBeenCalled();
    expect(resolveSession("dev-channel")?.sessionKey).toBe("replacement-parent");
  });

  it("finds an open thread by its child session name or key", () => {
    const record = registerThread();
    expect(findOpenThreadIdentity("dev-channel-thread")).toMatchObject({
      requestId: record.requestId,
      childSessionKey: CHILD_KEY,
      parentSessionName: "dev-channel",
    });
    expect(findOpenThreadIdentity(CHILD_KEY)?.requestId).toBe(record.requestId);
    expect(findOpenThreadIdentity("someone-else")).toBeNull();
    expect(findOpenThreadIdentity("  ")).toBeNull();
  });

  it("ignores closed threads", () => {
    registerThread();
    closeSlackThreadLifecycle({ childSessionKey: CHILD_KEY });
    expect(findOpenThreadIdentity("dev-channel-thread")).toBeNull();
  });

  it("tells a missing child and a session under another key apart from the thread's own session", () => {
    registerThread();
    expect(assessSessionThreadIdentity("free-name", null)).toEqual({ kind: "none" });
    expect(assessSessionThreadIdentity("dev-channel-thread", null).kind).toBe("child_missing");
    expect(assessSessionThreadIdentity("dev-channel-thread", { sessionKey: "dev-channel-thread" })).toMatchObject({
      kind: "key_mismatch",
      sessionKey: "dev-channel-thread",
    });
    expect(assessSessionThreadIdentity("dev-channel-thread", { sessionKey: CHILD_KEY }).kind).toBe("ok");
  });

  it("follows a renamed thread child, so the new name stays protected after the session is deleted", () => {
    registerThread();
    getOrCreateSession(PARENT_KEY, "dev", "/tmp/dev", { name: "dev-channel" });
    getOrCreateSession(CHILD_KEY, "dev", "/tmp/dev", { name: "dev-channel-thread" });

    renameSessionName(CHILD_KEY, "renamed-thread");
    renameSessionName(PARENT_KEY, "renamed-channel");
    deleteSession(CHILD_KEY);

    expect(assessSessionThreadIdentity("renamed-thread", resolveSession("renamed-thread"))).toMatchObject({
      kind: "child_missing",
      thread: { parentSessionName: "renamed-channel" },
    });
    expect(assessSessionThreadIdentity("dev-channel-thread", null)).toEqual({ kind: "none" });
  });

  it("refuses to rename another session to a name an open thread still owns, even with its child gone", () => {
    registerThread();
    getOrCreateSession(PARENT_KEY, "dev", "/tmp/dev", { name: "dev-channel" });
    getOrCreateSession("agent:dev:main", "dev", "/tmp/dev", { name: "dev-main" });

    expect(() => renameSessionName("agent:dev:main", "dev-channel-thread")).toThrow(
      "Session name is reserved by an open channel thread: dev-channel-thread",
    );
    expect(resolveSession("dev-main")?.sessionKey).toBe("agent:dev:main");

    getOrCreateSession(CHILD_KEY, "dev", "/tmp/dev", { name: "dev-channel-thread" });
    expect(renameSessionName(CHILD_KEY, "dev-channel-thread").changed).toBe(false);
  });
});

describe("session handoffs schema", () => {
  it("stores handoffs in ravi.db and rejects unknown kinds and statuses", () => {
    const db = getDb();
    const columns = (db.prepare("PRAGMA table_info(session_handoffs)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    expect(columns).toEqual([
      "id",
      "child_session_key",
      "parent_session_key",
      "kind",
      "ref",
      "note",
      "caller_context_id",
      "status",
      "created_at",
      "parent_nudged_at",
      "owner_escalated_at",
      "acknowledged_at",
      "ack_reason",
      "updated_at",
      "decision_id",
    ]);
    const insert = (kind: string, status: string) =>
      db
        .prepare(
          "INSERT INTO session_handoffs (id, child_session_key, parent_session_key, kind, status, created_at, updated_at) VALUES (?, 'c', 'p', ?, ?, 1, 1)",
        )
        .run(`hof_${kind}_${status}`, kind, status);
    expect(() => insert("review", "open")).not.toThrow();
    expect(() => insert("lunch", "open")).toThrow();
    expect(() => insert("review", "done")).toThrow();
  });
});

describe("thread parent return watch schema", () => {
  it("keeps one return-watch row per thread in ravi.db and rejects unknown stages", () => {
    const record = registerThread();
    const db = getDb();
    const columns = (db.prepare("PRAGMA table_info(slack_thread_return_watch)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    expect(columns).toEqual([
      "request_id",
      "last_return_at",
      "turn_id",
      "turn_started_at",
      "stage",
      "nudge_event_id",
      "nudged_at",
      "followup_turn_id",
      "resolved_at",
      "updated_at",
    ]);

    // Returns only move forward: a late, older report never hides a newer one.
    markThreadParentReturn(record.requestId, 2_000);
    markThreadParentReturn(record.requestId, 1_000);
    expect(getThreadReturnWatch(record.requestId)?.lastReturnAt).toBe(2_000);

    expect(() =>
      db.prepare("UPDATE slack_thread_return_watch SET stage = 'pending' WHERE request_id = ?").run(record.requestId),
    ).toThrow();
  });
});

describe("thread completion delivery schema", () => {
  it("keeps one completion row per close, with its first text, and rejects unknown states", () => {
    const record = registerThread();
    const db = getDb();
    const first = { requestId: record.requestId, closeSequence: 1, idempotencyKey: "k:1", text: "first", now: 1_000 };
    prepareThreadCompletion(first);
    prepareThreadCompletion({ ...first, text: "changed", now: 2_000 });
    expect(getThreadCompletionDelivery(record.requestId, 1)).toMatchObject({ text: "first", handedOffAt: null });
    markThreadCompletionHandedOff({ requestId: record.requestId, closeSequence: 1, now: 3_000 });
    markThreadCompletionHandedOff({ requestId: record.requestId, closeSequence: 1, now: 4_000 });
    expect(getThreadCompletionDelivery(record.requestId, 1)?.handedOffAt).toBe(3_000);
    // The next close of a reopened thread has its own row; the first keeps its own.
    prepareThreadCompletion({
      requestId: record.requestId,
      closeSequence: 2,
      idempotencyKey: "k:2",
      text: "second",
      now: 5_000,
    });
    expect(getThreadCompletionDelivery(record.requestId, 1)?.idempotencyKey).toBe("k:1");
    expect(getThreadCompletionDelivery(record.requestId, 2)?.idempotencyKey).toBe("k:2");
    expect((db.prepare("SELECT COUNT(*) AS n FROM slack_thread_completion_delivery").get() as { n: number }).n).toBe(2);
    expect(() =>
      db
        .prepare("UPDATE slack_thread_completion_delivery SET state = 'sent' WHERE request_id = ?")
        .run(record.requestId),
    ).toThrow();
  });

  it("records a final refusal of an outbound send once per key, the latest error kept", () => {
    recordChannelOutboundFinalFailure({ idempotencyKey: "out:1", error: "first", failedAt: 1 });
    recordChannelOutboundFinalFailure({ idempotencyKey: "out:1", error: "second", failedAt: 2 });
    expect(getChannelOutboundFinalFailure("out:1")).toEqual({ idempotencyKey: "out:1", error: "second", failedAt: 2 });
    expect(getChannelOutboundFinalFailure("out:2")).toBeNull();
  });
});

describe("thread stall watch schema", () => {
  it("keeps one stall-watch row per thread, claims a stalled turn once and rejects unknown stages", () => {
    const record = registerThread();
    const db = getDb();
    const columns = (db.prepare("PRAGMA table_info(slack_thread_stall_watch)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    expect(columns).toEqual([
      "request_id",
      "turn_id",
      "stage",
      "nudged_at",
      "followup_turn_id",
      "resolved_at",
      "updated_at",
    ]);

    expect(claimThreadStallNudge(record.requestId, "t1", 1_000)).toBe(true);
    // The same stalled turn is never asked twice, by a second tick or a second reconciler.
    expect(claimThreadStallNudge(record.requestId, "t1", 2_000)).toBe(false);
    expect(getThreadStallWatch(record.requestId)).toMatchObject({ turnId: "t1", stage: "nudged", nudgedAt: 1_000 });

    expect(() =>
      db.prepare("UPDATE slack_thread_stall_watch SET stage = 'pending' WHERE request_id = ?").run(record.requestId),
    ).toThrow();
  });
});
