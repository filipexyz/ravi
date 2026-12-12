import { hasOpenTurnApprovalForSession } from "../approval/store.js";
import { listHandoffs } from "../handoffs/store.js";
import { getDb, type DaemonRestartSessionSnapshotRecord } from "../router/router-db.js";
import { getSession } from "../router/sessions.js";
import {
  getRuntimeBootEpoch,
  getRuntimeTurnAttempt,
  listRuntimeTurnAttempts,
  hasLaterRuntimeTurnAttempt,
  type RuntimeTurnAttemptRecord,
} from "./crash-recovery-store.js";
import { judgeRestartInterruptedAttempt, type RestartAttemptVerdict } from "./restart-turn-recovery.js";

/** The wake source that owns a wait keeps it. Never acknowledge it here. */
export function hasUpdateWait(sessionKey: string, taskId?: string | null): boolean {
  if (hasOpenTurnApprovalForSession(sessionKey, Date.now())) return true;
  if (listHandoffs({ childSessionKey: sessionKey, limit: 1 }).length) return true;
  return Boolean(
    getDb()
      .query(`SELECT 1 FROM decisions d WHERE
    (d.session_key=? OR (d.origin_type='task' AND d.origin_id=?)) AND
    (d.status='open' OR EXISTS (SELECT 1 FROM decision_deliveries x WHERE x.decision_id=d.id
      AND x.kind='answer' AND x.status NOT IN ('delivered','superseded'))) LIMIT 1`)
      .get(sessionKey, taskId ?? null),
  );
}

export function updateAttemptState(attempt: RuntimeTurnAttemptRecord, predecessorPid: number | undefined) {
  if (!predecessorPid || getRuntimeBootEpoch(attempt.bootEpoch)?.pid !== predecessorPid) return undefined;
  return hasUpdateWait(attempt.sessionKey, attempt.taskBarrierTaskId) ? ("held" as const) : ("planned" as const);
}

/** A graceful shutdown terminalizes the physical attempt *after* taking the snapshot. */
export function judgeUpdateSnapshotAttempt(
  snapshot: DaemonRestartSessionSnapshotRecord,
  attemptId: string,
  predecessorPid: number,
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
    updateAttemptState(attempt, predecessorPid) !== "planned"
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
  const session = getSession(snapshot.sessionKey);
  return !!session && session.name === snapshot.sessionName && session.agentId === snapshot.agentId;
}
