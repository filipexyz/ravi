import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { openHandoff } from "../../handoffs/store.js";
import { dbSetSetting, getDb } from "../../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTrigger } from "../../triggers/triggers-db.js";
import type { PrCiState } from "../../hooks/gh-pr-ci-state.js";
import { buildSlackThreadCard } from "./thread-card.js";
import { getSlackThreadLifecycle } from "./thread-lifecycle-store.js";
import { reconcileSlackThreadLifecycle, summarizeSlackThread } from "./thread-lifecycle.js";
import { registerInboundSlackThread } from "./thread-lifecycle-store.js";
import { markThreadParentReturn } from "./thread-parent-return.js";
import {
  decideThreadWait,
  getThreadWaitWatch,
  THREAD_WAIT_DEFAULT_DEADLINE_MINUTES,
  THREAD_WAIT_PERSON_QUIET_MS,
  THREAD_WAIT_PR_REPROBE_MS,
  threadWaitDeadlineMs,
  threadWaitMaxRechecks,
  type ThreadWaitInput,
  type ThreadWaitWatch,
} from "../../threads/wait.js";
import { reconcileThreadWaitRule, type ThreadWaitPorts } from "../../threads/wait-reconcile.js";

const NOW = 1_800_000_000_000;
const CI_MS = 15 * 60_000;

function input(overrides: Partial<ThreadWaitInput> = {}): ThreadWaitInput {
  return {
    now: NOW,
    threadOpen: true,
    wait: { kind: "ci", ref: "filipexyz/ravi#1", since: NOW - 30 * 60_000 },
    turn: { turnId: "t1", startedAt: NOW - 25 * 60_000, completedAt: NOW - CI_MS - 1 },
    turnOrigin: "agent",
    queuedPrompt: false,
    watch: null,
    deadlineMs: CI_MS,
    maxRechecks: 3,
    progressSince: () => false,
    ...overrides,
  };
}

function watch(overrides: Partial<ThreadWaitWatch> = {}): ThreadWaitWatch {
  return {
    requestId: "r1",
    waitKey: "ci:filipexyz/ravi#1",
    rechecks: 1,
    lastRecheckAt: NOW - CI_MS - 1,
    informedAt: null,
    cardWaitKey: "ci:filipexyz/ravi#1",
    updatedAt: NOW - CI_MS - 1,
    ...overrides,
  };
}

