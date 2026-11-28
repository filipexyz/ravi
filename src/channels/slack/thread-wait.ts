import { executeWrite } from "../../db/write-retry.js";
import { listDecisions } from "../../decisions/store.js";
import { HANDOFF_KINDS, type HandoffKind, listHandoffs } from "../../handoffs/store.js";
import { DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS } from "../../runtime/background-work.js";
import { BACKGROUND_TASK_LOST_EVENT } from "../../runtime/restart-background-tasks.js";
import type { TurnOrigin } from "../../runtime/turn-provenance.js";
import { dbGetSetting, getDb } from "../../router/router-db.js";
import type { SessionTurnRecord } from "../../session-trace/types.js";
import { GH_FOLLOW_TRIGGER_PREFIX, isGhFollowTriggerName } from "../../triggers/follow-trigger-names.js";
import { dbListTriggers } from "../../triggers/triggers-db.js";

/**
 * Waiting thread rule.
 *
 * The stall rule (thread-stall.ts) covers an open thread that stopped with no wait. This one covers
 * the thread that stopped with a wait: CI it follows (an enabled `gh-follow:*` trigger replying to
 * it), a background task of its session, an `--awaiting` handoff (review, merge, decision, dispatch,
 * instruction) or an open decision. The wait is read from those records; the thread declares
 * nothing new.
 *
 * Every wait has a deadline, configurable per kind (`threads.wait.<kind>.deadlineMinutes`). It runs
 * from the later of when the wait started and when the thread's latest turn ended, so any turn
 * (the CI event, an instruction, the recheck itself) starts a new deadline. When it passes with the
 * thread open, idle and nothing queued, the thread is woken once to recheck the state and decide:
 * continue, or keep waiting (the next deadline starts when that turn ends). A recheck whose window
 * holds no other turn and no change of wait made no progress; after `threads.wait.maxRechecks`
 * (default 3) such rechecks in a row the parent gets one notice, and the rule stops asking until
 * something changes.
 *
 * The wait is also the thread's visible state: `ravi sessions threads` lists it and the card of a
 * thread Ravi opened shows "Aguardando <kind>", without telling the parent.
 *
 * Inputs are Ravi's own records; no model call, the same for every provider.
 */

export type ThreadWaitKind = "ci" | "task" | HandoffKind;

export const THREAD_WAIT_KINDS: readonly ThreadWaitKind[] = ["ci", "task", ...HANDOFF_KINDS];

/** Default deadline per wait kind, in minutes. CI usually finishes well within 15 min. */
export const THREAD_WAIT_DEFAULT_DEADLINE_MINUTES: Record<ThreadWaitKind, number> = {
  ci: 15,
  task: 30,
  review: 30,
  merge: 30,
  dispatch: 30,
  instruction: 30,
  decision: 120,
};
export const THREAD_WAIT_DEFAULT_MAX_RECHECKS = 3;
export const THREAD_WAIT_MAX_RECHECKS_SETTING = "threads.wait.maxRechecks";
export function threadWaitDeadlineSetting(kind: ThreadWaitKind): string {
  return `threads.wait.${kind}.deadlineMinutes`;
}
/** A recheck prompt not yet turned into a turn after this long no longer holds the thread busy. */
export const THREAD_WAIT_QUEUE_WINDOW_MS = 15 * 60_000;
/** Event id prefix of the recheck turn. */
export const THREAD_WAIT_RECHECK_EVENT_PREFIX = "slack-thread-wait-recheck:";

export const THREAD_WAIT_LABELS: Record<ThreadWaitKind, string> = {
  ci: "CI",
  task: "tarefa em segundo plano",
  review: "revisão",
  merge: "merge",
  dispatch: "despacho",
  instruction: "instrução",
  decision: "decisão",
};

export interface ThreadWait {
  kind: ThreadWaitKind;
  /** PR, SHA, decision or task id, when the wait names one. */
  ref: string | null;
  since: number;
}

export interface ThreadWaitWatch {
  requestId: string;
  waitKey: string | null;
  rechecks: number;
  lastRecheckAt: number | null;
  informedAt: number | null;
  cardWaitKey: string | null;
  updatedAt: number;
}

export type ThreadWaitTurn = Pick<SessionTurnRecord, "turnId" | "startedAt" | "completedAt">;

export interface ThreadWaitInput {
  now: number;
  threadOpen: boolean;
  wait: ThreadWait | null;
  turn: ThreadWaitTurn | null;
  turnOrigin: TurnOrigin | null;
  /** A prompt waits for the runtime (see thread-stall.ts `threadHasQueuedPrompt`). */
  queuedPrompt: boolean;
  watch: ThreadWaitWatch | null;
  deadlineMs: number;
  maxRechecks: number;
  /** Turns of the thread started at or after `since`. */
  turnsStartedSince: (since: number) => number;
}

