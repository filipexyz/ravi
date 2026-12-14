import { THREAD_WORK_ELIGIBLE_SQL } from "./thread-work-eligibility.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { randomUUID } from "node:crypto";
import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";

const THREAD_NOTICE_FAILURE_RETRY_MS = 5 * 60_000;

export type ThreadTurnState = "idle" | "running" | "interrupted" | "attention" | "closed";
export type ThreadTurnReason = "no_signal" | "no_reply" | "owner_lost" | "failed";

/** A persisted observation, not a second owner of the provider turn. */
export interface ThreadTurnHealth {
  turnId: string | null;
  state: ThreadTurnState;
  reason: ThreadTurnReason | null;
  since: number;
  lastSignalAt: number | null;
  checkedAt: number;
}

interface HealthRow {
  turn_id: string | null;
  state: ThreadTurnState;
  reason: ThreadTurnReason | null;
  since_at: number;
  last_signal_at: number | null;
  checked_at: number;
}

export function getThreadTurnHealth(requestId: string): ThreadTurnHealth | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_turn_health WHERE request_id = ?").get(requestId) as
    | HealthRow
    | undefined;
  return row
    ? {
        turnId: row.turn_id,
        state: row.state,
        reason: row.reason,
        since: row.since_at,
        lastSignalAt: row.last_signal_at,
        checkedAt: row.checked_at,
      }
    : null;
}

export function saveThreadTurnHealth(requestId: string, health: ThreadTurnHealth): void {
  executeWrite(
    getDb(),
    (db) =>
      runThreadMutation(
        db,
        `
    INSERT INTO slack_thread_turn_health
      (request_id, turn_id, state, reason, since_at, last_signal_at, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      since_at = CASE WHEN turn_id IS excluded.turn_id AND state = excluded.state AND reason IS excluded.reason
        THEN since_at ELSE excluded.since_at END,
      claim_id = CASE WHEN turn_id IS excluded.turn_id THEN claim_id ELSE NULL END,
      claim_expires_at = CASE WHEN turn_id IS excluded.turn_id THEN claim_expires_at ELSE NULL END,
      notice_retry_after = CASE WHEN turn_id IS excluded.turn_id THEN notice_retry_after ELSE NULL END,
      turn_id = excluded.turn_id, state = excluded.state, reason = excluded.reason,
      last_signal_at = excluded.last_signal_at, checked_at = excluded.checked_at
  `,
        requestId,
        health.turnId,
        health.state,
        health.reason,
        health.since,
        health.lastSignalAt,
        health.checkedAt,
      ),
    { label: "thread-turn-health-save" },
  );
}

export function claimThreadTurnNotice(requestId: string, turnId: string, now: number): string | null {
  const claimId = randomUUID();
  const claimed = executeWrite(
    getDb(),
    (db) =>
      runThreadMutation(
        db,
        `
    UPDATE slack_thread_turn_health SET claim_id = ?, claim_expires_at = ?
    WHERE request_id = ? AND turn_id = ? AND state = 'attention'
      AND (notified_turn_id IS NOT turn_id OR (
        notified_at <= ? AND EXISTS (
          SELECT 1 FROM slack_thread_attention_notices n
          WHERE n.request_id = slack_thread_turn_health.request_id
            AND n.turn_id = slack_thread_turn_health.turn_id AND n.admission_status = 'pending'
        )
      ))
      AND (claim_id IS NULL OR claim_expires_at <= ?)
      AND (notice_retry_after IS NULL OR notice_retry_after <= ?)
      AND EXISTS (SELECT 1 FROM slack_thread_lifecycle l WHERE l.request_id = ? AND l.status = 'open')
  `,
        claimId,
        now + 60_000,
        requestId,
        turnId,
        now - 30_000,
        now,
        now,
        requestId,
      ).changes > 0,
    { label: "thread-turn-health-claim" },
  );
  return claimed ? claimId : null;
}

export function finishThreadTurnNotice(requestId: string, claimId: string, delivered: boolean, now: number): void {
  executeWrite(
    getDb(),
    (db) =>
      runThreadMutation(
        db,
        `
    UPDATE slack_thread_turn_health
    SET notified_turn_id = CASE WHEN ? THEN turn_id ELSE notified_turn_id END,
        notified_at = CASE WHEN ? THEN ? ELSE notified_at END,
        notice_retry_after = ?,
        claim_id = NULL, claim_expires_at = NULL
    WHERE request_id = ? AND claim_id = ?
  `,
        delivered ? 1 : 0,
        delivered ? 1 : 0,
        now,
        delivered ? null : now + THREAD_NOTICE_FAILURE_RETRY_MS,
        requestId,
        claimId,
      ),
    { label: "thread-turn-health-finish" },
  );
}

/**
 * Ends a claimed notice that can never be published for its turn (THREAD_ATTENTION_AUTHORITY_UNAVAILABLE): the turn
 * counts as handled and is not retried. Nothing was delivered; the caller logs why. A new turn resets the notice.
 */
export function settleThreadTurnNotice(requestId: string, claimId: string, now: number): void {
  finishThreadTurnNotice(requestId, claimId, true, now);
}

/** Fair, bounded batches; closed threads leave the batch after one final observation. */
export function listThreadTurnHealthCandidates(): string[] {
  return (
    getDb()
      .prepare(`
    SELECT t.request_id FROM slack_thread_lifecycle t
    LEFT JOIN slack_thread_turn_health h ON h.request_id = t.request_id
    WHERE t.child_session_key IS NOT NULL AND ${THREAD_WORK_ELIGIBLE_SQL}
      AND (t.status = 'open' OR (t.status = 'closed' AND h.state IS NOT NULL AND h.state != 'closed'))
    ORDER BY COALESCE(h.checked_at, 0), t.request_id LIMIT 100
  `)
      .all() as Array<{ request_id: string }>
  ).map((row) => row.request_id);
}

/**
 * Whether this thread already told its parent about another turn that failed for the same cause since `sinceMs`.
 * The receipt is per physical turn, so a provider that keeps failing would otherwise notify once per turn.
 * A refused notice never reached the parent and does not count.
 */
export function hasRecentThreadNoticeForCause(
  requestId: string,
  turnId: string,
  cause: string,
  sinceMs: number,
): boolean {
  const row = getDb()
    .prepare(`
    SELECT 1 AS found FROM slack_thread_attention_notices
    WHERE request_id = ? AND turn_id != ? AND created_at >= ? AND admission_status != 'refused'
      AND json_extract(payload_json, '$._slackThreadLifecycle.cause') = ?
    LIMIT 1
  `)
    .get(requestId, turnId, sinceMs, cause);
  return row !== null && row !== undefined;
}
