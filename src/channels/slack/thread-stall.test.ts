import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { openHandoff } from "../../handoffs/store.js";
import { dbFinishJob, dbRegisterJob } from "../../jobs/store.js";
import { closeSessionStore, getOrCreateSession, updateSessionName } from "../../router/sessions.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTrigger } from "../../triggers/triggers-db.js";
import { reconcileSlackThreadLifecycle } from "./thread-lifecycle.js";
import { getSlackThreadLifecycle, registerInboundSlackThread } from "./thread-lifecycle-store.js";
import { markThreadParentReturn } from "./thread-parent-return.js";
import {
  decideThreadStall,
  getThreadStallWatch,
  threadHasLiveJob,
  THREAD_STALL_IDLE_MS,
  THREAD_STALL_NUDGE_TIMEOUT_MS,
  THREAD_STALL_WATCH_WINDOW_MS,
  type ThreadStallInput,
  type ThreadStallTurn,
  type ThreadStallWatch,
} from "./thread-stall.js";

const NOW = 1_800_000_000_000;

function turn(overrides: Partial<ThreadStallTurn> = {}): ThreadStallTurn {
  return {
    turnId: "t1",
    status: "complete",
    startedAt: NOW - 20 * 60_000,
    completedAt: NOW - THREAD_STALL_IDLE_MS - 1,
    ...overrides,
  };
}

function nudged(overrides: Partial<ThreadStallWatch> = {}): ThreadStallWatch {
  return { requestId: "r1", turnId: "t1", stage: "nudged", nudgedAt: NOW - 60_000, followupTurnId: null, ...overrides };
}

function input(overrides: Partial<ThreadStallInput> = {}): ThreadStallInput {
  return {
    now: NOW,
    threadOpen: true,
    turn: turn(),
    turnOrigin: "agent",
    watch: null,
    queuedPrompt: false,
    returnRuleActive: false,
    openHandoff: false,
    openDecision: false,
    liveWaker: false,
    ...overrides,
  };
}

