import { recordUnrestrictedTaskReport } from "../test/native-task-report.js";
import { readNativeWake as readReportReceipt } from "./background-task-target.js";
import { commitRestartLedgerReceipts } from "./start-admission-inbox.js";
import * as launcher from "./session-launcher.js";
import { configStore } from "../config-store.js";
import { resolveRuntimeSessionIdentity } from "./session-resolver.js";
import { getHistory } from "../db.js";
import { dbCreateTask, dbDispatchTask, dbCompleteTask, dbGetTask } from "../tasks/task-db.js";
import { spawn, sleep, sleepSync } from "bun";
import { recoverDaemonRestart } from "./restart-boot.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { nats } from "../nats.js";
import { consumeRestartIntent, withRestartReasonLock, writeRestartIntent } from "./restart-checkpoint.js";
import { spawnSync } from "node:child_process";
import {
  buildOrphanedRestartTurnInput,
  createLedgerOrphanedRestartTurnDeps,
  recoverOrphanedRestartTurns,
} from "./restart-turn-recovery.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRuntimeRequestContext } from "./runtime-request-context.js";
import { createRuntimeContext } from "./context-registry.js";
import {
  hasOpenTurnApprovalForSession,
  claimApprovalDecision,
  createApprovalRequest,
  getApprovalRequest,
} from "../approval/store.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, getDecisionWaitSummary } from "../decisions/store.js";
import { recoverLostBackgroundTasks } from "./restart-background-tasks.js";
import { listHandoffs, openHandoff } from "../handoffs/store.js";
import {
  dbObserveUpdateApproval,
  dbUpdateApprovalObservations,
  dbCreateContext,
  dbDeferUpdateQueue,
  dbGetDaemonRestartResumeDelivery,
  dbCreateAgent,
  dbGetAgent,
  dbGetContext,
  dbListDeferredUpdateQueues,
  dbListPendingRestartAcks,
  dbSavePendingRestartAck,
  dbConfirmRestartPublication,
  dbGetDaemonRestartPendingMessages,
  getDb,
  dbGetDaemonRestartSessionSnapshot,
  dbRecordDaemonRestartSessionSnapshot,
  dbHasDaemonRestartResumeDelivery,
  dbMarkDaemonRestartResumeDelivered,
  dbUpsertDaemonRestartEpoch,
} from "../router/router-db.js";
import { publishSessionPromptWithRetry, SessionPromptPublishTimeoutError } from "../omni/session-stream.js";
import { getSession, getSessionByName, renameSessionName, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeBootEpoch,
  resolveUpdateBootEpoch,
  heartbeatRuntimeBootEpoch,
  createRuntimeTurnAttempt,
  getRuntimeTurnAttempt,
  getRuntimeRecoveryRun,
  getRuntimeRecoveryClaimByCandidate,
  markRuntimeTurnAttemptSafety,
  terminalizeRuntimeTurnAttempt,
} from "./crash-recovery-store.js";
import { deliverDaemonRestartSessionEvent, RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import { createQueuedRuntimeUserMessage, getDeliverableRuntimeMessages } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeUserMessage } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { isOutgoingUpdate, planUpdateRestart, plannedUpdatePredecessor } from "./planned-update.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import { applyWorkControl, drainReleasedWork, holdPausedInput } from "./work-pause.js";
import {
  revisitUpdateSnapshots,
  revisitApprovalQueues,
  bindUpdateCohort,
  hasUpdateWait,
  judgeUpdateSnapshotAttempt,
  updateSessionMatches,
  updateAttemptState,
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
  it("captures only the inherited launch epoch before the CLI applies managed environment files", () => {
    const path = join(state, ".env");
    writeFileSync(path, "RAVI_UPDATE_RESTART_EPOCH=stale\nOTHER_SETTING=file");
    const script = `
      import {applyRaviEnvFile} from "./src/cli/env-file.ts";
      applyRaviEnvFile(process.env,process.argv[1],true);
      const {launchUpdateEpoch}=await import("./src/runtime/planned-update.ts");
      console.log([launchUpdateEpoch,process.env.RAVI_UPDATE_RESTART_EPOCH,process.env.OTHER_SETTING].join("|"));
    `;
    const result = spawnSync(process.execPath, ["-e", script, path], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: state, RAVI_STATE_DIR: state, RAVI_UPDATE_RESTART_EPOCH: "launch" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("launch||file");
  });
  it("leaves outgoing intent to the successor and replaces only a dead supervisor's intent", () => {
    const file = join(state, "restart-reason.txt");
    const first = planUpdateRestart(state, pid, 123);
    first.beforeStop();
    const record = JSON.parse(readFileSync(file, "utf8"));
    expect(isOutgoingUpdate(record, pid, undefined)).toBe(true);
    expect(isOutgoingUpdate(record, pid, first.restartEpoch)).toBe(false);
    expect(isOutgoingUpdate(record, pid + 1, undefined)).toBe(false);
    const next = planUpdateRestart(state, pid, 123);
    expect(() => next.beforeStop()).toThrow("Unresolved update checkpoint owner");
    const child = spawnSync(process.execPath, ["--version"]);
    expect(child.status).toBe(0);
    writeFileSync(file, JSON.stringify({ ...record, supervisorPid: child.pid }));
    expect(() => planUpdateRestart(state, pid, 456).beforeStop()).toThrow("Unresolved update checkpoint owner");
    next.beforeStop();
    expect(JSON.parse(readFileSync(file, "utf8")).restartEpoch).toBe(next.restartEpoch);
    first.cancelFailedStop();
    expect(existsSync(file)).toBe(true);
    next.cancelFailedStop();
    expect(existsSync(file)).toBe(false);
  });
  it("needs the same one-shot epoch on both sides and keeps another caller's intent", () => {
    const record = checkpoint();
    const second = checkpoint();
    const invalid = { ...record, restartEpoch: "update_invalid" };
    expect(plannedUpdatePredecessor(invalid, invalid.restartEpoch, Date.now())).toBeUndefined();
    for (const epoch of [undefined, second.restartEpoch, "supervised_restart"]) {
      expect(plannedUpdatePredecessor(record, epoch, Date.now())).toBeUndefined();
    }
    for (const change of [
      { predecessorPid: 0 },
      { createdAt: Date.now() + 5000 },
      { createdAt: 1 },
      { createdAt: undefined },
      { createdAt: 1.5 },
      { createdAt: Date.now() - 0.5 },
      { sessionName: "caller" },
      { reason: "manual" },
    ]) {
      expect(plannedUpdatePredecessor({ ...record, ...change }, record.restartEpoch, Date.now())).toBeUndefined();
    }
    // The one-hour window is inclusive and closes one millisecond later.
    const now = record.createdAt + 3_600_000;
    expect(plannedUpdatePredecessor(record, record.restartEpoch, now)).toBe(pid);
    expect(plannedUpdatePredecessor(record, record.restartEpoch, now + 1)).toBeUndefined();
    const path = join(state, "restart-reason.txt");
    writeFileSync(path, "manual restart");
    const blocked = planUpdateRestart(state, pid);
    blocked.beforeStop();
    blocked.cancelFailedStop();
    expect(readFileSync(path, "utf8")).toBe("manual restart");
    unlinkSync(path);
    const owner = planUpdateRestart(state, pid);
    owner.beforeStop();
    writeFileSync(path, "new intent");
    owner.cancelFailedStop();
    expect(readFileSync(path, "utf8")).toBe("new intent");
  });
});

function fixture(
  options: {
    partialStop?: boolean;
    safe?: boolean;
    repeat?: boolean;
    wait?: boolean;
    aborted?: boolean;
    successor?: boolean;
    missingAuthority?: boolean;
    terminal?: boolean;
    superseded?: boolean;
    approval?: boolean;
    scheduled?: boolean;
    caller?: string;
    channel?: string;
    terminalReason?: string;
    ordinaryResume?: boolean;
    effect?: "startedTool" | "materializedOutput" | "inputMutated" | "unfenced";
  } = {},
) {
  const { restartEpoch } = checkpoint();
  const now = Date.now();
  const bootEpoch = `boot-${restartEpoch}`;
  const attemptId = `attempt-${restartEpoch}`;
  if (!dbGetAgent("dev")) dbCreateAgent({ id: "dev", cwd: state });
  configStore.refresh();
  const owner = getOrCreateSession(sessionKey, "dev", state, { name: sessionName });
  dbUpsertDaemonRestartEpoch({ restartEpoch, reason, createdAt: now });
  createRuntimeBootEpoch({
    bootEpoch,
    instanceId: bootEpoch,
    pid,
    startedAt: now - 1000,
    lastHeartbeatAt: now,
    leaseExpiresAt: now + 120000,
  });
  const source = options.channel
    ? {
        channel: options.channel,
        accountId: "local",
        chatId: "chat",
        contactId: "sender",
        actorType: "contact" as const,
      }
    : undefined;
  const current = createQueuedRuntimeUserMessage({ prompt: "current", source });
  const successor = createQueuedRuntimeUserMessage({ prompt: "later", source });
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
    originKind: options.scheduled ? "cron" : options.repeat || options.ordinaryResume ? "daemon-restart" : "human",
    deliveryBarrier: "after_response",
    pendingIds: [current.pendingId!],
    metadata: {
      toolEffectFence: options.effect === "unfenced" ? "provider_event_only" : "host_write_ahead",
      ...(options.effect === "inputMutated" ? { inputMutated: true } : {}),
      ...(options.ordinaryResume ? { restartResume: true } : {}),
      ...(options.missingAuthority ? {} : { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1 } }),
      ...(options.repeat ? { restartResume: true, updateContinuation: true } : {}),
    },
  });
  if (!options.safe || options.effect === "startedTool" || options.effect === "materializedOutput") {
    markRuntimeTurnAttemptSafety({
      attemptId,
      ...(options.effect === "materializedOutput"
        ? { materializedOutput: true as const }
        : { startedTool: true as const }),
      markedAt: now + 1,
    });
  }
  const dispatcher = new RuntimeSessionDispatcher({
    instanceId: bootEpoch,
    maxConcurrentSessions: 10,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test",
    crashRecovery: {
      acceptingDeliveries: true,
      getActiveTurnAttempt: options.effect
        ? (id: string) => ({
            ...getRuntimeTurnAttempt(id),
            startedTool: false,
            materializedOutput: false,
            metadata: { toolEffectFence: "host_write_ahead" },
          })
        : getRuntimeTurnAttempt,
    } as never,
  });
  dispatcher.streamingSessions.set(sessionName, {
    sessionKey,
    sessionCreatedAt: owner.createdAt,
    sessionAgentId: owner.agentId,
    agentId: "dev",
    queryHandle: { provider: "codex" },
    abortController: new AbortController(),
    currentModel: "test",
    currentSource: source,
    lastActivity: now + 1,
    turnActive: !options.terminal,
    pendingAbort: options.aborted ?? false,
    currentRuntimeContextKey: options.approval ? "unavailable-in-isolated-store" : options.caller,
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
  if (!options.partialStop)
    terminalizeRuntimeTurnAttempt({
      attemptId,
      status: options.terminal ? "complete" : "aborted",
      completedAt: now + 3,
      metadata: { terminalReason: options.terminalReason ?? (options.aborted ? "explicit_abort" : "shutdown_all") },
    });
  if (options.wait) openHandoff({ childSessionKey: sessionKey, parentSessionKey: "parent", kind: "decision", now });
  const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, sessionKey)!;
  expect(snapshot?.metadata?.queueOwner).toEqual({
    sessionKey,
    createdAt: owner.createdAt,
    agentId: owner.agentId,
    executorId: "dev",
  });
  expect(updateSessionMatches(snapshot)).toBe(true);
  if (options.approval) expect(snapshot.metadata?.updateHold).toBe(true);
  const messages: RuntimeUserMessage[] = [];
  const published: RuntimeLaunchPrompt[] = [];
  const publish = async (name: string, payload: RuntimeLaunchPrompt) => {
    published.push(payload);
    const prepared = (
      dispatcher as unknown as {
        prepareDaemonRestartResumePrompt(
          name: string,
          prompt: RuntimeLaunchPrompt,
          entry: ReturnType<typeof getSessionByName>,
        ): { messages: RuntimeUserMessage[] } | null;
      }
    ).prepareDaemonRestartResumePrompt(name, payload, getSessionByName(name));
    messages.push(...(prepared?.messages ?? []));
  };
  const deliver = (plannedUpdate = true, saved = snapshot, beforePublish?: () => void, snapshotEligible = true) =>
    deliverDaemonRestartSessionEvent(
      {
        sessionName,
        sessionKey,
        restartEpoch,
        reason,
        kind: "active",
        plannedUpdate,
        updateHeld: hasUpdateWait(sessionKey),
        snapshot: saved,
        snapshotEligible,
      },
      {
        updateSessionMatches,
        bindUpdateCohort,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        markDelivered: dbMarkDaemonRestartResumeDelivered,
        resolveSource: () => source,
        isTerminalTaskSession: () => false,
        judgeInterruptedAttempt: ({ attemptId }) => {
          const result = judgeUpdateSnapshotAttempt(saved, attemptId, pid);
          beforePublish?.();
          return result;
        },
        publish,
      },
    );
  return { dispatcher, deliver, publish, published, messages, snapshot, attemptId, successor, current };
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
  it("requires current ownership even when the snapshot and event agree", async () => {
    const f = fixture({ safe: true });
    getDb().query("UPDATE sessions SET name=? WHERE session_key=?").run("renamed", sessionKey);
    expect((await f.deliver()).status).toBe("skipped_update");
    expect(f.published).toEqual([]);
  });
  it("does not borrow an absent authority or an unrelated predecessor", async () => {
    const f = fixture({ missingAuthority: true });
    expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, 999).kind).toBe("skip");
    await f.deliver();
    expect(f.published[0]?._daemonRestartResume?.noticeOnly).toBe(true);
  });

  it("keeps safe input separate from its same-sender successor", async () => {
    const f = fixture({ safe: true, channel: "slack", successor: true });
    await f.deliver();
    const session = { pendingMessages: f.messages, turnActive: false } as RuntimeHostStreamingSession;
    expect(getDeliverableRuntimeMessages(sessionName, session).map((m) => m.message.content)).toEqual(["current"]);
    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages(sessionName, session).map((m) => m.message.content)).toEqual(["later"]);
  });
  it("refuses a snapshot bound to a different boot of the same PID", () => {
    const f = fixture();
    const attempt = getRuntimeTurnAttempt(f.attemptId)!;
    expect(updateAttemptState(attempt, pid, undefined, attempt.bootEpoch)).toBe("planned");
    for (const epoch of ["another", null]) {
      expect(updateAttemptState(attempt, pid, undefined, epoch)).toBeUndefined();
      expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, pid, epoch)).toEqual({
        kind: "skip",
        reason: "update_held",
      });
    }
  });
  it("keeps accepted keys when finishing the claim fails", async () => {
    const f = fixture({ partialStop: true });
    const now = Date.now();
    createRuntimeBootEpoch({
      bootEpoch: "new",
      instanceId: "new",
      pid: 9999,
      startedAt: now,
      leaseExpiresAt: now + 600000,
    });
    const result = await recoverOrphanedRestartTurns(
      { currentBootEpoch: "new", restartEpoch: f.snapshot.restartEpoch, windowMs: 3600000 },
      {
        ...createLedgerOrphanedRestartTurnDeps("new", { now: () => now + 180000 }),
        resolveSessionName: () => sessionName,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        isTerminalTaskSession: () => false,
        updatePredecessorPid: pid,
        updateState: (attempt) => updateAttemptState(attempt, pid),
        deliver: async () => true,
        completeClaim: () => {
          throw new Error("claim completion interrupted");
        },
      },
    );
    expect(result.deliveredSessionKeys).toEqual([sessionKey]);
    expect(result.skipped).toMatchObject([{ reason: "error:claim completion interrupted" }]);
  });
  it.each([true, false])("excludes input snapshotted just before a crash (lease deferred %s)", async (deferred) => {
    const f = fixture({ safe: true, partialStop: true, successor: true });
    const now = Date.now();
    createRuntimeBootEpoch({
      bootEpoch: "new",
      instanceId: "new",
      pid: 9999,
      startedAt: now,
      leaseExpiresAt: now + 600000,
    });
    let clock = deferred ? now : now + 180000;
    const input = { currentBootEpoch: "new", restartEpoch: f.snapshot.restartEpoch, windowMs: 3600000 };
    const run = () =>
      recoverOrphanedRestartTurns(input, {
        ...createLedgerOrphanedRestartTurnDeps("new", { now: () => clock }),
        resolveSessionName: () => sessionName,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        isTerminalTaskSession: () => false,
        updatePredecessorPid: pid,
        updateState: (attempt) => updateAttemptState(attempt, pid),
        deliver: async ({ verdict }) => {
          await f.publish(
            sessionName,
            buildOrphanedRestartTurnInput({ restartEpoch: input.restartEpoch, reason, plannedUpdate: true, verdict }),
          );
          return true;
        },
      });
    if (deferred) {
      expect((await run()).pendingSessionKeys).toEqual([sessionKey]);
      expect(f.published).toHaveLength(0);
      clock = now + 180000;
    }
    expect((await run()).resumed).toEqual([sessionName]);
    expect((await run()).resumed).toEqual([]);
    expect(f.messages.map((m) => m.message.content)).toEqual(["later", expect.stringContaining("Verifique na origem")]);
  });
  it.each(["direct", "legacy", "derived"] as const)(
    "defers successors through a %s approval and opens a fresh context only after settlement",
    async (mode) => {
      dbCreateAgent({ id: "dev", cwd: state });
      getOrCreateSession(sessionKey, "dev", state, { name: sessionName });
      const original = createRuntimeContext({
        kind: "turn-runtime",
        agentId: "dev",
        sessionKey,
        sessionName,
        capabilities: [],
        ttlMs: 600000,
      });
      const owner =
        mode === "derived"
          ? dbCreateContext({
              contextId: "ctx_child",
              contextKey: "child-fixture",
              kind: "child",
              sessionKey,
              metadata: { parentContextId: original.contextId },
              capabilities: [],
            })
          : original;
      const now = Date.now();
      const channel = mode === "legacy" ? "whatsapp" : "slack";
      createApprovalRequest({
        id: "approval",
        type: "permission",
        channel,
        accountId: "local",
        chatId: "chat",
        callerContextId: owner.contextId,
        createdAt: now,
        expiresAt: now + 300000,
      });
      const f = fixture({ safe: mode === "legacy", successor: true, caller: original.contextKey, channel });
      if (mode === "legacy") {
        getDb()
          .query(
            "UPDATE daemon_restart_session_snapshots SET metadata_json=json_remove(metadata_json, '$.updateHold', '$.updateAttemptId') WHERE restart_epoch=?",
          )
          .run(f.snapshot.restartEpoch);
      }
      const saved = dbGetDaemonRestartSessionSnapshot(f.snapshot.restartEpoch, sessionKey)!;
      expect((await f.deliver(true, saved)).status).toBe("skipped_update");
      expect(dbListDeferredUpdateQueues()).toHaveLength(1);
      const retry = () =>
        revisitApprovalQueues(async (snapshot) => (await f.deliver(true, snapshot)).status === "delivered");
      expect(await retry()).toBe(true);
      expect(await retry()).toBe(true);
      expect(f.published).toEqual([]);
      expect(dbGetContext(original.contextId)?.revokedAt).toBeFalsy();
      expect(getApprovalRequest("approval")).toMatchObject({
        callerContextId: owner.contextId,
        status: "pending",
        expiresAt: now + 300000,
      });
      expect(
        claimApprovalDecision({ id: "approval", decision: "rejected", decidedBy: "fixture", now: Date.now() })?.status,
      ).toBe("decided");
      expect(await retry()).toBe(false);
      expect(await retry()).toBe(false);
      expect(f.messages.map((m) => m.pendingId)).toEqual([f.successor.pendingId]);
      expect(f.published).toHaveLength(1);
      const prompt = f.messages[0]!.launchPrompt!;
      buildRuntimeRequestContext({
        dbSessionKey: sessionKey,
        sessionName,
        sessionCwd: state,
        agent: { id: "dev", cwd: state },
        prompt,
        runtimeProviderId: "codex",
        model: "test",
        runtimeResolution: {
          options: {},
          sources: { model: null, effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
      } as never);
      expect(getApprovalRequest("approval")).toMatchObject({
        decision: "rejected",
        status: "decided",
        callerContextId: owner.contextId,
      });
      expect(dbListDeferredUpdateQueues()).toEqual([]);
    },
  );
  it("preserves the independent lost task wake when every pending id was cancelled", async () => {
    const f = fixture({ safe: true, aborted: true });
    const result = await f.deliver();
    const restartEpoch = f.snapshot.restartEpoch;
    expect(result.status).toBe("skipped_update");
    expect(f.published).toHaveLength(0);
    expect(dbHasDaemonRestartResumeDelivery(restartEpoch, sessionKey)).toBe(false);
    const wakes: string[] = [];
    const lost = await recoverLostBackgroundTasks(
      {
        restartEpoch,
        reason,
        bootStartedAt: Date.now(),
        excludeSessionKeys: new Set(result.status === "delivered" ? [sessionKey] : []),
      },
      {
        now: Date.now,
        listOpenTasks: () => [
          {
            sessionKey,
            sessionName,
            agentId: "dev",
            taskId: "local",
            turnAuthority: "unrestricted",
            description: null,
            sessionCreatedAt: getSession(sessionKey)!.createdAt,
            runId: null,
            startedAt: Date.now() - 1000,
          },
        ],
        resolveSession: () => getSession(sessionKey),
        publish: async (name) => {
          wakes.push(name);
        },
        markReported: () => {},
      },
    );
    expect(lost.woken).toEqual([sessionName]);
    expect(wakes).toEqual([sessionName]);
  });

  it.each(["slack", "whatsapp"])(
    "separates a successor and a verification from the same actor on %s",
    async (channel) => {
      const f = fixture({ channel, successor: true });
      await f.deliver();
      const session = { pendingMessages: [...f.messages], turnActive: false } as RuntimeHostStreamingSession;
      expect(session.pendingMessages).toHaveLength(2);
      const first = getDeliverableRuntimeMessages(sessionName, session);
      expect(first.map((m) => m.message.content)).toEqual(["later"]);
      session.pendingMessages.shift();
      const second = getDeliverableRuntimeMessages(sessionName, session);
      expect(second.map((m) => m.launchPrompt?._daemonRestartResume?.updateContinuation)).toEqual([true]);
    },
  );

  it("holds the first upgrade with a recorded approval even without snapshot wait metadata", async () => {
    const f = fixture({ safe: true });
    delete f.snapshot.metadata!.updateAttemptId;
    delete f.snapshot.metadata!.updateHold;
    const caller = dbCreateContext({
      contextId: "ctx_legacy",
      contextKey: "fixture",
      sessionKey,
      kind: "turn-runtime",
      capabilities: [],
    });
    createApprovalRequest({
      id: "waiting",
      callerContextId: caller.contextId,
      type: "permission",
      accountId: "local",
      channel: "slack",
      chatId: "test",
      createdAt: Date.now(),
      expiresAt: Date.now() + 300000,
    });
    expect((await f.deliver()).status).toBe("skipped_update");
    expect(getApprovalRequest("waiting")?.status).toBe("pending");
  });
  it("leaves open and undelivered thread decisions untouched", async () => {
    const f = fixture({ safe: true });
    const origin = { type: "thread" as const, id: "thread", sessionKey, chatId: "chat" };
    const { decision } = askDecisionRecord(origin, { key: "wait", ask: "Next?" });
    expect((await f.deliver()).status).toBe("skipped_update");
    expect(getDecision(decision.id)?.status).toBe("open");
    answerDecisionRecord(decision.id, "Proceed");
    expect((await f.deliver()).status).toBe("skipped_update");
    expect(getDecisionWaitSummary(origin).pendingAnswerCount).toBe(1);
  });

  it.each(["agentId", "sessionName"] as const)("rejects a snapshot after a change of %s", async (field) => {
    const f = fixture({ safe: true });
    f.snapshot[field] = "different";
    expect(updateSessionMatches(f.snapshot)).toBe(false);
    expect((await f.deliver()).status).toBe("skipped_update");
  });
  it("does not continue an unrelated abort or an earlier restart notice", async () => {
    const f = fixture({ terminalReason: "explicit_abort" });
    expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, pid)).toMatchObject({
      kind: "skip",
      reason: "update_held",
    });
    expect((await f.deliver()).status).toBe("skipped_update");
    const ordinary = fixture({ ordinaryResume: true });
    expect((await ordinary.deliver()).status).toBe("skipped_update");
  });
  it.each(["startedTool", "materializedOutput", "inputMutated", "unfenced", "unsafeSnapshot"] as const)(
    "refuses original input when the ledger and snapshot disagree about %s",
    async (effect) => {
      const f = fixture({ safe: true, effect: effect === "unsafeSnapshot" ? undefined : effect });
      expect(f.snapshot.pendingMessageCount).toBe(1);
      f.snapshot.metadata!.crashRecoveryReplaySafety = {
        durableBinding: "active",
        replayable: effect !== "unsafeSnapshot",
      };
      await f.deliver();
      expect(f.published[0]?._daemonRestartResume?.updateContinuation).toBe(true);
      expect(f.messages.map((m) => m.message.content)).toEqual([expect.stringContaining("Verifique na origem")]);
    },
  );
  it("keeps terminal and never-started input distinct from an unbound prior cohort", async () => {
    const done = fixture({ terminal: true, successor: true });
    // The provider finished while the in-memory turn was still unwinding.
    done.snapshot.metadata!.turnActive = true;
    done.snapshot.metadata!.crashRecoveryRestartResumeMode = "continue";
    done.snapshot.metadata!.crashRecoveryReplaySafety = { replayable: true, durableBinding: "active" };
    done.snapshot.metadata!.currentTurnPendingIds = [];
    expect((await done.deliver()).status).toBe("delivered");
    expect(done.messages.map((m) => m.message.content)).toEqual(["later"]);
    const queued = fixture({ safe: true });
    delete queued.snapshot.metadata!.updateAttemptId;
    queued.snapshot.metadata!.crashRecoveryReplaySafety = { durableBinding: "none", replayable: true };
    await queued.deliver();
    expect(queued.messages.map((m) => m.message.content)).toEqual(["current"]);
    const legacy = fixture({ safe: true });
    delete legacy.snapshot.metadata!.updateAttemptId;
    legacy.snapshot.stoppedAt = 0;
    expect(bindUpdateCohort(legacy.snapshot)).toBeUndefined();
    await legacy.deliver();
    expect(legacy.published[0]?._daemonRestartResume?.noticeOnly).toBe(true);
  });
});

