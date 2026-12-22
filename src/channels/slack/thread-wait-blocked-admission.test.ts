import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "../../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { RuntimeStartCapacityError } from "../../runtime/start-admission.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { buildChannelTurnOrigin } from "../../runtime/turn-origin.js";
import { THREAD_WAIT_BLOCKED_EVENT_PREFIX } from "../../threads/wait-blocked.js";
import { registerInboundSlackThread } from "./thread-lifecycle-store.js";
import {
  admitThreadWaitBlocked,
  isThreadWaitBlockedPrompt,
  THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS,
} from "./thread-wait-blocked-admission.js";

const REQUEST = "adm-thread";
const PARENT_KEY = "adm-parent";

function reminder(number: number, overrides: Record<string, unknown> = {}): RuntimeLaunchPrompt {
  return {
    prompt: `[System] Inform: lembrete ${number}`,
    _turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }, "ctx_observed_turn"),
    _slackThreadLifecycle: {
      eventId: `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000000000:ci:filipexyz/ravi#1:${number}`,
      eventType: "thread.wait_blocked",
      requestId: REQUEST,
      parentSessionKey: PARENT_KEY,
      childSessionKey: "adm-child",
      turnId: "t-failed",
      ...overrides,
    },
  } as unknown as RuntimeLaunchPrompt;
}

/**
 * 22/12 review of #1525, B1 (the consumer side). The publisher delivers a reminder at least once; the transport only
 * collapses a repeat inside a 60 s window and the publisher resumes after 120 s. The parent keeps its own durable
 * receipt per delivery id.
 */
