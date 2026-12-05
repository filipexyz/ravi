import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { askDecisionRecord } from "../../decisions/store.js";
import { acknowledgeHandoff, listHandoffs, openHandoff } from "../../handoffs/store.js";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  decideThreadAutoClose,
  THREAD_AUTOCLOSE_CARD_NOTE,
  THREAD_AUTOCLOSE_IDLE_MS,
  THREAD_AUTOCLOSE_PER_TICK,
  type ThreadAutoCloseInput,
} from "../../threads/autoclose.js";
import { dbCreateTrigger, dbGetTrigger } from "../../triggers/triggers-db.js";
import { closeSlackThreadRecord, reconcileSlackThreadLifecycle } from "./thread-lifecycle.js";
import { getSlackThreadLifecycle, registerInboundSlackThread } from "./thread-lifecycle-store.js";
import { reopenThreadsForDeliveredInstructions } from "./thread-instruction-delivery.js";
import { markThreadParentReturn } from "./thread-parent-return.js";

const NOW = 1_800_000_000_000;

function input(overrides: Partial<ThreadAutoCloseInput> = {}): ThreadAutoCloseInput {
  return {
    now: NOW,
    threadOpen: true,
    automationRun: false,
    turn: { turnId: "t1", status: "complete", startedAt: NOW - 10 * 60_000, completedAt: NOW - 5 * 60_000 },
    turnOrigin: "agent",
    lastReturnAt: NOW - 6 * 60_000,
    decisionSince: () => false,
    wait: null,
    otherActiveTrigger: false,
    queuedPrompt: false,
    attention: false,
    ...overrides,
  };
}