describe("decideThreadStall", () => {
  it("asks the thread to continue when it is open and nothing ran after a delegated turn", () => {
    expect(decideThreadStall(input())).toMatchObject({ kind: "nudge", turnId: "t1" });
  });

  it("waits the idle time before calling it a stall", () => {
    expect(decideThreadStall(input({ turn: turn({ completedAt: NOW - THREAD_STALL_IDLE_MS + 1 }) })).kind).toBe("none");
  });

  it("leaves alone a thread that declared a wait or will be woken", () => {
    expect(decideThreadStall(input({ openHandoff: true })).kind).toBe("none");
    expect(decideThreadStall(input({ openDecision: true })).kind).toBe("none");
    expect(decideThreadStall(input({ liveWaker: true })).kind).toBe("none");
    expect(decideThreadStall(input({ threadOpen: false })).kind).toBe("none");
  });

  it("does not depend on how the latest turn ended", () => {
    expect(decideThreadStall(input({ turn: turn({ status: "failed" }) }))).toMatchObject({ kind: "nudge" });
    expect(decideThreadStall(input({ turn: turn({ status: "interrupted" }) }))).toMatchObject({ kind: "nudge" });
  });

  it("waits while a prompt is queued for the thread", () => {
    expect(decideThreadStall(input({ queuedPrompt: true })).kind).toBe("none");
  });

  it("waits while the return rule chases the thread or already told the parent about this turn", () => {
    expect(decideThreadStall(input({ returnRuleActive: true })).kind).toBe("none");
  });

  it("leaves a person conversing in the thread alone, and turns without provenance", () => {
    expect(decideThreadStall(input({ turnOrigin: "human" })).kind).toBe("none");
    expect(decideThreadStall(input({ turnOrigin: "unknown" })).kind).toBe("none");
    expect(decideThreadStall(input({ turnOrigin: null })).kind).toBe("none");
  });

  it("ignores running and backlog turns", () => {
    expect(decideThreadStall(input({ turn: turn({ completedAt: null }) })).kind).toBe("none");
    expect(decideThreadStall(input({ turn: turn({ completedAt: NOW - THREAD_STALL_WATCH_WINDOW_MS - 1 }) })).kind).toBe(
      "none",
    );
  });

  it("asks once per turn: the stalled turn and its follow-up are never asked again", () => {
    const settled = nudged({ stage: "settled", followupTurnId: "f1" });
    expect(decideThreadStall(input({ watch: settled })).kind).toBe("none");
    expect(decideThreadStall(input({ watch: settled, turn: turn({ turnId: "f1" }) })).kind).toBe("none");
  });

  it("after the ask: settles when the thread declares a wait, closes or gets a waker", () => {
    const watch = nudged();
    const followup = turn({ turnId: "f1", startedAt: NOW - 50_000, completedAt: NOW - 40_000 });
    expect(decideThreadStall(input({ watch, turn: followup, openHandoff: true }))).toMatchObject({ kind: "settle" });
    expect(decideThreadStall(input({ watch, turn: followup, threadOpen: false }))).toMatchObject({ kind: "settle" });
    expect(decideThreadStall(input({ watch, turn: followup, liveWaker: true }))).toMatchObject({ kind: "settle" });
    expect(decideThreadStall(input({ watch, turn: null, openDecision: true }))).toMatchObject({ kind: "settle" });
  });

  it("after the ask: waits for the follow-up, then tells the parent if it stalls again", () => {
    const watch = nudged({ nudgedAt: NOW - 20 * 60_000 });
    const running = turn({ turnId: "f1", startedAt: NOW - 19 * 60_000, completedAt: null });
    expect(decideThreadStall(input({ watch, turn: running })).kind).toBe("none");
    const fresh = turn({ turnId: "f1", startedAt: NOW - 19 * 60_000, completedAt: NOW - 60_000 });
    expect(decideThreadStall(input({ watch, turn: fresh })).kind).toBe("none");
    const stale = turn({ turnId: "f1", startedAt: NOW - 19 * 60_000, completedAt: NOW - THREAD_STALL_IDLE_MS });
    expect(decideThreadStall(input({ watch, turn: stale }))).toMatchObject({
      kind: "inform",
      reason: "stalled_after_nudge",
      followupTurnId: "f1",
    });
  });

  it("after the ask: tells the parent when no follow-up ever starts", () => {
    expect(decideThreadStall(input({ watch: nudged({ nudgedAt: NOW - 60_000 }) })).kind).toBe("none");
    expect(
      decideThreadStall(input({ watch: nudged({ nudgedAt: NOW - THREAD_STALL_NUDGE_TIMEOUT_MS }) })),
    ).toMatchObject({ kind: "inform", reason: "nudge_unanswered", followupTurnId: null });
  });

  it("after the ask: a failed follow-up that leaves the thread stopped is still a stall", () => {
    const watch = nudged({ nudgedAt: NOW - 20 * 60_000 });
    const failed = turn({
      turnId: "f1",
      status: "failed",
      startedAt: NOW - 19 * 60_000,
      completedAt: NOW - 10 * 60_000,
    });
    expect(decideThreadStall(input({ watch, turn: failed }))).toMatchObject({
      kind: "inform",
      reason: "stalled_after_nudge",
    });
  });

  it("after the ask: waits while a prompt is queued behind the follow-up", () => {
    const watch = nudged({ nudgedAt: NOW - 20 * 60_000 });
    const stale = turn({ turnId: "f1", startedAt: NOW - 19 * 60_000, completedAt: NOW - 10 * 60_000 });
    expect(decideThreadStall(input({ watch, turn: stale, queuedPrompt: true })).kind).toBe("none");
  });
});

