import { spawnSync } from "node:child_process";
import {
  buildOrphanedRestartTurnInput,
  createLedgerOrphanedRestartTurnDeps,
  recoverOrphanedRestartTurns,
} from "./restart-turn-recovery.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRuntimeRequestContext } from "./runtime-request-context.js";
import { createRuntimeContext } from "./context-registry.js";
import { claimApprovalDecision, createApprovalRequest, getApprovalRequest } from "../approval/store.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, getDecisionWaitSummary } from "../decisions/store.js";
import { recoverLostBackgroundTasks } from "./restart-background-tasks.js";
import { listHandoffs, openHandoff } from "../handoffs/store.js";
import {
  dbCreateContext,
  dbCreateAgent,
  dbGetContext,
  dbListDeferredUpdateQueues,
  getDb,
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
import { createQueuedRuntimeUserMessage, getDeliverableRuntimeMessages } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeUserMessage } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { planUpdateRestart, plannedUpdatePredecessor } from "./planned-update.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import {
  hasUpdateNoticeSuccessor,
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
      { sessionName: "caller" },
      { reason: "manual" },
    ]) {
      expect(plannedUpdatePredecessor({ ...record, ...change }, record.restartEpoch, Date.now())).toBeUndefined();
    }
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
          entry: null,
        ): { messages: RuntimeUserMessage[] } | null;
      }
    ).prepareDaemonRestartResumePrompt(name, payload, null);
    messages.push(...(prepared?.messages ?? []));
  };
  const deliver = (plannedUpdate = true, saved = snapshot) =>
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
      },
      {
        updateSessionMatches,
        bindUpdateCohort,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        markDelivered: dbMarkDaemonRestartResumeDelivered,
        resolveSource: () => source,
        isTerminalTaskSession: () => false,
        judgeInterruptedAttempt: ({ attemptId }) => judgeUpdateSnapshotAttempt(saved, attemptId, pid),
        publish,
      },
    );
  return { deliver, publish, published, messages, snapshot, attemptId, successor };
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
      const f = fixture({
        partialStop: true,
        safe: true,
        successor: true,
        [mode]: true,
        aborted: mode === "aborted" || mode === "legacyStop",
        superseded: mode === "superseded" || mode === "legacySuperseded",
      });
      const restartEpoch = f.snapshot.restartEpoch;
      if (mode.startsWith("legacy")) {
        getDb()
          .query(
            "UPDATE daemon_restart_session_snapshots SET metadata_json=json_remove(metadata_json, '$.updateHold', '$.updateAttemptId') WHERE restart_epoch=?",
          )
          .run(restartEpoch);
      }
      const now = Date.now();
      createRuntimeBootEpoch({
        bootEpoch: "new",
        instanceId: "new",
        pid: 9999,
        startedAt: now,
        leaseExpiresAt: now + 600000,
      });
      let clock = deferred ? now : now + 180000;
      const run = () =>
        recoverOrphanedRestartTurns(
          { currentBootEpoch: "new", restartEpoch, windowMs: 3600000 },
          {
            ...createLedgerOrphanedRestartTurnDeps("new", { now: () => clock }),
            resolveSessionName: () => sessionName,
            hasDelivery: dbHasDaemonRestartResumeDelivery,
            isTerminalTaskSession: () => false,
            updatePredecessorPid: pid,
            updateState: (a) => updateAttemptState(a, pid, restartEpoch),
            deliver: async ({ verdict }) => {
              if (verdict.kind !== "notice" || !hasUpdateNoticeSuccessor(restartEpoch, verdict.attempt))
                dbMarkDaemonRestartResumeDelivered({
                  restartEpoch,
                  sessionKey,
                  sessionName,
                  deliveryKind: verdict.kind,
                });
              await f.publish(
                sessionName,
                buildOrphanedRestartTurnInput({ restartEpoch, reason, plannedUpdate: true, verdict }),
              );
              return true;
            },
          },
        );
      const pending = new Set([sessionKey]);
      const revisit = (stillPending: string[]) =>
        revisitUpdateSnapshots({
          restartEpoch,
          windowMs: 3600000,
          deferred: pending,
          stillPending: new Set(stillPending),
          publish: async (snapshot) => (await f.deliver(true, snapshot)).status === "delivered",
        });
      if (deferred) {
        const early = await run();
        await revisit(early.pendingSessionKeys);
        clock = now + 180000;
      }
      if (mode === "lateWait")
        openHandoff({ childSessionKey: sessionKey, parentSessionKey: "parent", kind: "decision", now });
      const result = await run();
      expect(result.resumed).toEqual([]);
      const notice = mode === "ordinaryResume" || mode === "missingAuthority";
      expect(result.noticed).toHaveLength(notice ? 1 : 0);
      await revisit(result.pendingSessionKeys);
      expect(await revisit([])).toEqual([]);
      expect((await run()).resumed).toEqual([]);
      expect(f.messages.filter((m) => m.launchPrompt?._daemonRestartResume?.noticeOnly)).toHaveLength(notice ? 1 : 0);
      expect(
        f.messages.filter((m) => !m.launchPrompt?._daemonRestartResume?.noticeOnly).map((m) => m.pendingId),
      ).toEqual([f.successor.pendingId]);
      expect(dbHasDaemonRestartResumeDelivery(restartEpoch, sessionKey)).toBe(true);
    });
  }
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
          { sessionKey, sessionName, agentId: "dev", taskId: "local", description: null, startedAt: Date.now() - 1000 },
        ],
        resolveSessionName: () => sessionName,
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