describe("boot recovery with real SQLite, controlled clock and local transport", () => {
  function scenario(
    opts: {
      partialStop?: boolean;
      successor?: boolean;
      ordinaryResume?: boolean;
      scheduled?: boolean;
      approval?: boolean;
      task?: boolean;
      safe?: boolean;
      aborted?: boolean;
      superseded?: boolean;
      missingAuthority?: boolean;
      expired?: boolean;
      failures?: number;
      ackOnly?: boolean;
      onPublish?: (name: string, id?: string, payload?: RuntimeLaunchPrompt, confirm?: () => void) => Promise<void>;
      legacy?: boolean;
      ordinaryAge?: number;
      predecessorStartedAt?: number;
      /** How long before the boot the fixture task started (default 10 s). */
      taskAge?: number;
      /** The restarts the booting process's in-memory inputs still owe, as the daemon passes them to the boot. */
      liveRestartEpochsOwed?: (sessionKey: string) => string[];
    } = {},
  ) {
    dbCreateAgent({ id: "dev", cwd: state });
    configStore.refresh();
    expect(configStore.getConfig().agents.dev?.id).toBe("dev");
    getOrCreateSession(sessionKey, "dev", state, { name: sessionName });
    const now = Date.now();
    const owner = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "dev",
      sessionKey,
      sessionName,
      capabilities: [],
      ttlMs: 600000,
    });
    const expiresAt = now + 300000;
    const open = () =>
      createApprovalRequest({
        id: "hold",
        type: "permission",
        channel: "slack",
        accountId: "fixture",
        chatId: "fixture",
        callerContextId: owner.contextId,
        createdAt: now,
        expiresAt,
      });
    if (opts.approval) open();
    const f = fixture({ ...opts, approval: false, caller: opts.approval ? owner.contextKey : undefined });
    const restartEpoch = f.snapshot.restartEpoch;
    if (opts.legacy)
      getDb()
        .query(
          "UPDATE daemon_restart_session_snapshots SET metadata_json=json_remove(metadata_json,'$.updateHold','$.updateAttemptId') WHERE restart_epoch=?",
        )
        .run(restartEpoch);
    if (opts.task)
      recordSessionEvent({
        sessionKey,
        sessionName,
        agentId: "dev",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: now - (opts.taskAge ?? 10000),
        payloadJson: {
          origin: { turnAuthority: "unrestricted" },
          sessionCreatedAt: getSession(sessionKey)?.createdAt,
          taskId: "lost",
          description: "fixture",
        },
      });
    const names: string[] = [];
    const events: string[] = [];
    const timers: { ms: number; run: () => Promise<void> }[] = [];
    let clock = opts.expired ? now + 180000 : now;
    const attempts: string[] = [];
    let boots = 0;
    let bootOffset = 0;
    const boot = async (mode: "paired" | "caller" | "other" | "renamed" = "paired", pairedEpoch = restartEpoch) => {
      timers.length = 0;
      const bootEpoch = "new-" + ++boots;
      createRuntimeBootEpoch({
        bootEpoch,
        instanceId: bootEpoch,
        pid: 9000 + boots,
        startedAt: now + boots + bootOffset,
        leaseExpiresAt: now + bootOffset + 600000,
      });
      await recoverDaemonRestart({
        reason:
          mode === "paired"
            ? {
                reason,
                restartEpoch: pairedEpoch,
                createdAt: now,
                updatePredecessorPid: pid,
                predecessorStartedAt: opts.predecessorStartedAt,
              }
            : {
                reason: "manual",
                restartEpoch: bootEpoch,
                createdAt: now - (opts.ordinaryAge ?? 0),
                sessionName: mode === "caller" ? sessionName : mode,
              },
        bootEpoch,
        now: () => clock,
        ...(opts.liveRestartEpochsOwed ? { liveRestartEpochsOwed: opts.liveRestartEpochsOwed } : {}),
        schedule: (run, ms) => timers.push({ run, ms }),
        publish: async (name, payload, options) => {
          if (opts.onPublish)
            await opts.onPublish(name, options?.messageId, payload as unknown as RuntimeLaunchPrompt, () =>
              options?.onAck?.({ duplicate: false }),
            );
          if (name !== sessionName && name !== "renamed") return;
          names.push(name);
          if (options?.messageId) {
            attempts.push(options.messageId);
            if (attempts.length <= (opts.failures ?? 0))
              throw Object.assign(new Error("fixture transport unavailable"), { mayHaveRun: false });
          }
          const prompt = payload as unknown as RuntimeLaunchPrompt;
          const resume = prompt._daemonRestartResume;
          events.push(
            payload._nativeWakeId
              ? "task"
              : resume?.noticeOnly
                ? "notice"
                : resume?.updateContinuation
                  ? "verify"
                  : "queue",
          );
          if (!payload._nativeWakeId && !opts.ackOnly) await f.publish(name, prompt);
          if (opts.approval && !opts.ackOnly) {
            const cold = new RuntimeSessionDispatcher({
              instanceId: "cold",
              crashRecovery: { acceptingDeliveries: true } as never,
              maxConcurrentSessions: 10,
              interactiveReservedSessions: 0,
              safeEmit: async () => {},
              notifyRuntimeRecoveryExhausted: async () => {},
              getConfigModel: () => "test",
            });
            const started: string[] = [];
            Object.assign(cold, {
              startStreamingSession: async (_name: string, input: RuntimeLaunchPrompt) => {
                started.push(input.prompt);
                buildRuntimeRequestContext({
                  dbSessionKey: sessionKey,
                  sessionName: name,
                  sessionCwd: state,
                  agent: { id: "dev", cwd: state },
                  prompt: input,
                  resolvedSource: input.source,
                  runtimeProviderId: "codex",
                  model: "test",
                  runtimeResolution: {
                    options: {},
                    sources: { model: null, effort: null, thinking: null },
                    hasTaskRuntimeContext: false,
                  },
                } as never);
              },
            });
            await cold.handlePromptImmediate(name, prompt);
            expect(started).toHaveLength(1);
          }
        },
      });
    };
    const tick = async (lease = false) => {
      const i = timers.findIndex((t) => (lease ? t.ms > 60000 : t.ms <= 60000));
      expect(i).toBeGreaterThanOrEqual(0);
      const [timer] = timers.splice(i, 1);
      if (lease) clock = now + 180000;
      await timer!.run();
    };
    const pending = () => {
      expect(events).toEqual([]);
      expect(dbGetContext(owner.contextId)?.revokedAt).toBeFalsy();
      expect(getApprovalRequest("hold")).toMatchObject({
        status: "pending",
        expiresAt,
        callerContextId: owner.contextId,
      });
    };
    const settle = () =>
      expect(
        claimApprovalDecision({ id: "hold", decision: "rejected", decidedBy: "fixture", now: Date.now() })?.status,
      ).toBe("decided");
    return {
      f,
      boot,
      names,
      now,
      advance: (ms: number) => {
        bootOffset += ms;
        clock += ms;
      },
      events,
      tick,
      pending,
      settle,
      timers,
      owner,
      open,
      attempts,
    };
  }
  describe("deferred queue and approval boundaries", () => {
    it.each(["agent", "expiry", "window"] as const)("revalidates a delayed notice after %s", async (mode) => {
      const s = scenario({ approval: true, successor: true, ordinaryAge: mode === "window" ? 3600001 : 0 });
      await s.boot();
      await s.boot("caller");
      s.pending();
      if (mode === "agent") getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
      if (mode === "expiry")
        getDb().query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?").run(Date.now(), sessionKey);
      s.settle();
      await s.tick();
      expect(s.events).toEqual(mode === "window" ? ["queue"] : []);
      expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
      expect(s.timers).toHaveLength(0);
    });
    it("caps polling and keeps the original caller while the prior lease expires", async () => {
      const s = scenario({ partialStop: true, approval: true, successor: true, task: true });
      await s.boot();
      await s.boot("other");
      for (const ms of [5000, 10000, 20000, 40000, 60000, 60000]) {
        expect(s.timers.some((t) => t.ms === ms)).toBe(true);
        await s.tick();
        s.pending();
      }
      await s.tick(true);
      s.pending();
      s.settle();
      await s.tick();
      expect(s.events).toEqual(["queue"]);
    });
    it("holds an unmarked orphan on an ordinary boot with an already reserved queue", async () => {
      const s = scenario({ partialStop: true, approval: true, successor: true, expired: true });
      dbDeferUpdateQueue(s.f.snapshot.restartEpoch, sessionKey, []);
      await s.boot("other");
      s.pending();
      expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
      s.settle();
      await s.tick();
      expect(s.events).toEqual(["queue"]);
    });

    it("rolls the queue receipt back if task assignment fails", () => {
      const s = scenario({ approval: true, task: true, successor: true });
      const restartEpoch = s.f.snapshot.restartEpoch;
      expect(() =>
        dbMarkDaemonRestartResumeDelivered({ restartEpoch, sessionKey, sessionName, deliveryKind: "resume" }, () => {
          throw new Error("task assignment interrupted");
        }),
      ).toThrow("task assignment interrupted");
      expect(dbHasDaemonRestartResumeDelivery(restartEpoch, sessionKey)).toBe(false);
      expect(lost()).toEqual([]);
    });
    it("leaves the task open if the pre-send refusal also affects the fallback", async () => {
      const calls: string[] = [];
      const s = scenario({
        partialStop: true,
        expired: true,
        task: true,
        onPublish: async (name, id) => {
          if (name !== sessionName) return;
          calls.push(id?.split(":")[0] ?? "notice");
          throw Object.assign(new Error("connect refused"), { mayHaveRun: false });
        },
      });
      await s.boot();
      expect(calls).toEqual(["orphan", "native-task"]);
      expect(s.events).toEqual([]);
      expect(lost()).toEqual([]);
    });
    const peerKey = "agent:dev:test:peer";
    function peer(stoppedAt: number) {
      getOrCreateSession(peerKey, "dev", state, { name: "peer" });
      dbUpsertDaemonRestartEpoch({ restartEpoch: "peer-update", reason });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch: "peer-update",
        sessionKey: peerKey,
        sessionName: "peer",
        agentId: "dev",
        activity: "active",
        nonIdle: true,
        stoppedAt,
        lastActivityAt: stoppedAt,
        pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "peer" })],
        metadata: { approvalDeferredExcludeIds: [] },
      });
    }
    function lost(key = sessionKey) {
      return getDb()
        .query(
          "SELECT json_extract(payload_json,'$.taskId') AS id, json_extract(payload_json,'$.reason') AS reason FROM session_events WHERE event_type='background_task.lost' AND session_key=? ORDER BY id",
        )
        .all(key);
    }
    describe("restart acknowledgement boundaries", () => {
      function newTask(id: string, at: number, agentId = "dev") {
        recordSessionEvent({
          sessionKey,
          sessionName,
          agentId,
          eventType: "background_task.started",
          eventGroup: "session",
          timestamp: at,
          payloadJson: {
            origin: { turnAuthority: "unrestricted" },
            sessionCreatedAt: getSession(sessionKey)?.createdAt,
            taskId: id,
          },
        });
      }
      function reports() {
        return getDb()
          .query(`SELECT session_key AS owner, json_extract(payload_json,'$.taskId') AS id,
          json_extract(payload_json,'$.restartEpoch') AS epoch, json_extract(payload_json,'$.reason') AS reason
          FROM session_events WHERE event_type='background_task.lost' ORDER BY id`)
          .all();
      }

      it("commits successive ACKs in order for one key without delaying a peer", async () => {
        const s = scenario({ approval: true, successor: true, task: true });
        const first = s.f.snapshot.restartEpoch;
        const second = "next-update";
        await s.boot();
        s.settle();
        getDb().exec(`CREATE TEMP TRIGGER reject_first BEFORE INSERT ON daemon_restart_resume_deliveries
          WHEN NEW.restart_epoch LIKE 'update_%' BEGIN SELECT RAISE(ABORT,'first receipt'); END`);
        try {
          await s.tick();
          newTask("new", s.now + 1);
          dbUpsertDaemonRestartEpoch({ restartEpoch: second, reason });
          for (const [key, name] of [
            [sessionKey, sessionName],
            [peerKey, "peer"],
          ] as const) {
            getOrCreateSession(key, "dev", state, { name });
            dbRecordDaemonRestartSessionSnapshot({
              restartEpoch: second,
              sessionKey: key,
              sessionName: name,
              agentId: "dev",
              activity: "active",
              nonIdle: true,
              stoppedAt: s.now + 1,
              lastActivityAt: s.now + 1,
              pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "independent-" + name })],
              metadata: { turnActive: false },
            });
          }
          await s.boot("paired", second);
          expect(dbHasDaemonRestartResumeDelivery(second, peerKey)).toBe(true);
          expect(s.events).toEqual(["queue", "queue"]);
          expect(reports()).toEqual([]);
          await s.tick();
          expect(dbListPendingRestartAcks().map((a) => a.restartEpoch)).toEqual([first, second]);
          // A clock correction reverses timestamps across the two acceptances.
          getDb()
            .query(
              "UPDATE daemon_restart_pending_acks SET acknowledged_at=CASE WHEN restart_epoch=? THEN ? ELSE ? END WHERE session_key=?",
            )
            .run(first, s.now + 9000, s.now + 1000, sessionKey);
          await s.boot("other");
          expect(reports()).toEqual([]);
          expect(dbListPendingRestartAcks().map((a) => a.deliveredAt)).toEqual([s.now + 9000, s.now + 1000]);
        } finally {
          getDb().exec("DROP TRIGGER reject_first");
        }
        await s.tick();
        expect(reports()).toEqual([
          { owner: sessionKey, id: "lost", epoch: first, reason: "reported_by_restart_turn" },
          { owner: sessionKey, id: "new", epoch: second, reason: "reported_by_restart_turn" },
        ]);
        expect(dbListPendingRestartAcks()).toEqual([]);
        expect(s.attempts).toEqual([first, second].map((e) => "update:" + e + ":" + sessionKey));
      });
      it.each(["timer", "next", "during", "repeated"] as const)(
        "keeps the prior ACK ahead of a renamed ordinary caller across boots (%s)",
        async (repair) => {
          const s = scenario({ approval: true, successor: true, task: true });
          const epoch = s.f.snapshot.restartEpoch;
          await s.boot();
          s.settle();
          getDb().exec(`CREATE TEMP TRIGGER reject_old BEFORE INSERT ON daemon_restart_resume_deliveries
          WHEN NEW.restart_epoch <> 'new-2' BEGIN SELECT RAISE(ABORT,'old receipt'); END`);
          try {
            await s.tick();
            expect(s.events).toEqual(["queue"]);
            expect(dbListPendingRestartAcks()).toMatchObject([
              { restartEpoch: epoch, sessionKey, bootStartedAt: s.now + 1 },
            ]);
            newTask("new", s.now + 1);
            renameSessionName(sessionKey, "renamed");
            await s.boot("renamed");
            expect(s.events).toEqual(["queue", "notice"]);
            if (repair === "timer") {
              expect(dbListPendingRestartAcks()).toMatchObject([
                { restartEpoch: epoch, sessionKey, bootStartedAt: s.now + 1 },
                { restartEpoch: "new-2", sessionKey, sessionName: "renamed", agentId: "dev", bootStartedAt: s.now + 2 },
              ]);
            }
            if (repair === "during" || repair === "repeated") {
              await s.boot("other");
              if (repair === "repeated") await s.boot("other");
            }
            expect(reports()).toEqual([]);
            await s.tick();
            expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(false);
            expect(reports()).toEqual([]);
          } finally {
            getDb().exec("DROP TRIGGER reject_old");
          }
          if (repair === "next") await s.boot("other");
          await s.tick();
          expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(true);
          expect(dbGetDaemonRestartResumeDelivery("new-2", sessionKey)).toMatchObject({
            sessionName: "renamed",
            deliveryKind: "notice",
          });
          expect(dbListPendingRestartAcks()).toEqual([]);
          const expected = [
            { owner: sessionKey, id: "lost", epoch, reason: "reported_by_restart_turn" },
            { owner: sessionKey, id: "new", epoch: "new-2", reason: "reported_by_restart_turn" },
          ];
          expect(reports()).toEqual(expected);
          await s.boot("other");
          await s.tick();
          expect(reports()).toEqual(expected);
          expect(s.attempts).toEqual(["update:" + epoch + ":" + sessionKey]);
          expect(s.events).toEqual(["queue", "notice"]);
        },
      );

      it.each([true, false])("addresses a renamed caller after approval with successor=%s", async (successor) => {
        const calls: string[] = [];
        const s = scenario({
          approval: true,
          successor,
          task: true,
          onPublish: async (name, id) => {
            calls.push(name + "/" + id);
          },
        });
        await s.boot();
        if (successor) ordinarySnapshot(s.now, true, "new-2");
        await s.boot("caller");
        s.pending();
        renameSessionName(sessionKey, "renamed");
        getOrCreateSession(peerKey, "dev", state, { name: sessionName });
        s.settle();
        await s.tick();
        expect(calls).toEqual(["renamed/restart-notice:new-2:" + sessionKey]);
        expect(s.events).toEqual(["notice"]);
        expect(dbGetDaemonRestartResumeDelivery("new-2", sessionKey)).toMatchObject({
          sessionName: "renamed",
          deliveryKind: "notice",
        });
        expect(dbHasDaemonRestartResumeDelivery("new-2", peerKey)).toBe(false);
        expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(false);
        expect(reports()).toEqual([
          { owner: sessionKey, id: "lost", epoch: "new-2", reason: "reported_by_restart_turn" },
        ]);
        await s.boot("other");
        await s.tick();
        expect(s.events).toEqual(["notice"]);
      });
      it("repairs an accepted snapshot after expiry without republishing", async () => {
        const s = scenario({
          task: true,
          ackOnly: true,
          onPublish: async (name) => {
            if (name === sessionName)
              getDb()
                .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
                .run(Date.now(), sessionKey);
          },
        });
        ordinarySnapshot(s.now, true);
        getDb().exec(
          "CREATE TEMP TRIGGER reject_first BEFORE INSERT ON daemon_restart_resume_deliveries WHEN NEW.session_key='agent:dev:test:update' BEGIN SELECT RAISE(ABORT,'reject first'); END",
        );
        try {
          await s.boot("other");
          expect(dbListPendingRestartAcks()).toMatchObject([
            { sessionKey, restartEpoch: "new-1", deliveryKind: "resume" },
          ]);
          expect(reports()).toEqual([]);
        } finally {
          getDb().exec("DROP TRIGGER reject_first");
        }
        await s.tick();
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(true);
        expect(reports()).toEqual([
          { owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" },
        ]);
        expect(s.events).toEqual(["queue"]);
      });
      it("retires an uncertain deferred queue without reissuing on clock reversal", async () => {
        let queued!: RuntimeLaunchPrompt;
        let late!: () => void;
        const ids: string[] = [];
        const s = scenario({
          approval: true,
          successor: true,
          task: true,
          onPublish: async (name, id, payload, ack) => {
            if (name !== sessionName || !id?.startsWith("update:")) return;
            ids.push(id);
            queued = payload!;
            late = ack!;
            throw new Error("uncertain");
          },
        });
        await s.boot();
        s.settle();
        await s.tick();
        const epoch = s.f.snapshot.restartEpoch;
        s.advance(3600001);
        await s.tick();
        expect(s.events).toEqual(["task"]);
        expect(dbListDeferredUpdateQueues(s.now + 50)).toHaveLength(0);
        await s.f.publish(sessionName, queued);
        late();
        await s.boot("other");
        await s.tick();
        expect(ids).toHaveLength(1);
        expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(false);
        expect(dbGetDaemonRestartSessionSnapshot(epoch, sessionKey)?.pendingMessageCount).toBe(1);
        expect(s.f.messages).toEqual([]);
        expect(reports()).toEqual([{ owner: sessionKey, id: "lost", epoch, reason: "daemon_restart" }]);
      });
      it("limits observed approval to its cutoff and owner", async () => {
        const s = scenario({ approval: true, successor: true });
        await s.boot();
        const cutoff = dbUpdateApprovalObservations().get(sessionKey)!;
        expect(cutoff).toBeGreaterThanOrEqual(s.now);
        s.settle();
        createApprovalRequest({
          id: "later",
          type: "permission",
          channel: "slack",
          accountId: "fixture",
          chatId: "fixture",
          callerContextId: s.owner.contextId,
          createdAt: cutoff + 1,
          expiresAt: cutoff + 600000,
        });
        expect(hasOpenTurnApprovalForSession(sessionKey, cutoff + 2, cutoff)).toBe(false);
        expect(hasOpenTurnApprovalForSession(sessionKey, cutoff + 2, cutoff + 1)).toBe(true);
        getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
        expect(dbUpdateApprovalObservations().has(sessionKey)).toBe(false);
      });
      it.each(["expire", "transfer", "rename", "valid"] as const)(
        "checks ordinary snapshot owner after waiting for caller (%s)",
        async (mode) => {
          const calls: string[] = [];
          // The first publish is the async boundary under test. It needs a real destination.
          getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
          const s = scenario({
            task: true,
            onPublish: async (name, id) => {
              calls.push(name + "/" + (id ?? "snapshot"));
              if (name !== "other") return;
              await Promise.resolve();
              if (mode === "expire")
                getDb()
                  .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
                  .run(Date.now(), sessionKey);
              if (mode === "transfer")
                getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
              if (mode === "rename") {
                renameSessionName(sessionKey, "renamed");
                getOrCreateSession(peerKey, "dev", state, { name: sessionName });
              }
            },
          });
          ordinarySnapshot(s.now, true);
          await s.boot("other");
          await s.tick();
          expect(calls).toEqual([
            "other/snapshot",
            ...(mode === "valid"
              ? [sessionName + "/snapshot"]
              : mode === "rename"
                ? ["renamed/native-task:renamed:native_task_lost:lost:new-1"]
                : []),
          ]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(mode === "valid");
          expect(dbHasDaemonRestartResumeDelivery("new-1", peerKey)).toBe(false);
          expect(reports()).toEqual(
            mode === "valid" || mode === "rename"
              ? [
                  {
                    owner: sessionKey,
                    id: "lost",
                    epoch: "new-1",
                    reason: mode === "valid" ? "reported_by_restart_turn" : "daemon_restart",
                  },
                ]
              : [],
          );
        },
      );

      it.each(["expire", "valid", "expireAfterQueue"] as const)(
        "rechecks the destination before the queue after a separate loop notice (B19, %s)",
        async (mode) => {
          const calls: string[] = [];
          getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
          const s = scenario({
            ordinaryResume: true,
            task: true,
            onPublish: async (name, _id, payload, confirm) => {
              if (name !== sessionName) return;
              const m = payload?._daemonRestartResume;
              calls.push(payload?._nativeWakeId ? "task" : m?.noticeOnly ? "notice" : "queue");
              // The separate notice waits in transport while the session expires.
              if (mode === "expire" && m?.noticeOnly)
                getDb()
                  .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
                  .run(Date.now(), sessionKey);
              // The transport accepts the queue, then the session expires before the consumer runs.
              if (mode === "expireAfterQueue" && m && !m.noticeOnly && !payload?._nativeWakeId) {
                confirm?.();
                getDb()
                  .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
                  .run(Date.now(), sessionKey);
              }
            },
          });
          dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
          dbRecordDaemonRestartSessionSnapshot({
            restartEpoch: "new-1",
            sessionKey,
            sessionName,
            agentId: "dev",
            activity: "active",
            nonIdle: true,
            stoppedAt: s.now,
            lastActivityAt: s.now,
            pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "queued successor" })],
            metadata: {
              live: true,
              turnActive: true,
              crashRecoveryAttemptId: s.f.attemptId,
              crashRecoveryRestartResumeMode: "pending_only",
              crashRecoveryReplaySafety: { replayable: false, startedTool: true },
            },
          });
          await s.boot("other");
          const queueAcks = dbListPendingRestartAcks().filter(
            (ack) => ack.sessionKey === sessionKey && ack.restartEpoch === "new-1",
          );
          if (mode === "expire") {
            expect(calls).toEqual(["notice"]);
            expect(queueAcks).toEqual([]);
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
            expect(s.f.messages.map((m) => m.message.content)).not.toContainEqual(
              expect.stringContaining("queued successor"),
            );
          } else {
            expect(calls).toEqual(["notice", "queue"]);
            // Expiry after the queue was submitted keeps what was accepted.
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(true);
          }
          expect(reports()).toEqual(
            mode === "expire"
              ? []
              : [{ owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" }],
          );
        },
      );

      it.each(["stable", "rename", "reuse", "agent"] as const)(
        "never retries a separate loop notice at a stale address after the queue ACK (B19, %s)",
        async (mode) => {
          const calls: string[] = [];
          let notices = 0;
          getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
          const s = scenario({
            ordinaryResume: true,
            onPublish: async (name, id, payload, confirm) => {
              const m = payload?._daemonRestartResume;
              if (!m || payload?._nativeWakeId || name === "other") return;
              calls.push(`${name}/${m.noticeOnly ? "notice" : "queue"}/${id ?? "-"}`);
              // The first notice is refused before reaching the transport.
              if (m.noticeOnly && ++notices === 1)
                throw Object.assign(new Error("fixture notice refused"), { mayHaveRun: false });
              if (!m.noticeOnly) {
                // The operator renames the session while the queue waits for its ACK.
                if (mode === "rename" || mode === "reuse") renameSessionName(sessionKey, "renamed");
                if (mode === "reuse") getOrCreateSession(peerKey, "dev", state, { name: sessionName });
                if (mode === "agent")
                  getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
                confirm?.();
              }
            },
          });
          dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
          dbRecordDaemonRestartSessionSnapshot({
            restartEpoch: "new-1",
            sessionKey,
            sessionName,
            agentId: "dev",
            activity: "active",
            nonIdle: true,
            stoppedAt: s.now,
            lastActivityAt: s.now,
            pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "queued successor" })],
            metadata: {
              live: true,
              turnActive: true,
              crashRecoveryAttemptId: s.f.attemptId,
              crashRecoveryRestartResumeMode: "pending_only",
              crashRecoveryReplaySafety: { replayable: false, startedTool: true },
            },
          });
          await s.boot("other");
          const noticeCalls = calls.filter((c) => c.includes("/notice/"));
          expect(calls.filter((c) => c.includes("/queue/"))).toHaveLength(1);
          if (mode === "stable") {
            // Only the notice is repeated, at the same address and with the same ID.
            expect(noticeCalls).toHaveLength(2);
            expect(noticeCalls[1]).toBe(noticeCalls[0]);
          } else {
            expect(noticeCalls).toEqual([expect.stringMatching(new RegExp(`^${sessionName}/notice/`))]);
            expect(
              dbGetDaemonRestartSessionSnapshot("new-1", sessionKey)?.metadata?.loopNoticeDeliveredFor,
            ).toBeUndefined();
          }
        },
      );

      it.each([
        "onlyExpired",
        "boundary",
        "withSuccessor",
        "earlierEpoch",
        "foldedPartOwes",
        "earlierEpochTaken",
        "pausedSiblingOwes",
        "pausedSiblingTaken",
      ] as const)(
        "keeps the native task wake when the restored queue held only expired credential holds (B26, %s)",
        async (mode) => {
          const calls: string[] = [];
          const expired: Array<Record<string, unknown>> = [];
          const emit = spyOn(nats, "emit").mockImplementation(async (topic, data) => {
            if (topic.endsWith(".runtime") && (data as { type?: string }).type === "dispatch.resume_expired")
              expired.push(data as Record<string, unknown>);
          });
          // CDX-B26.3 of 18eddae: S, relayed into this session from P, owes old-0 and waits behind P's pause, which
          // outlives the stop. old-0 took the report of a task that started more than an hour before the boot.
          const pausedSibling = mode === "pausedSiblingOwes" || mode === "pausedSiblingTaken";
          try {
            getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
            const s = scenario({
              task: true,
              // CDX-N6 of 0f649a8: T started before the native recovery's hour, so only its attribution to old-0 can
              // still bring its report back.
              ...(pausedSibling ? { taskAge: 150 * 60_000 } : {}),
              onPublish: async (name, _id, payload) => {
                if (name !== sessionName) return;
                calls.push(payload?._nativeWakeId ? "task" : "queue");
              },
            });
            const P = "agent:dev:test:relay-sender";
            const sDeadline = s.now + 30 * 60_000;
            let pauseP: ReturnType<typeof applyWorkControl> | undefined;
            if (pausedSibling) {
              getOrCreateSession(P, "dev", state, { name: "relay-sender" });
              const pauseK = applyWorkControl(sessionKey, "owner", "hold-k", "!pause");
              expect(
                holdPausedInput(sessionKey, {
                  prompt: "S",
                  source: { channel: "slack", accountId: "a", chatId: "C0RELAY" },
                  _turnOrigin: { producer: "session-relay", action: "execute", session: { key: P } } as never,
                  _workOriginal: {
                    agentId: "dev",
                    queuedAt: sDeadline - 4 * 60 * 60_000,
                    credentialDeadline: sDeadline,
                    pendingId: "wait-s",
                    restartEpochs: ["old-0"],
                  },
                }),
              ).toBeTrue();
              pauseP = applyWorkControl(P, "owner", "hold-p", "!pause");
              applyWorkControl(sessionKey, "owner", "resume-k", `!resume ${pauseK.id}`);
            }
            // Held for a credential: four hours (one more millisecond outside the boundary case) before the boot.
            const held = {
              ...createQueuedRuntimeUserMessage({
                prompt: "held for a credential",
                source: { channel: "slack", accountId: "a", chatId: "C0HELD" },
              }),
              credentialHeld: true as const,
              queuedAt: s.now - 4 * 60 * 60_000 - (mode === "boundary" ? 0 : 1),
              // earlierEpoch (B26.3): an earlier restart restored this hold and its receipt took the task's report.
              ...(mode === "earlierEpoch" || mode === "foldedPartOwes" || mode === "earlierEpochTaken" || pausedSibling
                ? { restoredRestartEpoch: "old-0" }
                : {}),
            };
            const successor = createQueuedRuntimeUserMessage({ prompt: "valid successor" });
            // COR-N2 (c60927a): an input restored by old-0 was later folded under a new carrier (a steering cohort);
            // only the part keeps old-0, the carrier has no restart epoch.
            const foldedPart = {
              ...createQueuedRuntimeUserMessage({ prompt: "restored by old-0" }),
              restartEpoch: "old-0",
            };
            const fresh = createQueuedRuntimeUserMessage({ prompt: "arrived after old-0" });
            const composed = {
              ...fresh,
              message: { ...fresh.message, content: "restored by old-0\n\narrived after old-0" },
              foldedFrom: [foldedPart, { ...fresh }],
              foldedPendingIds: [foldedPart.pendingId!],
            };
            // earlierEpochTaken (Codex B26.3): the provider took another input of old-0, so old-0's turn ran.
            if (mode === "earlierEpochTaken" || mode === "pausedSiblingTaken")
              commitRestartLedgerReceipts([{ sessionKey, restartEpoch: "old-0", pendingId: "other-input" }]);
            if (mode === "earlierEpoch" || mode === "foldedPartOwes" || mode === "earlierEpochTaken" || pausedSibling)
              recordUnrestrictedTaskReport({
                sessionKey,
                sessionName,
                agentId: "dev",
                eventType: "background_task.lost",
                eventGroup: "session",
                timestamp: pausedSibling ? s.now - 2 * 60 * 60_000 : s.now - 5_000,
                payloadJson: {
                  taskId: "lost",
                  sessionCreatedAt: getSession(sessionKey)!.createdAt,
                  restartEpoch: "old-0",
                  reason: "reported_by_restart_turn",
                },
              });
            dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
            dbRecordDaemonRestartSessionSnapshot({
              restartEpoch: "new-1",
              sessionKey,
              sessionName,
              agentId: "dev",
              activity: "queued",
              nonIdle: true,
              stoppedAt: s.now,
              lastActivityAt: s.now,
              pendingMessages:
                mode === "withSuccessor" ? [held, successor] : mode === "foldedPartOwes" ? [held, composed] : [held],
              metadata: { crashRecoveryRestartResumeMode: "pending_only" },
            });
            await s.boot("other");
            await s.tick();
            const delivered = s.f.messages.map((m) => m.message.content);
            expect(delivered).not.toContainEqual(expect.stringContaining("held for a credential"));
            expect(expired).toEqual([expect.objectContaining({ receipt: held.pendingId, cause: "credential" })]);
            if (pausedSibling) {
              // S still owes old-0: the boot keeps its attribution and wakes nothing.
              expect(calls).toEqual([]);
              const kept = [{ owner: sessionKey, id: "lost", epoch: "old-0", reason: "reported_by_restart_turn" }];
              expect(reports()).toEqual(kept);
              // P resumes and S expires at its release: old-0's report goes back once, unless its turn ran.
              applyWorkControl(P, "owner", "resume-p", `!resume ${pauseP!.id}`);
              const released: RuntimeLaunchPrompt[] = [];
              await drainReleasedWork(async (_name, prompt) => {
                released.push(prompt);
              });
              expect(released.map((p) => p.prompt)).toEqual(["S"]);
              const wakes: unknown[] = [];
              const later = new RuntimeSessionDispatcher({
                instanceId: "after-boot",
                maxConcurrentSessions: 1,
                interactiveReservedSessions: 0,
                crashRecovery: { acceptingDeliveries: true } as never,
                safeEmit: async () => {},
                notifyRuntimeRecoveryExhausted: async () => {},
                getConfigModel: () => "test",
                now: () => sDeadline,
                publishBackgroundWake: async (_name, data) => {
                  wakes.push(readReportReceipt(data._nativeWakeId)?.prompt._backgroundTask?.taskIds);
                },
              });
              try {
                expect(later.settleReleasedWait(sessionName, released[0]!, sessionKey)).toBeTrue();
                await new Promise((resolve) => setTimeout(resolve, 10));
                expect(later.settleReleasedWait(sessionName, released[0]!, sessionKey)).toBeTrue();
                await new Promise((resolve) => setTimeout(resolve, 10));
                expect(wakes).toEqual(mode === "pausedSiblingOwes" ? [["lost"]] : []);
              } finally {
                later.shutdownAll();
              }
              return;
            }
            if (mode === "earlierEpochTaken") {
              // old-0's turn ran and delivered the report: it does not reopen and nothing wakes the task again.
              expect(calls).toEqual([]);
              expect(reports()).toEqual([
                { owner: sessionKey, id: "lost", epoch: "old-0", reason: "reported_by_restart_turn" },
              ]);
              return;
            }
            if (mode === "foldedPartOwes") {
              // The folded part still owes old-0: its report stays with old-0's receipt and the composed input's turn
              // does not report the task a second time under new-1 (COR-N2, the dispatcher's rule).
              expect(calls).toEqual(["queue"]);
              expect(delivered).toContainEqual(expect.stringContaining("arrived after old-0"));
              expect(reports()).toEqual([
                { owner: sessionKey, id: "lost", epoch: "old-0", reason: "reported_by_restart_turn" },
              ]);
              return;
            }
            if (mode === "withSuccessor") {
              // Only the valid successor wakes the session and it reports the task.
              expect(calls.filter((c) => c === "queue")).toHaveLength(1);
              expect(delivered).toContainEqual(expect.stringContaining("valid successor"));
              expect(reports()).toEqual([
                { owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" },
              ]);
            } else {
              // No resume turn and no receipt: the lost task keeps its own wake.
              expect(calls).toEqual(["task"]);
              expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
              expect(reports()).toEqual([{ owner: sessionKey, id: "lost", epoch: "new-1", reason: "daemon_restart" }]);
            }
          } finally {
            emit.mockRestore();
          }
        },
      );

      // B2 of 91e182e (Sonnet): the boot gets the restarts still owed in memory from the dispatcher the daemon wires in
      // (`liveRestartEpochsOwed`). S, restored by old-0, waits in one of the three in-memory places of the booting
      // process: its stash, the live queue of a running session, or a start deferred behind a task. The boot drops
      // the expired hold of new-1 and keeps old-0's attribution while S owes it. Controls: S restored for another
      // session, and no dispatcher at all, give the report back to native recovery.
      // COR-N3 of 6f17a10: `readFails` makes the boot's read of the memory throw. The boot goes on and the report stays
      // with its epoch.
      it.each(["stash", "live", "deferred", "foreign", "unwired", "readFails"] as const)(
        "keeps an earlier restart's report while an input in the booting process's memory owes it (B2, %s)",
        async (place) => {
          const emit = spyOn(nats, "emit").mockImplementation(async () => {});
          const memory = new RuntimeSessionDispatcher({
            instanceId: "booting",
            maxConcurrentSessions: 1,
            interactiveReservedSessions: 0,
            crashRecovery: { acceptingDeliveries: true } as never,
            safeEmit: async () => {},
            notifyRuntimeRecoveryExhausted: async () => {},
            getConfigModel: () => "test",
          });
          try {
            getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
            const s = scenario({
              task: true,
              taskAge: 150 * 60_000,
              ...(place === "unwired"
                ? {}
                : place === "readFails"
                  ? {
                      liveRestartEpochsOwed: () => {
                        throw new Error("memory read refused");
                      },
                    }
                  : { liveRestartEpochsOwed: (key: string) => memory.restartEpochsOwedInMemory(key) }),
            });
            const S: RuntimeUserMessage = {
              ...createQueuedRuntimeUserMessage({
                prompt: "S",
                source: { channel: "slack", accountId: "a", chatId: "C0S" },
              }),
              credentialHeld: true,
              earlierRestartEpochs: ["old-0"],
              restoredFor: {
                sessionKey: place === "foreign" ? "agent:dev:test:other" : sessionKey,
                agentId: "dev",
              },
            };
            if (place === "stash" || place === "foreign" || place === "unwired")
              memory.stashedMessages.set(sessionName, [S]);
            if (place === "live")
              memory.streamingSessions.set(sessionName, {
                sessionKey,
                pendingMessages: [S],
                done: false,
              } as unknown as RuntimeHostStreamingSession);
            if (place === "deferred")
              memory.deferredAfterTaskStarts.set(sessionName, [{ restartMessages: [S] } as never]);
            const held = {
              ...createQueuedRuntimeUserMessage({
                prompt: "held for a credential",
                source: { channel: "slack", accountId: "a", chatId: "C0HELD" },
              }),
              credentialHeld: true as const,
              queuedAt: s.now - 4 * 60 * 60_000 - 1,
              restoredRestartEpoch: "old-0",
            };
            recordUnrestrictedTaskReport({
              sessionKey,
              sessionName,
              agentId: "dev",
              eventType: "background_task.lost",
              eventGroup: "session",
              timestamp: s.now - 2 * 60 * 60_000,
              payloadJson: {
                taskId: "lost",
                sessionCreatedAt: getSession(sessionKey)!.createdAt,
                restartEpoch: "old-0",
                reason: "reported_by_restart_turn",
              },
            });
            dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
            dbRecordDaemonRestartSessionSnapshot({
              restartEpoch: "new-1",
              sessionKey,
              sessionName,
              agentId: "dev",
              activity: "queued",
              nonIdle: true,
              stoppedAt: s.now,
              lastActivityAt: s.now,
              pendingMessages: [held],
              metadata: { crashRecoveryRestartResumeMode: "pending_only" },
            });
            // The boot goes on whatever the memory read does.
            const booted = await s.boot("other").then(
              () => "booted",
              (error: unknown) => String(error),
            );
            expect(booted).toBe("booted");
            await s.tick();
            const kept = [{ owner: sessionKey, id: "lost", epoch: "old-0", reason: "reported_by_restart_turn" }];
            if (place === "foreign" || place === "unwired") expect(reports()).not.toEqual(kept);
            else expect(reports()).toEqual(kept);
          } finally {
            // The live session is a fixture with no provider handle: it leaves before the dispatcher shuts down.
            memory.streamingSessions.delete(sessionName);
            memory.shutdownAll();
            emit.mockRestore();
          }
        },
      );

      // N1 of 91e182e (Sonnet): S was claimed from K's pause and is being handed to its start (admission included): it
      // no longer waits in the pause and is not yet in the dispatcher's memory. A boot in that window keeps old-0's
      // attribution. Control: once the handover is over and S went nowhere, the boot gives the report back.
      it.each(["releasing", "released"] as const)(
        "keeps an earlier restart's report while a released input is being handed over from the pause (N1, %s)",
        async (moment) => {
          const emit = spyOn(nats, "emit").mockImplementation(async () => {});
          let open!: () => void;
          const gate = new Promise<void>((resolve) => (open = resolve));
          let handing!: () => void;
          const handed = new Promise<void>((resolve) => (handing = resolve));
          let draining: Promise<void> | undefined;
          try {
            getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
            const s = scenario({ task: true, taskAge: 150 * 60_000 });
            const pauseK = applyWorkControl(sessionKey, "owner", "hold-k", "!pause");
            expect(
              holdPausedInput(sessionKey, {
                prompt: "S",
                source: { channel: "slack", accountId: "a", chatId: "C0S" },
                _workOriginal: {
                  agentId: "dev",
                  queuedAt: s.now - 60_000,
                  credentialDeadline: s.now + 30 * 60_000,
                  pendingId: "wait-s",
                  restartEpochs: ["old-0"],
                },
              }),
            ).toBeTrue();
            applyWorkControl(sessionKey, "owner", "resume-k", `!resume ${pauseK.id}`);
            draining = drainReleasedWork(async () => {
              handing();
              if (moment === "releasing") await gate;
            });
            await handed;
            if (moment === "released") await draining;
            const held = {
              ...createQueuedRuntimeUserMessage({
                prompt: "held for a credential",
                source: { channel: "slack", accountId: "a", chatId: "C0HELD" },
              }),
              credentialHeld: true as const,
              queuedAt: s.now - 4 * 60 * 60_000 - 1,
              restoredRestartEpoch: "old-0",
            };
            recordUnrestrictedTaskReport({
              sessionKey,
              sessionName,
              agentId: "dev",
              eventType: "background_task.lost",
              eventGroup: "session",
              timestamp: s.now - 2 * 60 * 60_000,
              payloadJson: {
                taskId: "lost",
                sessionCreatedAt: getSession(sessionKey)!.createdAt,
                restartEpoch: "old-0",
                reason: "reported_by_restart_turn",
              },
            });
            dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
            dbRecordDaemonRestartSessionSnapshot({
              restartEpoch: "new-1",
              sessionKey,
              sessionName,
              agentId: "dev",
              activity: "queued",
              nonIdle: true,
              stoppedAt: s.now,
              lastActivityAt: s.now,
              pendingMessages: [held],
              metadata: { crashRecoveryRestartResumeMode: "pending_only" },
            });
            await s.boot("other");
            await s.tick();
            const kept = [{ owner: sessionKey, id: "lost", epoch: "old-0", reason: "reported_by_restart_turn" }];
            if (moment === "releasing") expect(reports()).toEqual(kept);
            else expect(reports()).not.toEqual(kept);
          } finally {
            open();
            await draining;
            emit.mockRestore();
          }
        },
      );

      it.each([
        "botFirst",
        "personFirst",
        "twoPeople",
        "twoPeopleReversed",
        "twoSlackSenders",
        "samePersonTwice",
        "botOnly",
        "twoThreads",
        "firstFails",
      ] as const)(
        "tells each person whose held request expired, whatever a bot in the same conversation did (B27, %s)",
        async (mode) => {
          const runtime: string[] = [];
          const responses: Array<{ receipt?: string; thread?: string }> = [];
          let attempts = 0;
          const emit = spyOn(nats, "emit").mockImplementation(async (topic, data) => {
            const d = data as Record<string, unknown>;
            if (topic.endsWith(".runtime") && d.type === "dispatch.resume_expired") runtime.push(String(d.receipt));
            // The first notice to a person fails: the conversation is not told yet.
            if (topic.endsWith(".response") && mode === "firstFails" && ++attempts === 1)
              throw new Error("fixture response refused");
            if (topic.endsWith(".response") && String(d._emitId ?? "").startsWith("credential-expired:"))
              responses.push({
                receipt: String(d._emitId).slice("credential-expired:".length),
                thread: (d.target as { threadId?: string } | undefined)?.threadId,
              });
          });
          try {
            getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
            const s = scenario({ onPublish: async () => {} });
            // Slack senders carry a normalized sender id and no contact id; others a contact id.
            const slack = mode === "twoSlackSenders";
            const held = (prompt: string, bot: boolean, threadId = "T1", contactId = "U-person") => ({
              ...createQueuedRuntimeUserMessage({
                prompt,
                source: {
                  channel: "slack",
                  accountId: "a",
                  chatId: "C0SHARED",
                  threadId,
                  ...(bot
                    ? { actorType: "agent" as const }
                    : slack
                      ? { normalizedSenderId: contactId, rawSenderId: contactId }
                      : { contactId }),
                },
              }),
              credentialHeld: true as const,
              queuedAt: s.now - 4 * 60 * 60_000 - 1,
            });
            const bot = held("from a bot", true);
            const person = held("from a person", false);
            // firstFails: the same person sent both requests; otherwise a second person.
            const other = held(
              "from another person",
              false,
              mode === "twoThreads" ? "T2" : "T1",
              mode === "firstFails" || mode === "samePersonTwice" ? "U-person" : "U-other",
            );
            const pending =
              mode === "botFirst"
                ? [bot, person]
                : mode === "personFirst"
                  ? [person, bot]
                  : mode === "botOnly"
                    ? [bot]
                    : mode === "twoPeopleReversed"
                      ? [other, person]
                      : [person, other];
            dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
            dbRecordDaemonRestartSessionSnapshot({
              restartEpoch: "new-1",
              sessionKey,
              sessionName,
              agentId: "dev",
              activity: "queued",
              nonIdle: true,
              stoppedAt: s.now,
              lastActivityAt: s.now,
              pendingMessages: pending,
              metadata: { crashRecoveryRestartResumeMode: "pending_only" },
            });
            await s.boot("other");
            await new Promise((resolve) => setTimeout(resolve, 0));
            // Every receipt gets its runtime event; each person's conversation one notice.
            expect(runtime.sort()).toEqual(pending.map((m) => m.pendingId!).sort());
            const expected =
              mode === "botOnly"
                ? []
                : mode === "twoPeople" || mode === "twoSlackSenders"
                  ? [
                      { receipt: person.pendingId, thread: "T1" },
                      { receipt: other.pendingId, thread: "T1" },
                    ]
                  : mode === "twoThreads"
                    ? [
                        { receipt: person.pendingId, thread: "T1" },
                        { receipt: other.pendingId, thread: "T2" },
                      ]
                    : mode === "firstFails"
                      ? [{ receipt: other.pendingId, thread: "T1" }]
                      : mode === "twoPeopleReversed"
                        ? [
                            { receipt: other.pendingId, thread: "T1" },
                            { receipt: person.pendingId, thread: "T1" },
                          ]
                        : [{ receipt: person.pendingId, thread: "T1" }];
            expect(responses).toEqual(expected);
          } finally {
            emit.mockRestore();
          }
        },
      );

      it("pins a reused predecessor PID to one boot before claiming another session", async () => {
        const boundary = Date.now() - 10000;
        const calls: string[] = [];
        const s = scenario({
          partialStop: true,
          expired: true,
          predecessorStartedAt: boundary,
          onPublish: async (_name, id) => {
            if (id?.startsWith("orphan:")) calls.push(id);
          },
        });
        const startedAt = boundary - 20000;
        getOrCreateSession(peerKey, "dev", state, { name: "peer" });
        createRuntimeBootEpoch({
          bootEpoch: "old",
          instanceId: "old",
          pid,
          startedAt,
          lastHeartbeatAt: startedAt,
          leaseExpiresAt: startedAt + 10000,
        });
        createRuntimeTurnAttempt({
          attemptId: "old-attempt",
          turnId: "old-turn",
          runId: "old-run",
          bootEpoch: "old",
          sessionKey: peerKey,
          sessionName: "peer",
          agentId: "dev",
          provider: "codex",
          model: "test",
          startedAt,
          lastHeartbeatAt: startedAt,
          leaseExpiresAt: startedAt + 10000,
          requestBlobSha256: "peer",
          originKind: "human",
          deliveryBarrier: "after_response",
          pendingIds: [],
          metadata: { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1 } },
        });
        expect(resolveUpdateBootEpoch(pid, null)).toBeNull();
        expect(resolveUpdateBootEpoch(pid, null, boundary)).toBe("boot-" + s.f.snapshot.restartEpoch);
        await s.boot();
        expect(calls).toEqual(["orphan:" + s.f.attemptId]);
        expect(getRuntimeRecoveryClaimByCandidate("attempt:old-attempt")).toBeNull();
      });
      it("a revoked elicitation caller does not hold an independent queue", () => {
        const s = scenario();
        createApprovalRequest({
          id: "question",
          type: "elicitation",
          channel: "slack",
          accountId: "fixture",
          chatId: "fixture",
          callerContextId: s.owner.contextId,
          createdAt: s.now,
          expiresAt: s.now + 60000,
          elicitation: { server: "fixture", tool: "ask", mode: "form", fields: ["question"] },
        });
        expect(hasOpenTurnApprovalForSession(sessionKey, Date.now())).toBe(true);
        getDb()
          .query("UPDATE contexts SET revoked_at=? WHERE context_id=?")
          .run(s.now - 1, s.owner.contextId);
        expect(hasOpenTurnApprovalForSession(sessionKey, Date.now())).toBe(false);
      });
      it("rolls back a refused binding and journal together before retry", async () => {
        const s = scenario({
          partialStop: true,
          ordinaryResume: true,
          onPublish: async (name) => {
            if (name === sessionName) throw Object.assign(new Error("unsent"), { mayHaveRun: false });
          },
        });
        getDb().exec(
          "CREATE TEMP TRIGGER block_refuse BEFORE DELETE ON daemon_restart_pending_acks BEGIN SELECT RAISE(ABORT,'retry refusal'); END",
        );
        try {
          await s.boot("caller");
          expect(dbListPendingRestartAcks()).toMatchObject([{ sessionKey, publicationWithdrawn: 0 }]);
          expect(getDb().query("SELECT outcome FROM daemon_restart_orphan_publications").all()).toEqual([
            { outcome: "pending" },
          ]);
        } finally {
          getDb().exec("DROP TRIGGER block_refuse");
        }
        await s.tick();
        expect(dbListPendingRestartAcks()).toEqual([]);
        expect(getDb().query("SELECT outcome FROM daemon_restart_orphan_publications").all()).toEqual([]);
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
      });
      function oneSlot() {
        return new RuntimeSessionDispatcher({
          instanceId: "admission",
          maxConcurrentSessions: 1,
          interactiveReservedSessions: 0,
          crashRecovery: { acceptingDeliveries: true } as never,
          safeEmit: async () => {},
          notifyRuntimeRecoveryExhausted: async () => {},
          getConfigModel: () => "test",
        });
      }
      async function uncertainQueue() {
        let queued!: RuntimeLaunchPrompt;
        let ack!: () => void;
        const s = scenario({
          approval: true,
          successor: true,
          task: true,
          onPublish: async (name, _id, payload, confirm) => {
            if (name !== sessionName) return;
            queued = payload!;
            ack = confirm!;
            throw new Error("unknown transport outcome");
          },
        });
        await s.boot();
        s.settle();
        await s.tick();
        expect(queued).toBeDefined();
        return { s, queued, ack };
      }
      it("B23 leaves the losing restart pending when a peer takes the last slot during preflight", async () => {
        const { s, queued, ack } = await uncertainQueue();
        peer(s.now);
        const cold = oneSlot();
        // The second session acquires the actual slot synchronously while the first awaits routing.
        const incoming = cold.handlePromptImmediate(sessionName, queued);
        const winner = cold as unknown as {
          reserveRuntimeSessionStart(name: string, prompt: RuntimeLaunchPrompt): Promise<boolean>;
        };
        const acquired = winner.reserveRuntimeSessionStart("peer", { prompt: "peer" });
        const [result] = await Promise.allSettled([incoming, acquired]);
        expect(await acquired).toBe(true);
        expect(result.status === "rejected" && result.reason.constructor.name).toBe("RuntimeStartCapacityError");
        expect(dbListPendingRestartAcks()[0]?.awaitingConfirmationSince).toBeGreaterThan(0);
        expect(cold.stashedMessages.has(sessionName)).toBe(false);
        await s.tick();
        expect(reports()).toEqual([]);
        ack();
        await s.tick();
        expect(reports()).toMatchObject([{ id: "lost", reason: "reported_by_restart_turn" }]);
      });
      it("B23 confirms a cold admission only while the destination holds the slot", async () => {
        const { s, queued } = await uncertainQueue();
        const cold = oneSlot();
        const start = spyOn(launcher, "startRuntimeSession").mockImplementation(async () => {
          expect(cold.startReservations.has(sessionName)).toBe(true);
          expect(dbListPendingRestartAcks()[0]?.awaitingConfirmationSince).toBeNull();
          // Cold atoms are staged under their owner; only that owner can take them.
          const staged = cold.stashedMessages.get(sessionName) ?? [];
          expect(staged.map((m) => m.pendingId)).toEqual([s.f.successor.pendingId]);
          expect(staged.every((m) => m.restoredFor?.sessionKey === queued._daemonRestartResume?.sessionKey)).toBe(true);
        });
        try {
          await cold.handlePromptImmediate(sessionName, queued);
          expect(start).toHaveBeenCalledTimes(1);
          expect(cold.startReservations.size).toBe(0);
          await s.tick();
          expect(reports()).toMatchObject([{ id: "lost", reason: "reported_by_restart_turn" }]);
        } finally {
          start.mockRestore();
        }
      });
      for (const mode of ["admitted", "withdrawn", "empty"] as const) {
        it(`AD-N2 rebuilds a reserved restart after ownership changes — ${mode}`, async () => {
          const { s, queued } = await uncertainQueue();
          const cold = oneSlot();
          const meta = queued._daemonRestartResume!;
          expect(meta.reservationOwner).toBe("dev");
          const config = configStore.getConfig();
          const readConfig = spyOn(configStore, "getConfig").mockReturnValue(config);
          const admission = cold as unknown as {
            reserveRuntimeSessionStart: (...args: unknown[]) => Promise<boolean>;
            releaseDroppedOrLeftEmpty: (...args: unknown[]) => void;
          };
          const release = spyOn(admission, "releaseDroppedOrLeftEmpty");
          const reserve = admission.reserveRuntimeSessionStart.bind(cold);
          const stale = createQueuedRuntimeUserMessage({ prompt: "previous fallback" });
          stale.queueOwner = {
            sessionKey,
            createdAt: getSessionByName(sessionName)!.createdAt,
            agentId: "dev",
            executorId: "previous-fallback",
          };
          const slot = spyOn(admission, "reserveRuntimeSessionStart").mockImplementation(async (...args) => {
            const reserved = await reserve(...args);
            expect(reserved).toBeTrue();
            const staged = cold.stashedMessages.get(sessionName)!;
            expect(staged.map((atom) => atom.pendingId)).toEqual([s.f.successor.pendingId]);
            expect(staged[0]!.launchPrompt?._daemonRestartResume).toBeUndefined();
            // Model a queue from a previous fallback arriving while the slot is being acquired.
            // The real dispatcher must remove it without losing the publication on the survivor.
            if (mode === "empty") {
              const agents = { ...config.agents };
              delete agents.dev;
              readConfig.mockReturnValue({ ...config, agents, defaultAgent: "previous-fallback" });
            } else {
              staged.unshift(stale);
            }
            if (mode === "withdrawn") {
              getDb()
                .query(
                  "UPDATE daemon_restart_pending_acks SET notice_withdrawn=1 WHERE restart_epoch=? AND session_key=?",
                )
                .run(meta.restartEpoch, sessionKey);
            }
            return reserved;
          });
          const publication = () =>
            dbListPendingRestartAcks().find(
              (row) => row.restartEpoch === meta.restartEpoch && row.sessionKey === sessionKey,
            )!;
          let acknowledgedAtStart = 0;
          const start = spyOn(launcher, "startRuntimeSession").mockImplementation(async () => {
            acknowledgedAtStart = publication().deliveredAt;
          });
          try {
            expect(publication().awaitingConfirmationSince).toBeGreaterThan(0);
            await cold.handlePromptImmediate(sessionName, queued);
            expect(slot).toHaveBeenCalledTimes(1);
            expect(cold.startReservations.size).toBe(0);
            expect(
              getDb()
                .query("SELECT retained_pending_id FROM work_pause_inputs WHERE state='recorded' AND session_key=?")
                .all(sessionKey),
            ).toEqual([{ retained_pending_id: mode === "empty" ? s.f.successor.pendingId : stale.pendingId }]);
            const ack = publication();
            if (mode === "admitted") {
              expect(acknowledgedAtStart).toBeGreaterThan(0);
              expect(ack.deliveredAt).toBe(acknowledgedAtStart);
              expect(ack.awaitingConfirmationSince).toBeNull();
              expect(start).toHaveBeenCalledTimes(1);
              const launched = start.mock.calls[0]![0].prompt;
              expect(launched._agentId).toBe("dev");
              expect(launched._daemonRestartResume).toMatchObject(meta);
              expect(cold.stashedMessages.get(sessionName)?.map((atom) => atom.pendingId)).toEqual([
                s.f.successor.pendingId,
              ]);
            } else {
              expect(start).not.toHaveBeenCalled();
              expect(cold.stashedMessages.has(sessionName)).toBeFalse();
              expect(ack.deliveredAt).toBe(0);
              if (mode === "withdrawn") expect(ack.publicationWithdrawn).toBe(1);
              else {
                expect(release).toHaveBeenCalledTimes(1);
                expect(release.mock.calls[0]![1]).toMatchObject(meta);
              }
            }
          } finally {
            start.mockRestore();
            slot.mockRestore();
            release.mockRestore();
            readConfig.mockRestore();
            cold.shutdownAll();
          }
        });
      }
      it("B23 releases the acquired slot if withdrawal wins during preflight", async () => {
        const { queued } = await uncertainQueue();
        const cold = oneSlot();
        const incoming = cold.handlePromptImmediate(sessionName, queued);
        getDb().exec(
          "UPDATE daemon_restart_pending_acks SET notice_withdrawn=1 WHERE awaiting_notice_since IS NOT NULL",
        );
        await incoming;
        expect(cold.startReservations.size).toBe(0);
        expect(cold.stashedMessages.size).toBe(0);
        expect(cold.streamingSessions.size).toBe(0);
        expect(dbListPendingRestartAcks()[0]?.publicationWithdrawn).toBe(1);
      });
      it("N7 retains a deferred bootstrap on withdrawal during cold admission", async () => {
        const { queued } = await uncertainQueue();
        const cold = oneSlot();
        const deferred = { prompt: "preserve until transfer" };
        cold.deferredBootstraps.set(sessionName, deferred);
        const incoming = cold.handlePromptImmediate(sessionName, queued);
        getDb().exec(
          "UPDATE daemon_restart_pending_acks SET notice_withdrawn=1 WHERE awaiting_notice_since IS NOT NULL",
        );
        await incoming;
        expect(cold.startReservations.size).toBe(0);
        expect(cold.deferredBootstraps.get(sessionName)).toBe(deferred);
      });
      it.each(["key", "agent"] as const)("B24 never captures a stale live handle under a replacement %s", (mode) => {
        const { f } = scenario({ successor: true });
        const restartEpoch = "recapture";
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
        if (mode === "key") {
          renameSessionName(sessionKey, "retired");
          getOrCreateSession(peerKey, "dev", state, { name: sessionName });
        } else getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
        const target = mode === "key" ? peerKey : sessionKey;
        f.dispatcher.stashedMessages.set(sessionName, [createQueuedRuntimeUserMessage({ prompt: "own input" })]);
        f.dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        const messages = dbGetDaemonRestartPendingMessages(restartEpoch, target) as RuntimeUserMessage[];
        expect(messages.map((m) => m.message.content)).toEqual(["own input"]);
        const captured = dbGetDaemonRestartSessionSnapshot(restartEpoch, target)!;
        expect(captured.agentId).toBe(mode === "key" ? "dev" : "main");
        expect(captured.metadata?.currentSource).toBeUndefined();
        expect(captured.metadata?.crashRecoveryAttemptId).toBeUndefined();
      });
      it("B24 binds restored atoms through a second queue handoff", async () => {
        const { s, queued } = await uncertainQueue();
        await s.f.publish(sessionName, queued);
        expect(s.f.messages.length).toBeGreaterThan(0);
        const handle = {
          sessionKey,
          agentId: "dev",
          turnActive: false,
          pendingMessages: s.f.messages,
        } as RuntimeHostStreamingSession;
        expect(getDeliverableRuntimeMessages(sessionName, handle).length).toBeGreaterThan(0);
        expect(getDeliverableRuntimeMessages(sessionName, { ...handle, sessionKey: peerKey })).toEqual([]);
        expect(getDeliverableRuntimeMessages(sessionName, { ...handle, agentId: "peer" })).toEqual([]);
      });
      it("B24 validates the launch identity before touching replacement metadata", async () => {
        const { queued } = await uncertainQueue();
        renameSessionName(sessionKey, "retired");
        getOrCreateSession(peerKey, "dev", state, { name: sessionName });
        const before = getSessionByName(sessionName);
        expect(() => resolveRuntimeSessionIdentity({ sessionName, prompt: queued })).toThrow(
          "Restart destination changed",
        );
        expect(getSessionByName(sessionName)).toEqual(before);
        expect(getHistory(sessionName)).toEqual([]);
      });
      it.each(["paired", "reserved", "starting", "pending", "live-key", "live-agent"] as const)(
        "B24 fences a restart from a reused name or unknown start (%s)",
        async (mode) => {
          const cold = oneSlot();
          let queued!: RuntimeLaunchPrompt;
          if (mode === "reserved" || mode === "starting" || mode === "pending") {
            queued = (await uncertainQueue()).queued;
          } else {
            const s = scenario({
              ackOnly: true,
              onPublish: async (name, _id, payload) => {
                if (name === sessionName) queued = payload!;
              },
            });
            await s.boot();
            expect(queued._daemonRestartResume?.reservationOwner).toBeUndefined();
            expect(queued._daemonRestartResume?.destinationAgentId).toBe("dev");
            if (mode.startsWith("live")) {
              const live = s.f.dispatcher.streamingSessions.get(sessionName)!;
              Object.assign(
                live,
                { pendingMessages: [] },
                mode === "live-key" ? { sessionKey: peerKey } : { agentId: "another" },
              );
              cold.streamingSessions.set(sessionName, live);
            }
          }
          if (mode === "starting") cold.startingSessions.add(sessionName);
          if (mode === "pending") cold.pendingStartSessions.add(sessionName);
          const starts: string[] = [];
          Object.assign(cold, { startStreamingSession: async (name: string) => starts.push(name) });
          const before = getHistory(sessionName);
          const incoming = cold.handlePromptImmediate(sessionName, queued);
          if (mode === "paired" || mode === "reserved") {
            renameSessionName(sessionKey, "retired");
            getOrCreateSession(peerKey, "dev", state, { name: sessionName });
          }
          const [outcome] = await Promise.allSettled([incoming]);
          if (mode === "paired" || mode === "reserved")
            expect(outcome.status === "rejected" && outcome.reason.message).toContain("Restart destination changed");
          expect(starts).toEqual([]);
          expect(cold.stashedMessages.size).toBe(0);
          expect(cold.streamingSessions.get(sessionName)?.pendingMessages ?? []).toEqual([]);
          expect(getHistory(sessionName)).toEqual(before);
          if (mode !== "paired" && !mode.startsWith("live"))
            expect(dbListPendingRestartAcks()[0]?.awaitingConfirmationSince).toBeGreaterThan(0);
          if (mode === "starting" || mode === "pending" || mode.startsWith("live"))
            expect(outcome.status).toBe("rejected");
        },
      );
      it("N10 closes an ordinary orphan claim after journal refusal before send", async () => {
        const s = scenario({ partialStop: true, expired: true, ordinaryResume: true });
        getDb().exec(
          "CREATE TEMP TRIGGER refuse_orphan BEFORE INSERT ON daemon_restart_pending_acks BEGIN SELECT RAISE(ABORT,'no journal'); END",
        );
        try {
          await s.boot("other");
          expect(s.events).toEqual([]);
          expect(getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId)).toMatchObject({
            status: "failed",
            result: { delivered: false },
          });
        } finally {
          getDb().exec("DROP TRIGGER refuse_orphan");
        }
      });
      it.each(["expired", "committed", "agent", "key", "capacity"] as const)(
        "checks admission before hydrating deferred work (%s)",
        async (mode) => {
          let queued!: RuntimeLaunchPrompt;
          let ack!: () => void;
          const s = scenario({
            approval: true,
            successor: true,
            task: true,
            onPublish: async (name, _id, payload, confirm) => {
              if (name !== sessionName) return;
              queued = payload!;
              ack = confirm!;
              throw new Error("broker result missing");
            },
          });
          await s.boot();
          s.settle();
          await s.tick();
          expect(queued).toBeDefined();
          if (mode === "committed") {
            ack();
            await s.tick();
          }
          if (mode === "expired" || mode === "committed") {
            getDb()
              .query("UPDATE daemon_restart_session_snapshots SET stopped_at=? WHERE restart_epoch=?")
              .run(Date.now() - 3600001, s.f.snapshot.restartEpoch);
            await s.f.publish(sessionName, queued);
          } else if (mode === "capacity") {
            const cold = new RuntimeSessionDispatcher({
              instanceId: "capacity",
              maxConcurrentSessions: 0,
              interactiveReservedSessions: 0,
              crashRecovery: { acceptingDeliveries: true } as never,
              safeEmit: async () => {},
              notifyRuntimeRecoveryExhausted: async () => {},
              getConfigModel: () => "test",
            });
            let refused: unknown;
            try {
              await cold.handlePromptImmediate(sessionName, queued);
            } catch (error) {
              refused = error;
            }
            expect((refused as Error).constructor.name).toBe("RuntimeStartCapacityError");
          } else {
            const live = s.f.dispatcher.streamingSessions.get(sessionName)!;
            Object.assign(live, mode === "agent" ? { agentId: "peer" } : { sessionKey: peerKey });
            await expect(s.f.publish(sessionName, queued)).rejects.toThrow("occupied by another runtime");
          }
          expect(s.f.messages).toEqual([]);
          if (mode === "committed") {
            expect(reports()).toMatchObject([{ id: "lost", reason: "reported_by_restart_turn" }]);
          } else {
            expect(dbListPendingRestartAcks()[0]?.awaitingConfirmationSince).toBeGreaterThan(0);
            expect(reports()).toEqual([]);
          }
        },
      );
      it("keeps withdrawn tasks out of the next acknowledged cutoff", async () => {
        let count = 0;
        const s = scenario({
          task: true,
          onPublish: async (name, id) => {
            if (name === sessionName && !id && ++count === 1) throw new Error("unknown first ACK");
          },
        });
        await s.boot("caller");
        newTask("new", s.now + 1);
        await s.boot("caller");
        expect(dbListPendingRestartAcks().map((a) => a.restartEpoch)).toEqual(["new-1", "new-2"]);
        expect(reports()).toEqual([]);
        heartbeatRuntimeBootEpoch({ bootEpoch: "new-2", heartbeatAt: s.now + 180000, leaseExpiresAt: s.now + 4200000 });
        s.advance(3600001);
        await s.tick();
        expect(reports()).toEqual([
          { id: "lost", epoch: "new-2", owner: sessionKey, reason: "daemon_restart" },
          { id: "new", epoch: "new-2", owner: sessionKey, reason: "reported_by_restart_turn" },
        ]);
        expect(dbListPendingRestartAcks()).toEqual([]);
        await s.boot("other");
        expect(s.events).toEqual(["notice", "task"]);
        expect(reports()).toHaveLength(2);
      });
      it("attributes a confirmed notice after pruning without reviving the owner", async () => {
        let confirm!: () => void;
        const s = scenario({
          task: true,
          onPublish: async (name, _id, _payload, ack) => {
            if (name !== sessionName) return;
            confirm = ack!;
            throw new Error("lost acknowledgement");
          },
        });
        await s.boot("caller");
        getDb().query("DELETE FROM sessions WHERE session_key=?").run(sessionKey);
        confirm();
        await s.tick();
        expect(reports()).toEqual([
          { id: "lost", owner: sessionKey, epoch: "new-1", reason: "reported_by_restart_turn" },
        ]);
        expect(getSessionByName(sessionName)).toBeNull();
        expect(dbListPendingRestartAcks()).toEqual([]);
      });
      it.each(["ack", "withdraw"] as const)("keeps one same-caller notice across expired leases (%s)", async (mode) => {
        const calls: string[] = [];
        let original!: RuntimeLaunchPrompt;
        let confirm!: () => void;
        const s = scenario({
          ordinaryResume: true,
          partialStop: true,
          onPublish: async (name, id, payload, ack) => {
            if (name !== sessionName) return;
            const m = payload!._daemonRestartResume!;
            calls.push([m.restartEpoch, m.sessionKey, m.noticeOnly ? "notice" : "work", id ?? "caller"].join("/"));
            if (calls.length === 1) {
              original = payload!;
              confirm = ack!;
              throw new Error("notice waiting for ACK");
            }
          },
        });
        await s.boot("caller");
        await s.tick(true);
        await s.boot("caller");
        expect(s.events.filter((e) => e !== "notice")).toEqual([]);
        expect(calls).toEqual(["new-1/" + sessionKey + "/notice/caller"]);
        expect(dbListPendingRestartAcks()).toMatchObject([{ restartEpoch: "new-1", sessionKey }]);
        if (mode === "ack") {
          await s.f.publish(sessionName, original);
          confirm();
        } else {
          heartbeatRuntimeBootEpoch({
            bootEpoch: "new-2",
            heartbeatAt: s.now + 180000,
            leaseExpiresAt: s.now + 4200000,
          });
          s.advance(3600001);
        }
        await s.tick();
        if (mode === "withdraw") {
          await s.f.publish(sessionName, original);
          confirm();
        }
        await s.boot("other");
        await s.tick();
        expect(s.f.messages.length).toBe(mode === "ack" ? 1 : 0);
        expect(s.f.messages.some((m) => m.pendingId === s.f.current.pendingId)).toBe(false);
        const starts: boolean[] = [];
        const cold = new RuntimeSessionDispatcher({
          instanceId: "caller",
          maxConcurrentSessions: 2,
          interactiveReservedSessions: 0,
          crashRecovery: { acceptingDeliveries: true } as never,
          safeEmit: async () => {},
          notifyRuntimeRecoveryExhausted: async () => {},
          getConfigModel: () => "test",
        });
        if (mode === "ack")
          Object.assign(cold, {
            startStreamingSession: async (_name: string, prompt: RuntimeLaunchPrompt) => {
              starts.push(prompt._daemonRestartResume?.noticeOnly === true);
            },
          });
        await cold.handlePromptImmediate(sessionName, original);
        expect(starts).toEqual(mode === "ack" ? [true] : []);
        expect(cold.streamingSessions.size).toBe(0);
        expect(cold.startReservations.size).toBe(0);
        expect(s.events).toEqual([]);
        expect(calls).toHaveLength(1);
        expect(dbListPendingRestartAcks()).toEqual([]);
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(mode === "ack");
        expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
      });

      it.each(["ack", "admission", "receipt failure"] as const)(
        "preserves orphan acceptance during delayed settlement (%s)",
        async (witness) => {
          const sent: string[] = [];
          const s = scenario({
            partialStop: true,
            expired: true,
            task: true,
            onPublish: async (name, id, payload, confirm) => {
              if (name !== sessionName || !id?.startsWith("orphan:")) return;
              sent.push(id);
              if (witness === "ack") confirm!();
              else
                dbConfirmRestartPublication(payload!._daemonRestartResume!.restartEpoch, sessionKey, "resume", {
                  sessionName,
                  agentId: "dev",
                });
              throw new Error("transport failed after acceptance");
            },
          });
          const prior = s.f.snapshot.restartEpoch;
          if (witness === "receipt failure") {
            getDb().exec(`CREATE TEMP TRIGGER delay_orphan BEFORE UPDATE ON daemon_restart_resume_deliveries
              WHEN OLD.decision_reason='orphan_reserved' BEGIN SELECT RAISE(ABORT,'delay receipt'); END`);
          } else {
            dbSavePendingRestartAck({
              restartEpoch: prior,
              sessionKey,
              sessionName,
              agentId: "dev",
              deliveryKind: "notice",
              decisionReason: "no_snapshot",
              bootStartedAt: s.now - 20000,
              deliveredAt: 0,
              orphan: false,
              awaitingConfirmationSince: s.now - 20000,
            });
          }
          try {
            await s.boot("other");
            expect(sent).toEqual(["orphan:" + s.f.attemptId]);
            expect(dbListPendingRestartAcks().find((row) => row.restartEpoch === "new-1")).toMatchObject({
              awaitingConfirmationSince: null,
            });
            expect(reports()).toEqual([]);
            expect(getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId)).toMatchObject({
              status: "applied",
              result: { delivered: true, restartEpoch: "new-1" },
            });
          } finally {
            if (witness === "receipt failure") getDb().exec("DROP TRIGGER delay_orphan");
          }
          if (witness !== "receipt failure")
            expect(dbConfirmRestartPublication(prior, sessionKey, "notice")).toBe(true);
          await s.tick();
          await s.boot("other");
          expect(dbListPendingRestartAcks()).toEqual([]);
          expect(sent).toEqual(["orphan:" + s.f.attemptId]);
          expect(reports()).toEqual([
            { owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" },
          ]);
        },
      );

      it.each(["ack", "withdraw", "refuse"] as const)(
        "retains ordinary orphan task ownership across boots (%s)",
        async (mode) => {
          const calls: string[] = [];
          let original!: RuntimeLaunchPrompt;
          let confirm!: () => void;
          const s = scenario({
            partialStop: true,
            expired: true,
            task: true,
            onPublish: async (name, id, payload, ack) => {
              if (name !== sessionName) return;
              calls.push(id?.split(":")[0] ?? "notice");
              if (!id?.startsWith("orphan:")) return;
              original = payload!;
              confirm = ack!;
              if (mode === "refuse") throw Object.assign(new Error("never sent"), { mayHaveRun: false });
              throw new Error("orphan waiting for ACK");
            },
          });
          await s.boot("other");
          await s.boot("other");
          if (mode !== "refuse") {
            expect(calls).toEqual(["orphan"]);
            expect(reports()).toEqual([]);
            if (mode === "ack") confirm();
            else {
              heartbeatRuntimeBootEpoch({
                bootEpoch: "new-2",
                heartbeatAt: s.now + 180000,
                leaseExpiresAt: s.now + 4200000,
              });
              s.advance(3600001);
            }
            await s.tick();
            if (mode === "withdraw") {
              await s.f.publish(sessionName, original);
              confirm();
              expect(s.f.messages).toEqual([]);
            }
          }
          await s.boot("other");
          await s.tick();
          expect(calls).toEqual(mode === "ack" ? ["orphan"] : ["orphan", "native-task"]);
          expect(reports()).toEqual([
            {
              id: "lost",
              owner: sessionKey,
              epoch: mode === "withdraw" ? "new-2" : "new-1",
              reason: mode === "ack" ? "reported_by_restart_turn" : "daemon_restart",
            },
          ]);
          expect(dbListPendingRestartAcks()).toEqual([]);
        },
      );

      it.each([true, false])(
        "keeps only independent queued work when a leased turn completes (approval %s)",
        async (approval) => {
          // The first publish is the async boundary under test. It needs a real destination.
          getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
          const s = scenario({
            partialStop: true,
            approval,
            onPublish: async (name) => {
              if (name === "other" && !approval)
                terminalizeRuntimeTurnAttempt({
                  attemptId: s.f.attemptId,
                  status: "complete",
                  completedAt: s.now + 1000,
                });
            },
          });
          if (approval) dbObserveUpdateApproval(s.f.snapshot.restartEpoch, sessionKey);
          ordinarySnapshot(s.now, true);
          await s.boot("other");
          if (approval) {
            s.pending();
            terminalizeRuntimeTurnAttempt({ attemptId: s.f.attemptId, status: "complete", completedAt: s.now + 1000 });
            await s.tick(true);
            s.pending();
            s.settle();
            await s.tick();
          } else await s.tick(true);
          await s.boot("other");
          await s.tick();
          expect(s.events).toEqual(["queue"]);
          expect(s.f.messages.map((m) => m.message.content)).toEqual(["queued"]);
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)?.decisionReason).toBe("pending_only");
          expect(getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId)).toBeNull();
        },
      );

      it.each([false, true])("binds the newest attempt regardless of boot order (older boot %s)", async (olderBoot) => {
        const s = scenario({ partialStop: true });
        const first = getRuntimeTurnAttempt(s.f.attemptId)!;
        const startedAt = first.startedAt + 1;
        const leaseExpiresAt = startedAt + 120000;
        const bootEpoch = "second-owner";
        createRuntimeBootEpoch({
          bootEpoch,
          instanceId: bootEpoch,
          pid: 4243,
          startedAt: first.startedAt - (olderBoot ? 2000 : 500),
          lastHeartbeatAt: startedAt,
          leaseExpiresAt,
        });
        createRuntimeTurnAttempt({
          attemptId: "newest",
          turnId: "second-turn",
          runId: "second-run",
          bootEpoch,
          sessionKey,
          sessionName,
          agentId: "dev",
          provider: "codex",
          model: "test",
          startedAt,
          leaseExpiresAt,
          requestBlobSha256: "newest",
          originKind: "human",
          deliveryBarrier: "after_response",
          pendingIds: [],
        });
        ordinarySnapshot(s.now, true);
        await s.boot("other");
        expect(
          getDb()
            .query("SELECT attempt_id FROM daemon_restart_orphan_publications WHERE session_key=?")
            .all(sessionKey),
        ).toEqual([{ attempt_id: "newest" }]);
        await s.tick(true);
        expect(getRuntimeRecoveryClaimByCandidate("attempt:" + first.attemptId)?.result?.reasonCode).toBe("superseded");
        expect(getRuntimeRecoveryClaimByCandidate("attempt:newest")?.result?.reasonCode).toBe(
          "restart_event_delivered",
        );
        expect(s.events).toEqual(["queue"]);
      });

      it.each([false, true])("releases the ordinary queue after a held claim (prior queue %s)", async (prior) => {
        const s = scenario({ partialStop: true, approval: true, successor: prior });
        if (prior) await s.boot();
        else dbObserveUpdateApproval(s.f.snapshot.restartEpoch, sessionKey);
        const epoch = prior ? "new-2" : "new-1";
        ordinarySnapshot(s.now, true, epoch);
        await s.boot("other");
        s.pending();
        await s.tick(true);
        s.pending();
        const claim = () => getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId);
        expect(claim()).toMatchObject({ status: "applied", result: { action: "none", reasonCode: "update_held" } });
        const held = claim();
        expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(false);
        expect(dbListPendingRestartAcks()).toEqual([]);
        s.settle();
        await s.tick();
        for (let pass = 0; pass < 3; pass++) {
          if (pass) {
            await s.boot("other");
            await s.tick();
          }
          expect(s.f.messages.map((m) => m.message.content)).toEqual(prior ? ["later", "queued"] : ["queued"]);
          expect(s.events).toEqual(prior ? ["queue", "queue"] : ["queue"]);
          expect(dbGetDaemonRestartResumeDelivery(epoch, sessionKey)).toMatchObject({
            deliveryKind: "resume",
            decisionReason: "pending_only",
          });
          expect(dbListDeferredUpdateQueues()).toEqual([]);
          expect(dbListPendingRestartAcks()).toEqual([]);
          expect(claim()).toEqual(held);
        }
      });

      for (const boundary of ["claim", "run"] as const) {
        it.each(["confirmed", "withdrawn"] as const)(
          "finishes one %s publication after interrupting " + boundary + " completion",
          async (outcome) => {
            const calls: string[] = [];
            let confirm!: () => void;
            const s = scenario({
              partialStop: true,
              onPublish: async (name, id, _payload, ack) => {
                if (name !== sessionName) return;
                calls.push(id ?? "snapshot");
                confirm = ack!;
                throw new Error("lost acknowledgement");
              },
            });
            const claim = () => getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId);
            ordinarySnapshot(s.now, true);
            await s.boot("other");
            await s.tick(true);
            expect(claim()).toBeNull();
            const delivered = outcome === "confirmed";
            if (delivered) confirm();
            else {
              heartbeatRuntimeBootEpoch({
                bootEpoch: "new-1",
                heartbeatAt: s.now + 180000,
                leaseExpiresAt: s.now + 4200000,
              });
              s.advance(3600001);
            }
            const target = boundary === "claim" ? "runtime_recovery_claims" : "runtime_recovery_runs";
            getDb().exec(`CREATE TEMP TRIGGER cut_settlement BEFORE UPDATE OF status ON ${target}
            BEGIN SELECT RAISE(ABORT,'interrupted publication settlement'); END`);
            try {
              await s.tick();
            } finally {
              getDb().exec("DROP TRIGGER cut_settlement");
            }
            expect(
              getDb()
                .query("SELECT outcome FROM daemon_restart_orphan_publications WHERE attempt_id=?")
                .get(s.f.attemptId),
            ).toEqual({ outcome });
            expect(s.timers.length).toBeGreaterThan(0);
            const interrupted = claim();
            await s.boot("other");
            await s.tick();
            const settled = claim();
            expect(settled).toMatchObject({
              status: delivered ? "applied" : "failed",
              result: {
                action: "none",
                delivered,
                restartEpoch: "new-1",
                reasonCode: delivered ? "restart_event_delivered" : "restart_publication_withdrawn",
              },
            });
            expect(getRuntimeRecoveryRun(settled!.recoveryRunId)).toMatchObject({
              status: "complete",
              summary: { attemptId: s.f.attemptId, outcome },
            });
            expect(interrupted).toBeNull();
            await s.boot("other");
            await s.tick();
            expect(claim()).toEqual(settled);
            expect(
              getDb()
                .query("SELECT count(*) AS n FROM runtime_recovery_candidates WHERE attempt_id=?")
                .get(s.f.attemptId),
            ).toEqual({ n: 1 });
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(delivered);
            expect(dbListPendingRestartAcks()).toEqual([]);
            expect(calls).toEqual(["snapshot"]);
            expect(reports()).toEqual([]);
          },
        );
      }

      it.each([
        "early",
        "refused",
        "same-ack",
        "same-expire",
        "restart-ack",
        "restart-expire",
        "cross-ack",
        "cross-expire",
      ] as const)("keeps the leased caller notice and its orphan mutually exclusive (%s)", async (mode) => {
        const calls: string[] = [];
        let queued!: RuntimeLaunchPrompt;
        let confirm!: () => void;
        const s = scenario({
          partialStop: true,
          ordinaryResume: true,
          onPublish: async (name, id, payload, ack) => {
            if (name === "other") return;
            const meta = payload?._daemonRestartResume;
            calls.push([name, meta?.sessionKey, meta?.restartEpoch, id ?? "caller"].join("/"));
            if (id) return;
            if (mode === "refused") throw Object.assign(new Error("unsent"), { mayHaveRun: false });
            queued = payload!;
            confirm = ack!;
            if (mode !== "early") throw new Error("submitted without ACK");
          },
        });
        const claim = () => getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId);
        const prefix = sessionName + "/" + sessionKey + "/new-1/";
        const uncertain = mode !== "early" && mode !== "refused";
        const checkPending = () => {
          expect(calls).toEqual([prefix + "caller"]);
          expect(claim()).toBeNull();
          expect(dbListPendingRestartAcks()).toMatchObject([
            { sessionKey, restartEpoch: "new-1", orphan: false, deliveredAt: 0 },
          ]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
        };
        const cross = mode.startsWith("cross");
        const restart = mode.startsWith("restart");
        const expire = mode.endsWith("expire");
        await s.boot("caller");
        if (uncertain) checkPending();
        if (cross) await s.boot("other");
        await s.tick(true);
        if (uncertain) checkPending();
        if (restart) await s.boot("other");
        if (expire) {
          heartbeatRuntimeBootEpoch({
            bootEpoch: cross || restart ? "new-2" : "new-1",
            heartbeatAt: s.now + 180000,
            leaseExpiresAt: s.now + 4200000,
          });
          s.advance(3600001);
          await s.tick();
          expect(claim()?.status).toBe("failed");
          await s.f.publish(sessionName, queued);
          confirm();
        } else if (mode.endsWith("ack")) {
          confirm();
          await s.tick();
        }
        const terminal = claim();
        expect(terminal).toMatchObject({
          status: expire ? "failed" : "applied",
          result: {
            restartEpoch: "new-1",
            delivered: !expire,
            reasonCode: expire
              ? "restart_publication_withdrawn"
              : mode === "refused"
                ? "resume_loop"
                : "restart_event_delivered",
          },
        });
        await s.boot("other");
        await s.tick();
        expect(claim()).toEqual(terminal);
        expect(calls).toEqual(
          mode === "refused" ? [prefix + "caller", prefix + "orphan:" + s.f.attemptId] : [prefix + "caller"],
        );
        expect(dbListPendingRestartAcks()).toEqual([]);
        expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
        if (expire) {
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)).toBeNull();
          expect(s.f.messages).toEqual([]);
        } else
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)?.decisionReason).toBe(
            mode === "refused" ? "resume_loop" : "missing_snapshot",
          );
      });

      it("rolls back the reservation when the leased attempt cannot bind", async () => {
        const calls: string[] = [];
        const s = scenario({
          partialStop: true,
          onPublish: async (name, id) => {
            if (name !== "other") calls.push(name + "/" + (id ?? "snapshot"));
          },
        });
        ordinarySnapshot(s.now, true);
        getDb().exec(`CREATE TEMP TRIGGER reject_binding BEFORE INSERT ON daemon_restart_orphan_publications
          BEGIN SELECT RAISE(ABORT,'binding unavailable'); END`);
        try {
          await s.boot("other");
          expect(calls).toEqual([]);
          expect(dbListPendingRestartAcks()).toEqual([]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
        } finally {
          getDb().exec("DROP TRIGGER reject_binding");
        }
        await s.tick(true);
        expect(calls).toEqual([sessionName + "/orphan:" + s.f.attemptId]);
        expect(getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId)).toMatchObject({
          status: "applied",
          result: { delivered: true, reasonCode: "verify_continue", restartEpoch: "new-1" },
        });
      });

      for (const task of [true, false]) {
        it.each(["withdraw", "reboot", "early", "withdraw-reboot", "withdraw-cold"] as const)(
          "binds the leased orphan to its ordinary publication (%s, native task " + task + ")",
          async (mode) => {
            const calls: string[] = [];
            let queued!: RuntimeLaunchPrompt;
            let confirm!: () => void;
            const s = scenario({
              partialStop: true,
              task,
              onPublish: async (name, id, payload, ack) => {
                if (name === "other") return;
                calls.push(name + "/" + (id ?? "snapshot"));
                if (id) return;
                queued = payload!;
                confirm = ack!;
                throw new Error("transport closed after submission");
              },
            });
            const claim = () => getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId);
            const sent = [sessionName + "/snapshot"];
            ordinarySnapshot(s.now, true);
            await s.boot("other");
            expect(queued._daemonRestartResume).toMatchObject({
              sessionKey,
              restartEpoch: "new-1",
              reservationOwner: "dev",
              pendingOnly: true,
            });
            expect(queued._daemonRestartResume?.noticeOnly).not.toBe(true);
            expect(claim()).toBeNull();
            expect(calls).toEqual(sent);
            if (mode !== "withdraw") await s.boot("other");
            if (mode === "early") {
              await s.f.publish(sessionName, queued);
              await s.tick();
              expect(claim()).toBeNull();
              await s.boot("other");
            }
            await s.tick(true);
            expect(calls).toEqual(sent);
            const withdrawn = mode.startsWith("withdraw");
            if (mode !== "early") {
              expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
              expect(reports()).toEqual([]);
              expect(claim()).toBeNull();
              if (withdrawn) {
                // Expire the publication, not the worker accounting for it.
                // The cold case instead leaves the entire deadline to another boot.
                if (mode !== "withdraw-cold") {
                  heartbeatRuntimeBootEpoch({
                    bootEpoch: mode === "withdraw" ? "new-1" : "new-2",
                    heartbeatAt: s.now + 180000,
                    leaseExpiresAt: s.now + 4200000,
                  });
                }
                s.advance(3600001);
                if (mode === "withdraw-cold") await s.boot("other");
              } else await s.f.publish(sessionName, queued);
              await s.tick();
            }
            if (withdrawn) {
              await s.f.publish(sessionName, queued);
              confirm();
            }
            const epoch = mode === "withdraw-cold" ? "new-3" : mode === "withdraw-reboot" ? "new-2" : "new-1";
            if (task && withdrawn)
              sent.push(sessionName + "/native-task:" + sessionName + ":native_task_lost:lost:" + epoch);
            const expectedTasks = task
              ? [
                  {
                    owner: sessionKey,
                    id: "lost",
                    epoch,
                    reason: withdrawn ? "daemon_restart" : "reported_by_restart_turn",
                  },
                ]
              : [];
            for (let pass = 0; pass < 2; pass++) {
              if (pass) {
                await s.boot("other");
                await s.tick();
              }
              expect(calls).toEqual(sent);
              expect(s.f.messages.map((m) => m.message.content)).toEqual(withdrawn ? [] : ["queued"]);
              expect(reports()).toEqual(expectedTasks);
              expect(dbListPendingRestartAcks()).toEqual([]);
              expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
              const receipt = dbGetDaemonRestartResumeDelivery("new-1", sessionKey);
              if (withdrawn) expect(receipt).toBeNull();
              else
                expect(receipt).toMatchObject({ sessionName, deliveryKind: "resume", decisionReason: "pending_only" });
              expect(claim()).toMatchObject({
                status: withdrawn ? "failed" : "applied",
                result: {
                  action: "none",
                  restartEpoch: "new-1",
                  delivered: !withdrawn,
                  reasonCode: withdrawn ? "restart_publication_withdrawn" : "restart_event_delivered",
                },
              });
            }
          },
        );
      }
      it.each(["accepted", "refused", "lost", "late"] as const)(
        "coordinates ordinary snapshot and leased orphan (%s)",
        async (mode) => {
          const calls: string[] = [];
          let queued!: RuntimeLaunchPrompt;
          const s = scenario({
            partialStop: true,
            task: true,
            onPublish: async (name, id, payload, ack) => {
              if (name !== sessionName) return;
              calls.push(id ?? "snapshot");
              if (id) return;
              expect(payload?._daemonRestartResume?.noticeOnly).not.toBe(true);
              if (mode === "accepted") return;
              if (mode === "refused") throw Object.assign(new Error("refused before send"), { mayHaveRun: false });
              queued = payload!;
              if (mode === "late") late = ack!;
              throw new Error("closed after enqueue");
            },
          });
          let late!: () => void;
          ordinarySnapshot(s.now, true);
          await s.boot("other");
          await s.tick(true);
          const expected = mode === "refused" ? ["snapshot", "orphan:" + s.f.attemptId] : ["snapshot"];
          expect(calls).toEqual(expected);
          if (mode === "lost" || mode === "late") {
            expect(reports()).toEqual([]);
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
            if (mode === "lost") await s.f.publish(sessionName, queued);
            else late();
            await s.tick();
          }
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)).toMatchObject({
            sessionName,
            deliveryKind: "resume",
            decisionReason: mode === "refused" ? "verify_continue" : "pending_only",
          });
          expect(getRuntimeRecoveryClaimByCandidate("attempt:" + s.f.attemptId)).toMatchObject({
            status: "applied",
            result: {
              restartEpoch: "new-1",
              delivered: true,
              reasonCode: mode === "refused" ? "verify_continue" : "restart_event_delivered",
            },
          });
          const expectedTasks = [{ owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" }];
          expect(reports()).toEqual(expectedTasks);
          await s.boot("other");
          await s.tick();
          expect(calls).toEqual(expected);
          expect(reports()).toEqual(expectedTasks);
          expect(dbListPendingRestartAcks()).toEqual([]);
        },
      );
      it.each(["admission", "ack"] as const)(
        "holds deferred queue beyond broker deduplication until %s",
        async (mode) => {
          let queued!: RuntimeLaunchPrompt;
          let late!: () => void;
          const ids: string[] = [];
          const s = scenario({
            approval: true,
            successor: true,
            task: true,
            onPublish: async (name, id, payload, ack) => {
              if (name !== sessionName) return;
              ids.push(id ?? "unexpected");
              queued = payload!;
              late = ack!;
              throw new Error("ACK lost after enqueue");
            },
          });
          await s.boot();
          s.settle();
          await s.tick();
          for (const delay of [10000, 20000, 40000, 60000]) {
            s.advance(delay);
            await s.tick();
          }
          const epoch = s.f.snapshot.restartEpoch;
          expect(ids).toEqual(["update:" + epoch + ":" + sessionKey]);
          expect(reports()).toEqual([]);
          expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(false);
          await s.boot("other");
          await s.tick();
          if (mode === "ack") late();
          else await s.f.publish(sessionName, queued);
          await s.tick();
          expect(dbGetDaemonRestartResumeDelivery(epoch, sessionKey)).toMatchObject({
            sessionName,
            deliveryKind: "resume",
          });
          expect(reports()).toEqual([{ owner: sessionKey, id: "lost", epoch, reason: "reported_by_restart_turn" }]);
          expect(ids).toHaveLength(1);
          expect(dbListPendingRestartAcks()).toEqual([]);
        },
      );
      function ordinarySnapshot(now: number, queued = false, restartEpoch = "new-1") {
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "manual" });
        dbRecordDaemonRestartSessionSnapshot({
          restartEpoch,
          sessionKey,
          sessionName,
          agentId: "dev",
          activity: "active",
          nonIdle: true,
          stoppedAt: now,
          lastActivityAt: now,
          pendingMessages: queued ? [createQueuedRuntimeUserMessage({ prompt: "queued" })] : [],
          metadata: {},
        });
      }

      it.each([
        "batch",
        "lease",
        "caller",
        "snapshot",
        "deferredCaller",
        "transfer",
        "expiry",
        "callerTransfer",
        "callerExpiry",
      ] as const)("targets the live ordinary owner during another orphan ACK (%s)", async (mode) => {
        const caller = ["caller", "snapshot", "deferredCaller", "callerTransfer", "callerExpiry"].includes(mode);
        const deferred = mode === "lease" || mode === "deferredCaller";
        const transfer = mode === "transfer" || mode === "callerTransfer";
        const expiry = mode === "expiry" || mode === "callerExpiry";
        const replacement = "agent:dev:test:replacement";
        const calls: string[][] = [];
        const s = scenario({
          partialStop: !caller || deferred,
          expired: !deferred,
          task: mode !== "caller",
          onPublish: async (name, id) => {
            if (name === "other") return;
            calls.push([name, id ?? "notice"]);
            if (id !== "orphan:peer-attempt") return;
            if (transfer) getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
            else if (expiry)
              getDb()
                .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
                .run(Date.now() - 1, sessionKey);
            else {
              renameSessionName(sessionKey, "renamed");
              getOrCreateSession(replacement, "dev", state, { name: sessionName });
            }
          },
        });
        const first = s.f.snapshot.restartEpoch;
        getOrCreateSession(peerKey, "dev", state, { name: "peer" });
        const start = getRuntimeTurnAttempt("attempt-" + first)!.startedAt + 1;
        createRuntimeTurnAttempt({
          attemptId: "peer-attempt",
          turnId: "peer-turn",
          runId: "peer-run",
          bootEpoch: "boot-" + first,
          sessionKey: peerKey,
          sessionName: "peer",
          agentId: "dev",
          provider: "codex",
          model: "test",
          startedAt: start,
          lastHeartbeatAt: start,
          leaseExpiresAt: start + 60000,
          requestBlobSha256: "peer",
          originKind: "human",
          deliveryBarrier: "after_response",
          pendingIds: [],
          metadata: { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1 } },
        });
        recordSessionEvent({
          sessionKey: peerKey,
          sessionName: "peer",
          agentId: "dev",
          eventType: "background_task.started",
          eventGroup: "session",
          timestamp: s.now - 2000,
          payloadJson: {
            origin: { turnAuthority: "unrestricted" },
            sessionCreatedAt: getSession(peerKey)?.createdAt,
            taskId: "peer-task",
          },
        });
        if (mode === "snapshot" || mode === "callerTransfer" || mode === "callerExpiry") ordinarySnapshot(s.now);
        await s.boot(caller ? "caller" : "other");
        if (deferred) {
          expect(calls).toEqual([]);
          if (caller)
            terminalizeRuntimeTurnAttempt({
              attemptId: "attempt-" + first,
              status: "complete",
              completedAt: start + 1,
            });
          await s.tick(true);
        }
        const eligible = !expiry && !transfer;
        const expected = [
          ["peer", "orphan:peer-attempt"],
          ...(eligible ? [["renamed", caller ? "notice" : "orphan:attempt-" + first]] : []),
        ];
        expect(calls).toEqual(expected);
        expect(dbGetDaemonRestartResumeDelivery("new-1", peerKey)).toMatchObject({
          sessionName: "peer",
          deliveryKind: "resume",
        });
        expect(dbHasDaemonRestartResumeDelivery("new-1", replacement)).toBe(false);
        if (eligible)
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)).toMatchObject({
            sessionName: "renamed",
            deliveryKind: caller ? "notice" : "resume",
          });
        else expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
        const expectedTasks = [
          ...(eligible && mode !== "caller"
            ? [{ owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" }]
            : []),
          { owner: peerKey, id: "peer-task", epoch: "new-1", reason: "reported_by_restart_turn" },
        ];
        expect(reports()).toEqual(expectedTasks);
        await s.boot("other");
        await s.tick();
        expect(calls).toEqual(expected);
        expect(reports()).toEqual(expectedTasks);
      });

      it.each(["caller", "active", "refused"] as const)(
        "handles ordinary notice acknowledgement (%s)",
        async (mode) => {
          const accepted = mode === "caller" || mode === "active";
          const inbox: string[] = [];
          const s = scenario({
            task: true,
            onPublish: async (name, id) => {
              if (name !== sessionName) return;
              if (id) {
                inbox.push(id);
                return;
              }
              if (mode !== "refused") inbox.push("notice");

              if (!accepted)
                throw new SessionPromptPublishTimeoutError({
                  phase: mode === "refused" ? "connect" : "publish",
                  attempts: mode === "refused" ? 0 : 1,
                  messageId: id,
                  waitedMs: 1000,
                  cause: new Error("timeout"),
                });
            },
          });
          ordinarySnapshot(s.now);
          if (accepted)
            getDb().exec(
              "CREATE TEMP TRIGGER reject_own BEFORE INSERT ON daemon_restart_resume_deliveries WHEN NEW.session_key='agent:dev:test:update' AND NEW.restart_epoch='new-1' BEGIN SELECT RAISE(ABORT,'reject own'); END",
            );
          try {
            await s.boot(mode === "caller" ? "caller" : "other");
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
            expect(inbox).toEqual(
              mode === "refused" ? ["native-task:" + sessionName + ":native_task_lost:lost:new-1"] : ["notice"],
            );
            if (mode !== "refused") expect(reports()).toEqual([]);
            if (accepted)
              expect(dbListPendingRestartAcks()).toMatchObject([
                { sessionKey, restartEpoch: "new-1", bootStartedAt: s.now + 1, agentId: "dev" },
              ]);
          } finally {
            if (accepted) getDb().exec("DROP TRIGGER reject_own");
          }
          await s.tick();
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(accepted);
          await s.boot("other");
          await s.tick();
          expect(inbox).toEqual(
            accepted ? ["notice"] : ["native-task:" + sessionName + ":native_task_lost:lost:new-1"],
          );
          expect(reports()).toEqual([
            {
              owner: sessionKey,
              id: "lost",
              epoch: "new-1",
              reason: accepted ? "reported_by_restart_turn" : "daemon_restart",
            },
          ]);
          expect(dbListPendingRestartAcks()).toEqual([]);
        },
      );

      it.each([
        "ack",
        "dispatch",
        "early",
        "retire",
        "rollback",
        "wrongOwner",
        "transfer",
        "expiry",
        "deadline",
      ] as const)("reconciles an uncertain ordinary notice across boots (%s)", async (mode) => {
        const inbox: string[] = [];
        let notice!: RuntimeLaunchPrompt;
        let confirm!: () => void;
        const s = scenario({
          task: true,
          onPublish: async (name, id, payload, ack) => {
            if (name !== sessionName) return;
            if (id) {
              inbox.push(id);
              return;
            }
            expect(payload?._daemonRestartResume?.noticeOnly).toBe(true);
            notice = payload!;
            confirm = ack!;
            inbox.push("notice");
            if (mode === "early") await s.f.publish(name, notice);
            if (mode === "ack")
              throw new SessionPromptPublishTimeoutError({
                phase: "publish",
                attempts: 1,
                waitedMs: 1000,
                cause: new Error("ACK lost after enqueue"),
                messageId: undefined,
              });
            throw new Error("closed after send");
          },
        });
        ordinarySnapshot(s.now);
        await s.boot(mode === "ack" ? "caller" : "other");
        if (mode !== "early") {
          expect(dbListPendingRestartAcks()).toMatchObject([
            {
              restartEpoch: "new-1",
              sessionKey,
              agentId: "dev",
              deliveredAt: 0,
              awaitingConfirmationSince: s.now,
              bootStartedAt: s.now + 1,
            },
          ]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
          expect(reports()).toEqual([]);
          await s.tick();
          for (let n = 0; n < 2; n++) {
            await s.boot("other");
            await s.tick();
            expect(inbox).toEqual(["notice"]);
            expect(reports()).toEqual([]);
            expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
          }
        }
        if (mode === "retire") {
          s.advance(3600001);
          await s.tick();
          expect(inbox).toEqual(["notice", "native-task:" + sessionName + ":native_task_lost:lost:new-3"]);
          await s.f.publish(sessionName, notice);
          confirm();
          expect(s.f.messages).toHaveLength(0);
        } else if (mode === "transfer" || mode === "expiry") {
          getDb()
            .query(
              mode === "transfer"
                ? "UPDATE sessions SET agent_id='main' WHERE session_key=?"
                : "UPDATE sessions SET ephemeral=1, expires_at=1 WHERE session_key=?",
            )
            .run(sessionKey);
          await s.f.publish(sessionName, notice);
          await s.tick();
          expect(s.f.messages).toHaveLength(0);
          expect(reports()).toEqual([]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
          getDb()
            .query("UPDATE sessions SET agent_id='dev',ephemeral=0,expires_at=NULL WHERE session_key=?")
            .run(sessionKey);
          await s.f.publish(sessionName, notice);
          await s.tick();
        } else if (mode === "ack") {
          confirm();
          confirm();
          await s.tick();
        } else if (mode === "wrongOwner") {
          renameSessionName(sessionKey, "renamed");
          getOrCreateSession(peerKey, "dev", state, { name: sessionName });
          await s.f.publish(sessionName, notice);
          await s.tick();
          expect(s.f.messages).toHaveLength(0);
          expect(reports()).toEqual([]);
          renameSessionName(peerKey, "peer");
          renameSessionName(sessionKey, sessionName);
          await s.f.publish(sessionName, notice);
          await s.tick();
        } else {
          if (mode === "deadline") s.advance(3600001);
          if (mode !== "early") await s.f.publish(sessionName, notice);
          expect(s.f.messages).toHaveLength(1);
          if (mode === "rollback") {
            getDb().exec(
              "CREATE TEMP TRIGGER reject_late BEFORE INSERT ON daemon_restart_resume_deliveries WHEN NEW.restart_epoch='new-1' BEGIN SELECT RAISE(ABORT,'late'); END",
            );
            try {
              await s.tick();
              expect(reports()).toEqual([]);
            } finally {
              getDb().exec("DROP TRIGGER reject_late");
            }
            await s.boot("other");
          }
          await s.tick();
        }
        const retired = mode === "retire";
        const check = () => {
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(!retired);
          expect(reports()).toEqual([
            {
              owner: sessionKey,
              id: "lost",
              epoch: retired ? "new-3" : "new-1",
              reason: retired ? "daemon_restart" : "reported_by_restart_turn",
            },
          ]);
          expect(inbox).toEqual(
            retired ? ["notice", "native-task:" + sessionName + ":native_task_lost:lost:new-3"] : ["notice"],
          );
          expect(dbListPendingRestartAcks()).toEqual([]);
        };
        check();
        await s.boot("other");
        await s.tick();
        check();
      });

      it("holds a deferred ordinary notice after enqueue through the next boot", async () => {
        const ids: string[] = [];
        let queued!: RuntimeLaunchPrompt;
        const s = scenario({
          approval: true,
          successor: true,
          onPublish: async (name, id, payload) => {
            if (name !== sessionName) return;
            ids.push(id ?? "unexpected");
            if (id?.startsWith("restart-notice:")) {
              queued = payload!;
              throw new Error("closed after enqueue");
            }
          },
        });
        await s.boot();
        await s.boot("caller");
        s.pending();
        s.settle();
        await s.tick();
        await s.tick();
        await s.boot("other");
        await s.tick();
        expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
        expect(ids).toEqual([
          "update:" + s.f.snapshot.restartEpoch + ":" + sessionKey,
          "restart-notice:new-2:" + sessionKey,
        ]);
        await s.f.publish(sessionName, queued);
        await s.tick();
        expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(true);
        expect(ids).toHaveLength(2);
        expect(dbListPendingRestartAcks()).toEqual([]);
      });

      it("retains only the original task window after withdrawal and a refused native wake", async () => {
        const accepted: string[] = [];
        const attempts: string[] = [];
        const s = scenario({
          task: true,
          onPublish: async (name, id) => {
            if (name !== sessionName) return;
            if (!id) throw new Error("notice unconfirmed");
            attempts.push(id);
            if (attempts.length === 1) throw Object.assign(new Error("connect refused"), { mayHaveRun: false });
            accepted.push(id);
          },
        });
        newTask("too-old", s.now - 3600001);
        ordinarySnapshot(s.now);
        await s.boot("caller");
        s.advance(3599000);
        await s.boot("other");
        await s.tick();
        expect(attempts).toEqual([]);
        s.advance(1001);
        await s.tick();
        expect(attempts).toEqual(["native-task:" + sessionName + ":native_task_lost:lost:new-2"]);
        expect(reports()).toEqual([]);
        await s.boot("other");
        await s.tick();
        await s.boot("other");
        expect(accepted).toEqual(["native-task:" + sessionName + ":native_task_lost:lost:new-3"]);
        expect(reports()).toEqual([{ owner: sessionKey, id: "lost", epoch: "new-3", reason: "daemon_restart" }]);
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
        expect(dbListPendingRestartAcks()).toEqual([]);
      });

      it("CodeRabbit 5843 retries a refused native wake for a withdrawn publication in the same worker", async () => {
        const accepted: string[] = [];
        const attempts: string[] = [];
        const s = scenario({
          task: true,
          onPublish: async (name, id) => {
            if (name !== sessionName) return;
            if (!id) throw new Error("notice unconfirmed");
            attempts.push(id);
            if (attempts.length === 1) throw Object.assign(new Error("connect refused"), { mayHaveRun: false });
            accepted.push(id);
          },
        });
        ordinarySnapshot(s.now);
        await s.boot("caller");
        s.advance(3599000);
        await s.boot("other");
        await s.tick();
        s.advance(1001);
        await s.tick();
        const wake = "native-task:" + sessionName + ":native_task_lost:lost:new-2";
        expect(attempts).toEqual([wake]);
        // Transport recovers. The same worker retries without another boot and reuses the wake ID.
        for (let i = 0; i < 4 && !accepted.length; i++) {
          s.advance(60000);
          await s.tick();
        }
        expect(accepted).toEqual([wake]);
        expect(attempts).toEqual([wake, wake]);
        expect(reports()).toEqual([{ owner: sessionKey, id: "lost", epoch: "new-2", reason: "daemon_restart" }]);
      });

      it("remembers a transport ACK while the notice confirmation write fails", async () => {
        const s = scenario({ task: true, ackOnly: true });
        ordinarySnapshot(s.now);
        getDb().exec(
          "CREATE TEMP TRIGGER fail_confirm BEFORE UPDATE ON daemon_restart_pending_acks WHEN OLD.session_key='agent:dev:test:update' BEGIN SELECT RAISE(ABORT,'fail confirm'); END",
        );
        try {
          await s.boot("caller");
          await s.tick();
          expect(s.events).toEqual(["notice"]);
          expect(reports()).toEqual([]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
        } finally {
          getDb().exec("DROP TRIGGER fail_confirm");
        }
        s.advance(3600001);
        await s.tick();
        await s.boot("other");
        expect(s.events).toEqual(["notice"]);
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(true);
        expect(reports()).toEqual([
          { owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" },
        ]);
      });

      it.each(["terminal", "assigned", "reuse", "prior", "race"] as const)(
        "keeps ordinary snapshot eligibility distinct from native reporting (%s)",
        async (mode) => {
          const calls: string[][] = [];
          const prior = () =>
            dbMarkDaemonRestartResumeDelivered({
              restartEpoch: "new-1",
              sessionKey,
              sessionName,
              deliveryKind: "notice",
              decisionReason: "fixture",
            });
          // The first publish is the async boundary under test. It needs a real destination.
          getOrCreateSession("agent:dev:test:other", "dev", state, { name: "other" });
          const s = scenario({
            task: true,
            onPublish: async (name, id) => {
              if (name === "other") {
                if (mode === "race" && !calls.length) prior();
                return;
              }
              calls.push([name, id ?? "notice"]);
            },
          });
          let name: string = sessionName;
          let taskId: string | undefined;
          if (mode === "terminal" || mode === "assigned") {
            const { task } = dbCreateTask({ title: "fixture", instructions: "isolated", createdBy: "test" });
            taskId = task.id;
            name = task.id + "-work";
            renameSessionName(sessionKey, name);
            dbDispatchTask(task.id, { agentId: "dev", sessionName: name, assignedBy: "test" });
            if (mode === "terminal")
              dbCompleteTask(task.id, { actor: "test", agentId: "dev", sessionName: name, message: "done" });
          }
          dbUpsertDaemonRestartEpoch({ restartEpoch: "new-1", reason: "manual" });
          dbRecordDaemonRestartSessionSnapshot({
            restartEpoch: "new-1",
            sessionKey,
            sessionName: name,
            agentId: "dev",
            activity: "active",
            nonIdle: true,
            stoppedAt: s.now,
            lastActivityAt: s.now,
            pendingMessages: [],
            metadata: taskId ? { currentTaskBarrierTaskId: taskId } : {},
          });
          if (mode === "reuse") {
            renameSessionName(sessionKey, "renamed");
            getOrCreateSession(peerKey, "dev", state, { name: sessionName });
            name = "renamed";
          }
          if (mode === "prior") prior();
          await s.boot("other");
          await s.tick();
          await s.boot("other");
          await s.tick();
          expect(calls).toEqual([
            [name, mode === "assigned" ? "notice" : "native-task:" + name + ":native_task_lost:lost:new-1"],
          ]);
          expect(reports()).toEqual([
            {
              owner: sessionKey,
              id: "lost",
              epoch: "new-1",
              reason: mode === "assigned" ? "reported_by_restart_turn" : "daemon_restart",
            },
          ]);
          expect(dbHasDaemonRestartResumeDelivery("new-1", peerKey)).toBe(false);
          if (taskId) expect(dbGetTask(taskId)?.status).toBe(mode === "terminal" ? "done" : "dispatched");
        },
      );

      it.each(["caller", "other"] as const)("restarts idle repair after an ordinary lease for %s", async (caller) => {
        const s = scenario({ partialStop: true, task: true });
        await s.boot(caller);
        await s.tick();
        expect(s.timers).toHaveLength(1);
        expect(s.timers[0]!.ms).toBeGreaterThan(60000);
        getDb().exec(`CREATE TEMP TRIGGER reject_final BEFORE UPDATE ON daemon_restart_resume_deliveries
          WHEN OLD.decision_reason='orphan_reserved' BEGIN SELECT RAISE(ABORT,'late receipt'); END`);
        try {
          await s.tick(true);
          expect(dbListPendingRestartAcks()).toMatchObject([{ sessionKey, orphan: true, restartEpoch: "new-1" }]);
          expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)?.decisionReason).toBe("orphan_reserved");
          expect(s.timers.map((t) => t.ms)).toEqual([5000]);
          expect(reports()).toEqual([]);
          await s.tick();
          expect(reports()).toEqual([]);
        } finally {
          getDb().exec("DROP TRIGGER reject_final");
        }
        await s.tick();
        expect(s.timers).toHaveLength(0);
        expect(dbListPendingRestartAcks()).toEqual([]);
        expect(dbGetDaemonRestartResumeDelivery("new-1", sessionKey)?.decisionReason).toBe("verify_continue");
        await s.boot("other");
        await s.tick();
        expect(reports()).toEqual([
          { owner: sessionKey, id: "lost", epoch: "new-1", reason: "reported_by_restart_turn" },
        ]);
        expect(s.attempts).toEqual(["orphan:" + s.f.attemptId]);
        expect(s.events).toHaveLength(1);
      });

      it.each(["immediate", "deferred", "ordinary"] as const)(
        "keeps orphan and native task separate on name reuse (%s)",
        async (mode) => {
          const expired = mode !== "deferred";
          const s = scenario({
            partialStop: true,
            expired,
            task: true,
            onPublish: async (_name, id) => {
              if (!id?.startsWith("orphan:")) return;
              renameSessionName(sessionKey, "renamed");
              renameSessionName(peerKey, sessionName);
            },
          });
          const epoch = mode === "ordinary" ? "new-1" : s.f.snapshot.restartEpoch;
          getOrCreateSession(peerKey, "dev", state, { name: "peer" });
          recordSessionEvent({
            sessionKey: peerKey,
            sessionName: "peer",
            agentId: "dev",
            eventType: "background_task.started",
            eventGroup: "session",
            timestamp: s.now - 2000,
            payloadJson: {
              origin: { turnAuthority: "unrestricted" },
              sessionCreatedAt: getSession(peerKey)?.createdAt,
              taskId: "independent",
            },
          });
          if (!expired) {
            // Keep B in the deferred cohort, then finish its attempt before the lease expires.
            createRuntimeTurnAttempt({
              attemptId: "peer-attempt",
              turnId: "peer-turn",
              runId: "peer-run",
              bootEpoch: "boot-" + epoch,
              sessionKey: peerKey,
              sessionName: "peer",
              agentId: "dev",
              provider: "codex",
              model: "test",
              startedAt: s.now,
              lastHeartbeatAt: s.now,
              leaseExpiresAt: s.now + 120000,
              requestBlobSha256: "peer",
              originKind: "human",
              deliveryBarrier: "after_response",
              pendingIds: [],
              metadata: {},
            });
          }
          await s.boot(mode === "ordinary" ? "caller" : "paired");
          if (!expired) {
            expect(s.events).toEqual([]);
            expect(reports()).toEqual([]);
            terminalizeRuntimeTurnAttempt({ attemptId: "peer-attempt", status: "complete", completedAt: s.now + 10 });
            await s.tick(true);
          }
          const expected = [
            { owner: peerKey, id: "independent", epoch, reason: "daemon_restart" },
            { owner: sessionKey, id: "lost", epoch, reason: "reported_by_restart_turn" },
          ];
          expect(reports()).toEqual(expected);
          expect(dbHasDaemonRestartResumeDelivery(epoch, peerKey)).toBe(false);
          expect(dbGetDaemonRestartResumeDelivery(epoch, sessionKey)?.decisionReason).toBe("verify_continue");
          await s.boot("other");
          await s.tick();
          expect(reports()).toEqual(expected);
          expect(s.events).toEqual([mode === "ordinary" ? "queue" : "verify", "task"]);
          expect(s.attempts).toEqual([
            "orphan:" + s.f.attemptId,
            "native-task:" + sessionName + ":native_task_lost:independent:" + epoch,
          ]);
        },
      );
      it.each(["rename", "transfer"] as const)("checks the accepted owner during %s before ACK", async (mode) => {
        let cut: unknown;
        const s = scenario({
          approval: true,
          successor: true,
          task: true,
          ackOnly: true,
          onPublish: async (name, id, payload) => {
            if (name === sessionName && id?.startsWith("update:")) {
              // The consumer admitted the original address before the ACK.
              await s.f.publish(name, payload!);
              if (mode === "rename") renameSessionName(sessionKey, "renamed");
              else getDb().query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(sessionKey);
              if (mode === "rename") newTask("other-owner", s.now - 1, "main");
            }
            if (name === "peer" && !cut) {
              cut = { receipt: dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey), tasks: lost() };
              if (mode === "rename") {
                newTask("new", s.now + 1);
                await s.boot("other");
              }
            }
          },
        });
        await s.boot();
        peer(s.f.snapshot.stoppedAt + 1);
        s.settle();
        await s.tick();
        const old = { id: "lost", reason: "reported_by_restart_turn" };
        expect(s.f.messages.map((m) => m.pendingId)).toEqual([s.f.successor.pendingId]);
        expect(cut).toEqual({ receipt: true, tasks: mode === "rename" ? [old] : [] });
        expect(lost()).toEqual(mode === "rename" ? [old, { id: "new", reason: "daemon_restart" }] : []);
        expect(s.events).toEqual(mode === "rename" ? ["queue", "task"] : ["queue"]);
      });
      for (const failure of ["receipt", "task"] as const) {
        it.each(["same", "next", "during"] as const)(
          "repairs only the SQLite " + failure + " after rollback on %s boot",
          async (mode) => {
            const s = scenario({ approval: true, successor: true, task: true });
            await s.boot();
            s.settle();
            const target = failure === "receipt" ? "daemon_restart_resume_deliveries" : "session_events";
            const when =
              failure === "task"
                ? "WHEN NEW.event_type='background_task.lost'"
                : "WHEN NEW.session_key='agent:dev:test:update'";
            getDb().exec(
              `CREATE TEMP TRIGGER stop_ack BEFORE INSERT ON ${target} ${when} BEGIN SELECT RAISE(ABORT,'fixture interrupted ack'); END`,
            );
            try {
              await s.tick();
              expect(s.events).toEqual(["queue"]);
              expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(false);
              expect(lost()).toEqual([]);
              expect(dbListPendingRestartAcks()).toMatchObject([
                { sessionKey, agentId: "dev", bootStartedAt: s.now + 1 },
              ]);
              if (mode === "during") {
                newTask("new", s.now + 1);
                await s.boot("other");
              }
              await s.tick();
              expect(s.events).toEqual(["queue"]);
              expect(lost()).toEqual([]);
            } finally {
              getDb().exec("DROP TRIGGER stop_ack");
            }
            if (mode === "next") {
              newTask("new", s.now + 1);
              await s.boot("other");
            }
            await s.tick();
            expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(true);
            expect(dbListPendingRestartAcks()).toEqual([]);
            expect(s.attempts.filter((id) => id.startsWith("update:"))).toHaveLength(1);
            expect(s.events).toEqual(mode !== "same" ? ["queue", "task"] : ["queue"]);
            expect(lost()).toContainEqual({ id: "lost", reason: "reported_by_restart_turn" });
            expect(lost()).toHaveLength(mode !== "same" ? 2 : 1);
            await s.boot("other");
            await s.tick();
            expect(s.events).toHaveLength(mode !== "same" ? 2 : 1);
          },
        );
      }
      for (const expired of [true, false]) {
        it.each(["closed", "raw", "ack", "setup"] as const)(
          "preserves the whole publish history through %s expired=" + expired,
          async (mode) => {
            const ids: (string | undefined)[] = [];
            let fallback = 0;
            const s = scenario({
              partialStop: true,
              expired,
              task: true,
              onPublish: async (name, id) => {
                if (name !== sessionName) return;
                if (!id?.startsWith("orphan:")) {
                  fallback++;
                  return;
                }
                if (mode === "raw") throw new Error("disconnected");
                await publishSessionPromptWithRetry(
                  async (opts) => {
                    ids.push(opts?.msgID);
                    if (ids.length === 1) throw new Error("TIMEOUT");
                    if (mode === "ack") return { duplicate: true };
                    if (mode === "setup") throw new Error("stream not found");
                    throw new Error("connection closed");
                  },
                  { messageId: id },
                  {
                    delay: async () => {},
                    revalidate: async () => {
                      throw new Error("setup refused");
                    },
                  },
                );
              },
            });
            await s.boot();
            if (!expired) await s.tick(true);
            expect(fallback).toBe(0);
            expect(s.events).toEqual(mode === "ack" ? ["verify"] : []);
            expect(lost()).toHaveLength(mode === "ack" ? 1 : 0);
            expect(dbGetDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)?.decisionReason).toBe(
              mode === "ack" ? "verify_continue" : "orphan_unknown",
            );
            if (mode !== "raw") expect(ids).toEqual(Array(2).fill("orphan:" + s.f.attemptId));
            await s.boot("other");
            expect(fallback).toBe(mode === "ack" ? 0 : 1);
            expect(ids.length).toBe(mode === "raw" ? 0 : 2);
          },
        );
      }
      it.each(["connect", "publish"] as const)(
        "retains a separate successor after orphan failure at %s",
        async (phase) => {
          const s = scenario({
            partialStop: true,
            expired: true,
            successor: true,
            task: true,
            onPublish: async (_name, id) => {
              if (id?.startsWith("orphan:"))
                throw new SessionPromptPublishTimeoutError({
                  phase,
                  attempts: phase === "publish" ? 1 : 0,
                  messageId: id,
                  waitedMs: 100,
                  cause: new Error("TIMEOUT"),
                });
            },
          });
          await s.boot();
          await s.tick();
          expect(s.events).toEqual(phase === "connect" ? ["task"] : []);
          expect(s.f.messages).toHaveLength(0);
          expect(dbGetDaemonRestartPendingMessages(s.f.snapshot.restartEpoch, sessionKey)).toContainEqual(
            expect.objectContaining({ pendingId: s.f.successor.pendingId }),
          );
          expect(s.attempts.filter((id) => id.startsWith("update:"))).toHaveLength(0);
        },
      );
      it("resets the retry delay after an idle cycle ends before lease expiry", async () => {
        let remaining = 4;
        const s = scenario({
          partialStop: true,
          successor: true,
          onPublish: async (name) => {
            if (name === "peer" && remaining-- > 0)
              throw Object.assign(new Error("peer unavailable"), { mayHaveRun: false });
          },
        });
        await s.boot();
        peer(s.now);
        for (const ms of [5000, 10000, 20000, 40000, 60000]) {
          expect(s.timers.some((t) => t.ms === ms)).toBe(true);
          await s.tick();
        }
        s.open();
        await s.tick(true);
        expect(s.timers.map((t) => t.ms)).toEqual([5000]);
      });
      it("skips expired ordinary orphans and native tasks", async () => {
        const s = scenario({ partialStop: true, expired: true, task: true });
        getDb().query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?").run(Date.now(), sessionKey);
        await s.boot("other");
        expect(s.events).toEqual([]);
        expect(lost()).toEqual([]);
        expect(dbHasDaemonRestartResumeDelivery("new-1", sessionKey)).toBe(false);
      });
    });
    for (const expired of [true, false]) {
      it.each(["connect", "publish", "ack"] as const)(
        "distinguishes orphan reservation from %s (expired=" + expired + ")",
        async (phase) => {
          const ids: (string | undefined)[] = [];
          const s = scenario({
            partialStop: true,
            expired,
            task: true,
            onPublish: async (name, id) => {
              if (name !== sessionName || ids.length) return;
              ids.push(id);
              if (phase !== "ack")
                throw new SessionPromptPublishTimeoutError({
                  phase,
                  attempts: phase === "publish" ? 3 : 0,
                  messageId: id,
                  waitedMs: 100,
                  cause: new Error("TIMEOUT"),
                });
            },
          });
          await s.boot();
          if (!expired) await s.tick(true);
          expect(s.events).toEqual(phase === "connect" ? ["task"] : phase === "ack" ? ["verify"] : []);
          expect(lost()).toHaveLength(phase === "publish" ? 0 : 1);
          expect(ids).toEqual([expect.stringContaining("orphan:")]);
          expect(dbGetDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)?.decisionReason).toBe(
            phase === "connect" ? "orphan_unsent" : phase === "publish" ? "orphan_unknown" : "verify_continue",
          );
          expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(true);
          await s.tick();
          expect(s.events.length).toBe(phase === "publish" ? 0 : 1);
        },
      );
    }
    it.each([true, false])("checks ephemeral TTL after awaiting the first queue (expired=%s)", async (expired) => {
      const seen: string[] = [];
      const s = scenario({
        approval: true,
        successor: true,
        onPublish: async (name) => {
          seen.push(name);
          if (name === sessionName) {
            await Promise.resolve();
            getDb()
              .query("UPDATE sessions SET expires_at=? WHERE session_key=?")
              .run(Date.now() + (expired ? 0 : 60000), peerKey);
          }
        },
      });
      await s.boot();
      peer(s.f.snapshot.stoppedAt + 1);
      getDb()
        .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
        .run(Date.now() + 60000, peerKey);
      s.settle();
      await s.tick();
      expect(seen.includes("peer")).toBe(!expired);
      expect(dbHasDaemonRestartResumeDelivery("peer-update", peerKey)).toBe(!expired);
      expect(dbGetDaemonRestartSessionSnapshot("peer-update", peerKey)?.pendingMessageCount).toBe(1);
      if (expired) {
        recordSessionEvent({
          sessionKey: peerKey,
          sessionName: "peer",
          agentId: "dev",
          eventType: "background_task.started",
          eventGroup: "session",
          timestamp: s.now - 100,
          payloadJson: {
            origin: { turnAuthority: "unrestricted" },
            sessionCreatedAt: getSession(peerKey)?.createdAt,
            taskId: "expired",
          },
        });
        await s.boot("other");
        expect(seen.includes("peer")).toBe(false);
        expect(lost(peerKey)).toEqual([]);
      }
    });
    it("retries an unsent delayed notice after queue ACK with the same notice id", async () => {
      const ids: (string | undefined)[] = [];
      const s = scenario({
        approval: true,
        successor: true,
        onPublish: async (name, id) => {
          if (name !== sessionName || id?.startsWith("update:")) return;
          ids.push(id);
          if (ids.length === 1) throw Object.assign(new Error("unavailable before send"), { mayHaveRun: false });
        },
      });
      await s.boot();
      await s.boot("caller");
      s.settle();
      await s.tick();
      expect(s.events).toEqual(["queue"]);
      expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(false);
      await s.tick();
      expect(ids).toEqual([expect.any(String), ids[0]]);
      expect(s.events).toEqual(["queue", "notice"]);
      expect(dbHasDaemonRestartResumeDelivery("new-2", sessionKey)).toBe(true);
    });
    it("commits exactly the open task IDs with the queue receipt before the next publication", async () => {
      let cut: unknown;
      const s = scenario({
        approval: true,
        successor: true,
        task: true,
        onPublish: async (name) => {
          if (name !== "peer" || cut) return;
          cut = { receipt: dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey), tasks: lost() };
          recordSessionEvent({
            sessionKey,
            sessionName,
            agentId: "dev",
            eventType: "background_task.started",
            eventGroup: "session",
            timestamp: s.now + 1,
            payloadJson: {
              origin: { turnAuthority: "unrestricted" },
              sessionCreatedAt: getSession(sessionKey)?.createdAt,
              taskId: "new",
            },
          });
          await s.boot("other");
        },
      });
      await s.boot();
      peer(s.f.snapshot.stoppedAt + 1);
      s.settle();
      await s.tick();
      expect(cut).toEqual({ receipt: true, tasks: [{ id: "lost", reason: "reported_by_restart_turn" }] });
      expect(s.events).toEqual(["queue", "task"]);
      expect(lost()).toHaveLength(2);
      expect(lost()).toContainEqual({ id: "new", reason: "daemon_restart" });
    });
    it.each(["renamed", "noQueue", "noQueueCaller"] as const)(
      "keeps the approval alive on the next boot (%s)",
      async (mode) => {
        const s = scenario({ approval: true, successor: mode === "renamed", task: mode !== "noQueueCaller" });
        await s.boot();
        s.pending();
        if (mode === "renamed") renameSessionName(sessionKey, "renamed");
        await s.boot(mode === "noQueueCaller" ? "caller" : "other");
        await s.tick();
        s.pending();
        s.settle();
        await s.tick();
        expect(s.events).toEqual(mode === "noQueueCaller" ? ["notice"] : ["task"]);
        expect(s.names).toEqual([mode === "renamed" ? "renamed" : sessionName]);
        expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(false);
      },
    );
    it.each(["during", "duringWithTask", "beforeBoot"] as const)(
      "drains a queue before its notice when the decision arrives %s",
      async (mode) => {
        const s = scenario({
          approval: true,
          successor: true,
          task: mode === "duringWithTask",
          onPublish: async (name) => {
            if (name === "peer") s.settle();
          },
        });
        await s.boot();
        if (mode === "beforeBoot") s.settle();
        else peer(s.f.snapshot.stoppedAt + 1);
        await s.boot("caller");
        expect(s.events).toEqual([]);
        if (mode !== "beforeBoot") {
          await s.tick();
          expect(s.events).toEqual([]);
        }
        await s.tick();
        expect(s.events).toEqual(["queue", "notice"]);
        expect(lost()).toHaveLength(mode === "duringWithTask" ? 1 : 0);
      },
    );
  });
  for (const deferred of [false, true]) {
    it.each([
      "aborted",
      "superseded",
      "legacyStop",
      "legacySuperseded",
      "ordinaryResume",
      "missingAuthority",
      "scheduled",
      "lateWait",
    ] as const)(`keeps the successor after a partial stop for %s (deferred ${deferred})`, async (mode) => {
      const s = scenario({
        partialStop: true,
        safe: true,
        successor: true,
        expired: !deferred,
        legacy: mode.startsWith("legacy"),
        ordinaryResume: mode === "ordinaryResume",
        missingAuthority: mode === "missingAuthority",
        scheduled: mode === "scheduled",
        aborted: mode === "aborted" || mode === "legacyStop",
        superseded: mode === "superseded" || mode === "legacySuperseded",
      });
      const { f } = s;
      const { restartEpoch } = f.snapshot;
      const hold = () =>
        openHandoff({ childSessionKey: sessionKey, parentSessionKey: "parent", kind: "decision", now: Date.now() });
      if (!deferred && mode === "lateWait") hold();
      await s.boot();
      if (deferred) {
        if (mode === "lateWait") hold();
        if (mode === "aborted" || mode === "superseded" || mode.startsWith("legacy"))
          expect(s.events).toEqual(["queue"]);
        else expect(s.events).toEqual([]);
        await s.tick(true);
      }
      await s.tick();
      const notice = mode === "ordinaryResume" || mode === "missingAuthority";
      expect(s.events).toEqual(notice ? ["notice", "queue"] : ["queue"]);
      expect(f.messages.filter((m) => m.launchPrompt?._daemonRestartResume?.noticeOnly)).toHaveLength(notice ? 1 : 0);
      expect(
        f.messages.filter((m) => !m.launchPrompt?._daemonRestartResume?.noticeOnly).map((m) => m.pendingId),
      ).toEqual([f.successor.pendingId]);
      expect(dbHasDaemonRestartResumeDelivery(restartEpoch, sessionKey)).toBe(true);
    });
  }

  it.each([true, false])("limits a late approval to the successor even after judgment, safe=%s", async (safe) => {
    const s = scenario({ safe, successor: true });
    const f = s.f;
    expect((await f.deliver(true, f.snapshot, s.open)).status).toBe("skipped_update");
    s.pending();
    const queues = dbListDeferredUpdateQueues();
    expect(queues).toHaveLength(1);
    s.settle();
    await f.deliver(true, queues[0]!);
    expect(f.messages.map((m) => m.pendingId)).toEqual([f.successor.pendingId]);
  });
  it("keeps the queue ahead of a native wake on transient transport failure", async () => {
    const s = scenario({ approval: true, successor: true, task: true, failures: 2 });
    await s.boot();
    s.pending();
    s.settle();
    for (const ms of [5000, 10000, 20000]) {
      expect(s.timers.map((t) => t.ms)).toEqual([ms]);
      expect(s.events).toEqual([]);
      await s.tick();
    }
    expect(s.attempts).toEqual(Array(3).fill("update:" + s.f.snapshot.restartEpoch + ":" + sessionKey));
    expect(s.events).toEqual(["queue"]);
    expect(s.timers).toHaveLength(0);
  });
  it("restarts queue recovery when an approval arrives during the lease", async () => {
    const s = scenario({ partialStop: true, successor: true, task: true });
    await s.boot();
    await s.tick();
    s.open();
    await s.tick(true);
    s.pending();
    expect(dbListDeferredUpdateQueues()).toHaveLength(1);
    s.settle();
    await s.tick();
    expect(s.events).toEqual(["queue"]);
    expect(s.f.messages.map((m) => m.pendingId)).toEqual([s.f.successor.pendingId]);
  });
  it("retains the original queue without waking its session 40 days later", async () => {
    const s = scenario({ approval: true, successor: true });
    await s.boot();
    s.pending();
    const epoch = s.f.snapshot.restartEpoch;
    expect(dbListDeferredUpdateQueues()).toHaveLength(1);
    s.settle();
    getDb()
      .query("UPDATE daemon_restart_session_snapshots SET stopped_at=? WHERE restart_epoch=?")
      .run(Date.now() - 40 * 86400000, epoch);
    await s.boot("other");
    await s.tick();
    expect(s.events).toEqual([]);
    expect(s.timers).toHaveLength(0);
    expect(dbHasDaemonRestartResumeDelivery(epoch, sessionKey)).toBe(false);
    expect(dbGetDaemonRestartSessionSnapshot(epoch, sessionKey)?.pendingMessageCount).toBe(1);
  });
  for (const successor of [true, false])
    for (const order of ["lease-first", "queue-first", "graceful"]) {
      it(
        "keeps rejection final and reconciles the native task once, " + order + " successor=" + successor,
        async () => {
          const s = scenario({
            approval: true,
            legacy: true,
            successor,
            task: true,
            partialStop: order !== "graceful",
          });
          await s.boot();
          s.pending();
          expect(dbListDeferredUpdateQueues()).toHaveLength(successor ? 1 : 0);
          await s.tick();
          s.pending();
          expect(s.timers.filter((t) => t.ms <= 60000)).toHaveLength(1);
          s.settle();
          if (order === "lease-first") await s.tick(true);
          await s.tick();
          if (order === "queue-first") await s.tick(true);
          if (s.timers.length) await s.tick();
          expect(s.timers).toHaveLength(0);
          expect(s.events).toEqual([successor ? "queue" : "task"]);
          expect(s.f.messages.map((m) => m.pendingId)).toEqual(successor ? [s.f.successor.pendingId] : []);
          expect(getApprovalRequest("hold")).toMatchObject({
            status: "decided",
            decision: "rejected",
            callerContextId: s.owner.contextId,
          });
          expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(successor);
          await s.boot("other");
          await s.tick();
          expect(s.events).toHaveLength(1);
        },
      );
    }
  it.each(["caller", "other"] as const)(
    "preserves caller and deadline across a second ordinary boot (%s)",
    async (mode) => {
      const s = scenario({ approval: true, successor: true, task: mode === "other" });
      await s.boot();
      s.pending();
      await s.boot(mode);
      s.pending();
      await s.tick();
      s.pending();
      s.settle();
      await s.tick();
      expect(s.events).toEqual(mode === "other" ? ["queue"] : ["queue", "notice"]);
      expect(s.f.messages.filter((m) => m.pendingId === s.f.successor.pendingId)).toHaveLength(1);
      expect(getApprovalRequest("hold")).toMatchObject({ status: "decided", callerContextId: s.owner.contextId });
      expect(dbListDeferredUpdateQueues()).toEqual([]);
    },
  );
  it("keeps ordinary notices immediate without an update reservation", async () => {
    const s = scenario();
    await s.boot("caller");
    expect(s.events).toEqual(["notice"]);
  });
  it.each([true, false])("uses the actual lease and notice receipt with successor=%s", async (successor) => {
    const s = scenario({ ordinaryResume: true, partialStop: true, successor, task: true });
    await s.boot();
    expect(s.events).toEqual([]);
    await s.tick(true);
    expect(s.events).toEqual(successor ? ["notice", "queue"] : ["notice"]);
    expect(dbHasDaemonRestartResumeDelivery(s.f.snapshot.restartEpoch, sessionKey)).toBe(true);
  });
  it("does not count a deferred skip as a delivery for a lost task", async () => {
    const s = scenario({ scheduled: true, partialStop: true, task: true });
    await s.boot();
    expect(s.events).toEqual([]);
    await s.tick(true);
    expect(s.events).toEqual(["task"]);
  });
  it("verifies exactly once after a lease without a hold", async () => {
    const s = scenario({ partialStop: true, legacy: true });
    await s.boot();
    expect(s.events).toEqual([]);
    await s.tick(true);
    expect(s.events).toEqual(["verify"]);
  });
});

