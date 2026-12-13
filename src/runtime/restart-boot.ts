import { newRestartEpoch } from "./restart-checkpoint.js";
import { logger } from "../utils/logger.js";
import type { publishSessionPrompt as publishPrompt } from "../omni/session-stream.js";
import { resolveBootRestartReason } from "./restart-reason.js";
import {
  dbGetSetting,
  dbListDeferredUpdateQueues,
  RESTART_RESUME_WINDOW_MS,
  dbGetDaemonRestartSessionSnapshot,
  dbHasDaemonRestartResumeDelivery,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbMarkDaemonRestartResumeDelivered,
  dbUpsertDaemonRestartEpoch,
  type DaemonRestartSessionSnapshotRecord,
} from "../router/router-db.js";
import { getMainSession, getSession, getSessionByName } from "../router/sessions.js";
import type { MessageTarget } from "./message-types.js";
import { hasOpenTurnApprovalForSession } from "../approval/store.js";
import { deliverDaemonRestartSessionEvent, normalizeRestartResumeSource } from "./daemon-restart-resume.js";
import { getRuntimeBootEpoch, getRuntimeTurnAttempt, hasLaterRuntimeTurnAttempt } from "./crash-recovery-store.js";
import { createStoreLostBackgroundTaskDeps, recoverLostBackgroundTasks } from "./restart-background-tasks.js";
import {
  buildOrphanedRestartTurnInput,
  createLedgerOrphanedRestartTurnDeps,
  hasOrphanedRestartTurns,
  resolveOrphanedTurnSessionNameFromStore,
  judgeRestartInterruptedAttempt,
  type OrphanedRestartTurnDeps,
  type OrphanedRestartTurnOutcome,
  recoverOrphanedRestartTurns,
} from "./restart-turn-recovery.js";
import { dbHasActiveAssignedTaskForSession } from "../tasks/task-db.js";
import {
  bindUpdateCohort,
  hasUpdateNoticeSuccessor,
  revisitApprovalQueues,
  revisitUpdateSnapshots,
  judgeUpdateSnapshotAttempt,
  updateAttemptState,
  updateSessionMatches,
  hasUpdateWait,
} from "./update-recovery.js";

const log = logger.child("daemon");

export type RestartReasonInfo = {
  updatePredecessorPid?: number;
  reason: string;
  sessionName?: string;
  restartEpoch: string;
  createdAt: number;
};

