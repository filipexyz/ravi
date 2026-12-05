import { executeWrite } from "../../db/write-retry.js";
import { dbListPendingJobIdsForSession } from "../../jobs/store.js";
import { getDb } from "../../router/router-db.js";
import { getSession } from "../../router/sessions.js";
import type { TurnOrigin } from "../../runtime/turn-provenance.js";
import { listRecentSessionNames } from "../../session-trace/session-trace-db.js";
import type { SessionTurnRecord } from "../../session-trace/types.js";
import { findThreadBackgroundTask, findThreadCiFollow } from "../../threads/wait.js";

/**
 * Stalled thread rule.
 *
 * The cheapest signal that a thread stopped is the plainest one: it is open and nothing is happening.
 * A thread is stalled when, for `THREAD_STALL_IDLE_MS` after its latest turn ended (however it
 * ended): the thread is open, no turn runs and no prompt waits in its queue, it declared no wait
 * (`report --awaiting` handoff or an open decision) and nothing alive will wake it (an enabled
 * `gh-follow:*` trigger replying to it, or a background task of its session that has not finished).
 * Turns started by a person in the thread stay out: the thread is talking to that person.
 *
 * The thread is asked once to continue or to declare what it waits for. If it is still stalled after
 * that continuation (same conditions, same idle time), or the continuation never starts, the parent
 * gets one notice with how long the thread has been idle. Never a continuation of a continuation.
 * While the return rule (thread-parent-return.ts) is chasing the same turn, or already told the
 * parent about it, this rule waits.
 *
 * Every input comes from Ravi's own records (turn index, turn provenance, prompt trace, handoffs,
 * decisions, triggers, `background_task.*` events), so the rule is the same for every provider and
 * costs no model call.
 */

/** Idle time after the latest turn ended before an open thread counts as stalled. */
export const THREAD_STALL_IDLE_MS = 5 * 60_000;
/** The continuation turn never started: stop waiting and tell the parent. Also how long a published prompt counts as queued. */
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
  /** A prompt was published to the thread after its latest turn started and has not started a turn yet. */
  queuedPrompt: boolean;
  /** The return rule is chasing this thread, or already told the parent about its latest turn. */
  returnRuleActive: boolean;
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
      if (followup.completedAt === null || input.queuedPrompt) return NONE;
      // Closed, waiting on someone it named, or woken by something alive: no longer stalled.
      if (declared || input.liveWaker) {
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

  // However the latest turn ended (reply, silence, failure), only that it ended matters.
  if (!input.threadOpen || !turn || turn.completedAt === null || input.queuedPrompt) return NONE;
  // Already chased: the stalled turn itself or the follow-up that answered it.
  if (watch && (watch.turnId === turn.turnId || watch.followupTurnId === turn.turnId)) return NONE;
  if (!isDelegatedOrigin(input.turnOrigin)) return NONE;
  if (input.returnRuleActive) return NONE;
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
  return (
    findThreadCiFollow(childSessionKey, childSessionName) !== null ||
    findThreadBackgroundTask(childSessionKey, now) !== null ||
    threadHasLiveJob(childSessionKey, childSessionName)
  );
}

/**
 * A detached job of the thread's session that has not finished. A job holds the session NAME, and a session can be
 * renamed after the name was fixed (a turn's context carries the name it had when it was issued, so a job a turn
 * creates after renaming its own session lands under the old one). Jobs and renames stay as they are; the guard
 * asks every name the session answers to: the thread record's, the current one resolved from the session key,
 * and the ones its recent turns and events were recorded under. Fail closed: when no name can be resolved the
 * thread is taken as having a live job. Shared by the auto-close (a thread with a live job never closes) and the
 * stall rule (a live job is something alive that will wake the thread).
 */
export function threadHasLiveJob(childSessionKey: string, childSessionName: string | null | undefined): boolean {
  const names = new Set<string>();
  if (childSessionName) names.add(childSessionName);
  const current = getSession(childSessionKey)?.name;
  if (current) names.add(current);
  for (const name of listRecentSessionNames(childSessionKey)) names.add(name);
  if (names.size === 0) return true;
  for (const name of names) {
    if (dbListPendingJobIdsForSession(name).length > 0) return true;
  }
  return false;
}

/**
 * A prompt published to the thread's session after its latest turn started, younger than
 * `THREAD_STALL_NUDGE_TIMEOUT_MS`: it is waiting for the runtime, so the thread is not idle.
 * An older one never started a turn; the thread is treated as idle again.
 */
export function threadHasQueuedPrompt(
  childSessionKey: string,
  latestTurnStartedAt: number | null,
  now: number,
): boolean {
  const row = getDb()
    .prepare(`
    SELECT 1 FROM session_events
    WHERE session_key = ? AND event_type = 'prompt.published' AND timestamp > ? AND timestamp >= ?
    LIMIT 1
  `)
    .get(childSessionKey, latestTurnStartedAt ?? 0, now - THREAD_STALL_NUDGE_TIMEOUT_MS);
  return row !== undefined && row !== null;
}

export function buildThreadStallNudgePrompt(parentSessionName: string, idleMs: number): string {
  const minutes = Math.max(1, Math.round(idleMs / 60_000));
  return [
    `[System] Execute: [from: ravi runtime] This thread is open and stopped: for ${minutes} min no turn has run, no wait was declared to ${parentSessionName} and nothing is set to wake you.`,
    'An open thread without a declared wait reads as "still working". Pick one now:',
    "- The work continues: continue it now in this turn, up to the next result or real wait.",
    '- You wait on that session (a review, a decision, a merge, a dispatch or an instruction): run `ravi sessions report "<state>" --awaiting <kind>` with `--ref <sha or id>` when there is one.',
    "- You wait on CI or a background task: keep its follow trigger or task alive and say so in one `ravi sessions report` line.",
    '- The work is done: hand the result with `ravi sessions report "<result>"`; the thread closes by itself about 2 min after this turn ends.',
    "Do not end this turn with a promise to continue without continuing. End with @@SILENT@@ so nothing new is posted in the thread.",
  ].join("\n");
}