describe("decideThreadAutoClose", () => {
  it("closes a thread whose latest turn ended well after sending its parent a return, with nothing pending", () => {
    expect(decideThreadAutoClose(input())).toEqual({ kind: "close", turnId: "t1", deliveredAt: NOW - 5 * 60_000 });
  });

  it("waits the idle time after the later of the turn's end and the return", () => {
    const turn = { turnId: "t1", status: "complete" as const, startedAt: NOW - 3 * 60_000, completedAt: NOW - 60_000 };
    expect(decideThreadAutoClose(input({ turn, lastReturnAt: NOW - 90_000 }))).toMatchObject({ reason: "idle" });
    expect(
      decideThreadAutoClose(input({ turn, lastReturnAt: NOW - 90_000, now: NOW - 60_000 + THREAD_AUTOCLOSE_IDLE_MS })),
    ).toMatchObject({ kind: "close" });
  });

  it("needs a return from the latest turn: one from an earlier turn does not count", () => {
    expect(decideThreadAutoClose(input({ lastReturnAt: NOW - 11 * 60_000 }))).toMatchObject({ reason: "no_return" });
    expect(decideThreadAutoClose(input({ lastReturnAt: null }))).toMatchObject({ reason: "no_return" });
    // A decision the turn opened is a return too (it is then an open wait, below).
    expect(decideThreadAutoClose(input({ lastReturnAt: null, decisionSince: () => true }))).toMatchObject({
      kind: "close",
    });
  });

  it("never closes a thread that waits: handoff, decision, CI follow or background task", () => {
    for (const kind of ["review", "merge", "decision", "instruction", "dispatch", "ci", "task"] as const) {
      expect(decideThreadAutoClose(input({ wait: { kind, ref: null, since: NOW - 60_000 } }))).toMatchObject({
        kind: "none",
        reason: "waiting",
      });
    }
  });

  it("never closes with another active trigger, a queued prompt or attention on the turn", () => {
    expect(decideThreadAutoClose(input({ otherActiveTrigger: true }))).toMatchObject({ reason: "trigger" });
    expect(decideThreadAutoClose(input({ queuedPrompt: true }))).toMatchObject({ reason: "queued" });
    expect(decideThreadAutoClose(input({ attention: true }))).toMatchObject({ reason: "attention" });
  });

  it("leaves running, failed and person turns, closed threads and automation runs alone", () => {
    const base = input().turn!;
    expect(decideThreadAutoClose(input({ turn: { ...base, completedAt: null } }))).toMatchObject({
      reason: "turn_running",
    });
    for (const status of ["failed", "interrupted", "aborted"] as const) {
      expect(decideThreadAutoClose(input({ turn: { ...base, status } }))).toMatchObject({
        reason: "turn_not_complete",
      });
    }
    for (const turnOrigin of ["human", "unknown", null] as const) {
      expect(decideThreadAutoClose(input({ turnOrigin }))).toMatchObject({ reason: "person_turn" });
    }
    expect(decideThreadAutoClose(input({ threadOpen: false }))).toMatchObject({ reason: "closed" });
    expect(decideThreadAutoClose(input({ automationRun: true }))).toMatchObject({ reason: "automation_run" });
    expect(decideThreadAutoClose(input({ turn: null }))).toMatchObject({ reason: "no_turn" });
  });

  it("sees through a silent runtime wake that ran after the delivery (a finished job woke the thread)", () => {
    const delivered = {
      turnId: "t1",
      status: "complete" as const,
      startedAt: NOW - 10 * 60_000,
      completedAt: NOW - 8 * 60_000,
    };
    const wake = {
      turnId: "t2",
      status: "complete" as const,
      startedAt: NOW - 7 * 60_000,
      completedAt: NOW - 7 * 60_000 + 3_000,
      outputState: "silent" as const,
    };
    const wakes = { turn: wake, turnOrigin: "unknown" as const, lastReturnAt: NOW - 8 * 60_000 - 5_000 };
    // Without the earlier turns the latest turn is the only one read, as before.
    expect(decideThreadAutoClose(input(wakes))).toMatchObject({ reason: "person_turn" });
    expect(decideThreadAutoClose(input({ ...wakes, earlierTurns: [{ turn: delivered, origin: "agent" }] }))).toEqual({
      kind: "close",
      turnId: "t1",
      deliveredAt: NOW - 7 * 60_000 + 3_000,
    });
    // The idle time runs from the end of the wake.
    expect(
      decideThreadAutoClose(
        input({ ...wakes, now: wake.completedAt + 1_000, earlierTurns: [{ turn: delivered, origin: "agent" }] }),
      ),
    ).toMatchObject({ reason: "idle" });
    // Several wakes in a row.
    const wake2 = { ...wake, turnId: "t3", startedAt: NOW - 6 * 60_000, completedAt: NOW - 6 * 60_000 + 2_000 };
    expect(
      decideThreadAutoClose(
        input({
          ...wakes,
          turn: wake2,
          earlierTurns: [
            { turn: wake, origin: "unknown" },
            { turn: delivered, origin: "agent" },
          ],
        }),
      ),
    ).toMatchObject({ kind: "close", turnId: "t1" });
  });

  it("does not see through a wake that said something, a person's turn, a failed turn or one that never delivered", () => {
    const delivered = {
      turnId: "t1",
      status: "complete" as const,
      startedAt: NOW - 10 * 60_000,
      completedAt: NOW - 8 * 60_000,
    };
    const wake = {
      turnId: "t2",
      status: "complete" as const,
      startedAt: NOW - 7 * 60_000,
      completedAt: NOW - 7 * 60_000 + 3_000,
      outputState: "silent" as const,
    };
    const base = { turn: wake, turnOrigin: "unknown" as const, lastReturnAt: NOW - 8 * 60_000 - 5_000 };
    const earlierTurns = [{ turn: delivered, origin: "agent" as const }];
    // The wake answered someone: a reply is waiting on the person, not on the thread's delivery.
    expect(
      decideThreadAutoClose(input({ ...base, turn: { ...wake, outputState: "final" }, earlierTurns })),
    ).toMatchObject({ reason: "person_turn" });
    // A person's silent turn is still theirs.
    expect(decideThreadAutoClose(input({ ...base, turnOrigin: "human", earlierTurns }))).toMatchObject({
      reason: "person_turn",
    });
    // The turn before the wake failed or is still running.
    expect(
      decideThreadAutoClose(
        input({ ...base, earlierTurns: [{ turn: { ...delivered, status: "failed" }, origin: "agent" }] }),
      ),
    ).toMatchObject({ reason: "turn_not_complete" });
    expect(
      decideThreadAutoClose(
        input({ ...base, earlierTurns: [{ turn: { ...delivered, completedAt: null }, origin: "agent" }] }),
      ),
    ).toMatchObject({ reason: "turn_running" });
    // The turn before the wake reported nothing: there is still no delivery.
    expect(decideThreadAutoClose(input({ ...base, lastReturnAt: null, earlierTurns }))).toMatchObject({
      reason: "no_return",
    });
    // An earlier turn that was a person's keeps the thread open.
    expect(
      decideThreadAutoClose(input({ ...base, earlierTurns: [{ turn: delivered, origin: "human" }] })),
    ).toMatchObject({ reason: "person_turn" });
    // A wake still running is not the latest turn to read through.
    expect(decideThreadAutoClose(input({ ...base, turn: { ...wake, completedAt: null }, earlierTurns }))).toMatchObject(
      { reason: "turn_running" },
    );
  });
});

