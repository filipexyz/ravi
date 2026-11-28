import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import type { TurnOrigin } from "../../runtime/turn-provenance.js";
import { BACKGROUND_TASK_LOST_EVENT } from "../../runtime/restart-background-tasks.js";
import { DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS } from "../../runtime/background-work.js";
import type { SessionTurnRecord } from "../../session-trace/types.js";
import { isGhFollowTriggerName } from "../../triggers/follow-trigger-names.js";
import { dbListTriggers } from "../../triggers/triggers-db.js";

/**
 * Stalled thread rule.
 *
 * The return rule (thread-parent-return.ts) catches a thread turn that ends without telling its
 * parent anything. It does not catch the other silent failure: the thread reports progress
 * ("sigo nisso"), then nothing runs. The parent reads "working", nobody is working, and the
 * stall is only found when a person asks.
 *
 * A thread is stalled when its latest turn, started by someone other than a person in the thread,
 * completed and sent its parent a progress report, and since then, for `THREAD_STALL_IDLE_MS`:
 * the thread is open, no turn runs, it declared no wait (`report --awaiting` handoff or an open
 * decision) and nothing alive will wake it (an enabled `gh-follow:*` trigger replying to it, or a
 * background task of its session that has not finished). A progress report with none of those is
 * a promise to keep working.
 *
 * The thread is asked once to continue or to declare what it waits for. If the follow-up turn ends
 * stalled again (same conditions, same idle time) or never starts, the parent gets one notice with
 * how long the thread has been idle. Never a follow-up of a follow-up.
 *
 * Every input comes from Ravi's own records (turn index, turn provenance, return marks, handoffs,
 * decisions, triggers, `background_task.*` events), so the rule is the same for every provider and
 * costs no model call.
 */

/** Idle time after a progress report before the thread counts as stalled. */
export const THREAD_STALL_IDLE_MS = 5 * 60_000;
/** The continuation turn never started: stop waiting and tell the parent. */
export const THREAD_STALL_NUDGE_TIMEOUT_MS = 15 * 60_000;
/** A turn older than this when first seen is backlog for the parent to triage, not a stall to chase. */
export const THREAD_STALL_WATCH_WINDOW_MS = 2 * 60 * 60_000;
/** Event id prefix of the continuation turn. */
export const THREAD_STALL_NUDGE_EVENT_PREFIX = "slack-thread-stall-nudge:";

export type ThreadStallStage = "nudged" | "settled" | "informed";

export interface ThreadStallWatch {
  requestId: string;
  turnId: string;
  stage: ThreadStallStage;
  nudgedAt: number;
  followupTurnId: string | null;
}

export type ThreadStallTurn = Pick<SessionTurnRecord, "turnId" | "status" | "startedAt" | "completedAt">;

export interface ThreadStallInput {
  now: number;
  threadOpen: boolean;
  /** The child session's latest turn. */
  turn: ThreadStallTurn | null;
  /** `turn_provenance.origin` of that turn's adapter request; null when not recorded. */
  turnOrigin: TurnOrigin | null;
  watch: ThreadStallWatch | null;
  /** The thread sent its parent a progress report (or decision) at or after `since`. */
  reportedSince: (since: number) => boolean;
  /** Open `report --awaiting` handoff: the thread declared who it waits for. */
  openHandoff: boolean;
  /** Open decision: the owner already has the question. */
  openDecision: boolean;
  /** Something alive will wake the thread: an enabled gh-follow trigger replying to it or an unfinished background task. */
  liveWaker: boolean;
}

export type ThreadStallAction =
  | { kind: "none" }
  | { kind: "nudge"; turnId: string; idleMs: number }
  | { kind: "settle"; turnId: string; followupTurnId: string | null }
  | {
      kind: "inform";
      turnId: string;
      followupTurnId: string | null;
      idleSince: number;
      reason: "stalled_after_nudge" | "nudge_unanswered";
    };

const NONE: ThreadStallAction = { kind: "none" };

