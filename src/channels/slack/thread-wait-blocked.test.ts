import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { askDecisionRecord, listDecisions } from "../../decisions/store.js";
import type { PrCiState } from "../../hooks/gh-pr-ci-state.js";
import { closeRouterDb, getDb } from "../../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { ensureRuntimeCredentialTables } from "../../runtime/credential-store.js";
import { applyWorkControl } from "../../runtime/work-pause.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTrigger } from "../../triggers/triggers-db.js";
import {
  confirmThreadWaitBlocked,
  getThreadWaitBlocked,
  releaseThreadWaitBlocked,
  reserveThreadWaitBlocked,
} from "../../threads/wait-blocked.js";
import { getSlackThreadLifecycle, registerInboundSlackThread } from "./thread-lifecycle-store.js";
import type { readRetainedStartsForQueue } from "../../runtime/session-queue-read.js";
import { reconcileSlackThreadLifecycle } from "./thread-lifecycle.js";
import { admitThreadWaitBlocked } from "./thread-wait-blocked-admission.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { markThreadParentReturn } from "./thread-parent-return.js";
import { getThreadTurnHealth } from "./thread-turn-health-store.js";

/**
 * 22/12: the thread of #1500 followed CI, its turns died on an exhausted model quota (16/12), the parent was told
 * about each failed turn once and about the CI wait as settled ("pai avisado"). Nothing said again that the thread
 * itself was stopped, for 5 days. These tests run the real gateway reconciliation on that shape.
 */
const H = 3_600_000;
const CI_MS = 15 * 60_000;
const GREEN: PrCiState = { pr: "open", headSha: "ceea6723139160fea91a2d0b594a1f13fcbb1b20", checks: "success" };

