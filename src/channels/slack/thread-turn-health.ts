import { getDb } from "../../router/router-db.js";
import {
  getRuntimeBootEpoch,
  listRuntimeBootEpochs,
  listRuntimeTurnAttempts,
} from "../../runtime/crash-recovery-store.js";
import { getRuntimeLiveState, type RuntimeLiveState } from "../../runtime/live-state.js";
import { resolveToolInactivityTimeoutMs } from "../../runtime/tool-liveness.js";
import { getRuntimeTurnProgress, RUNTIME_TURN_PROGRESS_INTERVAL_MS } from "../../runtime/turn-progress.js";
import { getLatestSessionTurn } from "../../session-trace/session-trace-db.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";
import type { ThreadTurnHealth, ThreadTurnReason, ThreadTurnState } from "./thread-turn-health-store.js";

export const THREAD_NO_SIGNAL_MS = 15 * 60_000;
/**
 * Abort reasons that mean the provider (not a person or the parent) ended the turn. A turn that ends this
 * way without one assistant message is a failure the parent must hear about: the thread never answers and
 * nothing else wakes anyone (03/12: a codex thread aborted 6 times with `runtime_event_loop_closed` and the
 * parent learned only when asked). A stop by the user or the parent (`user_interrupt`, `runtime_aborted`)
 * stays a quiet `interrupted`.
 */
export const THREAD_PROVIDER_ABORT_REASONS: ReadonlySet<string> = new Set(["runtime_event_loop_closed"]);
export const THREAD_REPLY_GRACE_MS = 60_000;
/**
 * How long a turn may sit without a live owner before it is reported as lost.
 * A restart's own recovery claims and resumes such a turn: at boot, or once the
 * previous boot's lease (120 s) runs out. Reporting before that window closes
 * flags a turn the core is about to resume (28/11: the parent re-sent work that
 * was already resumed, and the thread ran it twice).
 */
export const THREAD_OWNER_LOST_GRACE_MS = 5 * 60_000;