it("waits for a busy checkpoint without skipping boot recovery or consuming twice", async () => {
  const file = join(state, "restart-reason.txt");
  writeRestartIntent(file, "manual", "other");
  const child = spawn(
    [
      process.execPath,
      "--no-env-file",
      "--config=/dev/null",
      "-e",
      `
 import {withRestartReasonLock} from "./src/runtime/restart-checkpoint.ts";
 import {existsSync,writeFileSync} from "node:fs";
 const root=process.env.RAVI_STATE_DIR;
 withRestartReasonLock(root+"/restart-reason.txt",()=>{
   writeFileSync(root+"/locked","");
   const until=Date.now()+10000;
   while(!existsSync(root+"/release")&&Date.now()<until)Bun.sleepSync(5);
 });`,
    ],
    {
      cwd: process.cwd(),
      env: { HOME: state, RAVI_STATE_DIR: state, TMPDIR: state, PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  let reads = 0;
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(join(state, "locked")) && Date.now() < deadline) await sleep(10);
    expect(existsSync(join(state, "locked"))).toBe(true);
    const pending = consumeRestartIntent(file, () => {
      reads++;
      return JSON.parse(readFileSync(file, "utf8")).sessionName;
    });
    expect(reads).toBe(0);
    writeFileSync(join(state, "release"), "");
    expect(await pending).toBe("other");
    expect(reads).toBe(1);
  } finally {
    writeFileSync(join(state, "release"), "");
    await child.exited;
  }
  expect(child.exitCode).toBe(0);
}, 30000);

it("keeps an unreadable restart intent intact", () => {
  const file = join(state, "restart-reason.txt");
  mkdirSync(file);
  expect(() => writeRestartIntent(file, "manual", "next", true)).toThrow();
  expect(existsSync(file)).toBe(true);
});

it.each(["cleanup", "writer"] as const)(
  "serializes competing %s with checkpoint ownership across processes",
  async (childOp) => {
    const file = join(state, "restart-reason.txt");
    const plan = planUpdateRestart(state, pid);
    if (childOp === "writer") plan.beforeStop();
    const script = `
 import {writeRestartIntent} from "./src/runtime/restart-checkpoint.ts";
 import {planUpdateRestart} from "./src/runtime/planned-update.ts";
 import {existsSync,writeFileSync} from "node:fs";
 const root=process.env.RAVI_STATE_DIR;
 const plan=planUpdateRestart(root,4242);
 const cleanup=process.argv[1]==="cleanup";
 if(cleanup)plan.beforeStop();
 writeFileSync(root+"/ready","");
 const until=Date.now()+5000;
 while(!existsSync(root+"/go")&&Date.now()<until)Bun.sleepSync(5);
 writeFileSync(root+"/attempting","");
 if(cleanup)plan.cancelFailedStop();
 else writeRestartIntent(root+"/restart-reason.txt","manual","other");
 writeFileSync(root+"/finished","");
 `;
    const child = spawn([process.execPath, "--no-env-file", "--config=/dev/null", "-e", script, childOp], {
      env: { HOME: state, RAVI_STATE_DIR: state, TMPDIR: state, PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "inherit",
    });
    function waitFor(signal: string) {
      const until = Date.now() + (signal === "ready" ? 15000 : 4500);
      while (!existsSync(join(state, signal)) && Date.now() < until) sleepSync(5);
      expect(existsSync(join(state, signal))).toBe(true);
    }
    try {
      waitFor("ready");
      withRestartReasonLock(file, () => {
        expect(JSON.parse(readFileSync(file, "utf8")).predecessorPid).toBe(pid);
        writeFileSync(join(state, "go"), "");
        waitFor("attempting");
        sleepSync(80);
        expect(existsSync(join(state, "finished"))).toBe(false);
        if (childOp === "writer") plan.cancelFailedStop();
        else writeRestartIntent(file, "manual", "other");
      });
    } finally {
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ reason: "manual", sessionName: "other" });
  },
  25000,
);

it("retains ambiguous held input without replaying it or writing a receipt", async () => {
  const f = fixture({ safe: true, successor: true, wait: true });
  f.snapshot.metadata!.currentTurnPendingIds = [];
  expect((await f.deliver()).status).toBe("skipped_update");
  expect(dbHasDaemonRestartResumeDelivery(f.snapshot.restartEpoch, sessionKey)).toBe(false);
});
it("does not reopen an invalid or fully excluded deferred cohort", async () => {
  const f = fixture({ safe: true });
  for (const ids of [[42], getRuntimeTurnAttempt(f.attemptId)!.pendingIds]) {
    f.snapshot.metadata!.approvalDeferredExcludeIds = ids;
    expect((await f.deliver()).status).toBe("skipped_update");
  }
  expect(f.published).toHaveLength(0);
});
it("revisits only selected keys inside the original window", async () => {
  const f = fixture({ safe: true });
  const another = "agent:dev:unrelated";
  getOrCreateSession(another, "dev", state, { name: "unrelated" });
  const restartEpoch = f.snapshot.restartEpoch;
  dbRecordDaemonRestartSessionSnapshot({
    restartEpoch,
    sessionKey: another,
    sessionName: "unrelated",
    agentId: "dev",
    activity: "active",
    nonIdle: true,
    stoppedAt: Date.now(),
    lastActivityAt: Date.now(),
    pendingMessages: [f.successor],
  });
  const seen: string[] = [];
  const visit = (windowMs: number) =>
    revisitUpdateSnapshots({
      restartEpoch,
      windowMs,
      deferred: new Set([sessionKey]),
      stillPending: new Set(),
      publish: async (s) => {
        seen.push(s.sessionKey);
        return true;
      },
    });
  const clock = Date.now;
  let elapsed = 0;
  try {
    Date.now = () => clock() + elapsed;
    const visited = await revisitUpdateSnapshots({
      restartEpoch,
      windowMs: 3600000,
      deferred: new Set([sessionKey, another]),
      stillPending: new Set(),
      publish: async () => {
        elapsed = 7200000;
        return true;
      },
    });
    expect(visited).toHaveLength(1);
  } finally {
    Date.now = clock;
  }
  expect(await visit(3600000)).toEqual([sessionKey]);
  getDb()
    .query("UPDATE daemon_restart_session_snapshots SET stopped_at=? WHERE session_key=?")
    .run(Date.now() - 60000, sessionKey);
  expect(await visit(1000)).toEqual([]);
  expect(seen).toEqual([sessionKey]);
});

it("excludes precisely the physical IDs and delivers the independent successor once", async () => {
  const f = fixture({ safe: true, successor: true, effect: "startedTool" });
  const ids = getRuntimeTurnAttempt(f.attemptId)!.pendingIds;
  expect(f.snapshot.pendingMessageCount).toBe(2);
  expect(ids).toEqual([f.current.pendingId!]);
  expect((await f.deliver()).status).toBe("delivered");
  expect(f.published[0]._daemonRestartResume!.excludePendingIds).toEqual(ids);
  expect(f.messages.map((m) => m.message.content)).toEqual(["later", expect.stringContaining("Verifique na origem")]);
  expect(f.messages[0].pendingId).toBe(f.successor.pendingId);
  expect(f.messages.some((m) => ids.includes(m.pendingId!))).toBe(false);
  expect((await f.deliver()).status).toBe("already_delivered");
  expect(f.published).toHaveLength(1);
});
for (const [key, flag] of [
  ["aborted", "pendingAbort"],
  ["superseded", "currentTurnSuperseded"],
]) {
  it("snapshot holds " + flag, () => {
    const f = fixture({ safe: true, [key]: true });
    expect(f.snapshot.metadata!.updateHold).toBe(true);
  });
  it("preserves legacy " + flag, async () => {
    const f = fixture({ safe: true, successor: true });
    delete f.snapshot.metadata!.updateHold;
    f.snapshot.metadata![flag] = true;
    expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, pid).kind).toBe("resume");
    await f.deliver();
    expect(f.messages.map((m) => m.message.content)).toEqual(["later"]);
  });
}
for (const change of ["status", "claim", "reason"]) {
  it("holds interrupted input on " + change, async () => {
    const f = fixture({
      safe: true,
      partialStop: change === "claim",
      terminalReason: change === "reason" ? "explicit_abort" : "shutdown_all",
    });
    if (change === "claim") {
      const now = Date.now(),
        restartEpoch = f.snapshot.restartEpoch;
      createRuntimeBootEpoch({
        bootEpoch: "new",
        instanceId: "new",
        pid: 9999,
        startedAt: now,
        leaseExpiresAt: now + 600000,
      });
      await recoverOrphanedRestartTurns(
        { currentBootEpoch: "new", restartEpoch, windowMs: 3600000 },
        {
          ...createLedgerOrphanedRestartTurnDeps("new", { now: () => now + 180000 }),
          resolveSessionName: () => sessionName,
          hasDelivery: dbHasDaemonRestartResumeDelivery,
          isTerminalTaskSession: () => false,
          updatePredecessorPid: pid,
          updateState: (a) => updateAttemptState(a, pid, restartEpoch),
          deliver: async () => true,
        },
      );
      expect(getRuntimeTurnAttempt(f.attemptId)?.recoveryClaimId).toBeTruthy();
      getDb()
        .query(
          "UPDATE runtime_turn_attempts SET status='aborted',completed_at=?, metadata_json=json_set(metadata_json,'$.terminalReason','shutdown_all') WHERE attempt_id=?",
        )
        .run(now + 180010, f.attemptId);
    }
    if (change === "status")
      getDb().query("UPDATE runtime_turn_attempts SET status='interrupted' WHERE attempt_id=?").run(f.attemptId);
    expect(judgeUpdateSnapshotAttempt(f.snapshot, f.attemptId, pid)).toMatchObject({
      kind: "skip",
      reason: "update_held",
    });
  });
}