/** A person who wrote in the thread is there to read the reply: the thread works for them, not the parent. */
function isDelegatedOrigin(origin: TurnOrigin | null): boolean {
  return origin !== null && origin !== "human" && origin !== "unknown";
}

/** Pure decision. The reconciliation applies it with compare-and-set writes. */
export function decideThreadStall(input: ThreadStallInput): ThreadStallAction {
  const { watch, turn, now } = input;

  if (watch?.stage === "nudged") {
    const declared = !input.threadOpen || input.openHandoff || input.openDecision;
    const followup = turn && turn.turnId !== watch.turnId && turn.startedAt >= watch.nudgedAt ? turn : null;
    if (followup) {
      if (followup.completedAt === null) return NONE;
      // Closed, waiting on someone it named, or woken by something alive: no longer stalled.
      // A failed follow-up is the turn-health observer's notice, not this one.
      if (declared || input.liveWaker || followup.status !== "complete") {
        return { kind: "settle", turnId: watch.turnId, followupTurnId: followup.turnId };
      }
      if (now - followup.completedAt >= THREAD_STALL_IDLE_MS) {
        return {
          kind: "inform",
          turnId: watch.turnId,
          followupTurnId: followup.turnId,
          idleSince: followup.completedAt,
          reason: "stalled_after_nudge",
        };
      }
      return NONE;
    }
    if (declared) return { kind: "settle", turnId: watch.turnId, followupTurnId: null };
    if (now - watch.nudgedAt >= THREAD_STALL_NUDGE_TIMEOUT_MS) {
      return {
        kind: "inform",
        turnId: watch.turnId,
        followupTurnId: null,
        idleSince: watch.nudgedAt,
        reason: "nudge_unanswered",
      };
    }
    return NONE;
  }

  if (!input.threadOpen || !turn || turn.completedAt === null || turn.status !== "complete") return NONE;
  // Already chased: the stalled turn itself or the follow-up that answered it.
  if (watch && (watch.turnId === turn.turnId || watch.followupTurnId === turn.turnId)) return NONE;
  if (!isDelegatedOrigin(input.turnOrigin)) return NONE;
  // A turn that told its parent nothing is the return rule's case; this one starts from a progress report.
  if (!input.reportedSince(turn.startedAt)) return NONE;
  if (input.openHandoff || input.openDecision || input.liveWaker) return NONE;
  const idleMs = now - turn.completedAt;
  if (idleMs < THREAD_STALL_IDLE_MS || idleMs > THREAD_STALL_WATCH_WINDOW_MS) return NONE;
  return { kind: "nudge", turnId: turn.turnId, idleMs };
}

interface WatchRow {
  request_id: string;
  turn_id: string;
  stage: ThreadStallStage;
  nudged_at: number;
  followup_turn_id: string | null;
}

export function getThreadStallWatch(requestId: string): ThreadStallWatch | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_stall_watch WHERE request_id = ?").get(requestId) as
    | WatchRow
    | undefined;
  return row
    ? {
        requestId: row.request_id,
        turnId: row.turn_id,
        stage: row.stage,
        nudgedAt: row.nudged_at,
        followupTurnId: row.followup_turn_id,
      }
    : null;
}

