import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { openHandoff } from "../handoffs/store.js";
import { createApprovalRequest, getApprovalRequest } from "../approval/store.js";
import { dbCreateContext, dbGetContext } from "../router/router-db.js";
import { askDecisionRecord, getDecision } from "../decisions/store.js";
import { updateAttemptState } from "./update-recovery.js";
import { deleteSession, getOrCreateSession, renameSessionName } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeBootEpoch,
  createRuntimeTurnAttempt,
  getRuntimeBootEpoch,
  getRuntimeTurnAttempt,
  hasLaterRuntimeTurnAttempt,
  listRuntimeRecoveryCandidates,
  listRuntimeRecoveryRuns,
  markRuntimeBootEpochAbandoned,
  markRuntimeTurnAttemptSafety,
} from "./crash-recovery-store.js";
import { RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import type { TurnOrigin } from "./turn-provenance.js";
import {
  createLedgerOrphanedRestartTurnDeps,
  hasOrphanedRestartTurns,
  judgeRestartInterruptedAttempt,
  type OrphanedRestartTurnDeps,
  RESTART_RESUME_ATTEMPT_METADATA_KEY,
  recoverOrphanedRestartTurns,
  resolveOrphanedTurnSessionName,
  resolveOrphanedTurnSessionNameFromStore,
} from "./restart-turn-recovery.js";

const NOW = 10_000_000;
const WINDOW_MS = 60 * 60 * 1000;

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-restart-turn-recovery-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

/** Defaults to a boot that died: its last heartbeat is older than its 120 s lease. */
function createBoot(bootEpoch: string, input: { lastHeartbeatAt?: number; pid?: number } = {}) {
  const lastHeartbeatAt = input.lastHeartbeatAt ?? NOW - 130_000;
  return createRuntimeBootEpoch({
    bootEpoch,
    instanceId: `instance-${bootEpoch}`,
    pid: input.pid ?? 4242,
    startedAt: lastHeartbeatAt - 600_000,
    lastHeartbeatAt,
    leaseExpiresAt: lastHeartbeatAt + 120_000,
  });
}

function createLiveBoot() {
  return createBoot("boot-live", { lastHeartbeatAt: NOW });
}

function createAttempt(input: {
  attemptId: string;
  bootEpoch: string;
  sessionKey?: string;
  sessionName?: string;
  startedAt?: number;
  originKind?: TurnOrigin;
  taskBarrierTaskId?: string;
  metadata?: Record<string, unknown>;
  /** Leave out the recorded authority envelope, like an attempt written before this release. */
  legacy?: boolean;
  turnProvenance?: Record<string, unknown>;
}) {
  const startedAt = input.startedAt ?? NOW - 135_000;
  createRuntimeTurnAttempt({
    attemptId: input.attemptId,
    turnId: `turn-${input.attemptId}`,
    runId: `run-${input.attemptId}`,
    sessionKey: input.sessionKey ?? "agent:main:main:thread:1",
    sessionName: input.sessionName ?? "main-t-1",
    agentId: "main",
    provider: "claude",
    model: "opus",
    bootEpoch: input.bootEpoch,
    startedAt,
    lastHeartbeatAt: startedAt,
    leaseExpiresAt: startedAt + 120_000,
    requestBlobSha256: `request-${input.attemptId}`,
    originKind: input.originKind ?? "agent",
    source: { channel: "slack", accountId: "ravi-slack", chatId: "D1", threadId: "1" },
    taskBarrierTaskId: input.taskBarrierTaskId ?? null,
    deliveryBarrier: "after_response",
    ...(input.turnProvenance ? { turnProvenance: input.turnProvenance } : {}),
    pendingIds: [],
    metadata: {
      ...(input.legacy ? {} : { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1 } }),
      ...(input.metadata ?? {}),
    },
  });
  markRuntimeTurnAttemptSafety({ attemptId: input.attemptId, startedTool: true, markedAt: startedAt + 1 });
}

