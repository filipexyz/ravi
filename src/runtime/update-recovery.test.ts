import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listHandoffs, openHandoff } from "../handoffs/store.js";
import {
  dbGetDaemonRestartSessionSnapshot,
  dbHasDaemonRestartResumeDelivery,
  dbMarkDaemonRestartResumeDelivered,
  dbUpsertDaemonRestartEpoch,
} from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeBootEpoch,
  createRuntimeTurnAttempt,
  getRuntimeTurnAttempt,
  markRuntimeTurnAttemptSafety,
  terminalizeRuntimeTurnAttempt,
} from "./crash-recovery-store.js";
import { deliverDaemonRestartSessionEvent, RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeUserMessage } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { planUpdateRestart, plannedUpdatePredecessor } from "./planned-update.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import {
  bindUpdateCohort,
  hasUpdateWait,
  judgeUpdateSnapshotAttempt,
  updateSessionMatches,
} from "./update-recovery.js";

let state: string;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-update-resume-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
});

const sessionKey = "agent:dev:test:update";
const sessionName = "test-update";
const reason = "supervised_restart";
const pid = 4242;

function checkpoint() {
  const plan = planUpdateRestart(state, pid);
  plan.beforeStop();
  const path = join(state, "restart-reason.txt");
  const record = JSON.parse(readFileSync(path, "utf8"));
  unlinkSync(path);
  expect(plannedUpdatePredecessor(record, plan.restartEpoch, Date.now())).toBe(pid);
  return record;
}

describe("forward update checkpoint", () => {
  it("needs the same one-shot epoch on both sides and keeps another caller's intent", () => {
    const record = checkpoint();
    const second = checkpoint();
    for (const epoch of [undefined, second.restartEpoch, "supervised_restart"]) {
      expect(plannedUpdatePredecessor(record, epoch, Date.now())).toBeUndefined();
    }
    for (const change of [
      { predecessorPid: 0 },
      { createdAt: Date.now() + 5000 },
      { createdAt: 1 },
      { sessionName: "caller" },
      { reason: "manual" },
    ]) {
      expect(plannedUpdatePredecessor({ ...record, ...change }, record.restartEpoch, Date.now())).toBeUndefined();
    }
    const path = join(state, "restart-reason.txt");
    writeFileSync(path, "manual restart");
    planUpdateRestart(state, pid).beforeStop();
    expect(readFileSync(path, "utf8")).toBe("manual restart");
  });
});

function fixture(
  options: {
    safe?: boolean;
    repeat?: boolean;
    wait?: boolean;
    aborted?: boolean;
    successor?: boolean;
    missingAuthority?: boolean;
    terminal?: boolean;
    superseded?: boolean;
    approval?: boolean;
  } = {},
) {
  const { restartEpoch } = checkpoint();
  const now = Date.now();
  const bootEpoch = `boot-${restartEpoch}`;
  const attemptId = `attempt-${restartEpoch}`;
  getOrCreateSession(sessionKey, "dev", state, { name: sessionName });
  dbUpsertDaemonRestartEpoch({ restartEpoch, reason, createdAt: now });
  createRuntimeBootEpoch({
    bootEpoch,
    instanceId: bootEpoch,
    pid,
    startedAt: now - 1000,
    lastHeartbeatAt: now,
    leaseExpiresAt: now + 120000,
  });
  const current = createQueuedRuntimeUserMessage({ prompt: "current" });
  const successor = createQueuedRuntimeUserMessage({ prompt: "later" });
  createRuntimeTurnAttempt({
    attemptId,
    bootEpoch,
    turnId: attemptId,
    runId: attemptId,
    sessionKey,
    sessionName,
    agentId: "dev",
    provider: "codex",
    model: "test",
    startedAt: now,
    lastHeartbeatAt: now,
    leaseExpiresAt: now + 120000,
    requestBlobSha256: attemptId,
    originKind: options.repeat ? "daemon-restart" : "human",
    deliveryBarrier: "after_response",
    pendingIds: [current.pendingId!],
    metadata: {
      toolEffectFence: "host_write_ahead",
      ...(options.missingAuthority ? {} : { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1 } }),
      ...(options.repeat ? { restartResume: true, updateContinuation: true } : {}),
    },
  });
  if (!options.safe) markRuntimeTurnAttemptSafety({ attemptId, startedTool: true, markedAt: now + 1 });
  const dispatcher = new RuntimeSessionDispatcher({
    instanceId: bootEpoch,
    maxConcurrentSessions: 10,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test",
    crashRecovery: { acceptingDeliveries: true, getActiveTurnAttempt: getRuntimeTurnAttempt } as never,
  });
  dispatcher.streamingSessions.set(sessionName, {
    sessionKey,
    agentId: "dev",
    queryHandle: { provider: "codex" },
    abortController: new AbortController(),
    currentModel: "test",
    lastActivity: now + 1,
    turnActive: !options.terminal,
    pendingAbort: options.aborted ?? false,
    currentRuntimeContextKey: options.approval ? "unavailable-in-isolated-store" : undefined,
    currentTurnSuperseded: options.superseded,
    currentTraceTurnId: attemptId,
    currentCrashRecoveryAttemptId: options.terminal ? undefined : attemptId,
    currentCrashRecoveryTerminal: options.terminal
      ? { status: "complete", completedAt: now + 1, startedTool: false, materializedOutput: true, inputMutated: false }
      : undefined,
    toolEffectFence: "host_write_ahead",
    currentTurnPendingIds: [current.pendingId],
    pendingMessages: options.successor ? [current, successor] : [current],
  } as unknown as RuntimeHostStreamingSession);
  dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason, stoppedAt: now + 2 });
  terminalizeRuntimeTurnAttempt({
    attemptId,
    status: options.terminal ? "complete" : "aborted",
    completedAt: now + 3,
    metadata: { terminalReason: options.aborted ? "explicit_abort" : "shutdown_all" },
  });
  if (options.wait) openHandoff({ childSessionKey: sessionKey, parentSessionKey: "parent", kind: "decision", now });
  const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, sessionKey)!;
  expect(updateSessionMatches(snapshot)).toBe(true);
  if (options.approval) expect(snapshot.metadata?.updateHold).toBe(true);
  const messages: RuntimeUserMessage[] = [];
  const published: RuntimeLaunchPrompt[] = [];
  const deliver = (plannedUpdate = true) =>
    deliverDaemonRestartSessionEvent(
      {
        sessionName,
        sessionKey,
        restartEpoch,
        reason,
        kind: "active",
        plannedUpdate,
        updateHeld: hasUpdateWait(sessionKey),
        snapshot,
      },
      {
        bindUpdateCohort,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        markDelivered: dbMarkDaemonRestartResumeDelivered,
        resolveSource: () => undefined,
        isTerminalTaskSession: () => false,
        judgeInterruptedAttempt: ({ attemptId }) => judgeUpdateSnapshotAttempt(snapshot, attemptId, pid),
        publish: async (name, payload) => {
          published.push(payload);
          const prepared = (
            dispatcher as unknown as {
              prepareDaemonRestartResumePrompt(
                name: string,
                prompt: RuntimeLaunchPrompt,
                entry: null,
              ): { messages: RuntimeUserMessage[] } | null;
            }
          ).prepareDaemonRestartResumePrompt(name, payload, null);
          messages.push(...(prepared?.messages ?? []));
        },
      },
    );
  return { deliver, published, messages, snapshot, attemptId };
}

