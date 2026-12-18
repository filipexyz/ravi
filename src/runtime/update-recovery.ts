import { hasSessionDecisionWait } from "../decisions/store.js";
import { hasOpenTurnApprovalForSession } from "../approval/store.js";
import { listHandoffs } from "../handoffs/store.js";
import {
  dbListDeferredUpdateQueues,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbGetDaemonRestartSessionSnapshot,
  type DaemonRestartSessionSnapshotRecord,
} from "../router/router-db.js";
import { getUnexpiredSession } from "../router/sessions.js";
import {
  getRuntimeBootEpoch,
  holdUpdateAttemptForApproval,
  getRuntimeTurnAttempt,
  listRuntimeTurnAttempts,
  hasLaterRuntimeTurnAttempt,
  type RuntimeTurnAttemptRecord,
} from "./crash-recovery-store.js";
import { readRestartPendingMessages } from "./daemon-restart-resume.js";
import { judgeRestartInterruptedAttempt, type RestartAttemptVerdict } from "./restart-turn-recovery.js";

/** The wake source that owns a wait keeps it. Never acknowledge it here. */
export function hasUpdateWait(sessionKey: string, taskId?: string | null): boolean {
  if (hasOpenTurnApprovalForSession(sessionKey, Date.now())) return true;
  if (listHandoffs({ childSessionKey: sessionKey, limit: 1 }).length) return true;
  return hasSessionDecisionWait(sessionKey, taskId);
}

export function updateAttemptState(
  attempt: RuntimeTurnAttemptRecord,
  predecessorPid: number | undefined,
  restartEpoch?: string,
  predecessorEpoch?: string | null,
): "held" | "planned" | undefined {
  if (attempt.metadata?.approvalHeldAtUpdate) return "held";
  if (predecessorEpoch !== undefined && attempt.bootEpoch !== predecessorEpoch) return undefined;
  if (!predecessorPid || getRuntimeBootEpoch(attempt.bootEpoch)?.pid !== predecessorPid) return undefined;
  if (restartEpoch && attempt.status === "running" && hasOpenTurnApprovalForSession(attempt.sessionKey, Date.now())) {
    holdUpdateAttemptForApproval(attempt, restartEpoch);
    return "held";
  }
  if (restartEpoch) {
    const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, attempt.sessionKey);
    const meta = snapshot?.metadata;
    // The predecessor can die between persisting the stop and terminalizing
    // the attempt. Older dispatchers recorded only the two explicit flags.
    if (
      snapshot &&
      meta?.turnActive &&
      snapshot.agentId === attempt.agentId &&
      snapshot.stoppedAt >= attempt.startedAt &&
      (meta.updateHold ||
        meta.pendingAbort ||
        meta.currentTurnSuperseded ||
        Array.isArray(meta.approvalDeferredExcludeIds))
    ) {
      const id = meta.updateAttemptId ?? meta.crashRecoveryAttemptId;
      if (
        id === attempt.attemptId ||
        (!id &&
          (meta.currentTaskBarrierTaskId ?? null) === attempt.taskBarrierTaskId &&
          (!Array.isArray(meta.currentTurnPendingIds) ||
            !meta.currentTurnPendingIds.length ||
            meta.currentTurnPendingIds.some((pending) => attempt.pendingIds.includes(pending))))
      )
        return "held";
    }
  }
  return hasUpdateWait(attempt.sessionKey, attempt.taskBarrierTaskId) ? ("held" as const) : ("planned" as const);
}

/** A graceful shutdown terminalizes the physical attempt *after* taking the snapshot. */
export function judgeUpdateSnapshotAttempt(
  snapshot: DaemonRestartSessionSnapshotRecord,
  attemptId: string,
  predecessorPid: number,
  predecessorEpoch?: string | null,
): RestartAttemptVerdict {
  const attempt = getRuntimeTurnAttempt(attemptId);
  if (
    !attempt ||
    attempt.sessionKey !== snapshot.sessionKey ||
    attempt.agentId !== snapshot.agentId ||
    attempt.taskBarrierTaskId !== (snapshot.metadata?.currentTaskBarrierTaskId ?? null) ||
    attempt.recoveryClaimId ||
    attempt.status !== "aborted" ||
    attempt.metadata?.terminalReason !== "shutdown_all" ||
    updateAttemptState(attempt, predecessorPid, undefined, predecessorEpoch) !== "planned"
  ) {
    return { kind: "skip", reason: "update_held" };
  }
  return judgeRestartInterruptedAttempt(attempt, { hasLaterAttempt: hasLaterRuntimeTurnAttempt }, true);
}

/**
 * On the update that introduces this policy the outgoing daemon recorded
 * pending ids but no attempt id for a replay-safe turn. A session's newest
 * attempt alone is never a match. Require the entire ordered cohort as well.
 */
export function bindUpdateCohort(snapshot: DaemonRestartSessionSnapshotRecord): string | undefined {
  const ids = snapshot.metadata?.currentTurnPendingIds;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && id.length)) return;
  const [attempt] = listRuntimeTurnAttempts({ sessionKey: snapshot.sessionKey, limit: 1 });
  if (
    !attempt ||
    attempt.startedAt > snapshot.stoppedAt ||
    ids.length !== attempt.pendingIds.length ||
    !attempt.pendingIds.every((id, i) => id === ids[i])
  )
    return;
  return attempt.attemptId;
}

export function updateSessionMatches(snapshot: DaemonRestartSessionSnapshotRecord): boolean {
  const session = getUnexpiredSession(snapshot.sessionKey);
  return !!session && session.name === snapshot.sessionName && session.agentId === snapshot.agentId;
}

/** A notice owns its claim only. The independent queue still needs the
 * session's single delivery receipt, including after the lease expires. */
export function hasUpdateNoticeSuccessor(epoch: string, attempt: RuntimeTurnAttemptRecord): boolean {
  return readRestartPendingMessages(epoch, attempt.sessionKey, attempt.pendingIds).length > 0;
}

type PublishQueue = (snapshot: DaemonRestartSessionSnapshotRecord) => Promise<boolean>;

/** Re-read the ledger after the deferred claim, for all waiting sessions. */
export async function revisitUpdateSnapshots(input: {
  restartEpoch: string;
  windowMs: number;
  deferred: ReadonlySet<string>;
  stillPending: ReadonlySet<string>;
  publish: PublishQueue;
}): Promise<string[]> {
  const notified: string[] = [];
  for (const snapshot of dbListEligibleDaemonRestartSessionSnapshots({
    restartEpoch: input.restartEpoch,
    now: Date.now(),
    windowMs: input.windowMs,
  })) {
    if (
      input.deferred.has(snapshot.sessionKey) &&
      !input.stillPending.has(snapshot.sessionKey) &&
      snapshot.stoppedAt >= Date.now() - input.windowMs &&
      (await input.publish(snapshot))
    )
      notified.push(snapshot.sessionKey);
  }
  return notified;
}

/** Only queues explicitly deferred by a paired update are eligible. */
export async function revisitApprovalQueues(publish: PublishQueue): Promise<boolean> {
  let retry = false;
  for (const snapshot of dbListDeferredUpdateQueues()) {
    if (hasOpenTurnApprovalForSession(snapshot.sessionKey, Date.now())) {
      retry = true;
      continue;
    }
    const delivered = await publish(snapshot);
    if (!delivered && hasOpenTurnApprovalForSession(snapshot.sessionKey, Date.now())) retry = true;
  }
  return retry;
}