function harness(
  options: { delivered?: string[]; missingSessions?: string[]; publishFails?: boolean; currentBootEpoch?: string } = {},
) {
  const deliveries: Array<{ kind: string; sessionName: string; attemptId: string }> = [];
  const deps: OrphanedRestartTurnDeps = {
    ...createLedgerOrphanedRestartTurnDeps(options.currentBootEpoch ?? "boot-live", { now: () => NOW }),
    hasDelivery: (_epoch, sessionKey) => (options.delivered ?? []).includes(sessionKey),
    resolveSessionName: (attempt) =>
      (options.missingSessions ?? []).includes(attempt.sessionKey) ? null : (attempt.sessionName ?? null),
    isTerminalTaskSession: () => false,
    deliver: async ({ verdict, sessionName }) => {
      if (options.publishFails) return false;
      deliveries.push({ kind: verdict.kind, sessionName, attemptId: verdict.attempt.attemptId });
      return true;
    },
  };
  return { deps, deliveries };
}

function recover(deps: OrphanedRestartTurnDeps, currentBootEpoch: string | null = "boot-live") {
  return recoverOrphanedRestartTurns({ restartEpoch: "restart-epoch-1", currentBootEpoch, windowMs: WINDOW_MS }, deps);
}

describe("orphaned turn recovery after an unclean restart", () => {
  it("resumes the turn a SIGKILLed boot left running, through a claimed apply run, exactly once", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    const { deps, deliveries } = harness();

    const first = await recover(deps);

    expect(first.resumed).toEqual(["main-t-1"]);
    expect(deliveries).toEqual([{ kind: "resume", sessionName: "main-t-1", attemptId: "attempt-1" }]);
    expect(getRuntimeBootEpoch("boot-dead")?.status).toBe("abandoned");
    expect(getRuntimeBootEpoch("boot-live")?.status).toBe("active");
    const attempt = getRuntimeTurnAttempt("attempt-1");
    expect(attempt?.recoveryClaimId).not.toBeNull();
    expect(attempt?.recoveryStatus).toBe("resume");
    const [run] = listRuntimeRecoveryRuns();
    expect(run).toMatchObject({ mode: "apply", bootEpoch: "boot-live", status: "complete" });
    expect(listRuntimeRecoveryCandidates(run!.recoveryRunId)).toEqual([
      expect.objectContaining({
        attemptId: "attempt-1",
        decision: "resume",
        reasonCode: "verify_continue",
        action: "publish_verify_continue",
        actionStatus: "applied",
      }),
    ]);

    const second = await recover(deps);
    expect(second.resumed).toEqual([]);
    expect(second.recoveryRunId).toBeNull();
    expect(deliveries).toHaveLength(1);
  });

  it("leaves a scoped orphan unclaimed until release without blocking unrelated work on the same executor", async () => {
    const { dbCreateTask, dbDispatchTask } = await import("../tasks/task-db.js");
    const { applyWorkControl, blockingPause } = await import("./work-pause.js");
    createLiveBoot();
    createBoot("boot-dead");
    const root = "agent:main:parent",
      sessionKey = "agent:main:shared",
      sessionName = "shared";
    getOrCreateSession(root, "main", stateDir!, { name: "parent" });
    getOrCreateSession(sessionKey, "main", stateDir!, { name: sessionName });
    const { task } = dbCreateTask({ title: "recover", instructions: "work" });
    dbDispatchTask(task.id, { agentId: "main", sessionName, assignedBySessionName: "parent" });
    createAttempt({
      attemptId: "orphan",
      bootEpoch: "boot-dead",
      sessionKey,
      sessionName,
      originKind: "task",
      taskBarrierTaskId: task.id,
    });
    const pause = applyWorkControl(root, "owner", "pause", "!pause all");
    const { deps, deliveries } = harness();
    expect((await recover(deps)).skipped).toContainEqual(expect.objectContaining({ reason: "work_paused" }));
    expect(deliveries).toHaveLength(0);
    expect(blockingPause(sessionKey, { prompt: "verify", taskBarrierTaskId: task.id })?.id).toBe(pause.id);
    expect(blockingPause(sessionKey, { prompt: "verify", taskBarrierTaskId: "unrelated" })).toBeNull();
    applyWorkControl(root, "owner", "resume", `!resume ${pause.id}`);
    await recover(deps);
    await recover(deps);
    expect(deliveries).toEqual([{ kind: "resume", sessionName, attemptId: "orphan" }]);
  });

  it("lets only one of two racing passes act, even when the loser listed the attempt before the winner claimed it", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    const winner = harness();
    const loser = harness();
    const staleListing = loser.deps.listRunningAttempts("boot-dead");
    loser.deps.listRunningAttempts = () => staleListing;
    loser.deps.listBootEpochs = () => [getRuntimeBootEpoch("boot-dead")!].map((boot) => ({ ...boot }));

    await recover(winner.deps);
    const lost = await recover(loser.deps);

    expect(winner.deliveries).toHaveLength(1);
    expect(loser.deliveries).toEqual([]);
    expect(lost.skipped).toEqual([expect.objectContaining({ attemptId: "attempt-1", reason: "claimed_elsewhere" })]);
  });

  it.each(["direct", "derived", "other", "none", "ordinary"])(
    "reconciles an orphan with a %s approval wait without settling or transferring it",
    async (mode) => {
      createLiveBoot();
      createBoot("dead");
      const sessionKey = "agent:main:main:thread:1";
      createAttempt({ attemptId: "orphan", bootEpoch: "dead", sessionKey, originKind: "human" });
      const now = Date.now();
      for (const key of [sessionKey, "another", "child-session"]) getOrCreateSession(key, "main", stateDir!);
      const caller = dbCreateContext({
        contextId: "ctx_wait",
        contextKey: "fixture_wait",
        kind: "turn-runtime",
        sessionKey: mode === "other" ? "another" : sessionKey,
        capabilities: [],
        createdAt: now,
      });
      const owner =
        mode === "derived"
          ? dbCreateContext({
              contextId: "ctx_derived",
              contextKey: "fixture_derived",
              kind: "child",
              sessionKey: "child-session",
              metadata: { parentContextId: caller.contextId },
              capabilities: [],
              createdAt: now,
            })
          : caller;
      if (mode !== "none")
        createApprovalRequest({
          id: "request",
          type: "permission",
          channel: "slack",
          accountId: "test",
          chatId: "isolated",
          callerContextId: owner.contextId,
          createdAt: now,
          expiresAt: now + 300_000,
        });
      const { deps, deliveries } = harness();
      if (mode !== "ordinary") {
        deps.updatePredecessorPid = 4242;
        deps.updateState = (attempt) => updateAttemptState(attempt, 4242);
      }
      const held = mode === "direct" || mode === "derived";
      const outcome = await recover(deps);
      if (held) expect(outcome.skipped[0]?.reason).toBe("update_held");
      await recoverOrphanedRestartTurns(
        { restartEpoch: "second", currentBootEpoch: "boot-live", windowMs: WINDOW_MS },
        deps,
      );
      expect(deliveries.map((d) => d.kind)).toEqual(held ? [] : ["resume"]);
      expect(dbGetContext(caller.contextId)?.revokedAt).toBeFalsy();
      if (mode !== "none")
        expect(getApprovalRequest("request")).toMatchObject({ status: "pending", callerContextId: owner.contextId });
    },
  );

  it("keeps task decisions with the task even without a session-bound decision", async () => {
    createLiveBoot();
    createBoot("dead");
    createAttempt({ attemptId: "waiting", bootEpoch: "dead", taskBarrierTaskId: "task-a" });
    const { decision } = askDecisionRecord(
      { type: "task", id: "task-a", sessionKey: null, chatId: null },
      { key: "wait", ask: "Continue?" },
    );
    const { deps, deliveries } = harness();
    deps.updatePredecessorPid = 4242;
    deps.updateState = (attempt) => updateAttemptState(attempt, 4242);
    const outcome = await recover(deps);
    expect(outcome.skipped[0]?.reason).toBe("update_held");
    expect(deliveries).toEqual([]);
    expect(getDecision(decision.id)?.status).toBe("open");
  });

  it.each(["rename", "newer", "control"] as const)("resolves each orphan at delivery after %s", async (mode) => {
    createLiveBoot();
    createBoot("dead");
    for (const name of ["one", "two"]) {
      const key = "agent:main:test:" + name;
      getOrCreateSession(key, "main", stateDir!, { name });
      createAttempt({ bootEpoch: "dead", attemptId: name, sessionKey: key, sessionName: name });
    }
    const { deps } = harness();
    deps.updatePredecessorPid = 4242;
    deps.updateState = (a) => updateAttemptState(a, 4242);
    deps.resolveSessionName = resolveOrphanedTurnSessionNameFromStore;
    const deliveries: string[] = [];
    deps.deliver = async ({ sessionName, verdict }) => {
      expect(resolveOrphanedTurnSessionNameFromStore(verdict.attempt)).toBe(sessionName);
      expect(hasLaterRuntimeTurnAttempt(verdict.attempt)).toBe(false);
      deliveries.push(sessionName);
      if (deliveries.length === 1) {
        const other = sessionName === "one" ? "two" : "one",
          key = "agent:main:test:" + other;
        if (mode === "rename") renameSessionName(key, other + "moved");
        if (mode === "newer")
          createAttempt({
            bootEpoch: "boot-live",
            attemptId: "fresh",
            sessionKey: key,
            sessionName: other,
            startedAt: NOW - 10,
          });
      }
      return true;
    };
    const result = await recover(deps);
    expect(result.resumed).toHaveLength(mode === "newer" ? 1 : 2);
    expect(result.resumed).toEqual(deliveries);
    if (mode === "rename") expect(deliveries[1]).toEndWith("moved");
    if (mode === "newer") expect(result.skipped[0]?.reason).toBe("superseded");
  });
  it("honors a wait opened while another orphan was being delivered", async () => {
    createLiveBoot();
    createBoot("dead");
    for (const name of ["one", "two"])
      createAttempt({ bootEpoch: "dead", attemptId: name, sessionKey: name, sessionName: name });
    const { deps } = harness();
    deps.updatePredecessorPid = 4242;
    deps.updateState = (attempt) => updateAttemptState(attempt, 4242);
    deps.deliver = async ({ sessionName }) => {
      openHandoff({
        childSessionKey: sessionName === "one" ? "two" : "one",
        parentSessionKey: "parent",
        kind: "decision",
        now: Date.now(),
      });
      return true;
    };
    const result = await recover(deps);
    expect(result.resumed).toHaveLength(1);
    expect(result.skipped.map((s) => s.reason)).toEqual(["update_held"]);
  });
  it("neither fences nor awaits unrelated boots during a paired update", async () => {
    createLiveBoot();
    createBoot("paired");
    createBoot("other", { pid: 555 });
    createBoot("leased", { pid: 556, lastHeartbeatAt: NOW });
    for (const bootEpoch of ["paired", "other", "leased"])
      createAttempt({ attemptId: bootEpoch, bootEpoch, sessionKey: bootEpoch, sessionName: bootEpoch });
    const { deps, deliveries } = harness();
    deps.updatePredecessorPid = 4242;
    deps.updateState = (attempt) => updateAttemptState(attempt, 4242);
    const outcome = await recover(deps);
    expect(outcome.retryAt).toBeNull();
    expect(outcome.pending).toEqual([]);
    expect(deliveries.map((d) => d.sessionName)).toEqual(["paired"]);
    expect(getRuntimeBootEpoch("other")?.status).toBe("active");
    expect(getRuntimeTurnAttempt("other")?.recoveryClaimId).toBeNull();
    expect((await recover(harness().deps)).resumed).toEqual(["other"]);
  });

  it("does not turn a previous ordinary restart into an update continuation", async () => {
    createLiveBoot();
    createBoot("dead");
    createAttempt({
      attemptId: "ordinary",
      bootEpoch: "dead",
      originKind: "daemon-restart",
      metadata: { restartResume: true },
    });
    const { deps, deliveries } = harness();
    deps.updatePredecessorPid = 4242;
    deps.updateState = (attempt) => updateAttemptState(attempt, 4242);
    await recover(deps);
    expect(deliveries.map((d) => d.kind)).toEqual(["notice"]);
  });

  it("claims an interrupted update reconciliation only on another paired update", async () => {
    createLiveBoot();
    createBoot("boot-update");
    createAttempt({
      attemptId: "update-again",
      bootEpoch: "boot-update",
      originKind: "daemon-restart",
      metadata: { restartResume: true, updateContinuation: true },
    });
    const { deps, deliveries } = harness();
    deps.updateState = () => "planned";
    await recover(deps);
    await recover(deps);
    expect(deliveries.map((d) => d.kind)).toEqual(["resume"]);
  });

  it("a held orphan is claimed without a new instruction", async () => {
    createLiveBoot();
    createBoot("boot-held");
    createAttempt({ attemptId: "held", bootEpoch: "boot-held" });
    const { deps, deliveries } = harness();
    deps.updateState = () => "held";
    await recover(deps);
    expect(deliveries).toHaveLength(0);
    expect(getRuntimeTurnAttempt("held")?.recoveryClaimId).toBeTruthy();
  });

  it("only notifies a turn that was itself a restart resume, so a crashing turn cannot loop", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-resumed", bootEpoch: "boot-dead", originKind: "daemon-restart" });
    const { deps, deliveries } = harness();

    const outcome = await recover(deps);

    expect(outcome.resumed).toEqual([]);
    expect(outcome.noticed).toEqual(["main-t-1"]);
    expect(deliveries).toEqual([{ kind: "notice", sessionName: "main-t-1", attemptId: "attempt-resumed" }]);
    expect(getRuntimeTurnAttempt("attempt-resumed")?.recoveryStatus).toBe("reconcile_interrupted");
  });

  it("recognizes a task turn that was a restart resume by its attempt marker, not only its origin", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({
      attemptId: "attempt-task-resume",
      bootEpoch: "boot-dead",
      originKind: "task",
      taskBarrierTaskId: "task-1",
      metadata: { [RESTART_RESUME_ATTEMPT_METADATA_KEY]: true },
    });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries).toEqual([{ kind: "notice", sessionName: "main-t-1", attemptId: "attempt-task-resume" }]);
  });

  it("resumes only the newest interrupted turn of a session", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-old", bootEpoch: "boot-dead", startedAt: NOW - 140_000 });
    createAttempt({ attemptId: "attempt-new", bootEpoch: "boot-dead", startedAt: NOW - 135_000 });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries.map((delivery) => delivery.attemptId)).toEqual(["attempt-new"]);
    expect(getRuntimeTurnAttempt("attempt-old")?.recoveryStatus).toBe("ignore_stale");
  });

  it("leaves a session alone when it already started a turn after the interrupted one", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-dead", bootEpoch: "boot-dead", startedAt: NOW - 135_000 });
    createAttempt({ attemptId: "attempt-live", bootEpoch: "boot-live", startedAt: NOW - 1_000 });
    const { deps, deliveries } = harness();

    const outcome = await recover(deps);

    expect(deliveries).toEqual([]);
    expect(outcome.skipped).toEqual([expect.objectContaining({ attemptId: "attempt-dead", reason: "superseded" })]);
    expect(getRuntimeTurnAttempt("attempt-live")?.recoveryClaimId).toBeNull();
  });

  it("does not touch a previous boot still inside its lease, and reports what waits for its expiry", async () => {
    createLiveBoot();
    const leased = createBoot("boot-leased", { lastHeartbeatAt: NOW - 5_000 });
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-leased", startedAt: NOW - 10_000 });
    const { deps, deliveries } = harness();

    const outcome = await recover(deps);

    expect(deliveries).toEqual([]);
    expect(outcome.retryAt).toBe(leased.leaseExpiresAt);
    expect(outcome.pending).toEqual(["main-t-1"]);
    expect(outcome.pendingSessionKeys).toEqual(["agent:main:main:thread:1"]);
    expect(getRuntimeBootEpoch("boot-leased")?.status).toBe("active");
    expect(getRuntimeTurnAttempt("attempt-1")?.recoveryClaimId).toBeNull();
    expect(hasOrphanedRestartTurns({ currentBootEpoch: "boot-live", windowMs: WINDOW_MS }, deps)).toBe(true);
  });

  it("picks up unclaimed turns of a boot an earlier pass abandoned before it died", async () => {
    createLiveBoot();
    const dead = createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    markRuntimeBootEpochAbandoned({
      bootEpoch: "boot-dead",
      abandonedAt: NOW - 1_000,
      reason: "earlier pass",
      expectedLastHeartbeatAt: dead.lastHeartbeatAt,
      expectedLeaseExpiresAt: dead.leaseExpiresAt,
    });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries.map((delivery) => delivery.attemptId)).toEqual(["attempt-1"]);
  });

  it("ignores boots that died outside the resume window", async () => {
    createLiveBoot();
    createBoot("boot-ancient", { lastHeartbeatAt: NOW - WINDOW_MS - 1 });
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-ancient", startedAt: NOW - WINDOW_MS - 10_000 });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries).toEqual([]);
    expect(getRuntimeBootEpoch("boot-ancient")?.status).toBe("active");
    expect(hasOrphanedRestartTurns({ currentBootEpoch: "boot-live", windowMs: WINDOW_MS }, deps)).toBe(false);
  });

  it("claims without resuming scheduled and background origins, missing sessions and sessions already handled", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-observer", bootEpoch: "boot-dead", sessionKey: "obs", originKind: "observer" });
    createAttempt({ attemptId: "attempt-cron", bootEpoch: "boot-dead", sessionKey: "cron", originKind: "cron" });
    createAttempt({ attemptId: "attempt-gone", bootEpoch: "boot-dead", sessionKey: "gone" });
    createAttempt({ attemptId: "attempt-snap", bootEpoch: "boot-dead", sessionKey: "snap" });
    const { deps, deliveries } = harness({ missingSessions: ["gone"], delivered: ["snap"] });

    const outcome = await recover(deps);

    expect(deliveries).toEqual([]);
    expect(Object.fromEntries(outcome.skipped.map((entry) => [entry.attemptId, entry.reason]))).toEqual({
      "attempt-observer": "origin_observer",
      "attempt-cron": "origin_scheduled",
      "attempt-gone": "session_missing",
      "attempt-snap": "restart_event_delivered",
    });
    expect(getRuntimeTurnAttempt("attempt-cron")?.recoveryStatus).toBe("defer_next_schedule");
    for (const attemptId of ["attempt-observer", "attempt-gone", "attempt-snap"]) {
      expect(getRuntimeTurnAttempt(attemptId)?.recoveryClaimId).not.toBeNull();
    }
  });

  it("records a failed publish on the claim and does not retry it on the next pass", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });

    const failed = await recover(harness({ publishFails: true }).deps);
    const retry = harness();
    await recover(retry.deps);

    expect(failed.skipped).toEqual([expect.objectContaining({ attemptId: "attempt-1", reason: "publish_failed" })]);
    expect(getRuntimeTurnAttempt("attempt-1")?.recoveryStatus).toBe("action_failed");
    expect(retry.deliveries).toEqual([]);
  });

  it("only notifies an attempt recorded without its authority envelope (fails closed)", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-legacy", bootEpoch: "boot-dead", legacy: true });
    const { deps, deliveries } = harness();

    const outcome = await recover(deps);

    expect(outcome.resumed).toEqual([]);
    expect(deliveries).toEqual([{ kind: "notice", sessionName: "main-t-1", attemptId: "attempt-legacy" }]);
    const [run] = listRuntimeRecoveryRuns();
    expect(listRuntimeRecoveryCandidates(run!.recoveryRunId)).toEqual([
      expect.objectContaining({ decision: "reconcile_interrupted", reasonCode: "authority_missing" }),
    ]);
  });

  it("only notifies a relay turn whose recorded envelope lost its relay origin", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({
      attemptId: "attempt-relay",
      bootEpoch: "boot-dead",
      turnProvenance: { origin: "agent", reason: "prompt._turnOrigin:session-relay:execute" },
    });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries).toEqual([{ kind: "notice", sessionName: "main-t-1", attemptId: "attempt-relay" }]);
    const [run] = listRuntimeRecoveryRuns();
    expect(listRuntimeRecoveryCandidates(run!.recoveryRunId)).toEqual([
      expect.objectContaining({ reasonCode: "authority_unreadable" }),
    ]);
  });

  it("resumes a relay turn whose envelope recorded its relay origin", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({
      attemptId: "attempt-relay",
      bootEpoch: "boot-dead",
      turnProvenance: { origin: "agent", reason: "prompt._turnOrigin:session-relay:execute" },
      metadata: {
        [RESTART_TURN_AUTHORITY_METADATA_KEY]: {
          v: 1,
          _turnOrigin: {
            protocol: "ravi.runtime.turn-origin",
            schemaVersion: 1,
            producer: "session-relay",
            action: "execute",
            principal: { type: "agent", id: "main" },
            callerContextId: "ctx_caller",
          },
        },
      },
    });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries).toEqual([{ kind: "resume", sessionName: "main-t-1", attemptId: "attempt-relay" }]);
  });

  it("lists as pending only the waiting turns the deferred pass would resume", async () => {
    createLiveBoot();
    createBoot("boot-leased", { lastHeartbeatAt: NOW - 5_000 });
    createAttempt({ attemptId: "attempt-thread", bootEpoch: "boot-leased", startedAt: NOW - 10_000 });
    createAttempt({
      attemptId: "attempt-cron",
      bootEpoch: "boot-leased",
      sessionKey: "agent:main:cron",
      sessionName: "cron-session",
      originKind: "cron",
      startedAt: NOW - 10_000,
    });
    const { deps } = harness();

    const outcome = await recover(deps);

    expect(outcome.pendingSessionKeys).toEqual(["agent:main:main:thread:1"]);
    expect(outcome.pending).toEqual(["main-t-1"]);
  });

  it("still reports what it did when the recovery run cannot be closed", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createBoot("boot-leased", { lastHeartbeatAt: NOW - 5_000 });
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    createAttempt({
      attemptId: "attempt-2",
      bootEpoch: "boot-leased",
      sessionKey: "agent:main:main:thread:2",
      sessionName: "main-t-2",
      startedAt: NOW - 10_000,
    });
    const { deps } = harness();
    deps.completeRecoveryRun = () => {
      throw new Error("run cannot close");
    };

    const outcome = await recover(deps);

    expect(outcome.resumed).toEqual(["main-t-1"]);
    expect(outcome.retryAt).not.toBeNull();
  });

  it("never sweeps its own boot, even when that boot's lease ran out", async () => {
    createBoot("boot-live", { lastHeartbeatAt: NOW - 130_000 });
    createAttempt({ attemptId: "attempt-own", bootEpoch: "boot-live" });
    const { deps, deliveries } = harness();

    await recover(deps);

    expect(deliveries).toEqual([]);
    expect(getRuntimeBootEpoch("boot-live")?.status).toBe("active");
    expect(getRuntimeTurnAttempt("attempt-own")?.recoveryClaimId).toBeNull();
  });

  it("leaves a boot alone when fencing it fails (its owner renewed after the listing)", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    const { deps, deliveries } = harness();
    deps.abandonBootEpoch = () => false;

    const outcome = await recover(deps);

    expect(deliveries).toEqual([]);
    expect(outcome.recoveryRunId).toBeNull();
    expect(getRuntimeTurnAttempt("attempt-1")?.recoveryClaimId).toBeNull();
  });

  it("claims without resuming the turn of a task that is no longer active", async () => {
    createLiveBoot();
    createBoot("boot-dead");
    createAttempt({
      attemptId: "attempt-task",
      bootEpoch: "boot-dead",
      originKind: "task",
      taskBarrierTaskId: "task-done",
    });
    const { deps, deliveries } = harness();
    deps.isTerminalTaskSession = (_sessionName, taskId) => taskId === "task-done";

    const outcome = await recover(deps);

    expect(deliveries).toEqual([]);
    expect(outcome.skipped).toEqual([expect.objectContaining({ attemptId: "attempt-task", reason: "terminal_task" })]);
  });

  it("does nothing without its own boot epoch", async () => {
    createBoot("boot-dead");
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-dead" });
    const { deps, deliveries } = harness();

    const outcome = await recover(deps, null);

    expect(outcome.resumed).toEqual([]);
    expect(deliveries).toEqual([]);
    expect(getRuntimeBootEpoch("boot-dead")?.status).toBe("active");
  });
});