/** One boot owns all recovery passes. Only the clock and the transport are external. */
export async function recoverDaemonRestart(input: {
  reason: RestartReasonInfo | null;
  bootEpoch: string | null;
  publish: typeof publishPrompt;
  now?: () => number;
  schedule?: (callback: () => Promise<void>, delayMs: number) => void;
}) {
  const publishSessionPrompt = input.publish;
  const reserved = new Set(dbListDeferredUpdateQueues().map((s) => s.sessionKey));
  const releasedSessions = new Set<string>();
  const delayedNotices = new Map<string, () => Promise<boolean>>();
  const waitingTasks = new Set<string>();
  let taskRestart: RestartReasonInfo | undefined;

  const schedule =
    input.schedule ??
    ((callback, ms) => {
      setTimeout(callback, ms).unref?.();
    });
  /**
   * Check if there's a restart reason file and notify the originating session.
   *
   * A plain `pm2 restart` (deploy, supervised bounce, crash) never writes
   * `restart-reason.txt`, so this used to return early and the sessions were
   * never told the daemon had restarted. Synthesize a boot reason instead and
   * let the notice path run, but only when the fallback session exists: without a
   * snapshot the delivery fences into a `Daemon reiniciou` notice, which is
   * exactly what the operator needs to see. On a first boot (no reason file and
   * no session to tell) nothing was restarted, so the boot returns quietly.
   */
  async function notifyRestartReason() {
    let restartInfo = resolveBootRestartReason<RestartReasonInfo>({
      fromFile: input.reason,
      fallbackSessionExists: Boolean(getMainSession(dbGetSetting("defaultAgent") || "main")),
      synthesize: () => ({
        reason: "supervised_restart",
        restartEpoch: newRestartEpoch(),
        createdAt: Date.now(),
      }),
    });
    // Without a reason file and a main session there is nobody to notify, but a
    // hard stop may still have left turns running in the crash-recovery ledger.
    const recoverOnly = !restartInfo;
    if (!restartInfo) {
      if (!hasOrphanedRestartTurns(orphanedTurnScope(), orphanedTurnDeps(undefined))) {
        log.info(
          "First boot: no restart reason, no main session and no interrupted turns; skipping the restart notice",
        );
        return;
      }
      restartInfo = { reason: "supervised_restart", restartEpoch: newRestartEpoch(), createdAt: Date.now() };
    }

    dbUpsertDaemonRestartEpoch({
      restartEpoch: restartInfo.restartEpoch,
      reason: restartInfo.reason,
      callerSessionName: restartInfo.sessionName,
      createdAt: restartInfo.createdAt,
      updatedAt: Date.now(),
    });

    // Turns cut off without a graceful snapshot (SIGKILL, exit, crash) are only
    // in the crash-recovery ledger. Resume them first, so the caller notice below
    // can say which sessions resume on their own and skip a session it resumed.
    const orphaned = await recoverOrphanedRestartTurnsNow(restartInfo);
    if (recoverOnly) {
      await recoverLostBackgroundTasksNow(
        restartInfo,
        new Set([
          ...orphaned.pendingSessionKeys,
          ...[...orphaned.resumed, ...orphaned.noticed].map(resolveRestartSessionKey),
        ]),
      );
      scheduleDeferredOrphanedTurnRecovery(restartInfo, orphaned, undefined);
      return;
    }

    const snapshots = dbListEligibleDaemonRestartSessionSnapshots({
      restartEpoch: restartInfo.restartEpoch,
      now: Date.now(),
      windowMs: RESTART_RESUME_WINDOW_MS,
    });

    const callerSessionName = restartInfo.sessionName ?? resolveFallbackRestartSessionName();
    log.info("Delivering daemon restart events", {
      restartEpoch: restartInfo.restartEpoch,
      restartReason: restartInfo.reason,
      callerSessionName: callerSessionName ?? null,
      eligibleSnapshots: snapshots.length,
    });
    const eligibleCallerSnapshot = callerSessionName
      ? findRestartSnapshotForSession(snapshots, callerSessionName)
      : undefined;
    const callerSessionKey = callerSessionName ? resolveRestartSessionKey(callerSessionName) : undefined;
    const callerSnapshot =
      eligibleCallerSnapshot ??
      (callerSessionKey ? dbGetDaemonRestartSessionSnapshot(restartInfo.restartEpoch, callerSessionKey) : null) ??
      undefined;
    const callerEvent = callerSessionName
      ? {
          sessionName: callerSessionName,
          snapshot: callerSnapshot,
          snapshotEligible: !callerSnapshot || Boolean(eligibleCallerSnapshot),
        }
      : undefined;
    // A caller whose own interrupted turn waits for the previous boot's lease is
    // resumed by the deferred pass; a notice now would record a delivery for it
    // and tell it to stop, so its notice waits for that pass instead.
    const callerAwaitsRecovery = Boolean(callerSessionKey && orphaned.pendingSessionKeys.includes(callerSessionKey));
    const notified = new Set<string>();
    if (callerEvent && !callerAwaitsRecovery) {
      const published = await publishRestartResumeEvent(callerEvent.sessionName, restartInfo, {
        kind: "caller",
        snapshot: callerEvent.snapshot,
        snapshotEligible: callerEvent.snapshotEligible,
        resumedSessionNames: [...orphaned.resumed, ...orphaned.pending],
      });
      if (published && callerSessionKey) notified.add(callerSessionKey);
    }

    for (const snapshot of snapshots) {
      // The deferred claim owns the matching snapshot as well. Publishing its
      // successors now would fence out the verification after lease expiry.
      if (restartInfo.updatePredecessorPid && orphaned.pendingSessionKeys.includes(snapshot.sessionKey)) continue;
      if (eligibleCallerSnapshot?.sessionKey === snapshot.sessionKey) {
        continue;
      }
      if (await publishRestartResumeEvent(snapshot.sessionName, restartInfo, { kind: "active", snapshot })) {
        notified.add(snapshot.sessionKey);
      }
    }

    // Sessions this restart already wakes report their own open tasks on that turn.
    const wokenByRestart = new Set<string>([
      ...(restartInfo.updatePredecessorPid ? notified : snapshots.map((snapshot) => snapshot.sessionKey)),
      ...orphaned.pendingSessionKeys,
      ...[...orphaned.resumed, ...orphaned.noticed].map(resolveRestartSessionKey),
      ...(!restartInfo.updatePredecessorPid && callerEvent && !callerAwaitsRecovery
        ? [resolveRestartSessionKey(callerEvent.sessionName)]
        : []),
    ]);
    for (const key of delayedNotices.keys()) wokenByRestart.delete(key);
    await recoverLostBackgroundTasksNow(
      restartInfo,
      wokenByRestart,
      restartInfo.updatePredecessorPid ? new Set(orphaned.pendingSessionKeys) : undefined,
    );

    scheduleDeferredOrphanedTurnRecovery(restartInfo, orphaned, callerAwaitsRecovery ? callerEvent : undefined);
  }

  /** Wake sessions whose native background task died with the previous process (never throws). */
  async function recoverLostBackgroundTasksNow(
    restartInfo: RestartReasonInfo,
    excludeSessionKeys: ReadonlySet<string>,
    deferredSessionKeys?: ReadonlySet<string>,
    onlySessionKeys?: ReadonlySet<string>,
    skippedQueues?: ReadonlySet<string>,
  ): Promise<void> {
    try {
      const bootEpoch = input.bootEpoch;
      const boot = bootEpoch ? getRuntimeBootEpoch(bootEpoch) : null;
      if (!boot) {
        // Without this boot's start we cannot tell the dead process's tasks from this one's.
        log.warn("Skipping lost background task recovery: current boot epoch unknown", {
          restartEpoch: restartInfo.restartEpoch,
        });
        return;
      }
      const queued = new Set(
        dbListDeferredUpdateQueues()
          .filter((s) => !skippedQueues?.has(s.restartEpoch + ":" + s.sessionKey))
          .map((s) => s.sessionKey),
      );
      const outcome = await recoverLostBackgroundTasks(
        {
          restartEpoch: restartInfo.restartEpoch,
          reason: restartInfo.reason,
          bootStartedAt: boot.startedAt,
          excludeSessionKeys,
          hasRestartDelivery: (key) =>
            releasedSessions.has(key) ||
            (!!restartInfo.updatePredecessorPid && dbHasDaemonRestartResumeDelivery(restartInfo.restartEpoch, key)),
          deferredSessionKeys,
          onlySessionKeys,
          holdForApproval: (key) =>
            delayedNotices.has(key) ||
            queued.has(key) ||
            ((!!restartInfo.updatePredecessorPid || reserved.has(key)) &&
              hasOpenTurnApprovalForSession(key, Date.now())),
        },
        createStoreLostBackgroundTaskDeps(publishSessionPrompt),
      );
      // A native-task wake would reclaim the same context as a successor.
      // Recheck only these still-open tasks after the approval settles.
      const waiting = outcome.skipped.filter((s) => s.reason === "approval_pending").map((s) => s.sessionKey);
      if (waiting.length) {
        taskRestart = restartInfo;
        for (const key of waiting) waitingTasks.add(key);
      }
      log.info("Lost background task recovery finished", {
        restartEpoch: restartInfo.restartEpoch,
        woken: outcome.woken,
        skipped: outcome.skipped,
      });
    } catch (error) {
      log.error("Lost background task recovery failed", { restartEpoch: restartInfo.restartEpoch, error });
    }
  }

  const ORPHANED_TURN_RETRY_MARGIN_MS = 2_000;

  /**
   * A previous boot still inside its lease cannot be fenced yet. Look again once
   * the lease runs out (once: a boot that keeps renewing is alive), then send any
   * caller notice that was held back for it, unless that pass already delivered
   * a restart event to the caller.
   */
  function scheduleDeferredOrphanedTurnRecovery(
    restartInfo: RestartReasonInfo,
    orphaned: OrphanedRestartTurnOutcome,
    deferredCaller:
      | { sessionName: string; snapshot?: DaemonRestartSessionSnapshotRecord; snapshotEligible: boolean }
      | undefined,
  ): void {
    if (orphaned.retryAt === null) return;
    const delayMs = Math.max(0, orphaned.retryAt - (input.now ?? Date.now)()) + ORPHANED_TURN_RETRY_MARGIN_MS;
    log.info("Deferring orphaned turn recovery until the previous boot lease expires", {
      delayMs,
      pending: orphaned.pending,
      callerDeferred: deferredCaller?.sessionName ?? null,
    });
    schedule(async () => {
      try {
        const later = await recoverOrphanedRestartTurnsNow(restartInfo);
        if (restartInfo.updatePredecessorPid) {
          const keys = new Set(orphaned.pendingSessionKeys);
          const woken = new Set([...later.resumed, ...later.noticed].map(resolveRestartSessionKey));
          const stillPending = new Set(later.pendingSessionKeys);
          const notified = await revisitUpdateSnapshots({
            restartEpoch: restartInfo.restartEpoch,
            windowMs: RESTART_RESUME_WINDOW_MS,
            deferred: keys,
            stillPending,
            publish: (snapshot) =>
              publishRestartResumeEvent(snapshot.sessionName, restartInfo, { kind: "active", snapshot }),
          });
          for (const key of notified) woken.add(key);
          await recoverLostBackgroundTasksNow(restartInfo, woken, stillPending, keys);
          scheduleApprovalQueueRecovery();
        } else if (deferredCaller) {
          await publishRestartResumeEvent(deferredCaller.sessionName, restartInfo, {
            kind: "caller",
            snapshot: deferredCaller.snapshot,
            snapshotEligible: deferredCaller.snapshotEligible,
            resumedSessionNames: later.resumed,
          });
        }
      } catch (error) {
        log.error("Deferred orphaned turn recovery failed", { error });
      }
    }, delayMs);
  }

  function orphanedTurnScope() {
    return { currentBootEpoch: input.bootEpoch, windowMs: RESTART_RESUME_WINDOW_MS };
  }

  function orphanedTurnDeps(restartInfo: RestartReasonInfo | undefined): OrphanedRestartTurnDeps {
    return {
      ...createLedgerOrphanedRestartTurnDeps(input.bootEpoch ?? "", {
        now: input.now,
        runMetadata: { restartEpoch: restartInfo?.restartEpoch ?? null },
      }),
      updatePredecessorPid: restartInfo?.updatePredecessorPid,
      updateState: (attempt) =>
        !restartInfo?.updatePredecessorPid &&
        reserved.has(attempt.sessionKey) &&
        hasOpenTurnApprovalForSession(attempt.sessionKey, Date.now())
          ? "held"
          : updateAttemptState(attempt, restartInfo?.updatePredecessorPid, restartInfo?.restartEpoch),
      hasDelivery: dbHasDaemonRestartResumeDelivery,
      resolveSessionName: resolveOrphanedTurnSessionNameFromStore,
      isTerminalTaskSession: (sessionName, taskId) =>
        shouldSkipRestartResumeForTerminalTaskSession(
          sessionName,
          taskId
            ? ({ metadata: { currentTaskBarrierTaskId: taskId } } as unknown as DaemonRestartSessionSnapshotRecord)
            : undefined,
        ),
      deliver: (input) => (restartInfo ? deliverOrphanedRestartTurn(restartInfo, input) : Promise.resolve(false)),
    };
  }

  async function recoverOrphanedRestartTurnsNow(restartInfo: RestartReasonInfo): Promise<OrphanedRestartTurnOutcome> {
    try {
      const outcome = await recoverOrphanedRestartTurns(
        { restartEpoch: restartInfo.restartEpoch, ...orphanedTurnScope() },
        orphanedTurnDeps(restartInfo),
      );
      log.info("Orphaned turn recovery finished", {
        restartEpoch: restartInfo.restartEpoch,
        recoveryRunId: outcome.recoveryRunId,
        resumed: outcome.resumed,
        noticed: outcome.noticed,
        skipped: outcome.skipped,
        pending: outcome.pending,
        retryAt: outcome.retryAt,
      });
      return outcome;
    } catch (error) {
      log.error("Orphaned turn recovery failed", { restartEpoch: restartInfo.restartEpoch, error });
      return {
        recoveryRunId: null,
        resumed: [],
        noticed: [],
        skipped: [],
        retryAt: null,
        pending: [],
        pendingSessionKeys: [],
      };
    }
  }

  async function deliverOrphanedRestartTurn(
    restartInfo: RestartReasonInfo,
    input: Parameters<OrphanedRestartTurnDeps["deliver"]>[0],
  ): Promise<boolean> {
    const { verdict, sessionName } = input;
    const attempt = verdict.attempt;
    const payload = buildOrphanedRestartTurnInput({
      restartEpoch: restartInfo.restartEpoch,
      reason: restartInfo.reason,
      plannedUpdate: Boolean(restartInfo.updatePredecessorPid),
      verdict,
    });
    const deliveryKind = verdict.kind === "resume" ? "resume" : "notice";
    const decisionReason = verdict.kind === "resume" ? "verify_continue" : verdict.fenceReason;
    const context = {
      restartEpoch: restartInfo.restartEpoch,
      sessionName,
      sessionKey: attempt.sessionKey,
      attemptId: attempt.attemptId,
      deliveryKind,
      decisionReason,
    };
    // A notice never hydrates work. Its attempt claim is its own receipt
    // when the session ledger still belongs to an independent queue.
    const separateNotice =
      restartInfo.updatePredecessorPid &&
      verdict.kind === "notice" &&
      hasUpdateNoticeSuccessor(restartInfo.restartEpoch, attempt);
    // Record the delivery before publishing: the attempt is already claimed, so
    // this event is at most once; marking first also keeps the snapshot path from
    // publishing a second event for the session when the record could not be
    // written after a publish.
    try {
      if (!separateNotice)
        dbMarkDaemonRestartResumeDelivered({
          restartEpoch: restartInfo.restartEpoch,
          sessionKey: attempt.sessionKey,
          sessionName,
          deliveryKind,
          decisionReason,
        });
    } catch (error) {
      log.error("Could not record the orphaned turn restart event; not publishing it", { ...context, error });
      return false;
    }
    try {
      log.info("Publishing orphaned turn restart event", context);
      await publishSessionPrompt(sessionName, payload);
    } catch (error) {
      log.error("Failed to publish orphaned turn restart event", { ...context, error });
      return false;
    }
    return true;
  }

  function resolveFallbackRestartSessionName(): string | undefined {
    const defaultAgent = dbGetSetting("defaultAgent") || "main";
    const fallbackSession = getMainSession(defaultAgent);
    return fallbackSession?.name ?? defaultAgent;
  }

  function resolveRestartSessionKey(sessionName: string): string {
    const session = getSessionByName(sessionName) ?? getSession(sessionName);
    return session?.sessionKey ?? sessionName;
  }

  function findRestartSnapshotForSession(
    snapshots: DaemonRestartSessionSnapshotRecord[],
    sessionName: string,
  ): DaemonRestartSessionSnapshotRecord | undefined {
    const sessionKey = resolveRestartSessionKey(sessionName);
    return snapshots.find((snapshot) => snapshot.sessionName === sessionName || snapshot.sessionKey === sessionKey);
  }

  // One worker owns queue release, ordinary notices and native task retries.
  // In particular no task timer can race a publish awaiting its receipt.
  let scheduled = false;
  let requested = false;
  let delay = 5000;
  function scheduleApprovalQueueRecovery(): void {
    if (scheduled) {
      requested = true;
      return;
    }
    scheduled = true;
    schedule(async () => {
      requested = false;
      let retry = false;
      try {
        const failed = new Set<string>();
        const skipped = new Set<string>();
        retry = await revisitApprovalQueues(async (snapshot) => {
          try {
            const delivered = await publishRestartResumeEvent(
              snapshot.sessionName,
              {
                restartEpoch: snapshot.restartEpoch,
                createdAt: snapshot.stoppedAt,
                reason: "supervised_restart",
              },
              { kind: "active", snapshot, deferredQueue: true },
            );
            if (delivered) releasedSessions.add(snapshot.sessionKey);
            else if (!hasOpenTurnApprovalForSession(snapshot.sessionKey, Date.now()))
              skipped.add(snapshot.restartEpoch + ":" + snapshot.sessionKey);
            return delivered;
          } catch (error) {
            failed.add(snapshot.sessionKey);
            log.error("Deferred update queue unavailable", { sessionKey: snapshot.sessionKey, error });
            return false;
          }
        });
        retry ||= failed.size > 0;
        for (const [key, send] of delayedNotices) {
          if (failed.has(key) || hasOpenTurnApprovalForSession(key, Date.now())) continue;
          if (await send()) releasedSessions.add(key);
          delayedNotices.delete(key);
        }
        if (taskRestart && waitingTasks.size) {
          const keys = new Set(waitingTasks);
          waitingTasks.clear();
          await recoverLostBackgroundTasksNow(taskRestart, new Set(), undefined, keys, skipped);
        }
      } catch (error) {
        log.error("Failed to revisit deferred update queues", { error });
        retry = true;
      } finally {
        scheduled = false;
        if (retry || requested || waitingTasks.size || delayedNotices.size) {
          delay = requested ? 5000 : Math.min(delay * 2, 60000);
          scheduleApprovalQueueRecovery();
        }
      }
    }, delay);
  }

  async function publishRestartResumeEvent(
    sessionName: string,
    restartInfo: RestartReasonInfo,
    options: {
      kind: "caller" | "active";
      deferredQueue?: boolean;
      snapshot?: DaemonRestartSessionSnapshotRecord;
      snapshotEligible?: boolean;
      resumedSessionNames?: string[];
    } = { kind: "active" },
  ): Promise<boolean> {
    const updatePid = restartInfo.updatePredecessorPid;
    const plannedUpdate = Boolean(updatePid || options.deferredQueue);
    const taskId = options.snapshot?.metadata?.currentTaskBarrierTaskId;
    const snapshot = options.snapshot;
    const key = snapshot?.sessionKey ?? resolveRestartSessionKey(sessionName);
    if (!plannedUpdate && reserved.has(key) && hasOpenTurnApprovalForSession(key, Date.now())) {
      const owner = getSession(key);
      delayedNotices.set(key, async () => {
        const live = getSession(key);
        if (
          !owner ||
          !live ||
          live.name !== sessionName ||
          live.agentId !== owner.agentId ||
          (live.ephemeral && live.expiresAt && live.expiresAt <= Date.now()) ||
          Date.now() - restartInfo.createdAt > RESTART_RESUME_WINDOW_MS
        )
          return false;
        return publishRestartResumeEvent(sessionName, restartInfo, options);
      });
      return false;
    }
    const outcome = await deliverDaemonRestartSessionEvent(
      {
        restartEpoch: restartInfo.restartEpoch,
        reason: restartInfo.reason,
        sessionName,
        plannedUpdate,
        updateHeld: Boolean(
          updatePid && snapshot && hasUpdateWait(snapshot.sessionKey, typeof taskId === "string" ? taskId : null),
        ),
        sessionKey: key,
        kind: options.kind,
        snapshot: options.snapshot,
        snapshotEligible: options.snapshotEligible,
        resumedSessionNames: options.resumedSessionNames,
      },
      {
        hasDelivery: dbHasDaemonRestartResumeDelivery,
        markDelivered: dbMarkDaemonRestartResumeDelivered,
        publish: plannedUpdate
          ? (name, payload) =>
              publishSessionPrompt(name, payload, {
                messageId: `update:${restartInfo.restartEpoch}:${snapshot!.sessionKey}`,
              })
          : publishSessionPrompt,
        isTerminalTaskSession: shouldSkipRestartResumeForTerminalTaskSession,
        resolveSource: resolveRestartResumeSource,
        updateSessionMatches,
        bindUpdateCohort,
        judgeInterruptedAttempt: ({ attemptId }) =>
          updatePid && snapshot
            ? judgeUpdateSnapshotAttempt(snapshot, attemptId, updatePid)
            : judgeRestartInterruptedAttempt(getRuntimeTurnAttempt(attemptId), {
                hasLaterAttempt: hasLaterRuntimeTurnAttempt,
              }),
      },
    );
    if (options.deferredQueue && outcome.status === "failed") throw new Error("Deferred update queue publish failed");
    return outcome.status === "delivered";
  }

  function resolveRestartResumeSource(snapshot?: DaemonRestartSessionSnapshotRecord): MessageTarget | undefined {
    const currentSource = asRecord(snapshot?.metadata?.currentSource);
    if (!currentSource) {
      return undefined;
    }
    return normalizeRestartResumeSource(currentSource);
  }

  function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  }

  function shouldSkipRestartResumeForTerminalTaskSession(
    sessionName: string,
    snapshot?: DaemonRestartSessionSnapshotRecord,
  ): boolean {
    const taskId =
      getRestartSnapshotTaskBarrierTaskId(snapshot) ?? inferTaskIdFromDedicatedTaskSessionName(sessionName);
    if (!taskId && !isDedicatedTaskSessionName(sessionName)) {
      return false;
    }
    return !dbHasActiveAssignedTaskForSession(sessionName, taskId);
  }

  function getRestartSnapshotTaskBarrierTaskId(snapshot?: DaemonRestartSessionSnapshotRecord): string | null {
    const value = snapshot?.metadata?.currentTaskBarrierTaskId;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  }

  function isDedicatedTaskSessionName(sessionName: string): boolean {
    return /^task-[A-Za-z0-9_-]+-work(?:$|[:/])/.test(sessionName);
  }

  function inferTaskIdFromDedicatedTaskSessionName(sessionName: string): string | null {
    if (!isDedicatedTaskSessionName(sessionName)) return null;
    const workIndex = sessionName.indexOf("-work");
    if (workIndex <= 0) return null;
    const taskId = sessionName.slice(0, workIndex);
    return taskId.startsWith("task-") ? taskId : null;
  }

  await notifyRestartReason();
  scheduleApprovalQueueRecovery();
}