// The rule reads only Ravi's own records, so the same sequence must hold for any provider runtime.
describe.each(["claude", "codex", "pi"])("stalled thread through the gateway reconciliation (%s)", (provider) => {
  let stateDir: string | null = null;
  const parentKey = "stall-parent";
  const childKey = "stall-parent:thread:1713000000.000300";
  const childName = "stall-child";
  const requestId = "stall-thread";
  let now: number;
  let publishPrompt: ReturnType<typeof mock>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-stall-");
    now = Date.now();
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
      threadCanonicalChatId: "chat-thread-stall",
      providerThreadId: "1713000000.000300",
      seenAt: now - 60 * 60_000,
    });
    publishPrompt = mock(async () => {});
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function seedTurn(input: {
    turnId: string;
    startedAt: number;
    completedAt: number;
    origin: string;
    reply: string;
    failed?: boolean;
  }) {
    upsertSessionTurn({
      turnId: input.turnId,
      sessionKey: childKey,
      sessionName: childName,
      runId: `run-${input.turnId}`,
      provider,
      status: "running",
      startedAt: input.startedAt,
      updatedAt: input.startedAt,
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
      turnId: input.turnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: input.startedAt,
      payloadJson: { context_id: context.contextId, provider, turn_provenance: { origin: input.origin } },
    });
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: input.turnId,
      eventType: "response.emitted",
      eventGroup: "response",
      timestamp: input.completedAt - 1,
      payloadJson: { textLen: input.reply.length, mediaCount: 0, hasError: false },
      preview: input.reply,
    });
    recordTerminalTurnTrace({
      sessionKey: childKey,
      sessionName: childName,
      turnId: input.turnId,
      status: input.failed ? "failed" : "complete",
      eventType: input.failed ? "turn.failed" : "turn.complete",
      outputState: input.failed ? null : "final",
      completedAt: input.completedAt,
    });
  }

  async function tick(at = now) {
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => at,
    });
    expect(result.failures).toBe(0);
  }

  function calls(): Array<{ session: string; payload: Record<string, any>; options: { messageId?: string } }> {
    return publishPrompt.mock.calls.map(([session, payload, options]) => ({
      session: session as string,
      payload: payload as Record<string, any>,
      options: (options ?? {}) as { messageId?: string },
    }));
  }

  /**
   * A turn that stopped the thread with nothing declared: it failed after telling the parent "sigo nisso". A
   * turn that reported and ENDED WELL is a delivery and closes by itself (src/threads/autoclose.ts), so the
   * stall rule's own case is the thread that stopped without delivering.
   */
  function seedStoppedTurn(turnId: string, completedAt: number) {
    seedTurn({
      turnId,
      startedAt: completedAt - 5 * 60_000,
      completedAt,
      origin: "agent",
      reply: "Sigo nisso.",
      failed: true,
    });
    markThreadParentReturn(requestId, completedAt - 60_000);
  }

  /** The stall rule's own prompts; a failed turn also raises a turn-health notice, which is not this rule's. */
  function stallCalls() {
    return calls().filter((call) =>
      ["thread.stall_nudge", "thread.stalled"].includes(call.payload._slackThreadLifecycle?.eventType),
    );
  }

  function threadStatus(): string | undefined {
    return getSlackThreadLifecycle(requestId)?.status;
  }

  it("asks a stopped thread to continue once; a follow-up that reports and ends well closes by itself", async () => {
    seedStoppedTurn("s1", now - THREAD_STALL_IDLE_MS - 1_000);

    await tick();
    expect(stallCalls()).toHaveLength(1);
    const nudge = stallCalls()[0]!;
    expect(nudge.session).toBe(childName);
    expect(nudge.payload._slackThreadLifecycle).toMatchObject({ eventType: "thread.stall_nudge", turnId: "s1" });
    expect(nudge.payload.prompt).toContain("--awaiting");
    // Done means "hand the result": the thread then closes by itself, nobody closes it by hand.
    expect(nudge.payload.prompt).toContain("closes by itself");
    expect(nudge.payload.prompt).not.toContain("close-thread");
    expect(nudge.options.messageId).toBe(`slack-thread-stall-nudge:${requestId}:s1`);

    // Idempotent.
    await tick(now + 60_000);
    expect(stallCalls()).toHaveLength(1);

    // The follow-up reports to the parent and ends well, declaring no wait: that is a delivery.
    seedTurn({
      turnId: "s1f",
      startedAt: now + 70_000,
      completedAt: now + 90_000,
      origin: "agent",
      reply: "Feito.",
    });
    markThreadParentReturn(requestId, now + 80_000);
    await tick(now + 120_000);
    expect(threadStatus()).toBe("open");

    // Past the auto-close idle time: the thread closes by itself, and the parent gets no stall notice.
    await tick(now + 90_000 + THREAD_STALL_IDLE_MS);
    expect(threadStatus()).toBe("closed");
    expect(stallCalls()).toHaveLength(1);
    await tick(now + 90_000 + 3 * THREAD_STALL_IDLE_MS);
    expect(stallCalls()).toHaveLength(1);
  });

  it("a follow-up that replies without reporting is judged by the stall rule only, never chased twice", async () => {
    seedStoppedTurn("s7", now - THREAD_STALL_IDLE_MS - 1_000);
    await tick();
    expect(stallCalls()).toHaveLength(1);
    seedTurn({ turnId: "s7f", startedAt: now + 70_000, completedAt: now + 90_000, origin: "agent", reply: "Ok." });
    // The return rule would ask this turn for a return right away; the continuation belongs to the stall rule.
    await tick(now + 120_000);
    expect(calls().filter((call) => call.payload._slackThreadLifecycle?.eventType === "thread.return_nudge")).toEqual(
      [],
    );
    expect(stallCalls()).toHaveLength(1);
    await tick(now + 90_000 + THREAD_STALL_IDLE_MS);
    expect(stallCalls()).toHaveLength(2);
    expect(stallCalls()[1]!.payload._slackThreadLifecycle).toMatchObject({
      eventType: "thread.stalled",
      followupTurnId: "s7f",
    });
    // It delivered nothing: it does not close by itself.
    expect(threadStatus()).toBe("open");
    await tick(now + 90_000 + 2 * THREAD_STALL_IDLE_MS);
    expect(stallCalls()).toHaveLength(2);
  });

  it("does nothing while a gh-follow trigger replies to the thread (waiting on CI)", async () => {
    seedStoppedTurn("s2", now - THREAD_STALL_IDLE_MS - 1_000);
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9999",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: childName,
    });
    await tick();
    expect(stallCalls()).toHaveLength(0);
    // It waits on CI: it does not close by itself either.
    expect(threadStatus()).toBe("open");
  });

  it("does nothing while a detached job of the thread's session is still running", async () => {
    seedStoppedTurn("s3j", now - THREAD_STALL_IDLE_MS - 1_000);
    dbRegisterJob({
      id: "job_stall_live",
      sessionName: childName,
      command: "sleep 1",
      logPath: "/tmp/job_stall_live.log",
      pid: 1,
    });
    await tick();
    expect(stallCalls()).toHaveLength(0);

    // The job ends: the thread is now stalled.
    dbFinishJob("job_stall_live", { status: "succeeded", exitCode: 0, signal: null });
    await tick();
    expect(stallCalls()).toHaveLength(1);
  });

  it("does nothing while a background task of the thread is still running", async () => {
    seedStoppedTurn("s3", now - THREAD_STALL_IDLE_MS - 1_000);
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: "s3",
      eventType: "background_task.started",
      eventGroup: "runtime",
      timestamp: now - 10 * 60_000,
      payloadJson: { taskId: "bg-1", description: "pr publish" },
    });
    await tick();
    expect(stallCalls()).toHaveLength(0);

    // The task ends: the thread is now stalled.
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: "s3",
      eventType: "background_task.finished",
      eventGroup: "runtime",
      timestamp: now - 60_000,
      payloadJson: { taskId: "bg-1", status: "completed" },
    });
    await tick();
    expect(stallCalls()).toHaveLength(1);
    expect(stallCalls()[0]!.payload._slackThreadLifecycle).toMatchObject({ eventType: "thread.stall_nudge" });
  });

  it("does nothing when the thread declared it waits on the parent with --awaiting", async () => {
    seedStoppedTurn("s4", now - THREAD_STALL_IDLE_MS - 1_000);
    openHandoff({
      childSessionKey: childKey,
      parentSessionKey: parentKey,
      kind: "review",
      ref: "filipexyz/ravi#9998",
      now: now - 4 * 60_000,
    });
    await tick();
    expect(stallCalls()).toHaveLength(0);
  });

  it("settles without telling the parent when the follow-up closes the thread or declares a wait", async () => {
    seedStoppedTurn("s5", now - THREAD_STALL_IDLE_MS - 1_000);
    await tick();
    expect(stallCalls()).toHaveLength(1);
    seedTurn({ turnId: "s5f", startedAt: now + 70_000, completedAt: now + 90_000, origin: "agent", reply: "Aguardo." });
    openHandoff({
      childSessionKey: childKey,
      parentSessionKey: parentKey,
      kind: "merge",
      ref: "filipexyz/ravi#9997",
      now: now + 85_000,
    });
    await tick(now + 90_000 + THREAD_STALL_IDLE_MS);
    expect(stallCalls()).toHaveLength(1);
    expect(getThreadStallWatch(requestId)).toMatchObject({ stage: "settled", followupTurnId: "s5f" });
    // It waits on its parent's merge: it stays open.
    expect(threadStatus()).toBe("open");
  });

  it("asks a thread whose latest turn failed and left it stopped", async () => {
    const completedAt = now - THREAD_STALL_IDLE_MS - 1_000;
    seedTurn({ turnId: "s8", startedAt: completedAt - 60_000, completedAt, origin: "agent", reply: "", failed: true });
    await tick();
    const stall = calls().filter((call) => call.payload._slackThreadLifecycle?.eventType === "thread.stall_nudge");
    expect(stall).toHaveLength(1);
    expect(stall[0]!.payload._slackThreadLifecycle).toMatchObject({ turnId: "s8" });
  });

  it("waits while a prompt is queued for the thread, and not past the queue window", async () => {
    seedStoppedTurn("s9", now - THREAD_STALL_IDLE_MS - 1_000);
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      eventType: "prompt.published",
      eventGroup: "prompt",
      timestamp: now - 2 * 60_000,
      payloadJson: { promptChars: 10 },
    });
    await tick();
    expect(stallCalls()).toHaveLength(0);
    // The prompt never started a turn: past the window the thread is idle again.
    await tick(now - 2 * 60_000 + THREAD_STALL_NUDGE_TIMEOUT_MS + 1_000);
    expect(stallCalls()).toHaveLength(1);
    expect(stallCalls()[0]!.payload._slackThreadLifecycle).toMatchObject({
      eventType: "thread.stall_nudge",
      turnId: "s9",
    });
  });

  it("lets the return rule ask first for a turn that told its parent nothing; a reporting answer then closes", async () => {
    seedTurn({
      turnId: "s10",
      startedAt: now - 3 * 60_000,
      completedAt: now - 2 * 60_000,
      origin: "agent",
      reply: "Feito o passo 1.",
    });
    await tick();
    expect(calls()).toHaveLength(1);
    expect(calls()[0]!.payload._slackThreadLifecycle).toMatchObject({ eventType: "thread.return_nudge" });

    // Past the idle time while the return rule waits for its answer: the stall rule stays out, and the
    // thread, which delivered nothing yet, stays open.
    await tick(now + THREAD_STALL_IDLE_MS);
    expect(calls()).toHaveLength(1);
    expect(threadStatus()).toBe("open");

    // The answer reports to the parent and ends well: a delivery, the thread closes by itself.
    seedTurn({
      turnId: "s10f",
      startedAt: now + THREAD_STALL_IDLE_MS + 10_000,
      completedAt: now + THREAD_STALL_IDLE_MS + 30_000,
      origin: "agent",
      reply: "Passo 2 feito.",
    });
    markThreadParentReturn(requestId, now + THREAD_STALL_IDLE_MS + 20_000);
    await tick(now + THREAD_STALL_IDLE_MS + 40_000);
    expect(threadStatus()).toBe("open");
    await tick(now + 2 * THREAD_STALL_IDLE_MS + 40_000);
    expect(threadStatus()).toBe("closed");
    expect(stallCalls()).toHaveLength(0);
  });

  it("leaves a thread conversing with a person alone", async () => {
    seedTurn({
      turnId: "s6",
      startedAt: now - 20 * 60_000,
      completedAt: now - THREAD_STALL_IDLE_MS - 1_000,
      origin: "human",
      reply: "Respondi aqui.",
    });
    markThreadParentReturn(requestId, now - THREAD_STALL_IDLE_MS - 2_000);
    await tick();
    expect(calls()).toHaveLength(0);
  });
});

