import { DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS } from "./background-work.js";
import { newRestartEpoch } from "./restart-checkpoint.js";
import { logger } from "../utils/logger.js";
import type { publishSessionPrompt as publishPrompt } from "../omni/session-stream.js";
import { resolveBootRestartReason } from "./restart-reason.js";
import {
  dbGetSetting,
  dbFinishOrphanReservation,
  dbCommitRestartAck,
  dbConfirmRestartPublication,
  dbFinishWithdrawnPublication,
  dbReconcileRestartPublication,
  dbListPendingRestartAcks,
  dbSavePendingRestartAck,
  dbHasRestartOrphanPublication,
  dbSettleRestartOrphanPublications,
  type PendingRestartAck,
  dbUpdateApprovalObservations,
  dbListDeferredUpdateQueues,
  RESTART_RESUME_WINDOW_MS,
  dbGetDaemonRestartSessionSnapshot,
  dbHasDaemonRestartResumeDelivery,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbMarkDaemonRestartResumeDelivered,
  dbUpsertDaemonRestartEpoch,
  type DaemonRestartSessionSnapshotRecord,
} from "../router/router-db.js";
import { getMainSession, getUnexpiredSession, getSession, getSessionByName } from "../router/sessions.js";
import type { MessageTarget } from "./message-types.js";
import { hasOpenTurnApprovalForSession } from "../approval/store.js";
import { deliverDaemonRestartSessionEvent, normalizeRestartResumeSource } from "./daemon-restart-resume.js";
import { notifyExpiredRetainedMessages } from "./retained-request-expiry.js";
import type { RuntimeUserMessage } from "./host-session.js";
import { nats } from "../nats.js";
import {
  type RuntimeTurnAttemptRecord,
  getRuntimeBootEpoch,
  resolveUpdateBootEpoch,
  getRuntimeTurnAttempt,
  hasLaterRuntimeTurnAttempt,
} from "./crash-recovery-store.js";
import {
  reportRestartTasks,
  createStoreLostBackgroundTaskDeps,
  recoverLostBackgroundTasks,
  tasksOwnedBy,
} from "./restart-background-tasks.js";
import {
  buildOrphanedRestartTurnInput,
  classifyOrphanedRestartPublishFailure,
  isLaterAttempt,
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
  predecessorStartedAt?: number;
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
  /** The restarts the dispatcher's in-memory inputs of a session still owe (`restartEpochsOwedInMemory`). */
  liveRestartEpochsOwed?: (sessionKey: string) => string[];
}) {
  const publishSessionPrompt = input.publish;
  const predecessorEpoch = input.reason?.updatePredecessorPid
    ? resolveUpdateBootEpoch(input.reason.updatePredecessorPid, input.bootEpoch, input.reason.predecessorStartedAt)
    : undefined;
  const observed = dbUpdateApprovalObservations();
  const unconfirmed = new Set<string>();
  const leased = new Map<string, Pick<RuntimeTurnAttemptRecord, "attemptId" | "agentId" | "startedAt">>();
  const taskStore = createStoreLostBackgroundTaskDeps(publishSessionPrompt);
  function protectedApproval(key: string) {
    const at = observed.get(key);
    return at !== undefined && hasOpenTurnApprovalForSession(key, Date.now(), at);
  }
  function pendingQueueKeys(skipped?: ReadonlySet<string>) {
    return new Set(
      dbListDeferredUpdateQueues()
        .filter((s) => !skipped?.has(s.restartEpoch + ":" + s.sessionKey))
        .map((s) => s.sessionKey),
    );
  }
  const bootStartedAt = input.bootEpoch ? (getRuntimeBootEpoch(input.bootEpoch)?.startedAt ?? null) : null;
  const pendingAcks = new Set(dbListPendingRestartAcks());
  const acknowledgedHere = new Set<string>();
  const withdrawn = new Set<PendingRestartAck>();
  const witnessedPublications = new WeakSet<PendingRestartAck>();
  const recoveringPublications = Array.from(pendingAcks).some((ack) => ack.awaitingConfirmationSince != null);
  const pendingFor = (key: string) => Array.from(pendingAcks).some((ack) => ack.sessionKey === key);

  function hasDelivery(epoch: string, key: string) {
    return (
      Array.from(pendingAcks).some((a) => a.restartEpoch === epoch && a.sessionKey === key) ||
      dbHasDaemonRestartResumeDelivery(epoch, key)
    );
  }

  const now = input.now ?? Date.now;
  const notifiedExpiredHolds = new Set<string>();
  const refusals = new WeakSet<PendingRestartAck>();
  function observeAcceptance(ack: PendingRestartAck | undefined) {
    if (!ack || ack.awaitingConfirmationSince == null) return;
    witnessedPublications.add(ack);
    try {
      if (dbConfirmRestartPublication(ack.restartEpoch, ack.sessionKey, ack.deliveryKind))
        witnessedPublications.delete(ack);
    } catch (error) {
      log.error("Failed to journal restart publication ACK", { sessionKey: ack.sessionKey, error });
    }
  }
  function commitAck(ack: PendingRestartAck, refuse = refusals.has(ack)) {
    if (refuse) refusals.add(ack);
    if (ack.awaitingConfirmationSince != null) {
      if (witnessedPublications.has(ack)) {
        if (!dbConfirmRestartPublication(ack.restartEpoch, ack.sessionKey, ack.deliveryKind))
          throw new Error("Restart publication reservation missing");
        witnessedPublications.delete(ack);
      }
      const state = ack.publicationWithdrawn
        ? "withdrawn"
        : dbReconcileRestartPublication(
            ack,
            refuse ? "refuse" : now() - ack.awaitingConfirmationSince >= RESTART_RESUME_WINDOW_MS ? "expire" : "poll",
          );
      if (state === "waiting") return false;
      if (state === "withdrawn") {
        pendingAcks.delete(ack);
        if (!refuse) {
          withdrawn.add(ack);
          if (taskRestart) waitingTasks.add(ack.sessionKey);
        }
        if (!refuse)
          log.warn("Withdrew unconfirmed restart publication", {
            restartEpoch: ack.restartEpoch,
            sessionKey: ack.sessionKey,
          });
        return false;
      }
      ack.awaitingConfirmationSince = null;
      ack.deliveredAt = state;
    }
    // A later boot has a wider task cutoff. It may not consume the earlier
    // receipt's tasks, even when its own transaction would succeed.
    for (const prior of pendingAcks) {
      if (prior === ack) break;
      if (prior.sessionKey === ack.sessionKey) return false;
    }
    dbCommitRestartAck(ack, () => {
      if (ack.bootStartedAt !== null)
        reportRestartTasks(
          taskStore,
          ack.bootStartedAt,
          ack.sessionKey,
          ack.agentId,
          ack.restartEpoch,
          ack.sessionName,
          new Set(
            Array.from(withdrawn)
              .filter((prior) => prior.sessionKey === ack.sessionKey && prior.agentId === ack.agentId)
              .flatMap(withdrawnTasks)
              .map((task) => task.taskId),
          ),
        );
    });
    pendingAcks.delete(ack);
    return true;
  }

  function recordAcknowledgement(receipt: Omit<PendingRestartAck, "bootStartedAt" | "deliveredAt">) {
    const ack = { ...receipt, bootStartedAt, deliveredAt: Date.now() };
    acknowledgedHere.add(ack.sessionKey);
    pendingAcks.add(ack);
    // Journal before the transaction so a process exit immediately after
    // rollback still leaves the next boot a write-only repair.
    try {
      dbSavePendingRestartAck(ack);
    } catch (error) {
      log.error("Restart ACK retained in memory only", { sessionKey: ack.sessionKey, error });
    }
    if (!commitAck(ack)) throw new Error("Restart receipt is waiting for an earlier ACK for this session");
  }

  function repairAcknowledgements() {
    for (const ack of pendingAcks) {
      try {
        commitAck(ack);
      } catch (error) {
        log.error("Restart ACK still pending", { restartEpoch: ack.restartEpoch, sessionKey: ack.sessionKey, error });
      }
    }
  }
  const delayedNotices = new Map<string, () => Promise<boolean>>();
  // Separate orphan notices can wake a session without owning its queue receipt.
  const wokenByRestart = new Set<string>();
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
      if (!recoveringPublications && !hasOrphanedRestartTurns(orphanedTurnScope(), orphanedTurnDeps(undefined))) {
        log.info(
          "First boot: no restart reason, no main session and no interrupted turns; skipping the restart notice",
        );
        return;
      }
      restartInfo = { reason: "supervised_restart", restartEpoch: newRestartEpoch(), createdAt: Date.now() };
    }

    taskRestart = restartInfo;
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
    // An orphan publish can release a name and a different session can take
    // it before the ACK. Bind the caller before the first await.
    const callerSessionName = recoverOnly
      ? undefined
      : (restartInfo.sessionName ?? resolveFallbackRestartSessionName());
    const callerSessionKey = callerSessionName ? resolveRestartSessionKey(callerSessionName) : undefined;
    const callerOwner = callerSessionKey ? getSession(callerSessionKey) : null;
    const orphaned = await recoverOrphanedRestartTurnsNow(restartInfo);
    for (const key of orphaned.deliveredSessionKeys) wokenByRestart.add(key);
    if (recoverOnly) {
      await recoverLostBackgroundTasksNow(restartInfo, new Set(orphaned.pendingSessionKeys));
      scheduleDeferredOrphanedTurnRecovery(restartInfo, orphaned, undefined);
      return;
    }

    const snapshots = dbListEligibleDaemonRestartSessionSnapshots({
      restartEpoch: restartInfo.restartEpoch,
      now: Date.now(),
      windowMs: RESTART_RESUME_WINDOW_MS,
    });

    log.info("Delivering daemon restart events", {
      restartEpoch: restartInfo.restartEpoch,
      restartReason: restartInfo.reason,
      callerSessionName: callerSessionName ?? null,
      eligibleSnapshots: snapshots.length,
    });
    const eligibleCallerSnapshot = snapshots.find((snapshot) => snapshot.sessionKey === callerSessionKey);
    const callerSnapshot =
      eligibleCallerSnapshot ??
      (callerSessionKey ? dbGetDaemonRestartSessionSnapshot(restartInfo.restartEpoch, callerSessionKey) : null) ??
      undefined;
    // Capture the owner once, but resolve the transport address again
    // even if this notice has to wait through a second orphan sweep.
    const notifyCaller = async (resumedSessionNames: string[]) => {
      if (!callerSessionName || !callerSessionKey) return;
      if (!restartInfo.updatePredecessorPid && wokenByRestart.has(callerSessionKey)) return;
      let name = callerSessionName;
      if (callerOwner) {
        const live = getUnexpiredSession(callerSessionKey);
        if (
          !live?.name ||
          live.agentId !== callerOwner.agentId ||
          (callerSnapshot && callerSnapshot.agentId !== live.agentId)
        )
          return;
        name = live.name;
      } else if (getSessionByName(name) || getSession(name)) {
        // A previously unresolved fallback cannot adopt a new owner.
        return;
      }
      if (
        await publishRestartResumeEvent(name, restartInfo, {
          kind: "caller",
          snapshot: callerSnapshot,
          snapshotEligible: !callerSnapshot || Boolean(eligibleCallerSnapshot),
          resumedSessionNames,
        })
      )
        wokenByRestart.add(callerSessionKey);
    };
    // A caller whose own interrupted turn waits for the previous boot's lease is
    // resumed by the deferred pass; a notice now would record a delivery for it
    // and tell it to stop, so its notice waits for that pass instead.
    const callerAwaitsRecovery = Boolean(callerSessionKey && orphaned.pendingSessionKeys.includes(callerSessionKey));
    if (!callerAwaitsRecovery) await notifyCaller([...orphaned.resumed, ...orphaned.pending]);

    for (const snapshot of snapshots) {
      // The deferred claim owns the matching snapshot as well. Publishing its
      // successors now would fence out the verification after lease expiry.
      if (restartInfo.updatePredecessorPid && orphaned.pendingSessionKeys.includes(snapshot.sessionKey)) continue;
      if (eligibleCallerSnapshot?.sessionKey === snapshot.sessionKey) {
        continue;
      }
      if (await publishRestartResumeEvent(snapshot.sessionName, restartInfo, { kind: "active", snapshot })) {
        wokenByRestart.add(snapshot.sessionKey);
      }
    }

    await recoverLostBackgroundTasksNow(restartInfo, new Set(orphaned.pendingSessionKeys));

    scheduleDeferredOrphanedTurnRecovery(restartInfo, orphaned, callerAwaitsRecovery ? notifyCaller : undefined);
  }

  function withdrawnTasks(ack: PendingRestartAck) {
    const before = ack.bootStartedAt;
    if (before === null) return [];
    // The persisted owner, never the fallback executor that recorded the start (B5 of #1500).
    return tasksOwnedBy(
      taskStore.listOpenTasks({
        since: before - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS,
        before,
        sessionKey: ack.sessionKey,
      }),
      ack.agentId,
    );
  }

  /** Wake sessions whose native background task died with the previous process (never throws). */
  async function recoverLostBackgroundTasksNow(
    restartInfo: RestartReasonInfo,
    deferredSessionKeys?: ReadonlySet<string>,
    onlySessionKeys?: ReadonlySet<string>,
    skippedQueues?: ReadonlySet<string>,
  ): Promise<void> {
    try {
      if (bootStartedAt === null) {
        // Without this boot's start we cannot tell the dead process's tasks from this one's.
        log.warn("Skipping lost background task recovery: current boot epoch unknown", {
          restartEpoch: restartInfo.restartEpoch,
        });
        return;
      }
      const queued = pendingQueueKeys(skippedQueues);
      const outcome = await recoverLostBackgroundTasks(
        {
          restartEpoch: restartInfo.restartEpoch,
          reason: restartInfo.reason,
          bootStartedAt,
          retainedTasks: Array.from(withdrawn).flatMap(withdrawnTasks),
          excludeSessionKeys: new Set(
            [...wokenByRestart].filter(
              (key) => ![...withdrawn].some((ack) => ack.sessionKey === key && withdrawnTasks(ack).length),
            ),
          ),
          // The transaction owns task attribution, even while its retry is pending.
          deferredSessionKeys: new Set([...(deferredSessionKeys ?? []), ...unconfirmed, ...acknowledgedHere]),
          onlySessionKeys,
          hasPendingAck: pendingFor,
          holdForApproval: (key) =>
            delayedNotices.has(key) ||
            queued.has(key) ||
            protectedApproval(key) ||
            (!!restartInfo.updatePredecessorPid && hasOpenTurnApprovalForSession(key, Date.now())),
        },
        taskStore,
      );
      for (const notice of withdrawn) {
        if (withdrawnTasks(notice).length) continue;
        dbFinishWithdrawnPublication(notice);
        withdrawn.delete(notice);
      }
      for (const { sessionKey, reason } of outcome.skipped) {
        if (reason === "approval_pending" || reason === "ack_pending") waitingTasks.add(sessionKey);
        // A refused native wake for a withdrawn cohort with open tasks retries in this worker.
        // Inside this worker the wake keeps its message ID; a later boot uses its own epoch.
        else if (
          reason === "publish_failed" &&
          [...withdrawn].some((ack) => ack.sessionKey === sessionKey && withdrawnTasks(ack).length)
        )
          waitingTasks.add(sessionKey);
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
    deferredCaller?: (resumed: string[]) => Promise<void>,
  ): void {
    if (orphaned.retryAt === null) return;
    const delayMs = Math.max(0, orphaned.retryAt - (input.now ?? Date.now)()) + ORPHANED_TURN_RETRY_MARGIN_MS;
    log.info("Deferring orphaned turn recovery until the previous boot lease expires", {
      delayMs,
      pending: orphaned.pending,
      callerDeferred: Boolean(deferredCaller),
    });
    schedule(async () => {
      try {
        const later = await recoverOrphanedRestartTurnsNow(restartInfo);
        const keys = new Set(orphaned.pendingSessionKeys);
        for (const key of later.deliveredSessionKeys) wokenByRestart.add(key);
        const stillPending = new Set(later.pendingSessionKeys);
        if (restartInfo.updatePredecessorPid) {
          const notified = await revisitUpdateSnapshots({
            restartEpoch: restartInfo.restartEpoch,
            windowMs: RESTART_RESUME_WINDOW_MS,
            deferred: keys,
            stillPending,
            publish: (snapshot) =>
              publishRestartResumeEvent(snapshot.sessionName, restartInfo, { kind: "active", snapshot }),
          });
          for (const key of notified) wokenByRestart.add(key);
        } else if (deferredCaller) {
          await deferredCaller(later.resumed);
        }
        await recoverLostBackgroundTasksNow(restartInfo, stillPending, keys);
      } catch (error) {
        log.error("Deferred orphaned turn recovery failed", { error });
      } finally {
        // The first poll may already have gone idle before this lease expired.
        if (restartInfo.updatePredecessorPid || waitingTasks.size || delayedNotices.size || pendingAcks.size)
          scheduleApprovalQueueRecovery();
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
      updatePredecessorBootEpoch: predecessorEpoch,
      observeLease(attempt) {
        const prior = leased.get(attempt.sessionKey);
        if (!prior || isLaterAttempt(attempt, prior)) {
          const { attemptId, agentId, startedAt } = attempt;
          leased.set(attempt.sessionKey, { attemptId, agentId, startedAt });
        }
      },
      hasBoundPublication: dbHasRestartOrphanPublication,
      updateState: (attempt) =>
        !restartInfo?.updatePredecessorPid && protectedApproval(attempt.sessionKey)
          ? "held"
          : updateAttemptState(attempt, restartInfo?.updatePredecessorPid, restartInfo?.restartEpoch, predecessorEpoch),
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

  // A receipt can precede the lease fence, or arrive after it in a later
  // process. This pass only accounts for settled attempts. It cannot publish.
  function settleOrphanPublications() {
    const owner = input.bootEpoch;
    if (!owner || predecessorEpoch === null) return;
    dbSettleRestartOrphanPublications(
      now(),
      predecessorEpoch,
      ({ attemptId, restartEpoch, outcome }) => {
        const attempt = getRuntimeTurnAttempt(attemptId);
        if (!attempt || attempt.bootEpoch === owner) return;
        const ledger = createLedgerOrphanedRestartTurnDeps(owner, { now, runMetadata: { restartEpoch } });
        const { recoveryRunId } = ledger.startRecoveryRun();
        const delivered = outcome === "confirmed";
        const reasonCode = delivered ? "restart_event_delivered" : "restart_publication_withdrawn";
        ledger.recordCandidate({
          recoveryRunId,
          attempt,
          decision: delivered ? "ignore_stale" : "reconcile_interrupted",
          reasonCode,
          action: "none",
        });
        const claim = ledger.claimCandidate({ recoveryRunId, attempt });
        if (claim)
          ledger.completeClaim({
            claimId: claim.claimId,
            status: delivered ? "applied" : "failed",
            result: { action: "none", reasonCode, delivered, restartEpoch },
          });
        ledger.completeRecoveryRun({ recoveryRunId, summary: { restartEpoch, attemptId, outcome } });
      },
      (error, attemptId) => {
        log.error("Failed to settle bound restart publication", { error, attemptId });
        scheduleApprovalQueueRecovery();
      },
    );
  }

  async function recoverOrphanedRestartTurnsNow(restartInfo: RestartReasonInfo): Promise<OrphanedRestartTurnOutcome> {
    try {
      const outcome = await recoverOrphanedRestartTurns(
        { restartEpoch: restartInfo.restartEpoch, ...orphanedTurnScope() },
        orphanedTurnDeps(restartInfo),
      );
      try {
        settleOrphanPublications();
      } catch (error) {
        log.error("Could not settle restart publication claims", { error });
        scheduleApprovalQueueRecovery();
      }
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
        deliveredSessionKeys: [],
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
  ): Promise<boolean | "uncertain"> {
    const { verdict, sessionName } = input;
    const attempt = verdict.attempt;
    const payload = buildOrphanedRestartTurnInput({
      restartEpoch: restartInfo.restartEpoch,
      reason: restartInfo.reason,
      plannedUpdate: Boolean(restartInfo.updatePredecessorPid),
      verdict,
    });
    if (!payload._daemonRestartResume || !attempt.agentId) return false;
    payload._daemonRestartResume.destinationAgentId = attempt.agentId;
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
    // Ordinary orphan sends need the same durable wait as an ordinary
    // snapshot. The claim owns the send even if transport never responds.
    if (!restartInfo.updatePredecessorPid) {
      const meta = payload._daemonRestartResume;

      const ack: PendingRestartAck = {
        ...context,
        agentId: attempt.agentId,
        bootStartedAt,
        deliveredAt: 0,
        orphan: true,
        deliveryKind,
        awaitingConfirmationSince: now(),
      };
      try {
        dbSavePendingRestartAck(ack);
      } catch (error) {
        log.error("Cannot reserve ordinary orphan before publication", { ...context, error });
        return false;
      }
      pendingAcks.add(ack);
      meta.reservationOwner = attempt.agentId;
      try {
        await publishSessionPrompt(sessionName, payload, {
          messageId: "orphan:" + attempt.attemptId,
          repeatable: true,
          onAck: () => observeAcceptance(ack),
        });
      } catch (error) {
        const refused = (error as { mayHaveRun?: boolean } | null)?.mayHaveRun === false;
        log.warn("Orphan transport did not return acceptance", { ...context, refused, error });
        try {
          commitAck(ack, refused);
        } catch (repairError) {
          log.error("Orphan publication awaits reconciliation", { ...context, error: repairError });
        }
        // Settlement can wait behind an older receipt or fail after the
        // consumer confirmed admission. Only the witness proves acceptance.
        if (ack.awaitingConfirmationSince == null || witnessedPublications.has(ack)) return true;
        return classifyOrphanedRestartPublishFailure(error);
      }
      observeAcceptance(ack);
      try {
        commitAck(ack);
      } catch (error) {
        log.error("Accepted orphan awaits receipt repair", { ...context, error });
      }
      return true;
    }
    // Record the delivery before publishing: the attempt is already claimed, so
    // this event is at most once; marking first also keeps the snapshot path from
    // publishing a second event for the session when the record could not be
    // written after a publish.
    try {
      if (
        !separateNotice &&
        !dbMarkDaemonRestartResumeDelivered({
          restartEpoch: restartInfo.restartEpoch,
          sessionKey: attempt.sessionKey,
          sessionName,
          deliveryKind,
          decisionReason: "orphan_reserved",
        })
      )
        return false;
    } catch (error) {
      log.error("Could not record the orphaned turn restart event; not publishing it", { ...context, error });
      return false;
    }
    try {
      log.info("Publishing orphaned turn restart event", context);
      await publishSessionPrompt(sessionName, payload, { messageId: "orphan:" + attempt.attemptId, repeatable: true });
    } catch (error) {
      // The transport retries lost ACKs under one ID. Never submit the
      // claimed turn again or turn its uncertain outcome into a receipt.
      const uncertain = (error as { mayHaveRun?: boolean } | null)?.mayHaveRun !== false;
      if (uncertain) unconfirmed.add(attempt.sessionKey);
      if (!separateNotice)
        dbFinishOrphanReservation(
          restartInfo.restartEpoch,
          attempt.sessionKey,
          uncertain ? "orphan_unknown" : "orphan_unsent",
        );
      log.error("Failed to publish orphaned turn restart event", { ...context, error });
      return classifyOrphanedRestartPublishFailure(error);
    }
    if (!separateNotice) {
      try {
        recordAcknowledgement({
          restartEpoch: restartInfo.restartEpoch,
          sessionKey: attempt.sessionKey,
          sessionName,
          agentId: attempt.agentId ?? null,
          deliveryKind,
          decisionReason,
          orphan: true,
        });
      } catch (error) {
        log.error("Could not finalize acknowledged orphan reservation", { ...context, error });
      }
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
        repairAcknowledgements();
        settleOrphanPublications();
        const failed = new Set<string>();
        const skipped = new Set<string>();
        retry = await revisitApprovalQueues(async (snapshot) => {
          if (pendingFor(snapshot.sessionKey)) return false;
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
            if (
              !delivered &&
              !pendingFor(snapshot.sessionKey) &&
              !hasOpenTurnApprovalForSession(snapshot.sessionKey, Date.now())
            )
              skipped.add(snapshot.restartEpoch + ":" + snapshot.sessionKey);
            return delivered;
          } catch (error) {
            failed.add(snapshot.sessionKey);
            log.error("Deferred update queue unavailable", { sessionKey: snapshot.sessionKey, error });
            return false;
          }
        });
        retry ||= failed.size > 0;
        // An approval skipped earlier in this pass can settle while a
        // different session publishes. Its queue still precedes the notice.
        const pending = pendingQueueKeys(skipped);
        for (const [key, send] of delayedNotices) {
          if (pendingFor(key) || pending.has(key) || failed.has(key) || hasOpenTurnApprovalForSession(key, Date.now()))
            continue;
          try {
            await send();
            delayedNotices.delete(key);
          } catch (error) {
            log.warn("Deferred restart notice unavailable", { sessionKey: key, error });
          }
        }
        if (taskRestart && waitingTasks.size) {
          const keys = new Set(waitingTasks);
          waitingTasks.clear();
          await recoverLostBackgroundTasksNow(taskRestart, undefined, keys, skipped);
        }
      } catch (error) {
        log.error("Failed to revisit deferred update queues", { error });
        retry = true;
      } finally {
        scheduled = false;
        if (retry || requested || waitingTasks.size || delayedNotices.size || pendingAcks.size) {
          delay = requested ? 5000 : Math.min(delay * 2, 60000);
          scheduleApprovalQueueRecovery();
        } else delay = 5000;
      }
    }, delay);
  }

  async function publishRestartResumeEvent(
    sessionName: string,
    restartInfo: RestartReasonInfo,
    options: {
      kind: "caller" | "active";
      deferredQueue?: boolean;
      delayedNotice?: boolean;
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
    if (!plannedUpdate && !options.delayedNotice && (protectedApproval(key) || pendingQueueKeys().has(key))) {
      const owner = getSession(key);
      delayedNotices.set(key, async () => {
        const live = getUnexpiredSession(key);
        if (
          !owner ||
          !live ||
          !live.name ||
          (options.kind !== "caller" && live.name !== sessionName) ||
          live.agentId !== owner.agentId ||
          Date.now() - restartInfo.createdAt > RESTART_RESUME_WINDOW_MS
        )
          return false;
        return publishRestartResumeEvent(live.name, restartInfo, { ...options, delayedNotice: true });
      });
      return false;
    }
    if (!plannedUpdate && snapshot) {
      // Both the caller and previous members of the fan-out may have yielded.
      const live = getUnexpiredSession(key);
      if (
        !live ||
        live.agentId !== snapshot.agentId ||
        live.name !== sessionName ||
        resolveRestartSessionKey(sessionName) !== key
      ) {
        const reason = !live
          ? "missing_or_expired"
          : live.agentId !== snapshot.agentId
            ? "owner_changed"
            : "session_key_mismatch";
        log.info("Skipping stale ordinary restart snapshot", {
          restartEpoch: restartInfo.restartEpoch,
          sessionKey: key,
          reason,
        });
        return false;
      }
    }
    const agentId = snapshot?.agentId ?? getSession(key)?.agentId ?? null;
    let reservation: PendingRestartAck | undefined;
    const epoch = restartInfo.restartEpoch;
    const onPublicationAck = () => observeAcceptance(reservation);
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
        // Follow a renamed caller for its independent notice only. A queue
        // or continuation captured at the old address is never transferred.
        snapshot:
          !plannedUpdate && options.kind === "caller" && snapshot?.sessionName !== sessionName ? undefined : snapshot,
        snapshotEligible: options.snapshotEligible,
        resumedSessionNames: options.resumedSessionNames,
      },
      {
        hasDelivery,
        // A restart event can be queued behind an earlier boot's
        // receipt. Persist its own cutoff before this process can exit.
        reloadEligible: () =>
          dbListEligibleDaemonRestartSessionSnapshots({
            restartEpoch: epoch,
            windowMs: RESTART_RESUME_WINDOW_MS,
          }).find((row) => row.sessionKey === snapshot?.sessionKey),
        markDelivered: (receipt) => {
          // A loop notice beside a queued successor is receipted on the
          // snapshot only. It never consumes the session's queue receipt.
          if (receipt.separateNoticeAttemptId) return dbMarkDaemonRestartResumeDelivered(receipt);
          if (!reservation) return recordAcknowledgement({ ...receipt, agentId, orphan: false });
          witnessedPublications.add(reservation);
          if (receipt.pendingNoticeAttemptId) reservation.pendingNoticeAttemptId = receipt.pendingNoticeAttemptId;
          if (!commitAck(reservation)) throw new Error("Restart publication awaiting receipt repair");
        },
        publish: async (name, payload, decisionReason, publication) => {
          const meta = payload._daemonRestartResume;
          if (!meta || !agentId) throw Object.assign(new Error("Missing restart destination"), { mayHaveRun: false });
          meta.destinationAgentId = agentId;
          if (!plannedUpdate && snapshot) {
            // Recheck the destination before every ordinary submission, including a
            // retried separate notice: the session can expire or move while an
            // earlier publication waits in transport (B19).
            const live = getUnexpiredSession(key);
            if (!live || live.agentId !== agentId || live.name !== name || resolveRestartSessionKey(name) !== key) {
              log.info("Skipping ordinary restart publication for a stale destination", {
                restartEpoch: epoch,
                sessionKey: key,
                reason: !live
                  ? "missing_or_expired"
                  : live.agentId !== agentId
                    ? "owner_changed"
                    : "session_key_mismatch",
              });
              throw Object.assign(new Error("Restart destination is no longer valid"), { mayHaveRun: false });
            }
          }
          if (publication?.separateNotice) {
            // Its stable ID makes a retry safe; the snapshot records it.
            await publishSessionPrompt(name, payload, { messageId: publication.messageId, repeatable: true });
            return;
          }
          if (!plannedUpdate || options.deferredQueue) {
            const pending: PendingRestartAck = {
              restartEpoch: epoch,
              sessionKey: key,
              sessionName: name,
              agentId,
              bootStartedAt,
              deliveryKind: meta.noticeOnly ? "notice" : "resume",
              decisionReason,
              deliveredAt: 0,
              orphan: false,
              awaitingConfirmationSince: now(),
            };
            // Commit the intent before the broker can deliver to a faster consumer.
            try {
              const attempt = plannedUpdate ? undefined : leased.get(key);
              dbSavePendingRestartAck(pending, attempt && attempt.agentId === agentId ? attempt.attemptId : undefined);
            } catch (error) {
              throw Object.assign(new Error("Cannot reserve restart publication", { cause: error }), {
                mayHaveRun: false,
              });
            }
            reservation = pending;
            pendingAcks.add(pending);
            meta.reservationOwner = agentId;
          }
          const delivery = publication
            ? { messageId: publication.messageId, repeatable: true }
            : plannedUpdate || options.delayedNotice
              ? { messageId: `${plannedUpdate ? "update" : "restart-notice"}:${epoch}:${key}`, repeatable: true }
              : undefined;
          await publishSessionPrompt(name, payload, reservation ? { ...delivery, onAck: onPublicationAck } : delivery);
        },
        now,
        notifyExpiredHolds,
        liveRestartEpochsOwed: input.liveRestartEpochsOwed,
        isTerminalTaskSession: shouldSkipRestartResumeForTerminalTaskSession,
        resolveSource: resolveRestartResumeSource,
        updateSessionMatches,
        bindUpdateCohort,
        judgeInterruptedAttempt: ({ attemptId }) =>
          updatePid && snapshot
            ? judgeUpdateSnapshotAttempt(snapshot, attemptId, updatePid, predecessorEpoch)
            : judgeRestartInterruptedAttempt(getRuntimeTurnAttempt(attemptId), {
                hasLaterAttempt: hasLaterRuntimeTurnAttempt,
              }),
      },
    );
    if (outcome.status === "failed" || (outcome.status === "partial" && outcome.mayHaveRun !== undefined)) {
      if (reservation) {
        if (outcome.mayHaveRun) {
          log.warn("Awaiting restart publication confirmation", { restartEpoch: epoch, sessionKey: key });
          return false;
        }
        try {
          commitAck(reservation, true);
        } catch (error) {
          log.error("Failed to reconcile refused restart publication", { sessionKey: key, error });
          return false;
        }
      }
      if (options.deferredQueue || options.delayedNotice) throw new Error("Deferred restart publication failed");
      if (outcome.mayHaveRun) unconfirmed.add(key);
    }
    return outcome.status === "delivered" || outcome.status === "receipt_pending";
  }

  /** One runtime event per held receipt in this boot; one notice per person's conversation (B26, B27). */
  function notifyExpiredHolds(sessionName: string, expired: RuntimeUserMessage[]): void {
    const fresh = expired.filter((message) => !message.pendingId || !notifiedExpiredHolds.has(message.pendingId));
    for (const message of fresh) if (message.pendingId) notifiedExpiredHolds.add(message.pendingId);
    if (!fresh.length) return;
    void notifyExpiredRetainedMessages(
      (topic, payload) => nats.emit(topic, payload),
      sessionName,
      fresh,
      () => "credential-hold",
    ).catch((error) => log.error("Failed to notify an expired credential hold on restart", { sessionName, error }));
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

  repairAcknowledgements();
  await notifyRestartReason();
  scheduleApprovalQueueRecovery();
}