describe("judging an attempt a graceful restart interrupted", () => {
  const reader = { hasLaterAttempt: hasLaterRuntimeTurnAttempt };

  it("resumes an aborted conversational turn and refuses a finished one", () => {
    createLiveBoot();
    createAttempt({ attemptId: "attempt-1", bootEpoch: "boot-live", startedAt: NOW - 1_000 });
    const attempt = getRuntimeTurnAttempt("attempt-1")!;

    expect(judgeRestartInterruptedAttempt({ ...attempt, status: "aborted" }, reader).kind).toBe("resume");
    expect(judgeRestartInterruptedAttempt({ ...attempt, status: "complete" }, reader)).toMatchObject({
      kind: "skip",
      reason: "turn_completed",
    });
    expect(judgeRestartInterruptedAttempt(null, reader)).toMatchObject({ kind: "skip", reason: "attempt_missing" });
  });
});

describe("which session an orphaned attempt resumes in", () => {
  const attempt = { sessionKey: "agent:x:main", agentId: "x" };

  it("resolves the session by its key", () => {
    const lookup = {
      getSessionByKey: (key: string) => (key === "agent:x:main" ? { name: "x-main", agentId: "x" } : null),
    };
    expect(resolveOrphanedTurnSessionName(attempt, lookup)).toBe("x-main");
  });

  it("never falls back to a session that reuses the name after the original was deleted", () => {
    const sessionsByName = new Map([["x-main", { name: "x-main", agentId: "y" }]]);
    const lookup = {
      getSessionByKey: () => null,
      getSessionByName: (name: string) => sessionsByName.get(name) ?? null,
    };
    expect(resolveOrphanedTurnSessionName(attempt, lookup)).toBeNull();
  });

  it("refuses a key now owned by another agent", () => {
    const lookup = { getSessionByKey: () => ({ name: "x-main", agentId: "y" }) };
    expect(resolveOrphanedTurnSessionName(attempt, lookup)).toBeNull();
  });
});

describe("the sessions table decides where an orphaned attempt resumes", () => {
  it("does not resume in a new session of the same agent that took the deleted session's name", () => {
    const attempt = { sessionKey: "agent:x:main:thread:1", agentId: "x", sessionName: "reused-name" };
    getOrCreateSession("agent:x:main:thread:1", "x", stateDir!, { name: "reused-name" });
    deleteSession("agent:x:main:thread:1");
    getOrCreateSession("agent:x:main:thread:2", "x", stateDir!, { name: "reused-name" });

    expect(resolveOrphanedTurnSessionNameFromStore(attempt)).toBeNull();
  });

  it("does not resume in another agent's session that took the deleted session's name", () => {
    getOrCreateSession("agent:x:main:thread:1", "x", stateDir!, { name: "reused-name" });
    const attempt = { sessionKey: "agent:x:main:thread:1", agentId: "x", sessionName: "reused-name" };
    expect(resolveOrphanedTurnSessionNameFromStore(attempt)).toBe("reused-name");

    deleteSession("agent:x:main:thread:1");
    getOrCreateSession("agent:y:main:thread:9", "y", stateDir!, { name: "reused-name" });

    expect(resolveOrphanedTurnSessionNameFromStore(attempt)).toBeNull();
  });
});