describe("decideThreadWait", () => {
  it("wakes the thread to recheck once the deadline passes", () => {
    expect(decideThreadWait(input())).toMatchObject({ kind: "recheck", waitKey: "ci:filipexyz/ravi#1", attempt: 1 });
  });

  it("does nothing before the deadline, counted from the later of the wait and the latest turn", () => {
    expect(
      decideThreadWait(input({ turn: { turnId: "t1", startedAt: NOW - 60_000, completedAt: NOW - 1_000 } })).kind,
    ).toBe("none");
    expect(decideThreadWait(input({ turn: null, wait: { kind: "ci", ref: null, since: NOW - CI_MS + 1 } })).kind).toBe(
      "none",
    );
  });

  it("does nothing without a wait, on a closed thread, while a turn runs or a prompt is queued", () => {
    expect(decideThreadWait(input({ wait: null })).kind).toBe("none");
    expect(decideThreadWait(input({ threadOpen: false })).kind).toBe("none");
    expect(decideThreadWait(input({ turn: { turnId: "t1", startedAt: NOW - 60_000, completedAt: null } })).kind).toBe(
      "none",
    );
    expect(decideThreadWait(input({ queuedPrompt: true })).kind).toBe("none");
  });

  it("leaves a thread conversing with a person alone", () => {
    expect(decideThreadWait(input({ turnOrigin: "human" })).kind).toBe("none");
  });

  it("counts rechecks in a row without progress, and tells the parent at the limit", () => {
    expect(decideThreadWait(input({ watch: watch({ rechecks: 1 }) }))).toMatchObject({ kind: "recheck", attempt: 2 });
    expect(decideThreadWait(input({ watch: watch({ rechecks: 2 }) }))).toMatchObject({ kind: "recheck", attempt: 3 });
    expect(decideThreadWait(input({ watch: watch({ rechecks: 3 }) }))).toMatchObject({ kind: "inform", rechecks: 3 });
  });

  it("tells the parent once per wait", () => {
    expect(decideThreadWait(input({ watch: watch({ rechecks: 3, informedAt: NOW - 1 }) })).kind).toBe("none");
  });

  it("rechecks a wait the thread can move; a wait on the parent is counted without waking the thread", () => {
    expect(decideThreadWait(input())).toMatchObject({ kind: "recheck", wakeThread: true });
    const task = { kind: "task" as const, ref: "bg-1", since: NOW - 60 * 60_000 };
    expect(decideThreadWait(input({ wait: task }))).toMatchObject({ kind: "recheck", wakeThread: true });
    for (const kind of ["review", "merge", "dispatch", "instruction", "decision"] as const) {
      const wait = { kind, ref: "x", since: NOW - 3 * 60 * 60_000 };
      expect(decideThreadWait(input({ wait }))).toMatchObject({ kind: "recheck", wakeThread: false });
    }
  });

  it("progress resets the count: another turn since the recheck, or a different wait", () => {
    expect(decideThreadWait(input({ watch: watch({ rechecks: 3 }), progressSince: () => true }))).toMatchObject({
      kind: "recheck",
      attempt: 1,
    });
    expect(decideThreadWait(input({ watch: watch({ rechecks: 3, waitKey: "review:abc" }) }))).toMatchObject({
      kind: "recheck",
      attempt: 1,
    });
  });

  it("a recheck prompt that never became a turn still runs the next deadline from the recheck", () => {
    const pending = watch({ rechecks: 1, lastRecheckAt: NOW - CI_MS + 1 });
    expect(decideThreadWait(input({ watch: pending, progressSince: () => false })).kind).toBe("none");
    expect(decideThreadWait(input({ watch: watch({ rechecks: 1 }), progressSince: () => false }))).toMatchObject({
      kind: "recheck",
      attempt: 2,
    });
  });
});

describe("decideThreadWait: never silent forever", () => {
  it("a turn with no recorded origin holds the rule for a day, then the wait is counted without waking the thread", () => {
    const turn = { turnId: "t1", startedAt: NOW - CI_MS - 10, completedAt: NOW - CI_MS - 1 };
    expect(decideThreadWait(input({ turn, turnOrigin: "unknown" }))).toEqual({ kind: "none" });
    const old = {
      turnId: "t1",
      startedAt: NOW - THREAD_WAIT_PERSON_QUIET_MS - 10,
      completedAt: NOW - THREAD_WAIT_PERSON_QUIET_MS,
    };
    expect(decideThreadWait(input({ turn: old, turnOrigin: "unknown" }))).toMatchObject({
      kind: "recheck",
      wakeThread: false,
    });
    // A person's turn, too: shown and counted, never a wake of the model in their conversation.
    expect(decideThreadWait(input({ turn: old, turnOrigin: "human" }))).toMatchObject({
      kind: "recheck",
      wakeThread: false,
    });
    // The runtime's own background wake is not a person.
    expect(decideThreadWait(input({ turn, turnOrigin: "background" }))).toMatchObject({
      kind: "recheck",
      wakeThread: true,
    });
  });

  it("a wait already told is read again on its PR, at most once an hour, and only when it names a PR", () => {
    const told = watch({ rechecks: 0, informedAt: NOW - THREAD_WAIT_PR_REPROBE_MS, lastRecheckAt: null });
    expect(decideThreadWait(input({ watch: told, namesPr: true }))).toEqual({
      kind: "reprobe",
      waitKey: "ci:filipexyz/ravi#1",
      rechecks: 0,
    });
    expect(decideThreadWait(input({ watch: told, namesPr: false }))).toEqual({ kind: "none" });
    const recent = watch({ rechecks: 0, informedAt: NOW - 10 * 60_000, lastRecheckAt: null });
    expect(decideThreadWait(input({ watch: recent, namesPr: true }))).toEqual({ kind: "none" });
    const checked = watch({
      rechecks: 0,
      informedAt: NOW - 5 * THREAD_WAIT_PR_REPROBE_MS,
      stateCheckedAt: NOW - 60_000,
    });
    expect(decideThreadWait(input({ watch: checked, namesPr: true }))).toEqual({ kind: "none" });
  });
});