export type ThreadWaitAction =
  | { kind: "none" }
  | { kind: "recheck"; waitKey: string; attempt: number; deadlineAt: number }
  | { kind: "inform"; waitKey: string; rechecks: number };

const NONE: ThreadWaitAction = { kind: "none" };

export function threadWaitKey(wait: ThreadWait): string {
  return `${wait.kind}:${wait.ref ?? ""}`;
}

/** When the current wait's deadline passes, or null when nothing waits. */
export function threadWaitDeadlineAt(
  wait: ThreadWait,
  turn: ThreadWaitTurn | null,
  watch: ThreadWaitWatch | null,
  deadlineMs: number,
): number {
  const anchor = Math.max(wait.since, turn?.completedAt ?? 0, watch?.lastRecheckAt ?? 0);
  return anchor + deadlineMs;
}

/** Rechecks in a row without progress, counting the current wait only. */
function rechecksWithoutProgress(input: ThreadWaitInput, waitKey: string): number {
  const { watch } = input;
  if (!watch || watch.waitKey !== waitKey || watch.lastRecheckAt === null) return 0;
  // Anything besides the recheck turn itself (a CI event, an instruction, a person) is progress.
  return input.turnsStartedSince(watch.lastRecheckAt) > 1 ? 0 : watch.rechecks;
}

/** Pure decision. The reconciliation applies it with compare-and-set writes. */
export function decideThreadWait(input: ThreadWaitInput): ThreadWaitAction {
  const { wait, turn, now, watch } = input;
  if (!input.threadOpen || !wait) return NONE;
  if (turn && turn.completedAt === null) return NONE;
  if (input.queuedPrompt) return NONE;
  // A person in the thread is there to read it; the thread is talking to them.
  if (turn && (input.turnOrigin === "human" || input.turnOrigin === "unknown")) return NONE;
  const waitKey = threadWaitKey(wait);
  const deadlineAt = threadWaitDeadlineAt(wait, turn, watch, input.deadlineMs);
  if (now < deadlineAt) return NONE;
  const rechecks = rechecksWithoutProgress(input, waitKey);
  if (rechecks >= input.maxRechecks) {
    // Told once; asking again waits for progress or a new wait.
    if (watch?.informedAt !== null && watch?.informedAt !== undefined && watch.waitKey === waitKey) return NONE;
    return { kind: "inform", waitKey, rechecks };
  }
  return { kind: "recheck", waitKey, attempt: rechecks + 1, deadlineAt };
}

function positiveSetting(key: string, fallback: number): number {
  const raw = dbGetSetting(key);
  const value = raw === null ? Number.NaN : Number(raw.trim());
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function threadWaitDeadlineMs(kind: ThreadWaitKind): number {
  return positiveSetting(threadWaitDeadlineSetting(kind), THREAD_WAIT_DEFAULT_DEADLINE_MINUTES[kind]) * 60_000;
}

export function threadWaitMaxRechecks(): number {
  return Math.floor(positiveSetting(THREAD_WAIT_MAX_RECHECKS_SETTING, THREAD_WAIT_DEFAULT_MAX_RECHECKS));
}

/**
 * What the thread waits for, from its records. The most specific wait wins: a handoff names what the
 * thread waits for from its parent, then an open decision, then a CI follow, then a background task.
 */
export function readThreadWait(input: {
  requestId: string;
  childSessionKey: string;
  childSessionName: string | null | undefined;
  now: number;
}): ThreadWait | null {
  const handoffs = listHandoffs({ childSessionKey: input.childSessionKey });
  const handoff = handoffs[handoffs.length - 1];
  if (handoff) return { kind: handoff.kind, ref: handoff.ref, since: handoff.createdAt };
  const decisions = listDecisions({ type: "thread", id: input.requestId }, true);
  const decision = decisions[decisions.length - 1];
  if (decision) return { kind: "decision", ref: decision.id, since: decision.createdAt };
  const follow = dbListTriggers({ enabledOnly: true })
    .filter(
      (trigger) =>
        isGhFollowTriggerName(trigger.name) &&
        trigger.replySession !== undefined &&
        (trigger.replySession === input.childSessionKey ||
          (input.childSessionName && trigger.replySession === input.childSessionName)),
    )
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (follow) return { kind: "ci", ref: follow.name.slice(GH_FOLLOW_TRIGGER_PREFIX.length), since: follow.createdAt };
  const task = getDb()
    .prepare(`
    SELECT json_extract(s.payload_json, '$.taskId') AS task_id, s.timestamp AS started_at FROM session_events s
    WHERE s.session_key = ? AND s.event_type = 'background_task.started' AND s.timestamp >= ?
      AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM session_events e
        WHERE e.session_key = s.session_key
          AND e.event_type IN ('background_task.finished', '${BACKGROUND_TASK_LOST_EVENT}')
          AND json_extract(e.payload_json, '$.taskId') = json_extract(s.payload_json, '$.taskId')
      )
    ORDER BY s.timestamp DESC LIMIT 1
  `)
    .get(input.childSessionKey, input.now - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS) as
    | { task_id: unknown; started_at: number }
    | undefined
    | null;
  if (task)
    return { kind: "task", ref: typeof task.task_id === "string" ? task.task_id : null, since: task.started_at };
  return null;
}

export function countThreadTurnsStartedSince(childSessionKey: string, since: number): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM session_turns WHERE session_key = ? AND started_at >= ?")
    .get(childSessionKey, since) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

interface WatchRow {
  request_id: string;
  wait_key: string | null;
  rechecks: number;
  last_recheck_at: number | null;
  informed_at: number | null;
  card_wait_key: string | null;
  updated_at: number;
}

export function getThreadWaitWatch(requestId: string): ThreadWaitWatch | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_wait_watch WHERE request_id = ?").get(requestId) as
    | WatchRow
    | undefined;
  return row
    ? {
        requestId: row.request_id,
        waitKey: row.wait_key,
        rechecks: row.rechecks,
        lastRecheckAt: row.last_recheck_at,
        informedAt: row.informed_at,
        cardWaitKey: row.card_wait_key,
        updatedAt: row.updated_at,
      }
    : null;
}