/** Claim the single continuation of a stalled turn. False when another tick already did. */
export function claimThreadStallNudge(requestId: string, turnId: string, now: number): boolean {
  return executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
    INSERT INTO slack_thread_stall_watch (request_id, turn_id, stage, nudged_at, followup_turn_id, resolved_at, updated_at)
    VALUES (?, ?, 'nudged', ?, NULL, NULL, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      turn_id = excluded.turn_id, stage = 'nudged', nudged_at = excluded.nudged_at,
      followup_turn_id = NULL, resolved_at = NULL, updated_at = excluded.updated_at
    WHERE turn_id IS NOT excluded.turn_id AND followup_turn_id IS NOT excluded.turn_id AND stage <> 'nudged'
  `)
        .run(requestId, turnId, now, now).changes > 0,
    { label: "thread-stall-nudge-claim" },
  );
}

/** The continuation was not published: let the next tick try the same turn again. */
export function releaseThreadStallNudge(requestId: string, turnId: string): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare("DELETE FROM slack_thread_stall_watch WHERE request_id = ? AND turn_id = ? AND stage = 'nudged'")
        .run(requestId, turnId),
    { label: "thread-stall-nudge-release" },
  );
}

/** Move a nudged turn to its final stage. False when someone else already did. */
export function resolveThreadStallWatch(input: {
  requestId: string;
  turnId: string;
  stage: Exclude<ThreadStallStage, "nudged">;
  followupTurnId: string | null;
  now: number;
}): boolean {
  return executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
    UPDATE slack_thread_stall_watch
    SET stage = ?, followup_turn_id = COALESCE(?, followup_turn_id), resolved_at = ?, updated_at = ?
    WHERE request_id = ? AND turn_id = ? AND stage = 'nudged'
  `)
        .run(input.stage, input.followupTurnId, input.now, input.now, input.requestId, input.turnId).changes > 0,
    { label: "thread-stall-resolve" },
  );
}

/** Undo an `informed` claim whose notice was not published, so the next tick retries it. */
export function reopenThreadStallWatch(requestId: string, turnId: string, now: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
    UPDATE slack_thread_stall_watch SET stage = 'nudged', resolved_at = NULL, updated_at = ?
    WHERE request_id = ? AND turn_id = ? AND stage = 'informed'
  `)
        .run(now, requestId, turnId),
    { label: "thread-stall-reopen" },
  );
}

/**
 * Something alive will wake this thread on its own: an enabled `gh-follow:*` trigger that replies to it,
 * or a background task its session started that has neither finished nor been declared lost (and is
 * younger than the background-task TTL, after which the runtime drops it).
 */
export function threadHasLiveWaker(
  childSessionKey: string,
  childSessionName: string | null | undefined,
  now: number,
): boolean {
  const follows = dbListTriggers({ enabledOnly: true }).some(
    (trigger) =>
      isGhFollowTriggerName(trigger.name) &&
      trigger.replySession !== undefined &&
      (trigger.replySession === childSessionKey || (childSessionName && trigger.replySession === childSessionName)),
  );
  if (follows) return true;
  const row = getDb()
    .prepare(`
    SELECT 1 FROM session_events s
    WHERE s.session_key = ? AND s.event_type = 'background_task.started' AND s.timestamp >= ?
      AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM session_events e
        WHERE e.session_key = s.session_key
          AND e.event_type IN ('background_task.finished', '${BACKGROUND_TASK_LOST_EVENT}')
          AND json_extract(e.payload_json, '$.taskId') = json_extract(s.payload_json, '$.taskId')
      )
    LIMIT 1
  `)
    .get(childSessionKey, now - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS);
  return row !== undefined && row !== null;
}

export function buildThreadStallNudgePrompt(parentSessionName: string, idleMs: number): string {
  const minutes = Math.max(1, Math.round(idleMs / 60_000));
  return [
    `[System] Execute: [from: ravi runtime] Your last turn in this thread reported progress to ${parentSessionName} and then stopped: for ${minutes} min no turn has run, no wait was declared and nothing is set to wake you.`,
    'A progress report without a declared wait reads as "still working". Pick one now:',
    "- The work continues: continue it now in this turn, up to the next result or real wait.",
    '- You wait on that session (a review, a decision, a merge, a dispatch or an instruction): run `ravi sessions report "<state>" --awaiting <kind>` with `--ref <sha or id>` when there is one.',
    "- You wait on CI or a background task: keep its follow trigger or task alive and say so in one `ravi sessions report` line.",
    '- The work is done: run `ravi sessions close-thread --return "<result>"`.',
    "Do not end this turn with a promise to continue without continuing. End with @@SILENT@@ so nothing new is posted in the thread.",
  ].join("\n");
}