describe("admission of a blocked-wait reminder at the parent", () => {
  let stateDir: string | null = null;
  let handled: string[] = [];
  const handle = async (prompt: RuntimeLaunchPrompt) => {
    handled.push(String(prompt._slackThreadLifecycle?.eventId));
  };

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-blocked-admission-");
    getOrCreateSession(PARENT_KEY, "main", "/tmp/ravi", { name: PARENT_KEY });
    getOrCreateSession("adm-child", "main", "/tmp/ravi", { name: "adm-child" });
    registerInboundSlackThread({
      requestId: REQUEST,
      parentSessionKey: PARENT_KEY,
      parentSessionName: PARENT_KEY,
      childSessionKey: "adm-child",
      childSessionName: "adm-child",
      accountId: "test-slack",
      instanceId: "test-slack",
      platformChatId: "C_TEST",
      threadCanonicalChatId: "chat-adm",
      providerThreadId: "1713000000.000700",
      seenAt: Date.now(),
    });
    // The producer has reserved/confirmed up to reminder 4 of this episode.
    producerRow(1700000000000, 4);
    handled = [];
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function producerRow(episodeAt: number, notices: number, pending: number | null = null) {
    getDb().prepare("DELETE FROM slack_thread_wait_blocked WHERE request_id = ?").run(REQUEST);
    getDb()
      .prepare(
        `INSERT INTO slack_thread_wait_blocked
          (request_id, turn_id, wait_key, notices, notified_at, episode_at, pending_notice, pending_at, updated_at)
         VALUES (?, 't-failed', 'ci:filipexyz/ravi#1', ?, ?, ?, ?, ?, ?)`,
      )
      .run(REQUEST, notices, Date.now(), episodeAt, pending, pending === null ? null : Date.now(), Date.now());
  }

  it("admits a reminder once; a repeat of the same delivery id is consumed without a second admission", async () => {
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
    // The publisher resumed it after 120 s (outside the transport's 60 s window): a new publication, same id.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
    expect(getDb().prepare("SELECT status FROM slack_thread_wait_blocked_admissions").all()).toEqual([
      { status: "admitted" },
    ]);
  });

  it("keeps the receipt across a restart of the router database, and across the thread's own rows", async () => {
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle);
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession(PARENT_KEY, "main", "/tmp/ravi", { name: PARENT_KEY });
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a different delivery id is its own admission: the next reminder, and another episode", async () => {
    await admitThreadWaitBlocked(PARENT_KEY, reminder(3), handle);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle);
    producerRow(1700000999000, 4);
    const otherEpisode = reminder(4, {
      eventId: `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000999000:ci:filipexyz/ravi#1:4`,
    });
    await admitThreadWaitBlocked(PARENT_KEY, otherEpisode, handle);
    expect(handled).toHaveLength(3);
    expect(new Set(handled).size).toBe(3);
  });

  it("a reminder that never reached the consumer has no receipt: its republication is admitted", async () => {
    // Nothing was consumed for number 4 (the publisher stopped before publishing, or the transport lost it).
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a typed start refusal proves nothing ran: the receipt is given back and the republication is admitted", async () => {
    const refusal = new RuntimeStartCapacityError({
      reason: "no_slot",
      active: 1,
      reserved: 0,
      max: 1,
    } as never);
    await expect(
      admitThreadWaitBlocked(PARENT_KEY, reminder(4), async () => {
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("any other failure leaves the outcome unknown and is never replayed", async () => {
    const boom = new Error("handoff died");
    await expect(
      admitThreadWaitBlocked(PARENT_KEY, reminder(4), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(getDb().prepare("SELECT status FROM slack_thread_wait_blocked_admissions").all()).toEqual([
      { status: "uncertain" },
    ]);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(0);
  });

  it("an `accepting` receipt left by a consumer that stopped mid-handoff is not run a second time", async () => {
    getDb()
      .prepare(
        "INSERT INTO slack_thread_wait_blocked_admissions (event_id, request_id, parent_session_key, status, created_at) VALUES (?, ?, ?, 'accepting', ?)",
      )
      .run(String(reminder(4)._slackThreadLifecycle!.eventId), REQUEST, PARENT_KEY, Date.now());
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(0);
  });

  it("leaves every other prompt alone, and a reminder that does not name its own parent", async () => {
    expect(await admitThreadWaitBlocked(PARENT_KEY, { prompt: "oi" } as unknown as RuntimeLaunchPrompt, handle)).toBe(
      false,
    );
    expect(isThreadWaitBlockedPrompt(reminder(4))).toBe(true);
    // Not the parent session of the thread: handled like any prompt, as before this receipt existed.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { parentSessionKey: "someone-else" }), handle)).toBe(
      false,
    );
    // An id that does not carry the thread's own request id.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { requestId: "other-thread" }), handle)).toBe(false);
    expect(handled).toHaveLength(0);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
  });

  it("does not take over a prompt the producer did not build: the ordinary chain validates it", async () => {
    const forged = (extra: Record<string, unknown>) => ({ ...reminder(4), ...extra }) as RuntimeLaunchPrompt;
    for (const extra of [
      { _taskAssignmentId: "assignment-1" },
      { _taskAssigneeInput: { taskId: "t" } },
      { _decisionDeliveryId: "delivery-1" },
      { _agentId: "another-agent" },
      { _turnOrigin: undefined },
      { _turnOrigin: { ...reminder(4)._turnOrigin, producer: "signals" } },
      { _turnOrigin: { ...reminder(4)._turnOrigin, action: "execute" } },
      { _turnOrigin: { ...reminder(4)._turnOrigin, callerContextId: undefined } },
    ]) {
      expect(await admitThreadWaitBlocked(PARENT_KEY, forged(extra), handle)).toBe(false);
    }
    expect(handled).toHaveLength(0);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
  });

  it("binds the delivery id to the producer's own row: no row, another turn or episode, or a number never reached", async () => {
    // A number the producer has not reserved (it is at 4), another episode, another turn or wait.
    for (const eventId of [
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000000000:ci:filipexyz/ravi#1:5`,
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000000000:ci:filipexyz/ravi#1:0`,
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000999000:ci:filipexyz/ravi#1:4`,
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-other:1700000000000:ci:filipexyz/ravi#1:4`,
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000000000:ci:filipexyz/ravi#9:4`,
    ]) {
      expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { eventId }), handle)).toBe(false);
    }
    // The thread was never reminded: nothing to bind to.
    getDb().prepare("DELETE FROM slack_thread_wait_blocked WHERE request_id = ?").run(REQUEST);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(1), handle)).toBe(false);
    expect(handled).toHaveLength(0);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
  });

  it("is bound to the thread's own parent: another session cannot record the real id of a reminder (review N5)", async () => {
    getOrCreateSession("adm-other", "main", "/tmp/ravi", { name: "adm-other" });
    const other = (await import("../../router/sessions.js")).resolveSession("adm-other")!;
    const forged = reminder(4, { parentSessionKey: other.sessionKey });
    expect(await admitThreadWaitBlocked("adm-other", forged, handle)).toBe(false);
    expect(handled).toHaveLength(0);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked_admissions").get()).toEqual({ n: 0 });
    // The real reminder still reaches its own parent.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a reserved but not yet confirmed reminder is bound; a receipt outlives the row moving on", async () => {
    producerRow(1700000000000, 3, 4);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
    // The row now reserves a later episode: the receipt still consumes the repeat of the admitted id.
    producerRow(1700000555000, 1);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("forgets receipts older than the retention, only", async () => {
    const now = Date.now();
    await admitThreadWaitBlocked(
      PARENT_KEY,
      reminder(3),
      handle,
      () => now - THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS - 1_000,
    );
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle, () => now);
    expect(getDb().prepare("SELECT event_id FROM slack_thread_wait_blocked_admissions").all()).toHaveLength(1);
    expect(handled).toHaveLength(2);
  });
});