/**
 * Compare-and-set write of the watch: applies only when the row is still the one read (`expected`),
 * or absent when `expected` is null. False when another tick changed it first.
 */
function writeThreadWaitWatch(
  requestId: string,
  expected: ThreadWaitWatch | null,
  next: Omit<ThreadWaitWatch, "requestId">,
  label: string,
): boolean {
  return executeWrite(
    getDb(),
    (db) => {
      if (!expected) {
        return (
          db
            .prepare(`
        INSERT INTO slack_thread_wait_watch
          (request_id, wait_key, rechecks, last_recheck_at, informed_at, card_wait_key, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING
      `)
            .run(
              requestId,
              next.waitKey,
              next.rechecks,
              next.lastRecheckAt,
              next.informedAt,
              next.cardWaitKey,
              next.updatedAt,
            ).changes > 0
        );
      }
      return (
        db
          .prepare(`
        UPDATE slack_thread_wait_watch
        SET wait_key = ?, rechecks = ?, last_recheck_at = ?, informed_at = ?, card_wait_key = ?, updated_at = ?
        WHERE request_id = ? AND updated_at = ? AND wait_key IS ? AND rechecks = ?
      `)
          .run(
            next.waitKey,
            next.rechecks,
            next.lastRecheckAt,
            next.informedAt,
            next.cardWaitKey,
            next.updatedAt,
            requestId,
            expected.updatedAt,
            expected.waitKey,
            expected.rechecks,
          ).changes > 0
      );
    },
    { label },
  );
}

function baseWatch(watch: ThreadWaitWatch | null): Omit<ThreadWaitWatch, "requestId" | "updatedAt"> {
  return {
    waitKey: watch?.waitKey ?? null,
    rechecks: watch?.rechecks ?? 0,
    lastRecheckAt: watch?.lastRecheckAt ?? null,
    informedAt: watch?.informedAt ?? null,
    cardWaitKey: watch?.cardWaitKey ?? null,
  };
}

/** Claim one recheck. False when another tick already moved the watch. */
export function claimThreadWaitRecheck(
  requestId: string,
  watch: ThreadWaitWatch | null,
  action: Extract<ThreadWaitAction, { kind: "recheck" }>,
  now: number,
): boolean {
  return writeThreadWaitWatch(
    requestId,
    watch,
    {
      ...baseWatch(watch),
      waitKey: action.waitKey,
      rechecks: action.attempt,
      lastRecheckAt: now,
      informedAt: null,
      updatedAt: Math.max(now, (watch?.updatedAt ?? 0) + 1),
    },
    "thread-wait-recheck-claim",
  );
}

/** Claim the single parent notice for this wait. */
export function claimThreadWaitInform(
  requestId: string,
  watch: ThreadWaitWatch | null,
  action: Extract<ThreadWaitAction, { kind: "inform" }>,
  now: number,
): boolean {
  return writeThreadWaitWatch(
    requestId,
    watch,
    {
      ...baseWatch(watch),
      waitKey: action.waitKey,
      rechecks: action.rechecks,
      informedAt: now,
      updatedAt: Math.max(now, (watch?.updatedAt ?? 0) + 1),
    },
    "thread-wait-inform-claim",
  );
}