describe("planned update through SQLite snapshot, ledger, delivery and dispatcher", () => {
  it("keeps a complete turn silent and the ordinary restart notice intact", async () => {
    const f = fixture({ terminal: true });
    expect((await f.deliver()).status).toBe("skipped_update");
    expect(f.published).toHaveLength(0);
    await f.deliver(false);
    expect(f.published[0]?._daemonRestartResume?.noticeOnly).toBe(true);
  }, 15000);
  it("delivers a safe cohort once, without a second synthetic instruction", async () => {
    const f = fixture({ safe: true });
    await f.deliver();
    expect((await f.deliver()).status).toBe("already_delivered");
    expect(f.messages.map((m) => m.message.content)).toEqual(["current"]);
  });
  it("on first upgrade binds a safe cohort only by the exact ordered pending ids", async () => {
    const f = fixture({ safe: true });
    delete f.snapshot.metadata!.updateAttemptId;
    expect(bindUpdateCohort(f.snapshot)).toBe(f.attemptId);
    expect(bindUpdateCohort({ ...f.snapshot, metadata: { currentTurnPendingIds: ["other"] } })).toBeUndefined();
    await f.deliver();
    expect(f.messages.map((m) => m.message.content)).toEqual(["current"]);
  });
  it("reconciles effects after successive updates without resending tool input", async () => {
    for (const repeat of [false, true]) {
      const f = fixture({ repeat });
      await f.deliver();
      expect(f.messages).toHaveLength(1);
      expect(f.messages[0]?.message.content).toContain("Verifique na origem");
      expect(f.published[0]?._daemonRestartResume?.updateContinuation).toBe(true);
      expect((await f.deliver()).status).toBe("already_delivered");
    }
  });
  for (const flag of ["wait", "aborted", "superseded", "approval", "terminal"] as const) {
    it(`keeps only independent successors for ${flag}`, async () => {
      const f = fixture({ safe: true, successor: true, [flag]: true });
      await f.deliver();
      expect(f.messages.map((m) => m.message.content)).toEqual(["later"]);
      if (flag === "wait") expect(listHandoffs({ childSessionKey: sessionKey })).toHaveLength(1);
    });
  }
  it("does not borrow an absent authority or an unrelated predecessor", async () => {
    const f = fixture({ missingAuthority: true });
    expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, 999).kind).toBe("skip");
    await f.deliver();
    expect(f.published[0]?._daemonRestartResume?.noticeOnly).toBe(true);
  });
});