describe("thread wait settings", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-wait-settings-");
    // Open (and migrate) the state database here, not inside the timed test body.
    getDb();
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("deadline per kind and the recheck limit are configurable, with defaults", () => {
    expect(threadWaitDeadlineMs("ci")).toBe(THREAD_WAIT_DEFAULT_DEADLINE_MINUTES.ci * 60_000);
    expect(threadWaitDeadlineMs("review")).toBe(30 * 60_000);
    expect(threadWaitMaxRechecks()).toBe(3);
    dbSetSetting("threads.wait.ci.deadlineMinutes", "5");
    dbSetSetting("threads.wait.maxRechecks", "2");
    expect(threadWaitDeadlineMs("ci")).toBe(5 * 60_000);
    expect(threadWaitDeadlineMs("review")).toBe(30 * 60_000);
    expect(threadWaitMaxRechecks()).toBe(2);
    dbSetSetting("threads.wait.ci.deadlineMinutes", "nope");
    expect(threadWaitDeadlineMs("ci")).toBe(15 * 60_000);
  });
});

describe("thread card waiting on something else than a decision", () => {
  it("shows what the thread waits on", () => {
    const card = buildSlackThreadCard("Fix the thing\nDetails", {
      status: "waiting",
      waitingOn: "CI",
      note: "filipexyz/ravi#1082",
    });
    const text = JSON.stringify(card.blocks);
    expect(text).toContain("Aguardando CI");
    expect(text).not.toContain("Aguardando decisão");
    expect(card.text).toBe("Fix the thing — Aguardando CI: filipexyz/ravi#1082");
  });

  it("keeps the decision wording when no wait label is given", () => {
    const card = buildSlackThreadCard("Fix the thing", { status: "waiting", note: "Qual?" });
    expect(JSON.stringify(card.blocks)).toContain("Aguardando decisão");
  });
});