/** Undo a claim whose prompt was not published, so the next tick tries again. */
export function restoreThreadWaitWatch(requestId: string, previous: ThreadWaitWatch | null): void {
  executeWrite(
    getDb(),
    (db) => {
      if (!previous) {
        db.prepare("DELETE FROM slack_thread_wait_watch WHERE request_id = ?").run(requestId);
        return;
      }
      db.prepare(`
        UPDATE slack_thread_wait_watch
        SET wait_key = ?, rechecks = ?, last_recheck_at = ?, informed_at = ?, card_wait_key = ?, updated_at = ?
        WHERE request_id = ?
      `).run(
        previous.waitKey,
        previous.rechecks,
        previous.lastRecheckAt,
        previous.informedAt,
        previous.cardWaitKey,
        previous.updatedAt,
        requestId,
      );
    },
    { label: "thread-wait-restore" },
  );
}

/** Record which wait the card shows. False when another tick already did. */
export function claimThreadWaitCard(
  requestId: string,
  watch: ThreadWaitWatch | null,
  cardWaitKey: string | null,
  now: number,
): boolean {
  return writeThreadWaitWatch(
    requestId,
    watch,
    { ...baseWatch(watch), cardWaitKey, updatedAt: Math.max(now, (watch?.updatedAt ?? 0) + 1) },
    "thread-wait-card-claim",
  );
}

/** The wait as `ravi sessions threads` shows it. */
export interface ThreadWaitSummary {
  kind: ThreadWaitKind;
  ref: string | null;
  since: number;
  deadlineAt: number;
  rechecks: number;
  parentInformed: boolean;
}

export function summarizeThreadWait(input: {
  requestId: string;
  childSessionKey: string;
  childSessionName: string | null | undefined;
  turn: ThreadWaitTurn | null;
  now: number;
}): ThreadWaitSummary | null {
  const wait = readThreadWait(input);
  if (!wait) return null;
  const watch = getThreadWaitWatch(input.requestId);
  const sameWait = watch?.waitKey === threadWaitKey(wait);
  return {
    kind: wait.kind,
    ref: wait.ref,
    since: wait.since,
    deadlineAt: threadWaitDeadlineAt(wait, input.turn, watch, threadWaitDeadlineMs(wait.kind)),
    rechecks: sameWait ? (watch?.rechecks ?? 0) : 0,
    parentInformed: sameWait && watch?.informedAt !== null && watch?.informedAt !== undefined,
  };
}

/** Card label: "Aguardando CI (filipexyz/ravi#1082)". */
export function threadWaitCardLabel(wait: ThreadWait): string {
  return `Aguardando ${THREAD_WAIT_LABELS[wait.kind]}`;
}

export function buildThreadWaitRecheckPrompt(input: {
  parentSessionName: string;
  wait: ThreadWait;
  deadlineMinutes: number;
  attempt: number;
  maxRechecks: number;
}): string {
  const { wait } = input;
  const what = `${wait.kind}${wait.ref ? ` (${wait.ref})` : ""}`;
  const how: Record<ThreadWaitKind, string> = {
    ci: "read the check-runs of the PR's head SHA (`gh api repos/<repo>/commits/<sha>/check-runs`) and the PR state: finished, failed, or no run at all",
    task: "check whether the background task finished or died",
    review: "check whether the review came back for the current head SHA",
    merge: "check whether the PR was merged or closed",
    dispatch: "check whether the work was dispatched",
    instruction: "check whether the instruction arrived",
    decision: "check whether the decision was answered (`ravi decisions show`)",
  };
  return [
    `[System] Execute: [from: ravi runtime] This thread waits on ${what} and its ${input.deadlineMinutes} min deadline passed with nothing new (recheck ${input.attempt} of ${input.maxRechecks}).`,
    `Recheck the state now: ${how[wait.kind]}. Then decide:`,
    "- It moved (finished, failed, answered, merged): act on it now and continue the work.",
    "- It is still pending and healthy: keep waiting; the next deadline starts when this turn ends. Do not report to the parent just to say it is still pending.",
    "- It is gone or stuck (no CI run, follow lost, task dead): fix it (re-run, re-arm the follow) or report the blocker with `ravi sessions report`.",
    '- The work is done: run `ravi sessions close-thread --return "<result>"`.',
    `After ${input.maxRechecks} rechecks in a row with no progress, ${input.parentSessionName} is told. End with @@SILENT@@ so nothing new is posted in the thread.`,
  ].join("\n");
}