describe("threadHasLiveJob: what asks for the job and what fails closed", () => {
  let stateDir: string | null = null;
  const key = "agent:main:thread:live-job-1";

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-live-job-");
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const live = (id: string, sessionName: string) =>
    dbRegisterJob({ id, sessionName, command: "sleep 1", logPath: `/tmp/${id}.log`, pid: 1 });

  it("asks the session's current name when the thread record still carries an old one", () => {
    getOrCreateSession(key, "main", "/tmp/ravi", { name: "current-name" });
    live("job_current", "current-name");
    expect(threadHasLiveJob(key, "stale-record-name")).toBe(true);
  });

  it("asks the thread record's name when the session carries another one", () => {
    getOrCreateSession(key, "main", "/tmp/ravi", { name: "session-name" });
    live("job_record", "record-name");
    expect(threadHasLiveJob(key, "record-name")).toBe(true);
  });

  it("asks the names the session's recent turns and events were recorded under", () => {
    // A turn started under "old-name", renamed its own session and wrote a job from its context: the job holds the
    // old name while the record and the session both say "new-name".
    getOrCreateSession(key, "main", "/tmp/ravi", { name: "old-name" });
    upsertSessionTurn({
      turnId: "turn-rn",
      sessionKey: key,
      sessionName: "old-name",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
    });
    recordSessionEvent({
      sessionKey: key,
      sessionName: "old-name",
      turnId: "turn-rn",
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: 1_000,
      payloadJson: {},
    });
    updateSessionName(key, "new-name");
    // The terminal write of that turn already carries the new name.
    upsertSessionTurn({
      turnId: "turn-rn",
      sessionKey: key,
      sessionName: "new-name",
      status: "complete",
      startedAt: 1_000,
      completedAt: 2_000,
      updatedAt: 2_000,
    });
    live("job_old_name", "old-name");
    expect(threadHasLiveJob(key, "new-name")).toBe(true);
  });

  it("finds nothing alive for a session whose names have no pending job", () => {
    getOrCreateSession(key, "main", "/tmp/ravi", { name: "idle-name" });
    live("job_elsewhere", "someone-else");
    expect(threadHasLiveJob(key, "idle-name")).toBe(false);
  });

  it("counts a thread whose session name cannot be resolved as having a live job (fail closed)", () => {
    // No session under the key and no name on the record: nothing to ask, so nothing can be said to be idle.
    expect(threadHasLiveJob("agent:main:thread:missing", undefined)).toBe(true);
    expect(threadHasLiveJob("agent:main:thread:missing", null)).toBe(true);
  });
});