// The rule reads only Ravi's own records, so the same sequence must hold for any provider runtime.
describe.each(["claude", "codex", "pi"])("waiting thread through the gateway reconciliation (%s)", (provider) => {
  let stateDir: string | null = null;
  const parentKey = "wait-parent";
  const childKey = "wait-parent:thread:1713000000.000400";
  const childName = "wait-child";
  const requestId = "wait-thread";
  let now: number;
  let publishPrompt: ReturnType<typeof mock>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-wait-");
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
      threadCanonicalChatId: "chat-thread-wait",
      providerThreadId: "1713000000.000400",
      seenAt: now - 60 * 60_000,
    });
    publishPrompt = mock(async () => {});
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function seedTurn(turnId: string, startedAt: number, completedAt: number, origin = "agent", reported = true) {
    upsertSessionTurn({
      turnId,
      sessionKey: childKey,
      sessionName: childName,
      runId: `run-${turnId}`,
      provider,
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
      payloadJson: { context_id: context.contextId, provider, turn_provenance: { origin } },
    });
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId,
      eventType: "response.emitted",
      eventGroup: "response",
      timestamp: completedAt - 1,
      payloadJson: { textLen: 12, mediaCount: 0, hasError: false },
      preview: "Aguardo o CI.",
    });
    recordTerminalTurnTrace({
      sessionKey: childKey,
      sessionName: childName,
      turnId,
      status: "complete",
      eventType: "turn.complete",
      outputState: "final",
      completedAt,
    });
    // It reported, so the return rule has nothing to ask.
    if (reported) markThreadParentReturn(requestId, completedAt - 2);
  }

  function armCiFollow(at: number) {
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9001",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: childName,
    });
    return at;
  }

  async function tick(at: number) {
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => at,
    });
    expect(result.failures).toBe(0);
  }

  function events(): string[] {
    return publishPrompt.mock.calls.map(
      ([, payload]) =>
        (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType ?? "",
    );
  }

  function summaryWait() {
    return summarizeSlackThread(getSlackThreadLifecycle(requestId)!).wait;
  }

  it("shows the CI wait, rechecks it at each deadline, and tells the parent after 3 rechecks without progress", async () => {
    seedTurn("w1", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    expect(summaryWait()).toMatchObject({ kind: "ci", ref: "filipexyz/ravi#9001", rechecks: 0 });

    // Waiting on CI is not a stall: nothing is sent before the deadline.
    await tick(now + 5 * 60_000);
    expect(events()).toEqual([]);

    let at = now + CI_MS + 1_000;
    for (const attempt of [1, 2, 3]) {
      await tick(at);
      expect(events().filter((event) => event === "thread.wait_recheck")).toHaveLength(attempt);
      const last = publishPrompt.mock.calls.at(-1)!;
      expect(last[0]).toBe(childName);
      expect((last[1] as { prompt: string }).prompt).toContain(`recheck ${attempt} of 3`);
      expect((last[1] as { _slackThreadLifecycle: Record<string, unknown> })._slackThreadLifecycle).toMatchObject({
        waitKind: "ci",
        attempt,
      });
      // Idempotent within the deadline.
      await tick(at + 60_000);
      expect(events().filter((event) => event === "thread.wait_recheck")).toHaveLength(attempt);
      // The recheck turn runs, finds CI still pending and keeps waiting.
      seedTurn(`w1-r${attempt}`, at + 2 * 60_000, at + 3 * 60_000);
      at = at + 3 * 60_000 + CI_MS + 1_000;
    }
    expect(summaryWait()).toMatchObject({ rechecks: 3, parentInformed: false });

    await tick(at);
    const informs = publishPrompt.mock.calls.filter(
      ([, payload]) =>
        (payload as { _slackThreadLifecycle?: { eventType?: string } })._slackThreadLifecycle?.eventType ===
        "thread.wait_stalled",
    );
    expect(informs).toHaveLength(1);
    expect(informs[0]![0]).toBe(parentKey);
    expect((informs[0]![1] as { prompt: string }).prompt).toContain("rechecada 3 vezes sem progresso");
    expect(summaryWait()).toMatchObject({ parentInformed: true });

    // Once per wait: no loop.
    await tick(at + 2 * CI_MS);
    expect(events().filter((event) => event === "thread.wait_stalled")).toHaveLength(1);
    expect(events().filter((event) => event === "thread.wait_recheck")).toHaveLength(3);
  });

  async function tickWithProbe(at: number, state: PrCiState | null) {
    const probe = mock(async () => state);
    const result = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => at,
      probeCiWait: probe,
    });
    expect(result.failures).toBe(0);
    return probe;
  }

  it("a CI wait whose PR was merged ends at the deadline: one notice to the parent, the thread is not woken", async () => {
    seedTurn("m1", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    // Before the deadline the core does not read GitHub at all.
    const early = await tickWithProbe(now + 5 * 60_000, { pr: "merged", headSha: "be5f794d00", checks: "none" });
    expect(early).not.toHaveBeenCalled();
    expect(events()).toEqual([]);

    const probe = await tickWithProbe(now + CI_MS + 1_000, { pr: "merged", headSha: "be5f794d00", checks: "none" });
    expect(probe).toHaveBeenCalledWith("filipexyz/ravi#9001");
    expect(events()).toEqual(["thread.wait_resolved"]);
    const [target, payload] = publishPrompt.mock.calls[0]!;
    expect(target).toBe(parentKey);
    expect((payload as { prompt: string }).prompt).toContain("a PR já foi mergeada");
    expect(summaryWait()).toMatchObject({ parentInformed: true });

    // Told once: later deadlines with nothing new send nothing, to the parent or the thread.
    await tickWithProbe(now + 3 * CI_MS, { pr: "merged", headSha: "be5f794d00", checks: "none" });
    await tickWithProbe(now + 6 * CI_MS, { pr: "merged", headSha: "be5f794d00", checks: "none" });
    expect(events()).toEqual(["thread.wait_resolved"]);
  });

  it("a CI wait whose head already has every check-run finished green ends at the deadline with that state", async () => {
    seedTurn("g1", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    await tickWithProbe(now + CI_MS + 1_000, { pr: "open", headSha: "7b929e487bc3e4be", checks: "success" });
    expect(events()).toEqual(["thread.wait_resolved"]);
    expect((publishPrompt.mock.calls[0]![1] as { prompt: string }).prompt).toContain("terminou verde (head 7b929e48)");
    await tickWithProbe(now + 4 * CI_MS, { pr: "open", headSha: "7b929e487bc3e4be", checks: "success" });
    expect(events()).toEqual(["thread.wait_resolved"]);
  });

  it("a notice about a settled CI wait is repeated only after the thread moved", async () => {
    seedTurn("p1", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    const at = now + CI_MS + 1_000;
    await tickWithProbe(at, { pr: "open", headSha: "abc", checks: "failure" });
    expect(events()).toEqual(["thread.wait_resolved"]);
    // The thread acted on it (one turn, not a recheck echo) and is waiting again on the same PR.
    seedTurn("p1-fix", at + 60_000, at + 2 * 60_000);
    await tickWithProbe(at + 2 * 60_000 + CI_MS + 1_000, { pr: "open", headSha: "def", checks: "failure" });
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_resolved"]);
  });

  it("CI still running, or a state that could not be read, keeps the recheck of the thread", async () => {
    seedTurn("r1", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    await tickWithProbe(now + CI_MS + 1_000, { pr: "open", headSha: "abc", checks: "pending" });
    expect(events()).toEqual(["thread.wait_recheck"]);
    seedTurn("r1-r1", now + CI_MS + 60_000, now + CI_MS + 2 * 60_000);
    await tickWithProbe(now + 2 * CI_MS + 3 * 60_000, null);
    expect(events()).toEqual(["thread.wait_recheck", "thread.wait_recheck"]);
  });

  it("progress between rechecks (a CI event turn) resets the count", async () => {
    seedTurn("w2", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    let at = now + CI_MS + 1_000;
    await tick(at);
    seedTurn("w2-r1", at + 60_000, at + 2 * 60_000);
    // The CI event woke the thread on its own.
    seedTurn("w2-ci", at + 3 * 60_000, at + 4 * 60_000, "trigger");
    at = at + 4 * 60_000 + CI_MS + 1_000;
    await tick(at);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ rechecks: 1 });
  });

  it("a wait on the parent uses its own deadline and is counted without waking the thread's model", async () => {
    seedTurn("w3", now - 3 * 60_000, now - 2 * 60_000);
    openHandoff({ childSessionKey: childKey, parentSessionKey: parentKey, kind: "review", ref: "abc123", now });
    await tick(now + CI_MS + 1_000);
    expect(events()).toEqual([]);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ cardWaitKey: "review:abc123" });
    const review = 30 * 60_000;
    for (const deadline of [1, 2, 3]) {
      await tick(now + deadline * review + deadline * 1_000);
      // Nothing for the thread to look at: no turn, only the count.
      expect(events()).toEqual([]);
      expect(summaryWait()).toMatchObject({ kind: "review", ref: "abc123", rechecks: deadline });
    }
    await tick(now + 4 * review + 4_000);
    expect(events()).toEqual(["thread.wait_stalled"]);
    expect((publishPrompt.mock.calls[0]![1] as { prompt: string }).prompt).toContain("sem mudança em 3 prazos");
    expect(publishPrompt.mock.calls[0]![0]).toBe(parentKey);
  });

  it("a recheck that answers with text, and the return rule's follow-up of it, are not progress", async () => {
    seedTurn("w5", now - 3 * 60_000, now - 2 * 60_000);
    armCiFollow(now);
    const at = now + CI_MS + 1_000;
    await tick(at);
    expect(events()).toEqual(["thread.wait_recheck"]);
    // The recheck turn replies with text and no report: the return rule asks it for one.
    seedTurn("w5-r1", at + 60_000, at + 120_000, "agent", false);
    await tick(at + 130_000);
    expect(events()).toEqual(["thread.wait_recheck", "thread.return_nudge"]);
    // The follow-up reports "still waiting".
    seedTurn("w5-f1", at + 150_000, at + 170_000);
    await tick(at + 180_000);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ rechecks: 1 });
    await tick(at + 170_000 + CI_MS + 1_000);
    expect(events().filter((event) => event === "thread.wait_recheck")).toHaveLength(2);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ rechecks: 2 });
  });

  function armFollowFor(pr: number) {
    dbCreateTrigger({
      name: `gh-follow:filipexyz/ravi#${pr}`,
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: childName,
    });
  }

  it("#1089: a thread whose last turn was the runtime's own wake, on a PR that went into conflict, is told and woken", async () => {
    // 28/11: the thread published, armed the CI follow, then the runtime's lost-task wake was its last turn.
    seedTurn("c1", now - 3 * 60_000, now - 2 * 60_000, "background");
    armFollowFor(1089);
    const conflicted: PrCiState = { pr: "open", headSha: "92eb93f5acad833d", checks: "failure", conflict: true };
    const probe = await tickWithProbe(now + CI_MS + 1_000, conflicted);
    expect(probe).toHaveBeenCalledWith("filipexyz/ravi#1089");
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_conflict"]);
    const [toParent, notice] = publishPrompt.mock.calls[0]!;
    expect(toParent).toBe(parentKey);
    expect((notice as { prompt: string }).prompt).toContain("em conflito com a base (head 92eb93f5)");
    expect((notice as { prompt: string }).prompt).toContain("integrar a base por merge");
    const [toThread, wake] = publishPrompt.mock.calls[1]!;
    expect(toThread).toBe(childName);
    expect((wake as { prompt: string }).prompt).toContain("integrate the base by merge (never rebase)");
  });

  it("a thread whose last turn had no recorded origin a day ago is not woken, but its parent is told the cause", async () => {
    seedTurn("u1", now - 3 * 60_000, now - 2 * 60_000, "unknown");
    armFollowFor(1089);
    const conflicted: PrCiState = { pr: "open", headSha: "92eb93f5acad833d", checks: "success", conflict: true };
    // Within the day: a person may be talking, nothing is sent.
    await tickWithProbe(now + 2 * CI_MS, conflicted);
    expect(events()).toEqual([]);
    await tickWithProbe(now + THREAD_WAIT_PERSON_QUIET_MS + CI_MS, conflicted);
    expect(events()).toEqual(["thread.wait_resolved"]);
    expect(publishPrompt.mock.calls[0]![0]).toBe(parentKey);
  });

  it("a wait told green is read again: told when the PR goes into conflict, quiet while unchanged, re-told after 12 h", async () => {
    seedTurn("g2", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const green: PrCiState = { pr: "open", headSha: "aaaaaaaa11", checks: "success", conflict: false };
    const toldAt = now + CI_MS + 1_000;
    await tickWithProbe(toldAt, green);
    expect(events()).toEqual(["thread.wait_resolved"]);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ informedState: "open|aaaaaaaa11|success|merges" });

    // An hour later, unchanged: read, nothing sent.
    const unchanged = await tickWithProbe(toldAt + THREAD_WAIT_PR_REPROBE_MS, green);
    expect(unchanged).toHaveBeenCalledTimes(1);
    expect(events()).toEqual(["thread.wait_resolved"]);
    // Within the next hour the PR is not read again.
    const early = await tickWithProbe(toldAt + THREAD_WAIT_PR_REPROBE_MS + 10 * 60_000, green);
    expect(early).not.toHaveBeenCalled();

    // `dev` moved and the PR now conflicts: the parent and the thread are told, once.
    const conflicted: PrCiState = { ...green, conflict: true };
    await tickWithProbe(toldAt + 2 * THREAD_WAIT_PR_REPROBE_MS + 1, conflicted);
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed", "thread.wait_conflict"]);
    expect((publishPrompt.mock.calls[1]![1] as { prompt: string }).prompt).toContain("a PR mudou");
    expect((publishPrompt.mock.calls[1]![1] as { prompt: string }).prompt).toContain("em conflito com a base");
  });

  it("a wait on a PR still open and unchanged is re-told after the long interval, never in a loop", async () => {
    seedTurn("g3", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const green: PrCiState = { pr: "open", headSha: "bbbbbbbb22", checks: "success", conflict: false };
    const toldAt = now + CI_MS + 1_000;
    await tickWithProbe(toldAt, green);
    for (let hour = 1; hour < 12; hour++) await tickWithProbe(toldAt + hour * THREAD_WAIT_PR_REPROBE_MS + hour, green);
    expect(events()).toEqual(["thread.wait_resolved"]);
    await tickWithProbe(toldAt + 12 * THREAD_WAIT_PR_REPROBE_MS + 12, green);
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed"]);
    expect((publishPrompt.mock.calls[1]![1] as { prompt: string }).prompt).toContain(
      "segue parada 12 h depois do último aviso",
    );
    // The re-told notice restarts the interval.
    await tickWithProbe(toldAt + 13 * THREAD_WAIT_PR_REPROBE_MS + 13, green);
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed"]);
  });

  it("re-told unchanged at most 3 times, the interval doubling (12, 24, 48 h); then only a change is told", async () => {
    seedTurn("cap1", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const green: PrCiState = { pr: "open", headSha: "cccccccc33", checks: "success", conflict: false };
    const hour = THREAD_WAIT_PR_REPROBE_MS;
    let at = now + CI_MS + 1_000;
    await tickWithProbe(at, green);
    const told = () => events().filter((event) => event === "thread.wait_changed").length;
    // Walk hour by hour for 10 days: re-told at +12 h, then +24 h after that, then +48 h after that, then never.
    const toldAt: number[] = [];
    for (let h = 1; h <= 240; h++) {
      const before = told();
      await tickWithProbe(at + h * hour + h, green);
      if (told() > before) toldAt.push(h);
    }
    expect(toldAt).toEqual([12, 36, 84]);
    expect((publishPrompt.mock.calls.at(-1)![1] as { prompt: string }).prompt).toContain("Último aviso sem mudança");
    expect(getThreadWaitWatch(requestId)).toMatchObject({ reinforms: 3 });
    // A change is still told, and it resets the count.
    at = at + 242 * hour;
    await tickWithProbe(at, { ...green, conflict: true });
    expect(told()).toBe(4);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ reinforms: 0 });
  });

  it("a PR closed after the notice is told once and then stays quiet", async () => {
    seedTurn("cl1", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const green: PrCiState = { pr: "open", headSha: "dddddddd44", checks: "success", conflict: false };
    const at = now + CI_MS + 1_000;
    await tickWithProbe(at, green);
    const closed: PrCiState = { pr: "closed", headSha: "dddddddd44", checks: "none" };
    await tickWithProbe(at + THREAD_WAIT_PR_REPROBE_MS + 1, closed);
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed"]);
    for (const h of [13, 40, 100, 300]) await tickWithProbe(at + h * THREAD_WAIT_PR_REPROBE_MS + h, closed);
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed"]);
  });

  it("a wait told before fingerprints existed is seeded silently on its first read; a conflict is still told", async () => {
    seedTurn("leg1", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const green: PrCiState = { pr: "open", headSha: "eeeeeeee55", checks: "success", conflict: false };
    const at = now + CI_MS + 1_000;
    await tickWithProbe(at, green);
    // The row as an older release left it: told, but with no fingerprint.
    getDb().prepare("UPDATE slack_thread_wait_watch SET informed_state = NULL, state_checked_at = NULL").run();
    await tickWithProbe(at + THREAD_WAIT_PR_REPROBE_MS + 1, { ...green, headSha: "ffffffff66" });
    expect(events()).toEqual(["thread.wait_resolved"]);
    expect(getThreadWaitWatch(requestId)).toMatchObject({ informedState: "open|ffffffff66|success|merges" });

    getDb().prepare("UPDATE slack_thread_wait_watch SET informed_state = NULL, state_checked_at = NULL").run();
    await tickWithProbe(at + 3 * THREAD_WAIT_PR_REPROBE_MS, { ...green, conflict: true });
    expect(events()).toEqual(["thread.wait_resolved", "thread.wait_changed", "thread.wait_conflict"]);
  });

  it("the conflict wake shares the per-tick budget: with none left only the parent is told", async () => {
    seedTurn("b1", now - 3 * 60_000, now - 2 * 60_000);
    armFollowFor(1089);
    const conflicted: PrCiState = { pr: "open", headSha: "abababab77", checks: "success", conflict: true };
    const calls: string[] = [];
    const ports = (at: number): ThreadWaitPorts => ({
      now: at,
      probePr: async () => conflicted,
      showWait: async () => true,
      canWakeThread: true,
      wakeThread: async ({ kind }) => {
        calls.push(`wake:${kind}`);
      },
      informParent: async ({ kind }) => {
        calls.push(`parent:${kind}`);
      },
    });
    const subject = {
      requestId,
      open: true,
      childSessionKey: childKey,
      childSessionName: childName,
      turn: { turnId: "b1", startedAt: now - 3 * 60_000, completedAt: now - 2 * 60_000 },
      turnOrigin: "agent" as const,
      queuedPrompt: false,
      returnFollowup: null,
      parentSessionName: () => parentKey,
    };
    const empty = { nudges: 0 };
    await reconcileThreadWaitRule(subject, ports(now + CI_MS + 1_000), empty);
    expect(calls).toEqual(["parent:resolved"]);
    expect(empty.nudges).toBe(0);

    // A new head in conflict, with budget: the thread is woken and the budget spent.
    const budget = { nudges: 1 };
    const later: ThreadWaitPorts = {
      ...ports(now + CI_MS + THREAD_WAIT_PR_REPROBE_MS + 2_000),
      probePr: async () => ({ ...conflicted, headSha: "cdcdcdcd88" }),
    };
    await reconcileThreadWaitRule(subject, later, budget);
    expect(calls).toEqual(["parent:resolved", "parent:changed", "wake:conflict"]);
    expect(budget.nudges).toBe(0);
  });

  it("a merge wait on a PR in conflict is told to the parent at its first deadline, with the cause", async () => {
    seedTurn("h1", now - 3 * 60_000, now - 2 * 60_000);
    openHandoff({
      childSessionKey: childKey,
      parentSessionKey: parentKey,
      kind: "merge",
      ref: "filipexyz/ravi#1089@92eb93f5acad833dfd6921be4d9f17eec0595fff",
      now,
    });
    const conflicted: PrCiState = { pr: "open", headSha: "92eb93f5acad833d", checks: "success", conflict: true };
    const probe = await tickWithProbe(now + 30 * 60_000 + 1_000, conflicted);
    expect(probe).toHaveBeenCalledWith("filipexyz/ravi#1089@92eb93f5acad833dfd6921be4d9f17eec0595fff");
    expect(events()).toEqual(["thread.wait_resolved"]);
    expect(publishPrompt.mock.calls[0]![0]).toBe(parentKey);
    expect((publishPrompt.mock.calls[0]![1] as { prompt: string }).prompt).toContain("está aguardando merge");
  });

  it("a thread conversing with a person shows its wait but is not woken", async () => {
    seedTurn("w4", now - 3 * 60_000, now - 2 * 60_000, "human");
    armCiFollow(now);
    await tick(now + 2 * CI_MS);
    expect(events()).toEqual([]);
    expect(summaryWait()).toMatchObject({ kind: "ci" });
  });
});
