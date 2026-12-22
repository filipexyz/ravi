import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "../../router/router-db.js";
import { closeSessionStore, getOrCreateSession, resolveSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { RuntimeStartCapacityError } from "../../runtime/start-admission.js";
import { buildChannelTurnOrigin } from "../../runtime/turn-origin.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { THREAD_WAIT_BLOCKED_EVENT_PREFIX } from "../../threads/wait-blocked.js";
import {
  admitThreadWaitBlocked,
  isThreadWaitBlockedPrompt,
  recordThreadWaitBlockedEmission,
  THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS,
} from "./thread-wait-blocked-admission.js";

const REQUEST = "adm-thread";
const PARENT_KEY = "adm-parent";

function idOf(number: number, episode = 1700000000000): string {
  return `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:${episode}:ci:filipexyz/ravi#1:${number}`;
}

function reminder(number: number, overrides: Record<string, unknown> = {}): RuntimeLaunchPrompt {
  return {
    prompt: `[System] Inform: lembrete ${number}`,
    _turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }, "ctx_observed_turn"),
    _slackThreadLifecycle: {
      eventId: idOf(number),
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
 * 22/12 review of #1525, B1 and CX-B1 (the consumer side). The producer delivers a reminder at least once and
 * records its emission before publishing; the transport only collapses a repeat inside a 60 s window and the
 * producer resumes after 120 s. The parent keeps one durable row per delivery id, independent of the producer's
 * own row: whichever copy arrives first is the admission, and there is never a second.
 */
describe("admission of a blocked-wait reminder at the parent", () => {
  let stateDir: string | null = null;
  let handled: string[] = [];
  const handle = async (prompt: RuntimeLaunchPrompt) => {
    handled.push(String(prompt._slackThreadLifecycle?.eventId));
  };
  const emit = (number: number, parent = PARENT_KEY, episode = 1700000000000) =>
    recordThreadWaitBlockedEmission({ eventId: idOf(number, episode), requestId: REQUEST, parentSessionKey: parent });
  const rows = () =>
    getDb().prepare("SELECT event_id, status FROM slack_thread_wait_blocked_admissions ORDER BY event_id").all();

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
    emit(4);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
    // The producer resumed it after 120 s (outside the transport's 60 s window): a new publication, same id.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "admitted" }]);
  });

  it("keeps the row across a restart of the router database", async () => {
    emit(4);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle);
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession(PARENT_KEY, "main", "/tmp/ravi", { name: PARENT_KEY });
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a different delivery id is its own admission: the next reminder, and another episode", async () => {
    emit(3);
    emit(4);
    emit(4, PARENT_KEY, 1700000999000);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(3), handle);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { eventId: idOf(4, 1700000999000) }), handle);
    expect(handled).toHaveLength(3);
    expect(new Set(handled).size).toBe(3);
  });

  it("recording the emission again is a no-op, whatever the row's state", async () => {
    emit(4);
    await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle);
    // A resumed reservation records it again before publishing: the admitted row is not reset to `emitted`.
    emit(4);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "admitted" }]);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a reminder emitted and never consumed is admitted when any copy arrives", async () => {
    emit(4);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("a typed start refusal proves nothing ran: the row goes back to emitted and a later copy is admitted", async () => {
    emit(4);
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
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("any other failure leaves the outcome unknown and is never replayed", async () => {
    emit(4);
    const boom = new Error("handoff died");
    await expect(
      admitThreadWaitBlocked(PARENT_KEY, reminder(4), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "uncertain" }]);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(0);
  });

  it("an `accepting` row left by a consumer that stopped mid-handoff is not run a second time", async () => {
    emit(4);
    getDb().prepare("UPDATE slack_thread_wait_blocked_admissions SET status = 'accepting'").run();
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(0);
  });

  it("two copies read at the same time admit once", async () => {
    emit(4);
    const results = await Promise.all([
      admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle),
      admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle),
    ]);
    expect(results).toEqual([true, true]);
    expect(handled).toHaveLength(1);
  });

  it("leaves every other prompt alone, and a reminder that does not name its own parent", async () => {
    emit(4);
    expect(await admitThreadWaitBlocked(PARENT_KEY, { prompt: "oi" } as unknown as RuntimeLaunchPrompt, handle)).toBe(
      false,
    );
    expect(isThreadWaitBlockedPrompt(reminder(4))).toBe(true);
    // Not the parent session of the thread: handled like any prompt, as before this row existed.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { parentSessionKey: "someone-else" }), handle)).toBe(
      false,
    );
    // An id that does not carry the thread's own request id.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { requestId: "other-thread" }), handle)).toBe(false);
    expect(handled).toHaveLength(0);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
  });

  it("does not take over a prompt the producer did not build: the ordinary chain validates it", async () => {
    emit(4);
    const forged = (extra: Record<string, unknown>) => ({ ...reminder(4), ...extra }) as RuntimeLaunchPrompt;
    for (const extra of [
      { _taskAssignmentId: "assignment-1" },
      { _taskAssigneeInput: { taskId: "t" } },
      { _decisionDeliveryId: "delivery-1" },
      { taskBarrierTaskId: "task-1" },
      { _inheritedTaskBarrierTaskId: "task-1" },
      { _taskSessionKey: "task-session" },
      { _decisionSessionKey: "decision-session" },
      { _taskRuntime: { taskId: "t" } },
      { _taskReportSourceSessionKey: "child" },
      { _taskReportAssignmentId: "assignment-1" },
      { _agentId: "another-agent" },
      { _turnOrigin: undefined },
      { _turnOrigin: { ...reminder(4)._turnOrigin, producer: "signals" } },
      { _turnOrigin: { ...reminder(4)._turnOrigin, action: "execute" } },
      { _turnOrigin: { ...reminder(4)._turnOrigin, callerContextId: undefined } },
    ]) {
      expect(await admitThreadWaitBlocked(PARENT_KEY, forged(extra), handle)).toBe(false);
    }
    expect(handled).toHaveLength(0);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
  });

  it("an id nobody emitted to this parent for this thread is not taken over (review N4)", async () => {
    emit(4);
    // Never emitted: another number, another episode, another turn or wait, no emission at all.
    for (const eventId of [
      idOf(5),
      idOf(4, 1700000999000),
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-other:1700000000000:ci:filipexyz/ravi#1:4`,
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${REQUEST}:t-failed:1700000000000:ci:filipexyz/ravi#9:4`,
    ]) {
      expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4, { eventId }), handle)).toBe(false);
    }
    expect(handled).toHaveLength(0);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
  });

  it("is bound to the parent the producer addressed: another session cannot record the real id (review N5)", async () => {
    emit(4);
    getOrCreateSession("adm-other", "main", "/tmp/ravi", { name: "adm-other" });
    const other = resolveSession("adm-other")!;
    const forged = reminder(4, { parentSessionKey: other.sessionKey });
    expect(await admitThreadWaitBlocked("adm-other", forged, handle)).toBe(false);
    expect(handled).toHaveLength(0);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
    // The real reminder still reaches its own parent.
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("the emission outlives the producer's own row: nothing the thread does afterwards changes it (CX-B1)", async () => {
    // The producer's row is not consulted at all: emitted once, admitted by whichever copy arrives, with no
    // `slack_thread_wait_blocked` row in existence.
    emit(4);
    expect(getDb().prepare("SELECT count(*) AS n FROM slack_thread_wait_blocked").get()).toEqual({ n: 0 });
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(await admitThreadWaitBlocked(PARENT_KEY, reminder(4), handle)).toBe(true);
    expect(handled).toHaveLength(1);
  });

  it("forgets rows older than the retention, only", async () => {
    const now = Date.now();
    recordThreadWaitBlockedEmission(
      { eventId: idOf(3), requestId: REQUEST, parentSessionKey: PARENT_KEY },
      now - THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS - 1_000,
    );
    recordThreadWaitBlockedEmission({ eventId: idOf(4), requestId: REQUEST, parentSessionKey: PARENT_KEY }, now);
    expect(rows()).toEqual([{ event_id: idOf(4), status: "emitted" }]);
  });
});