describe("a wait whose thread's latest turn failed (through the gateway reconciliation)", () => {
  let stateDir: string | null = null;
  const parentKey = "blocked-parent";
  const childKey = "blocked-parent:thread:1713000000.000500";
  const childName = "blocked-child";
  const requestId = "blocked-thread";
  let now: number;
  /** The first tick: past the CI wait's deadline, where the wait rule tells the parent the CI settled. */
  let T0: number;
  let publishPrompt: ReturnType<typeof mock>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-blocked-");
    now = Date.now();
    T0 = now + CI_MS + 60_000;
    retainedStarts = { items: [], truncated: false, coverage: { status: "ok", error: null } };
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    getOrCreateSession(childKey, "main", "/tmp/ravi", { name: childName });
    registerInboundSlackThread({
      requestId,
      parentSessionKey: parentKey,
      parentSessionName: parentKey,
      childSessionKey: childKey,
      childSessionName: childName,
      accountId: "test-slack",
      instanceId: "test-slack",
      platformChatId: "C_TEST",
      threadCanonicalChatId: "chat-thread-blocked",
      providerThreadId: "1713000000.000500",
      seenAt: now - 200 * H,
    });
    publishPrompt = mock(async () => {});
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function seedTurn(turnId: string, startedAt: number, completedAt: number, status: "complete" | "failed") {
    upsertSessionTurn({
      turnId,
      sessionKey: childKey,
      sessionName: childName,
      runId: `run-${turnId}`,
      provider: "codex",
      status: "running",
      startedAt,
      updatedAt: startedAt,
    });
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionKey: childKey,
      sessionName: childName,
      capabilities: [],
      metadata: { actorAuthorizationMode: "invoke-only" },
    });
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: startedAt,
      payloadJson: { context_id: context.contextId, provider: "codex", turn_provenance: { origin: "agent" } },
    });
    if (status === "complete")
      recordSessionEvent({
        sessionKey: childKey,
        sessionName: childName,
        turnId,
        eventType: "response.emitted",
        eventGroup: "response",
        timestamp: completedAt - 1,
        payloadJson: { textLen: 12, mediaCount: 0, hasError: false, responsePhase: "final_answer" },
        preview: "Aguardo o CI.",
      });
    recordTerminalTurnTrace({
      sessionKey: childKey,
      sessionName: childName,
      turnId,
      status,
      eventType: status === "complete" ? "turn.complete" : "turn.failed",
      outputState: status === "complete" ? "final" : undefined,
      completedAt,
      ...(status === "failed" ? { error: "You've hit your usage limit." } : {}),
    });
    // It reported, so the return rule has nothing to ask.
    markThreadParentReturn(requestId, completedAt - 2);
  }

  function armCiFollow() {
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#1500",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: childName,
    });
  }

  let retainedStarts: ReturnType<typeof readRetainedStartsForQueue> = {
    items: [],
    truncated: false,
    coverage: { status: "ok", error: null },
  };

  async function tick(at: number, state: PrCiState | null = GREEN, expectFailures = 0) {
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => at,
      probeCiWait: mock(async () => state),
      readRetainedStarts: () => retainedStarts,
    });
    expect(result.failures).toBe(expectFailures);
  }

  function events(): string[] {
    return publishPrompt.mock.calls.map(
      ([, payload]) =>
        (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType ?? "",
    );
  }

  function blockedCalls() {
    return publishPrompt.mock.calls.filter(
      ([, payload]) =>
        (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType ===
        "thread.wait_blocked",
    );
  }

  /** The incident: a turn failed `failedAgoH` hours before the first tick, on a thread following CI. */
  async function incident(failedAgoH: number) {
    const failedAt = T0 - failedAgoH * H;
    seedTurn("t-failed", failedAt - 5_000, failedAt, "failed");
    armCiFollow();
    return failedAt;
  }

  it("tells the parent that the wait cannot move, once, with the cause and the next step", async () => {
    await incident(100);
    // The wait rule tells the parent the CI settled (the "pai avisado" of the incident), then observes the failure.
    await tick(T0);
    expect(getThreadTurnHealth(requestId)).toMatchObject({ state: "attention", reason: "failed" });
    expect(events()).toContain("thread.wait_resolved");
    const blocked = blockedCalls();
    expect(blocked).toHaveLength(1);
    const [target, payload] = blocked[0]!;
    expect(target).toBe(parentKey);
    const prompt = (payload as { prompt: string }).prompt;
    expect(prompt).toContain("o último turno da thread falhou");
    expect(prompt).toContain("Lembrete 1 de 4");
    expect(prompt).toContain(`ravi sessions trace ${childName} --explain`);
    expect(prompt).toContain(`ravi sessions thread-send ${childName}`);
    expect(prompt).not.toContain("You've hit your usage limit");
    expect(
      (payload as { _slackThreadLifecycle: { waitKind: string; turnId: string } })._slackThreadLifecycle,
    ).toMatchObject({ waitKind: "ci", turnId: "t-failed" });
  });

  it("is told once per tick however often it is reconciled, and survives a restart of the reconciler", async () => {
    await incident(100);
    await tick(T0);
    await tick(T0 + 30_000);
    await tick(T0 + 60_000);
    expect(blockedCalls()).toHaveLength(1);
    // A restart is a reconciler with no memory: the record is the database's.
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ turnId: "t-failed", notices: 1 });
    publishPrompt.mockClear();
    await tick(T0 + 2 * H);
    expect(blockedCalls()).toHaveLength(0);
  });

  it("a real restart (database closed and reopened) neither repeats the reminder nor loses its count", async () => {
    await incident(100);
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
    closeRouterDb();
    closeSessionStore();
    publishPrompt.mockClear();
    await tick(T0 + 30_000);
    await tick(T0 + 2 * H);
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ turnId: "t-failed", notices: 1 });
    // The schedule goes on from the persisted count: the second reminder is the 12 h one.
    await tick(T0 + 12 * H);
    expect(blockedCalls()).toHaveLength(1);
    expect((blockedCalls()[0]![1] as { prompt: string }).prompt).toContain("Lembrete 2 de 4");
  });

  it("is reminded on the doubling schedule and then stays quiet until the thread or the wait changes", async () => {
    await incident(100);
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
    await tick(T0 + 12 * H - 1_000);
    expect(blockedCalls()).toHaveLength(1);
    await tick(T0 + 12 * H);
    expect(blockedCalls()).toHaveLength(2);
    await tick(T0 + 12 * H + 24 * H);
    expect(blockedCalls()).toHaveLength(3);
    await tick(T0 + 12 * H + 24 * H + 48 * H);
    expect(blockedCalls()).toHaveLength(4);
    expect((blockedCalls()[3]![1] as { prompt: string }).prompt).toContain("último");
    await tick(T0 + 1_000 * H);
    expect(blockedCalls()).toHaveLength(4);
    // Event ids are one per reminder: a replay of a delivery is the same message, never a second one.
    const ids = blockedCalls().map(([, , options]) => (options as { messageId: string }).messageId);
    expect(new Set(ids).size).toBe(4);
  });

  it("an upgrade over a wait already told is one reminder, not a burst", async () => {
    // A thread failed 5 days ago and its wait was told long before this rule existed (no record of ours).
    await incident(120);
    // A database from before this release has no such table: opening it creates it, empty.
    getDb().exec("DROP TABLE slack_thread_wait_blocked");
    closeRouterDb();
    closeSessionStore();
    expect(getThreadWaitBlocked(requestId)).toBeNull();
    for (let i = 0; i < 5; i++) await tick(T0 + i * 30_000);
    expect(blockedCalls()).toHaveLength(1);
  });

  it("retries a reminder that could not be published with the same event id, and tells it once", async () => {
    await incident(100);
    let fail = true;
    publishPrompt.mockImplementation(async (_target: unknown, payload: unknown) => {
      const type = (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType;
      if (type === "thread.wait_blocked" && fail) throw new Error("transport down");
    });
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => T0,
      probeCiWait: mock(async () => GREEN),
      readRetainedStarts: () => retainedStarts,
    });
    expect(result.failures).toBeGreaterThan(0);
    // The reservation was given back: nothing confirmed, nothing pending.
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 0, pendingNotice: null });
    fail = false;
    await tick(T0 + 30_000);
    const ids = blockedCalls().map(([, , options]) => (options as { messageId: string }).messageId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]!);
    publishPrompt.mockClear();
    await tick(T0 + 60_000);
    expect(blockedCalls()).toHaveLength(0);
  });

  it("says nothing before the failed-turn notice had time, nor when a newer turn replaced the failure", async () => {
    await incident(1);
    await tick(T0);
    expect(blockedCalls()).toHaveLength(0);
    // The thread ran again: no failure blocks the wait any more.
    seedTurn("t-ok", T0 + 1_000, T0 + 2_000, "complete");
    await tick(T0 + 100 * H);
    expect(blockedCalls()).toHaveLength(0);
  });

  it("a thread stopped by a failure is only told about: not woken, no decision answered, no nudge", async () => {
    await incident(100);
    const origin = {
      type: "thread" as const,
      id: requestId,
      chatId: "chat-thread-blocked",
      sessionKey: childKey,
    };
    const { decision } = askDecisionRecord(origin, {
      key: "k",
      ask: "Qual caminho?\nOpções:\n- a\n- b\nRecomendação: a",
    });
    await tick(T0);
    await tick(T0 + 13 * H);
    const toThread = publishPrompt.mock.calls.filter(([target]) => target === childName || target === childKey);
    expect(toThread).toHaveLength(0);
    expect(events().filter((type) => type === "thread.wait_recheck" || type === "thread.stalled")).toEqual([]);
    const open = listDecisions(origin, true).filter((entry) => entry.id === decision.id);
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("open");
    expect(blockedCalls().length).toBeGreaterThan(0);
  });

  it("a paused thread is left alone", async () => {
    await incident(100);
    applyWorkControl(parentKey, "owner", "stop", "!pause all");
    await tick(T0);
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toBeNull();
  });

  it("a prompt waiting for the thread's runtime means it is about to run, not stopped", async () => {
    const failedAt = await incident(100);
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: null,
      eventType: "prompt.published",
      eventGroup: "runtime",
      timestamp: T0 - 60_000,
      payloadJson: { messageId: "queued" },
    });
    expect(failedAt).toBeLessThan(T0);
    await tick(T0);
    expect(blockedCalls()).toHaveLength(0);
  });

  it("a publish failure of the 2nd reminder keeps the 1st confirmed and retries the same delivery id", async () => {
    await incident(100);
    await tick(T0);
    const first = getThreadWaitBlocked(requestId)!;
    expect(first).toMatchObject({ notices: 1, pendingNotice: null });
    let fail = true;
    publishPrompt.mockImplementation(async (_target: unknown, payload: unknown) => {
      const type = (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType;
      if (type === "thread.wait_blocked" && fail) throw new Error("transport down");
    });
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => T0 + 12 * H,
      probeCiWait: mock(async () => GREEN),
      readRetainedStarts: () => retainedStarts,
    });
    expect(result.failures).toBeGreaterThan(0);
    expect(getThreadWaitBlocked(requestId)).toMatchObject({
      notices: 1,
      notifiedAt: first.notifiedAt,
      pendingNotice: null,
    });
    const failedId = (blockedCalls().at(-1)![2] as { messageId: string }).messageId;
    fail = false;
    publishPrompt.mockClear();
    await tick(T0 + 12 * H + 30_000);
    expect(blockedCalls()).toHaveLength(1);
    expect((blockedCalls()[0]![2] as { messageId: string }).messageId).toBe(failedId);
    expect((blockedCalls()[0]![1] as { prompt: string }).prompt).toContain("Lembrete 2 de 4");
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 2, pendingNotice: null });
  });

  it("B1: a process that stops between reserving the 4th reminder and publishing it does not lose it", async () => {
    await incident(100);
    // Reminders 1 to 3 were confirmed; the 4th is due 48 h after the 3rd.
    const turnId = "t-failed";
    const waitKey = "ci:filipexyz/ravi#1500";
    const seed = (notices: number, at: number) => {
      const previous = getThreadWaitBlocked(requestId);
      const version = reserveThreadWaitBlocked(requestId, previous, { turnId, waitKey, notices }, at)!;
      expect(confirmThreadWaitBlocked(requestId, version, at)).toBe(true);
    };
    seed(1, T0);
    seed(2, T0 + 12 * H);
    seed(3, T0 + 36 * H);
    const due = T0 + 36 * H + 48 * H;
    // The tick reserves the 4th and the process dies before the transport is called: simulate with the reservation
    // alone (the same write the tick makes), then a restart (database closed and reopened).
    const crashed = reserveThreadWaitBlocked(
      requestId,
      getThreadWaitBlocked(requestId),
      { turnId, waitKey, notices: 4 },
      due,
    );
    expect(crashed).not.toBeNull();
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 3, pendingNotice: 4 });
    closeRouterDb();
    closeSessionStore();
    publishPrompt.mockClear();
    // Inside the lease another tick leaves it alone; after it the 4th is resumed once, with its own delivery id.
    await tick(due + 30_000);
    expect(blockedCalls()).toHaveLength(0);
    await tick(due + 3 * 60_000);
    expect(blockedCalls()).toHaveLength(1);
    const [, payload, options] = blockedCalls()[0]!;
    expect((options as { messageId: string }).messageId).toEndWith(":ci:filipexyz/ravi#1500:4");
    expect((payload as { prompt: string }).prompt).toContain("Lembrete 4 de 4");
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 4, pendingNotice: null });
    await tick(due + 10 * 60_000);
    expect(blockedCalls()).toHaveLength(1);
    // The parent admits the 4th and last reminder exactly as the producer built it (message id, body id, receipt),
    // once, and again after its restart or a replay of the same publication.
    const admitted: string[] = [];
    const consume = () =>
      admitThreadWaitBlocked(parentKey, payload as RuntimeLaunchPrompt, async (accepted) => {
        admitted.push(String(accepted._slackThreadLifecycle?.eventId));
      });
    expect((payload as RuntimeLaunchPrompt)._slackThreadLifecycle?.eventId).toBe(
      (options as { messageId: string }).messageId,
    );
    expect(await consume()).toBe(true);
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    expect(await consume()).toBe(true);
    expect(admitted).toEqual([(options as { messageId: string }).messageId]);
  });

  it("N2: an uncertain publication that the producer released, then retried under the same id, reaches the parent once", async () => {
    await incident(100);
    const admitted: string[] = [];
    const consume = async (call: unknown[]) => {
      const [target, payload] = call as [string, RuntimeLaunchPrompt];
      return admitThreadWaitBlocked(target, payload, async (accepted) => {
        admitted.push(String(accepted._slackThreadLifecycle?.eventId));
      });
    };
    await tick(T0);
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(1);
    // The 2nd is published, the broker stores it, and the call still reports a failure: the producer releases the
    // reservation, so the row names only the 1st again.
    publishPrompt.mockClear();
    publishPrompt.mockImplementation(async (_target: unknown, payload: unknown) => {
      const type = (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType;
      if (type === "thread.wait_blocked") throw new Error("ack lost");
    });
    const failed = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => T0 + 12 * H,
      probeCiWait: mock(async () => GREEN),
      readRetainedStarts: () => retainedStarts,
    });
    expect(failed.failures).toBeGreaterThan(0);
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 1, pendingNotice: null });
    const stored = blockedCalls().slice();
    expect(stored).toHaveLength(1);
    // The stored copy reaches the parent late (its lane was busy, or the parent was paused): admitted, with a receipt.
    expect(await consume(stored[0]!)).toBe(true);
    expect(admitted).toHaveLength(2);
    // The producer retries under the same id once the transport answers: a new publication of the same id is consumed.
    publishPrompt.mockReset();
    publishPrompt.mockImplementation(async () => {});
    await tick(T0 + 12 * H + 30_000);
    expect(blockedCalls()).toHaveLength(1);
    expect((blockedCalls()[0]![2] as { messageId: string }).messageId).toBe(
      (stored[0]![2] as { messageId: string }).messageId,
    );
    await consume(blockedCalls()[0]!);
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted).size).toBe(2);
  });

  for (const order of ["original first", "republication first"] as const) {
    it(`CX-B1: the 4th reminder published twice (confirmation lost), the episode replaced, ${order}: one admission`, async () => {
      await incident(100);
      const turnId = "t-failed";
      const waitKey = "ci:filipexyz/ravi#1500";
      const seed = (notices: number, at: number) => {
        const previous = getThreadWaitBlocked(requestId);
        const version = reserveThreadWaitBlocked(requestId, previous, { turnId, waitKey, notices }, at)!;
        expect(confirmThreadWaitBlocked(requestId, version, at)).toBe(true);
      };
      seed(1, T0);
      seed(2, T0 + 12 * H);
      seed(3, T0 + 36 * H);
      const due = T0 + 36 * H + 48 * H;
      publishPrompt.mockClear();
      await tick(due);
      expect(blockedCalls()).toHaveLength(1);
      // The confirmation was lost: the row is a reservation again, and the lease passes.
      const row = getThreadWaitBlocked(requestId)!;
      getDb()
        .prepare(
          "UPDATE slack_thread_wait_blocked SET notices = 3, pending_notice = 4, pending_at = ?, updated_at = ? WHERE request_id = ?",
        )
        .run(due, row.updatedAt + 1, requestId);
      await tick(due + 120_000);
      expect(blockedCalls()).toHaveLength(2);
      const [original, republished] = blockedCalls();
      expect((original![2] as { messageId: string }).messageId).toBe(
        (republished![2] as { messageId: string }).messageId,
      );
      // Before either copy reaches the parent the wait changes: a new episode, and the producer's row no longer
      // names the 4th reminder at all.
      const moved = getThreadWaitBlocked(requestId)!;
      getDb()
        .prepare(
          "UPDATE slack_thread_wait_blocked SET wait_key = 'decision:other', notices = 0, pending_notice = NULL, pending_at = NULL, episode_at = ?, updated_at = ? WHERE request_id = ?",
        )
        .run(moved.episodeAt + 1, moved.updatedAt + 1, requestId);
      const admitted: string[] = [];
      const consume = (call: unknown[]) =>
        admitThreadWaitBlocked(parentKey, (call as [string, RuntimeLaunchPrompt])[1], async (accepted) => {
          admitted.push(String(accepted._slackThreadLifecycle?.eventId));
        });
      const copies = order === "original first" ? [original!, republished!] : [republished!, original!];
      for (const copy of copies) expect(await consume(copy)).toBe(true);
      expect(admitted).toHaveLength(1);
      closeRouterDb();
      closeSessionStore();
      getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
      for (const copy of copies) expect(await consume(copy)).toBe(true);
      expect(admitted).toHaveLength(1);
    });
  }

  it("B1: a first reminder that was reserved and never published is told as the 1st, not the 2nd", async () => {
    await incident(100);
    const turnId = "t-failed";
    const waitKey = "ci:filipexyz/ravi#1500";
    expect(reserveThreadWaitBlocked(requestId, null, { turnId, waitKey, notices: 1 }, T0 - 10 * 60_000)).not.toBeNull();
    closeRouterDb();
    closeSessionStore();
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
    expect((blockedCalls()[0]![1] as { prompt: string }).prompt).toContain("Lembrete 1 de 4");
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 1, pendingNotice: null });
  });

  it("B1: a reminder published whose confirmation was lost is resumed with the same delivery id", async () => {
    await incident(100);
    await tick(T0);
    const firstId = (blockedCalls()[0]![2] as { messageId: string }).messageId;
    // The publish went out, then the process stopped before confirming: the row is back to "reserved".
    const row = getThreadWaitBlocked(requestId)!;
    getDb()
      .prepare(
        "UPDATE slack_thread_wait_blocked SET notices = 0, notified_at = NULL, pending_notice = 1, pending_at = ?, updated_at = ? WHERE request_id = ?",
      )
      .run(T0, row.updatedAt + 1, requestId);
    publishPrompt.mockClear();
    await tick(T0 + 5 * 60_000);
    expect(blockedCalls()).toHaveLength(1);
    expect((blockedCalls()[0]![2] as { messageId: string }).messageId).toBe(firstId);
  });

  it("B1 (parent): two publications of the 4th-style reminder, confirmation lost, resumed at the lease, one admission at the parent, also after a restart", async () => {
    await incident(100);
    const admitted: string[] = [];
    const consume = async (call: unknown[]) => {
      const [target, payload] = call as [string, RuntimeLaunchPrompt];
      await admitThreadWaitBlocked(target, payload, async (accepted) => {
        admitted.push(String(accepted._slackThreadLifecycle?.eventId));
      });
    };
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(1);
    // The process stopped after publishing and before confirming: the row is a reservation again.
    const row = getThreadWaitBlocked(requestId)!;
    getDb()
      .prepare(
        "UPDATE slack_thread_wait_blocked SET notices = 0, notified_at = NULL, pending_notice = 1, pending_at = ?, updated_at = ? WHERE request_id = ?",
      )
      .run(T0, row.updatedAt + 1, requestId);
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    publishPrompt.mockClear();
    // Inside the lease nothing is published; at the lease the same reminder is published again (outside the
    // transport's 60 s duplicate window), and the parent admits it once.
    await tick(T0 + 90_000);
    expect(blockedCalls()).toHaveLength(0);
    await tick(T0 + 120_000);
    expect(blockedCalls()).toHaveLength(1);
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(1);
    // The same again after another restart of the parent's database: still one.
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(1);
    // The next reminder is a distinct event: it is admitted.
    publishPrompt.mockClear();
    await tick(T0 + 120_000 + 12 * H);
    expect(blockedCalls()).toHaveLength(1);
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted).size).toBe(2);
  });

  it("B1 (parent): a reminder whose first publication never reached the parent is admitted when republished", async () => {
    await incident(100);
    const admitted: string[] = [];
    const consume = async (call: unknown[]) => {
      const [target, payload] = call as [string, RuntimeLaunchPrompt];
      await admitThreadWaitBlocked(target, payload, async (accepted) => {
        admitted.push(String(accepted._slackThreadLifecycle?.eventId));
      });
    };
    await tick(T0);
    // The first publication is lost on the way (the parent consumed nothing); the confirmation is lost too.
    const row = getThreadWaitBlocked(requestId)!;
    getDb()
      .prepare(
        "UPDATE slack_thread_wait_blocked SET notices = 0, notified_at = NULL, pending_notice = 1, pending_at = ?, updated_at = ? WHERE request_id = ?",
      )
      .run(T0, row.updatedAt + 1, requestId);
    publishPrompt.mockClear();
    await tick(T0 + 120_000);
    for (const call of blockedCalls()) await consume(call);
    expect(admitted).toHaveLength(1);
  });

  it("a claimed request counts as work only while it can still resume; an eligible one always does (review N1)", async () => {
    await incident(100);
    const item = (eligibility: "eligible" | "claimed", ageMs: number, at: number) => ({
      itemId: "item-1",
      sessionName: childName,
      sessionKey: childKey,
      refusedAt: at - ageMs,
      lane: "background" as const,
      eligibility,
    });
    // A claim that stopped hours ago is not work: nothing runs it again, and it must not silence the reminder.
    retainedStarts = {
      items: [item("claimed", 5 * H, T0)],
      truncated: false,
      coverage: { status: "ok", error: null },
    };
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
    // A claim made a few minutes ago is a resume pass in flight.
    publishPrompt.mockClear();
    await tick(T0 + 12 * H);
    expect(blockedCalls()).toHaveLength(1);
    publishPrompt.mockClear();
    retainedStarts = {
      items: [item("claimed", 10 * 60_000, T0 + 12 * H + 24 * H)],
      truncated: false,
      coverage: { status: "ok", error: null },
    };
    await tick(T0 + 12 * H + 24 * H);
    expect(blockedCalls()).toHaveLength(0);
  });

  it("the reservation and the confirmation are stamped when they are written, not when the tick began (review N3)", async () => {
    await incident(100);
    let clock = T0;
    publishPrompt.mockImplementation(async (_target: unknown, payload: unknown) => {
      const type = (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType;
      if (type === "thread.wait_blocked") clock += 45_000;
    });
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => clock,
      probeCiWait: mock(async () => {
        clock += 30_000;
        return GREEN;
      }),
      readRetainedStarts: () => retainedStarts,
    });
    expect(result.failures).toBe(0);
    const record = getThreadWaitBlocked(requestId)!;
    // The CI read took 30 s before the reservation; the transport took 45 s before the confirmation.
    expect(record.episodeAt).toBeGreaterThanOrEqual(T0 + 30_000);
    expect(record.notifiedAt).toBe(T0 + 75_000);
    expect(record.pendingNotice).toBeNull();
  });

  it("does not move the failed-turn receipt: the reminder leaves the turn it noticed as the notice wrote it", async () => {
    await incident(100);
    const read = () =>
      getDb()
        .prepare("SELECT turn_id, notified_turn_id FROM slack_thread_turn_health WHERE request_id = ?")
        .get(requestId);
    await tick(T0);
    const before = read();
    expect(before).toMatchObject({ turn_id: "t-failed", notified_turn_id: "t-failed" });
    await tick(T0 + 12 * H);
    expect(blockedCalls().length).toBeGreaterThan(1);
    expect(read()).toEqual(before);
  });

  it("B2: a late failure of an older reservation never undoes what another reconciler wrote since", () => {
    const ci = { turnId: "t-failed", waitKey: "ci:filipexyz/ravi#1500", notices: 1 };
    const decision = { turnId: "t-failed", waitKey: "decision:dec-1", notices: 1 };
    // A reserves the 1st reminder of the CI wait (no row before) and stalls on the transport.
    const a = reserveThreadWaitBlocked(requestId, null, ci, T0)!;
    expect(a).not.toBeNull();
    // Two reconcilers that read the same row: only one reserves.
    const seen = getThreadWaitBlocked(requestId);
    const b = reserveThreadWaitBlocked(requestId, seen, decision, T0 + 1_000);
    expect(b).not.toBeNull();
    expect(reserveThreadWaitBlocked(requestId, seen, decision, T0 + 1_000)).toBeNull();
    expect(confirmThreadWaitBlocked(requestId, b!, T0 + 2_000)).toBe(true);
    const winner = getThreadWaitBlocked(requestId)!;
    expect(winner).toMatchObject({ waitKey: "decision:dec-1", notices: 1, pendingNotice: null });
    // A's late failure (release) and late confirmation are no-ops: the row is B's.
    releaseThreadWaitBlocked(requestId, a, T0 + 60_000);
    expect(confirmThreadWaitBlocked(requestId, a, T0 + 60_000)).toBe(false);
    expect(getThreadWaitBlocked(requestId)).toEqual(winner);
    // Same with a row that existed before A: A reserves the 2nd reminder, B moved the row on, A's release is a no-op.
    const c = reserveThreadWaitBlocked(requestId, winner, { ...decision, notices: 2 }, T0 + 13 * H)!;
    const seenByD = getThreadWaitBlocked(requestId)!;
    expect(confirmThreadWaitBlocked(requestId, c, T0 + 13 * H + 1_000)).toBe(true);
    const afterC = getThreadWaitBlocked(requestId)!;
    expect(seenByD.pendingNotice).toBe(2);
    releaseThreadWaitBlocked(requestId, c, T0 + 14 * H);
    expect(getThreadWaitBlocked(requestId)).toEqual(afterC);
  });

  it("N2 (Codex): a pause that lands while the wait rule reads GitHub stops the reminder before it is reserved", async () => {
    await incident(100);
    const probe = mock(async () => {
      applyWorkControl(parentKey, "owner", "stop", "!pause all");
      return GREEN;
    });
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => T0,
      probeCiWait: probe,
      readRetainedStarts: () => retainedStarts,
    });
    expect(result.failures).toBe(0);
    expect(probe).toHaveBeenCalled();
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toBeNull();
  });

  it("a saved start request keeps the reminder away (eligible, or claimed 20 min ago); an unread or partial list does too (CodeRabbit)", async () => {
    await incident(100);
    const saved = (eligibility: "eligible" | "claimed" | "closing") => ({
      itemId: "item-1",
      sessionName: childName,
      sessionKey: childKey,
      refusedAt: T0 - 20 * 60_000,
      lane: "background" as const,
      eligibility,
    });
    for (const eligibility of ["eligible", "claimed"] as const) {
      retainedStarts = { items: [saved(eligibility)], truncated: false, coverage: { status: "ok", error: null } };
      await tick(T0);
      expect(blockedCalls()).toHaveLength(0);
    }
    retainedStarts = { items: [], truncated: false, coverage: { status: "unavailable", error: "inbox unreadable" } };
    await tick(T0);
    retainedStarts = { items: [], truncated: true, coverage: { status: "ok", error: null } };
    await tick(T0);
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toBeNull();
    // A request that is only going to be closed, and one of another session, do not hold it back.
    retainedStarts = {
      items: [saved("closing"), { ...saved("eligible"), sessionName: "other", sessionKey: "other-key" }],
      truncated: false,
      coverage: { status: "ok", error: null },
    };
    await tick(T0);
    expect(blockedCalls()).toHaveLength(1);
  });

  it("an A, B, A flip of the wait is a new episode with its own delivery ids (CodeRabbit)", async () => {
    await incident(100);
    await tick(T0);
    const first = (blockedCalls()[0]![2] as { messageId: string }).messageId;
    const turnId = "t-failed";
    // The wait moves to a decision and back to the CI follow: the row holds one wait, so the CI episode starts over.
    const row = () => getThreadWaitBlocked(requestId)!;
    const toDecision = reserveThreadWaitBlocked(
      requestId,
      row(),
      { turnId, waitKey: "decision:d1", notices: 1 },
      T0 + H,
    )!;
    confirmThreadWaitBlocked(requestId, toDecision, T0 + H);
    publishPrompt.mockClear();
    await tick(T0 + 2 * H);
    expect(blockedCalls()).toHaveLength(1);
    const again = (blockedCalls()[0]![2] as { messageId: string }).messageId;
    expect(again).toContain(":ci:filipexyz/ravi#1500:1");
    expect(again).not.toBe(first);
  });

  it("a request held for a model credential is not told as an abandoned thread", async () => {
    await incident(100);
    ensureRuntimeCredentialTables();
    getDb()
      .prepare(`
      INSERT INTO runtime_credential_episodes
        (session_key, agent_id, provider, model, episode, turn_id, first_slot, expires_at, provider_reset, held)
      VALUES (?, 'main', 'codex', '', 'ep-1', 't-failed', 'slot-1', ?, ?, 1)
    `)
      .run(childKey, T0 + 3 * H, T0 + 2 * H);
    await tick(T0);
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toBeNull();
  });

  it("a failed turn whose authority evidence is gone settles without publishing, once", async () => {
    await incident(100);
    getDb().prepare("DELETE FROM session_events WHERE turn_id = 't-failed' AND event_type = 'adapter.request'").run();
    // The failed-turn notice settles for the same reason, and the settled-CI notice of the wait rule (an older
    // behaviour, not this rule's) fails on it too: two failures. The reminder is neither of them, and must not
    // retry every tick.
    await tick(T0, GREEN, 2);
    expect(blockedCalls()).toHaveLength(0);
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 4, pendingNotice: null });
    const state = getSlackThreadLifecycle(requestId)!;
    expect(state.status).toBe("open");
  });
});
