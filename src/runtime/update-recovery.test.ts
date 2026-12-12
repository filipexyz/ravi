import { spawnSync } from "node:child_process";
import {
  buildOrphanedRestartTurnInput,
  createLedgerOrphanedRestartTurnDeps,
  recoverOrphanedRestartTurns,
} from "./restart-turn-recovery.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApprovalRequest, getApprovalRequest } from "../approval/store.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, getDecisionWaitSummary } from "../decisions/store.js";
import { recoverLostBackgroundTasks } from "./restart-background-tasks.js";
import { listHandoffs, openHandoff } from "../handoffs/store.js";
import {
  dbCreateContext,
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
    originKind: options.repeat || options.ordinaryResume ? "daemon-restart" : "human",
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
        updateSessionMatches,
        bindUpdateCohort,
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        markDelivered: dbMarkDaemonRestartResumeDelivered,
        resolveSource: () => source,
        isTerminalTaskSession: () => false,
        judgeInterruptedAttempt: ({ attemptId }) => judgeUpdateSnapshotAttempt(snapshot, attemptId, pid),
        publish,
      },
    );
  return { deliver, publish, published, messages, snapshot, attemptId };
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