describe.each(["claude", "codex", "pi"])("thread that delivered closes by itself (%s)", (provider) => {
  let stateDir: string | null = null;
  const parentKey = "autoclose-parent";
  let now: number;
  let publishPrompt: ReturnType<typeof mock>;
  let publishEvent: ReturnType<typeof mock>;
  let threads = 0;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-autoclose-");
    now = Date.now();
    threads = 0;
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    publishPrompt = mock(async () => {});
    publishEvent = mock(async () => {});
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  /** A Slack thread of the parent with a child session; returns its request id, child key and name. */
  function seedThread(seenAt = now - 60 * 60_000) {
    threads++;
    const ts = `1713000000.${String(400 + threads).padStart(6, "0")}`;
    const childKey = `${parentKey}:thread:${ts}`;
    const childName = `autoclose-child-${threads}`;
    const requestId = `autoclose-thread-${threads}`;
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
      threadCanonicalChatId: `chat-thread-autoclose-${threads}`,
      providerThreadId: ts,
      seenAt,
    });
    return { requestId, childKey, childName };
  }

  function seedTurn(
    thread: { childKey: string; childName: string },
    turn: {
      turnId: string;
      startedAt: number;
      completedAt: number | null;
      origin?: string;
      failed?: boolean;
      /** A turn that emitted nothing (a runtime wake: a finished background job, a notice). */
      silent?: boolean;
    },
  ) {
    upsertSessionTurn({
      turnId: turn.turnId,
      sessionKey: thread.childKey,
      sessionName: thread.childName,
      runId: `run-${turn.turnId}`,
      provider,
      status: "running",
      startedAt: turn.startedAt,
      updatedAt: turn.startedAt,
    });
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionKey: thread.childKey,
      sessionName: thread.childName,
      capabilities: [],
      metadata: { actorAuthorizationMode: "invoke-only" },
    });
    recordSessionEvent({
      sessionKey: thread.childKey,
      sessionName: thread.childName,
      turnId: turn.turnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: turn.startedAt,
      payloadJson: { context_id: context.contextId, provider, turn_provenance: { origin: turn.origin ?? "agent" } },
    });
    if (turn.completedAt === null) return;
    if (!turn.silent)
      recordSessionEvent({
        sessionKey: thread.childKey,
        sessionName: thread.childName,
        turnId: turn.turnId,
        eventType: "response.emitted",
        eventGroup: "response",
        timestamp: turn.completedAt - 1,
        payloadJson: { textLen: 5, mediaCount: 0, hasError: false },
        preview: "Feito.",
      });
    recordTerminalTurnTrace({
      sessionKey: thread.childKey,
      sessionName: thread.childName,
      turnId: turn.turnId,
      status: turn.failed ? "failed" : "complete",
      eventType: turn.failed ? "turn.failed" : "turn.complete",
      outputState: turn.failed ? null : turn.silent ? "silent" : "final",
      completedAt: turn.completedAt,
    });
  }

  /** A turn that reported its result to the parent (`sessions report`, no `--awaiting`) and ended well. */
  function seedDelivered(thread: ReturnType<typeof seedThread>, completedAt: number, turnId = "d1") {
    seedTurn(thread, { turnId, startedAt: completedAt - 3 * 60_000, completedAt });
    markThreadParentReturn(thread.requestId, completedAt - 30_000);
  }

  async function tick(at = now) {
    const result = await reconcileSlackThreadLifecycle({ publishPrompt, publishEvent, now: () => at });
    expect(result.failures).toBe(0);
  }

  const status = (requestId: string) => getSlackThreadLifecycle(requestId)?.status;

  it("closes after the idle time, silently to the parent, with the 'concluída' note on its card", async () => {
    const thread = seedThread();
    seedDelivered(thread, now - 60_000);
    await tick();
    expect(status(thread.requestId)).toBe("open");

    await tick(now - 60_000 + THREAD_AUTOCLOSE_IDLE_MS);
    const record = getSlackThreadLifecycle(thread.requestId)!;
    expect(record.status).toBe("closed");
    // No return requested: the parent already has the report, nothing new is sent to it.
    expect(record.parentReturnRequested).toBe(false);
    expect(publishPrompt.mock.calls.filter(([session]) => session === parentKey)).toEqual([]);
    // The closed event carries the thread; the card is updated by the lifecycle's outbound.
    expect(publishEvent.mock.calls.some(([topic]) => String(topic).includes("closed"))).toBe(true);
    expect(THREAD_AUTOCLOSE_CARD_NOTE).toContain("Concluída");
  });

  it("stays open while it waits with --awaiting, and closes once the parent resolves the wait", async () => {
    const thread = seedThread();
    seedDelivered(thread, now - 10 * 60_000);
    const { handoff } = openHandoff({
      childSessionKey: thread.childKey,
      parentSessionKey: parentKey,
      kind: "merge",
      ref: "filipexyz/ravi#9990",
      now: now - 10 * 60_000,
    });
    await tick();
    expect(status(thread.requestId)).toBe("open");

    // The parent merges and acknowledges: the reviewer waited only for that.
    acknowledgeHandoff(handoff.id, "merged", now);
    expect(listHandoffs({ childSessionKey: thread.childKey })).toEqual([]);
    await tick(now + 1_000);
    expect(status(thread.requestId)).toBe("closed");
  });

  it("stays open while a PR follow or another trigger replies to it, or a background task runs", async () => {
    const followed = seedThread();
    seedDelivered(followed, now - 10 * 60_000, "f1");
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9991",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: followed.childName,
    });
    const triggered = seedThread();
    seedDelivered(triggered, now - 10 * 60_000, "g1");
    dbCreateTrigger({
      name: "page-comments",
      topic: "ravi.pages.comment.>",
      message: "comment",
      replySession: triggered.childKey,
    });
    const tasked = seedThread();
    seedDelivered(tasked, now - 10 * 60_000, "h1");
    recordSessionEvent({
      sessionKey: tasked.childKey,
      sessionName: tasked.childName,
      turnId: "h1",
      eventType: "background_task.started",
      eventGroup: "runtime",
      timestamp: now - 11 * 60_000,
      payloadJson: { taskId: "bg-1", description: "pr publish" },
    });
    await tick();
    expect(status(followed.requestId)).toBe("open");
    expect(status(triggered.requestId)).toBe("open");
    expect(status(tasked.requestId)).toBe("open");
  });

  it("stays open with an open decision, a queued prompt, or a latest turn that did not deliver", async () => {
    const decided = seedThread();
    seedDelivered(decided, now - 10 * 60_000, "j1");
    const record = getSlackThreadLifecycle(decided.requestId)!;
    askDecisionRecord(
      { type: "thread", id: decided.requestId, chatId: record.threadCanonicalChatId!, sessionKey: decided.childKey },
      { key: "default", ask: "Qual caminho?" },
    );
    const queued = seedThread();
    seedDelivered(queued, now - 10 * 60_000, "k1");
    recordSessionEvent({
      sessionKey: queued.childKey,
      sessionName: queued.childName,
      eventType: "prompt.published",
      eventGroup: "prompt",
      timestamp: now - 60_000,
      payloadJson: { promptChars: 10 },
    });
    const silent = seedThread();
    // Returned in an earlier turn, then a turn that told the parent nothing.
    markThreadParentReturn(silent.requestId, now - 30 * 60_000);
    seedTurn(silent, { turnId: "l1", startedAt: now - 12 * 60_000, completedAt: now - 10 * 60_000 });
    const failed = seedThread();
    seedTurn(failed, { turnId: "m1", startedAt: now - 12 * 60_000, completedAt: now - 10 * 60_000, failed: true });
    markThreadParentReturn(failed.requestId, now - 11 * 60_000);
    const person = seedThread();
    seedTurn(person, { turnId: "n1", startedAt: now - 12 * 60_000, completedAt: now - 10 * 60_000, origin: "human" });
    markThreadParentReturn(person.requestId, now - 11 * 60_000);
    const running = seedThread();
    seedTurn(running, { turnId: "o1", startedAt: now - 12 * 60_000, completedAt: null });
    markThreadParentReturn(running.requestId, now - 11 * 60_000);

    await tick();
    for (const thread of [decided, queued, silent, failed, person, running]) {
      expect(status(thread.requestId)).toBe("open");
    }
  });

  it("closes a thread whose delivery was followed by a silent runtime wake, and keeps one whose wake was a person's", async () => {
    const woken = seedThread();
    seedDelivered(woken, now - 20 * 60_000, "w1");
    seedTurn(woken, {
      turnId: "w2",
      startedAt: now - 19 * 60_000,
      completedAt: now - 19 * 60_000 + 3_000,
      origin: "unknown",
      silent: true,
    });
    const person = seedThread();
    seedDelivered(person, now - 20 * 60_000, "p1");
    seedTurn(person, {
      turnId: "p2",
      startedAt: now - 19 * 60_000,
      completedAt: now - 19 * 60_000 + 3_000,
      origin: "human",
      silent: true,
    });
    const talked = seedThread();
    seedDelivered(talked, now - 20 * 60_000, "q1");
    seedTurn(talked, {
      turnId: "q2",
      startedAt: now - 19 * 60_000,
      completedAt: now - 19 * 60_000 + 3_000,
      origin: "unknown",
    });

    await tick();
    expect(status(woken.requestId)).toBe("closed");
    expect(status(person.requestId)).toBe("open");
    expect(status(talked.requestId)).toBe("open");
  });

  it("closes the backlog of delivered threads in batches on the first ticks, without notices to the parent", async () => {
    const backlog = Array.from({ length: THREAD_AUTOCLOSE_PER_TICK + 2 }, (_, index) => {
      const thread = seedThread(now - 3 * 24 * 60 * 60_000);
      seedDelivered(thread, now - 2 * 24 * 60 * 60_000, `b${index}`);
      return thread;
    });
    await tick();
    expect(backlog.filter((thread) => status(thread.requestId) === "closed")).toHaveLength(THREAD_AUTOCLOSE_PER_TICK);
    await tick(now + 30_000);
    expect(backlog.every((thread) => status(thread.requestId) === "closed")).toBe(true);
    expect(publishPrompt.mock.calls.filter(([session]) => session === parentKey)).toEqual([]);
  });

  it("a parent instruction queued behind the close does not reopen a thread that closed by itself", async () => {
    const thread = seedThread();
    seedDelivered(thread, now - 10 * 60_000);
    await tick();
    expect(status(thread.requestId)).toBe("closed");
    const reopened = reopenThreadsForDeliveredInstructions([
      {
        _slackThreadLifecycle: {
          eventId: "late-instruction",
          eventType: "thread.message",
          requestId: thread.requestId,
          parentSessionKey: parentKey,
          childSessionKey: thread.childKey,
          childSessionName: thread.childName,
          providerThreadId: getSlackThreadLifecycle(thread.requestId)!.providerThreadId!,
        },
      } as never,
    ]);
    expect(reopened).toEqual([]);
    expect(status(thread.requestId)).toBe("closed");
  });

  it("the auto-close keeps a PR follow with the thread: an active follow refuses the close, nothing moves", async () => {
    const thread = seedThread();
    seedDelivered(thread, now - 10 * 60_000);
    const follow = dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9992",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: thread.childName,
    });
    const record = getSlackThreadLifecycle(thread.requestId)!;
    await expect(
      closeSlackThreadRecord(record, undefined, { publishPrompt, publishEvent }, { keepFollows: true }),
    ).rejects.toMatchObject({ code: "THREAD_TRIGGERS_PENDING" });
    expect(status(thread.requestId)).toBe("open");
    expect(dbGetTrigger(follow.id)?.replySession).toBe(thread.childName);
  });
});