/** Only the daemon reconciliation tick calls this. CLI reads the stored result. */
export function observeThreadTurn(
  record: SlackThreadLifecycleRecord,
  now: number,
  readLive: (name: string) => RuntimeLiveState | null = getRuntimeLiveState,
): ThreadTurnHealth {
  const turn = record.childSessionKey ? getLatestSessionTurn(record.childSessionKey) : null;
  let lastSignalAt: number | null = turn?.startedAt ?? null;
  const result = (state: ThreadTurnState, reason: ThreadTurnReason | null = null): ThreadTurnHealth => ({
    turnId: turn?.turnId ?? null,
    state,
    reason,
    since: now,
    lastSignalAt,
    checkedAt: now,
  });
  if (record.status === "closed") return result("closed");
  if (!turn) return result("idle");

  // Do not load tool outputs or scan the session's entire history. The turn index is bounded to one turn.
  const evidence = getDb()
    .prepare(`
    SELECT MAX(CASE WHEN event_type IN ('adapter.request','tool.start','tool.end','assistant.message',
      'runtime.status','response.emitted','delivery.delivered') THEN timestamp END) AS last_signal,
      MAX(CASE WHEN event_type IN ('response.emitted','delivery.delivered')
        AND (COALESCE(json_extract(payload_json, '$.textLen'), 0) > 0
          OR COALESCE(json_extract(payload_json, '$.mediaCount'), 0) > 0)
        AND COALESCE(json_extract(payload_json, '$.hasError'), 0) = 0
        AND json_extract(payload_json, '$.responsePhase') = 'final_answer' THEN 1 ELSE 0 END) AS final_reply
    , MAX(CASE WHEN event_type = 'assistant.message' THEN 1 ELSE 0 END) AS assistant_output
    FROM session_events WHERE turn_id = ?
  `)
    .get(turn.turnId) as { last_signal: number | null; final_reply: number; assistant_output: number | null };
  const attempt = listRuntimeTurnAttempts({ turnId: turn.turnId, sessionKey: turn.sessionKey, limit: 1 })[0];
  // An owned attempt has the same evidence on every reconciler. A process-local
  // signal is useful only for turns without a durable owner, never as a bypass
  // around the current attempt's shared ownership fence.
  const live = !attempt && record.childSessionName ? readLive(record.childSessionName) : null;
  const sampledProgressAt = attempt ? getRuntimeTurnProgress(attempt) : null;
  lastSignalAt = Math.max(
    turn.startedAt,
    evidence.last_signal ?? 0,
    sampledProgressAt ?? 0,
    live?.turnId === turn.turnId ? (live.lastSignalAt ?? 0) : 0,
  );

  // A partial or even final-looking message cannot substitute for a terminal record.
  if (turn.completedAt !== null) {
    if (turn.status === "interrupted" || turn.status === "aborted") {
      const providerEnded = turn.abortReason !== null && THREAD_PROVIDER_ABORT_REASONS.has(turn.abortReason);
      return providerEnded && !evidence.assistant_output ? result("attention", "failed") : result("interrupted");
    }
    if (turn.status === "failed" || turn.status === "timeout") return result("attention", "failed");
    if (turn.status === "complete") {
      if (turn.outputState === "silent" || turn.outputState === "final" || evidence.final_reply) return result("idle");
      return now - turn.completedAt >= THREAD_REPLY_GRACE_MS ? result("attention", "no_reply") : result("running");
    }
  }

  if (attempt?.status === "running") {
    // Restart recovery took this attempt: it resumed the turn or sent the
    // session a notice, so nothing is left without an owner. A claim never
    // completed (the recovering boot died) or one whose action failed hands
    // the turn to nobody: past the window it is a lost owner like any other.
    if (attempt.recoveryClaimId !== null && isRecoveryHandled(attempt, now)) return result("interrupted");
    const boot = getRuntimeBootEpoch(attempt.bootEpoch);
    if (attempt.leaseExpiresAt <= now || !boot || boot.status !== "active" || boot.leaseExpiresAt <= now) {
      const lostAt = Math.min(
        attempt.leaseExpiresAt,
        boot ? (boot.abandonedAt ?? boot.gracefulStoppedAt ?? boot.leaseExpiresAt) : attempt.leaseExpiresAt,
      );
      // A turn of an earlier boot is the current boot's recovery work: give
      // that recovery the same window from the moment this boot started.
      const currentBoot = listRuntimeBootEpochs({ status: "active", limit: 1 })[0];
      const recoverableSince =
        currentBoot && currentBoot.bootEpoch !== attempt.bootEpoch ? Math.max(lostAt, currentBoot.startedAt) : lostAt;
      // Inside the window the turn is judged like any other: still running, or quiet.
      if (now - recoverableSince >= THREAD_OWNER_LOST_GRACE_MS) return result("attention", "owner_lost");
    }
  }

  // Host lease heartbeats prove ownership, never provider progress. Long declared tools retain their budget.
  const openTools = getDb()
    .prepare(`
    SELECT json_extract(s.payload_json, '$.toolName') AS name,
      json_extract(s.payload_json, '$.input') AS input
    FROM session_events s WHERE s.turn_id = ? AND s.event_type = 'tool.start'
      AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.turn_id = s.turn_id
        AND e.event_type = 'tool.end' AND e.id > s.id
        AND json_extract(e.payload_json, '$.toolId') = json_extract(s.payload_json, '$.toolId'))
    ORDER BY s.id DESC LIMIT 64
  `)
    .all(turn.turnId) as Array<{ name: string | null; input: string | null }>;
  let quietAfterMs = THREAD_NO_SIGNAL_MS;
  for (const tool of openTools) {
    let input: unknown;
    try {
      input = tool.input ? JSON.parse(tool.input) : undefined;
    } catch {
      // no-cause: Historical tool input without valid JSON cannot supply a timeout; retain the observation's default budget.
      input = undefined;
    }
    quietAfterMs = Math.max(quietAfterMs, resolveToolInactivityTimeoutMs(tool.name ?? undefined, input));
  }
  // A sample may trail the final provider event by less than one interval.
  // Allow that uncertainty instead of reporting quiet before the full budget.
  const quietSince = Math.max(
    lastSignalAt,
    sampledProgressAt === null ? 0 : sampledProgressAt + RUNTIME_TURN_PROGRESS_INTERVAL_MS,
  );
  return now - quietSince >= quietAfterMs ? result("attention", "no_signal") : result("running");
}

/** Whether restart recovery owns this attempt's outcome now (applied, or a claim still inside its window). */
function isRecoveryHandled(
  attempt: { recoveryStatus: string | null; recoveredAt: number | null; updatedAt: number },
  now: number,
): boolean {
  if (attempt.recoveryStatus === "action_failed") return false;
  if (attempt.recoveryStatus === "claimed") return now - attempt.updatedAt < THREAD_OWNER_LOST_GRACE_MS;
  return attempt.recoveredAt !== null;
}
