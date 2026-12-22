import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "../../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { RuntimeStartCapacityError } from "../../runtime/start-admission.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { THREAD_WAIT_BLOCKED_EVENT_PREFIX } from "../../threads/wait-blocked.js";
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
    handled = [];
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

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
