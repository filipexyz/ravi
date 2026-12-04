import { getDb } from "../../router/router-db.js";
import {
  getRuntimeBootEpoch,
  listRuntimeBootEpochs,
  listRuntimeTurnAttempts,
} from "../../runtime/crash-recovery-store.js";
import {
  classifyAbortRecovery,
  RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS,
} from "../../runtime/recovery-classification.js";
import { getRuntimeLiveState, type RuntimeLiveState } from "../../runtime/live-state.js";
import { resolveToolInactivityTimeoutMs } from "../../runtime/tool-liveness.js";
import { getRuntimeTurnProgress, RUNTIME_TURN_PROGRESS_INTERVAL_MS } from "../../runtime/turn-progress.js";
import { getLatestSessionTurn } from "../../session-trace/session-trace-db.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";
import type { ThreadTurnHealth, ThreadTurnReason, ThreadTurnState } from "./thread-turn-health-store.js";

export const THREAD_NO_SIGNAL_MS = 15 * 60_000;
/**
 * The abort reasons a person, the parent or the host stopped on purpose now live with the runtime's recovery
 * rules (`classifyAbortRecovery`), the one source the dispatcher also reads. A turn the runtime restarts is quiet
 * until it gives up (`dispatch.restart_suppressed`, 03/12: a codex thread aborted 6 times with
 * `runtime_event_loop_closed`); a turn that ended for a reason the runtime does NOT restart has nothing recovering
 * it, so it is a failure once no newer turn took its place.
 */
export const THREAD_STOPPED_ABORT_REASONS = RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS;

/**
 * How long an unrecovered abort waits for the runtime to start a newer turn before the parent is told. A restart
 * or a stashed prompt makes a newer turn within seconds; the judged turn is always the latest one, so a newer
 * turn supersedes this verdict.
 */
export const THREAD_UNRECOVERED_ABORT_GRACE_MS = 90_000;

/** What the runtime recorded when it stopped restarting a session: the cause and how many restarts it tried. */
export type ThreadRecoveryExhausted = { reason: string; restartAttempts: number | null };

/**
 * The runtime's give-up record for this session at or after the turn started, or null while it may still
 * restart. The event is session-wide (no turn id), so the turn's start bounds it. A failure event stores its
 * payload under `value`.
 */
export function getThreadRecoveryExhausted(sessionKey: string, sinceMs: number): ThreadRecoveryExhausted | null {
  const row = getDb()
    .prepare(`
    SELECT COALESCE(json_extract(payload_json, '$.value.reason'), json_extract(payload_json, '$.reason')) AS reason,
      COALESCE(json_extract(payload_json, '$.value.restartAttempts'),
        json_extract(payload_json, '$.restartAttempts')) AS restart_attempts
    FROM session_events
    WHERE session_key = ? AND event_type = 'dispatch.restart_suppressed' AND timestamp >= ?
    ORDER BY id DESC LIMIT 1
  `)
    .get(sessionKey, sinceMs) as { reason: string | null; restart_attempts: number | null } | null;
  if (!row) return null;
  return {
    reason: row.reason ?? "unknown",
    restartAttempts: typeof row.restart_attempts === "number" ? row.restart_attempts : null,
  };
}

/** A notice about a cause the thread's parent already heard of, less than this long ago, is not repeated. */
export const THREAD_NOTICE_CAUSE_DEDUPE_MS = 60 * 60_000;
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
      const kind = classifyAbortRecovery(turn.abortReason);
      if (kind === "stopped" || evidence.assistant_output) return result("interrupted");
      // The runtime gave up restarting this session: always a failure.
      if (getThreadRecoveryExhausted(turn.sessionKey, turn.startedAt)) return result("attention", "failed");
      // A reason the runtime restarts, and a reason this table does not know, stay quiet until the runtime gives
      // up. Only a reason known to be the provider ending the turn with nothing to recover it is a failure: once
      // no newer turn replaced this one, the parent must hear about it (the latest turn is the one judged, so any
      // restart or stashed prompt supersedes this verdict).
      if (kind === "unrecovered" && now - turn.completedAt >= THREAD_UNRECOVERED_ABORT_GRACE_MS) {
        return result("attention", "failed");
      }
      return result("interrupted");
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
  const openTools = listOpenToolStarts(turn.turnId);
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

/** How many of the latest open tool starts can stretch a turn's quiet budget. */
const OPEN_TOOL_SCAN_LIMIT = 64;

/**
 * Tool starts of one turn without a later `tool.end` of the same `toolId`,
 * newest first, at most {@link OPEN_TOOL_SCAN_LIMIT}.
 *
 * Paired in memory from two reads of the turn's own rows. The former single
 * query matched every start against every end through `json_extract` in a
 * `NOT EXISTS` (quadratic: 0.67 s for a 296-tool turn on 04/12), and it runs for
 * every open thread on each health pass, on the daemon event loop.
 */
export function listOpenToolStarts(turnId: string): Array<{ name: string | null; input: string | null }> {
  const db = getDb();
  const starts = db
    .prepare(
      `SELECT id, json_extract(payload_json, '$.toolName') AS name, json_extract(payload_json, '$.input') AS input,
        json_extract(payload_json, '$.toolId') AS toolId
      FROM session_events WHERE turn_id = ? AND event_type = 'tool.start' ORDER BY id DESC`,
    )
    .all(turnId) as Array<{ id: number; name: string | null; input: string | null; toolId: unknown }>;
  if (starts.length === 0) return [];
  const ends = db
    .prepare(
      `SELECT id, json_extract(payload_json, '$.toolId') AS toolId
      FROM session_events WHERE turn_id = ? AND event_type = 'tool.end'`,
    )
    .all(turnId) as Array<{ id: number; toolId: unknown }>;
  // Latest end id per toolId: a start is closed by any end of its toolId with a larger id.
  const lastEndByToolId = new Map<unknown, number>();
  for (const end of ends) {
    if (end.toolId === null || end.toolId === undefined) continue;
    const previous = lastEndByToolId.get(end.toolId);
    if (previous === undefined || end.id > previous) lastEndByToolId.set(end.toolId, end.id);
  }
  const open: Array<{ name: string | null; input: string | null }> = [];
  for (const start of starts) {
    // Same semantics as SQL `=`: a NULL toolId never matches an end.
    const lastEnd = start.toolId === null || start.toolId === undefined ? undefined : lastEndByToolId.get(start.toolId);
    if (lastEnd !== undefined && lastEnd > start.id) continue;
    open.push({ name: start.name, input: start.input });
    if (open.length >= OPEN_TOOL_SCAN_LIMIT) break;
  }
  return open;
}