it("rejects each mismatched snapshot field before planning", async () => {
  const f = fixture({ safe: true });
  for (const patch of [
    { nonIdle: false },
    { sessionKey: "different" },
    { sessionName: "different" },
    { restartEpoch: "different" },
    { agentId: "different" },
  ]) {
    expect((await f.deliver(true, { ...f.snapshot, ...patch })).status).toBe("skipped_update");
  }
  expect((await f.deliver(true, f.snapshot, undefined, false)).status).toBe("skipped_update");
  expect(f.published).toHaveLength(0);
  expect((await f.deliver()).status).toBe("delivered");
});
it("requires the attempt's task, agent and full cohort", () => {
  const f = fixture({ safe: true });
  const snapshot = f.snapshot;
  for (const input of [
    { ...snapshot, agentId: "different" },
    { ...snapshot, metadata: { ...snapshot.metadata, currentTaskBarrierTaskId: "different" } },
  ]) {
    expect(judgeUpdateSnapshotAttempt(input, f.attemptId, pid)).toMatchObject({ kind: "skip", reason: "update_held" });
  }
  expect(judgeUpdateSnapshotAttempt(snapshot, f.attemptId, pid).kind).toBe("resume");
  expect(
    bindUpdateCohort({ ...snapshot, metadata: { currentTurnPendingIds: [f.current.pendingId, "new"] } }),
  ).toBeUndefined();
});
