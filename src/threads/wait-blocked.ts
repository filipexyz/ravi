import { executeWrite } from "../db/write-retry.js";
import { getDb } from "../router/router-db.js";
import {
  readThreadWait,
  THREAD_WAIT_LABELS,
  threadWaitKey,
  threadWaitReinformMs,
  type ThreadWait,
  type ThreadWaitTurn,
} from "./wait.js";

/**
 * A wait the thread can no longer move, because its latest turn failed.
 *
 * The wait rule (wait.ts) reads the wait's own subject (the PR, the task, the decision), and the failed-turn
 * notice (thread-lifecycle.ts) is told once per physical turn. Together they left a hole (22/12, the thread of
 * #1500): the thread's turns died on an exhausted model quota (16/12), the parent was told about each failed turn
 * once, and the CI wait it followed was told as settled ("pai avisado"). From then on nothing said again that the
 * thread itself was stopped, nothing re-read that state, and the thread sat 5 days with a wait that looked
 * handled. This rule closes it: while the thread is open, has a wait and its latest turn is a failure that nothing
 * replaced, the parent is reminded, with the cause and the next step, on a bounded schedule.
 *
 * It only tells. It never wakes the thread, never resumes or answers anything for the owner, never touches a
 * decision, a pause or a nudge: whether to retry is the parent's (the failed turn may have run part of its work).
 * Core, channel-free: the adapter supplies the subject and the one port that tells the parent.
 */

/** A failure is not told again before this long: the failed-turn notice already told the parent at the time. */
export const THREAD_WAIT_BLOCKED_FIRST_MS = 6 * 3_600_000;
/** Reminders per failed turn and wait. After the last one only a new turn or a different wait is told. */
export const THREAD_WAIT_BLOCKED_MAX_NOTICES = 4;
/** Event id prefix of the reminder. */
export const THREAD_WAIT_BLOCKED_EVENT_PREFIX = "slack-thread-wait-blocked:";

/** The persisted episode: one failed turn blocking one wait. A new turn or a different wait starts another. */
export interface ThreadWaitBlockedRecord {
  requestId: string;
  turnId: string;
  waitKey: string;
  /** Reminders told (or claimed) for this episode. */
  notices: number;
  notifiedAt: number | null;
  updatedAt: number;
}

export interface ThreadWaitBlockedHealth {
  state: string;
  reason: string | null;
  turnId: string | null;
  /** When the failure was first observed (the turn health's `since`); the failure's age is the turn's own end. */
  since: number;
}

export interface ThreadWaitBlockedInput {
  now: number;
  threadOpen: boolean;
  wait: ThreadWait | null;
  /** The thread's latest turn and its recorded health. */
  turn: ThreadWaitTurn | null;
  health: ThreadWaitBlockedHealth | null;
  /** A prompt waits for the thread's runtime: it is not stopped, it is about to start. */
  queuedPrompt: boolean;
  /**
   * The failed turn is a request the runtime holds for a model credential and resumes when it returns: it is
   * not abandoned. The adapter reads that from the runtime's own record; the rule never assumes how long it lasts.
   */
  retained?: boolean;
  record: ThreadWaitBlockedRecord | null;
  reinformMs: number;
  maxNotices?: number;
  firstMs?: number;
}

export type ThreadWaitBlockedAction =
  | { kind: "none" }
  | { kind: "inform"; waitKey: string; turnId: string; notices: number; blockedSince: number };

const NONE: ThreadWaitBlockedAction = { kind: "none" };

/** Pure decision. The reconciliation applies it with a compare-and-set write. */
export function decideThreadWaitBlocked(input: ThreadWaitBlockedInput): ThreadWaitBlockedAction {
  const { now, wait, turn, health, record } = input;
  if (!input.threadOpen || !wait || !turn || !health) return NONE;
  // Only a failure nothing replaced blocks the wait: a newer turn, a running one or a queued prompt ends it.
  if (health.state !== "attention" || health.reason !== "failed" || !health.turnId) return NONE;
  if (health.turnId !== turn.turnId || turn.completedAt === null) return NONE;
  if (input.queuedPrompt || input.retained) return NONE;
  const waitKey = threadWaitKey(wait);
  const sameEpisode = record?.turnId === turn.turnId && record.waitKey === waitKey;
  const told = sameEpisode ? record.notices : 0;
  if (told >= (input.maxNotices ?? THREAD_WAIT_BLOCKED_MAX_NOTICES)) return NONE;
  // The failure's age is the turn's own end, not when the reconciler first looked at it: a failure first seen
  // days late (an upgrade, a long outage) is already old. First reminder after the failure had time to be seen;
  // then the re-inform interval, doubling each time.
  const failedAt = turn.completedAt;
  const dueAt =
    told === 0 || !sameEpisode
      ? failedAt + (input.firstMs ?? THREAD_WAIT_BLOCKED_FIRST_MS)
      : (record.notifiedAt ?? failedAt) + input.reinformMs * 2 ** (told - 1);
  if (now < dueAt) return NONE;
  return { kind: "inform", waitKey, turnId: turn.turnId, notices: told + 1, blockedSince: failedAt };
}

interface BlockedRow {
  request_id: string;
  turn_id: string;
  wait_key: string;
  notices: number;
  notified_at: number | null;
  updated_at: number;
}

export function getThreadWaitBlocked(requestId: string): ThreadWaitBlockedRecord | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_wait_blocked WHERE request_id = ?").get(requestId) as
    | BlockedRow
    | undefined;
  return row
    ? {
        requestId: row.request_id,
        turnId: row.turn_id,
        waitKey: row.wait_key,
        notices: row.notices,
        notifiedAt: row.notified_at,
        updatedAt: row.updated_at,
      }
    : null;
}

/**
 * Claim one reminder. Compare-and-set against the record read: null when another tick or a restarted process
 * claimed first, so a reminder is claimed once however many reconcilers run. Returns the claim's `updatedAt`,
 * which the restore needs to undo only its own claim.
 */
export function claimThreadWaitBlocked(
  requestId: string,
  previous: ThreadWaitBlockedRecord | null,
  next: { turnId: string; waitKey: string; notices: number },
  now: number,
): number | null {
  const updatedAt = Math.max(now, (previous?.updatedAt ?? 0) + 1);
  const claimed = executeWrite(
    getDb(),
    (db) => {
      if (!previous) {
        return (
          db
            .prepare(`
        INSERT INTO slack_thread_wait_blocked (request_id, turn_id, wait_key, notices, notified_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING
      `)
            .run(requestId, next.turnId, next.waitKey, next.notices, now, updatedAt).changes > 0
        );
      }
      return (
        db
          .prepare(`
        UPDATE slack_thread_wait_blocked
        SET turn_id = ?, wait_key = ?, notices = ?, notified_at = ?, updated_at = ?
        WHERE request_id = ? AND updated_at = ? AND turn_id = ? AND wait_key = ? AND notices = ?
      `)
          .run(
            next.turnId,
            next.waitKey,
            next.notices,
            now,
            updatedAt,
            requestId,
            previous.updatedAt,
            previous.turnId,
            previous.waitKey,
            previous.notices,
          ).changes > 0
      );
    },
    { label: "thread-wait-blocked-claim" },
  );
  return claimed ? updatedAt : null;
}

/**
 * Undo a claim whose notice was not published, so the next tick tries again. Only the claim it made: a row another
 * tick wrote since (`updated_at` moved) is left as it is.
 */
export function restoreThreadWaitBlocked(
  requestId: string,
  previous: ThreadWaitBlockedRecord | null,
  claimedAt: number,
): void {
  executeWrite(
    getDb(),
    (db) => {
      if (!previous) {
        db.prepare("DELETE FROM slack_thread_wait_blocked WHERE request_id = ? AND updated_at = ?").run(
          requestId,
          claimedAt,
        );
        return;
      }
      db.prepare(`
        UPDATE slack_thread_wait_blocked
        SET turn_id = ?, wait_key = ?, notices = ?, notified_at = ?, updated_at = ?
        WHERE request_id = ? AND updated_at = ?
      `).run(
        previous.turnId,
        previous.waitKey,
        previous.notices,
        previous.notifiedAt,
        previous.updatedAt,
        requestId,
        claimedAt,
      );
    },
    { label: "thread-wait-blocked-restore" },
  );
}

export interface ThreadWaitBlockedSubject {
  requestId: string;
  open: boolean;
  childSessionKey: string;
  childSessionName: string | null | undefined;
  turn: ThreadWaitTurn | null;
  health: ThreadWaitBlockedHealth | null;
  queuedPrompt: boolean;
  retained: boolean;
}

export interface ThreadWaitBlockedPorts {
  now: number;
  /**
   * Tell the parent. `"unavailable"`: the notice can never be published for this turn (its authority is gone);
   * the episode is settled so the next tick does not try forever. A thrown error is a transient failure: the
   * claim is undone and the next tick tries again with the same event id.
   */
  informParent: (input: {
    stamp: string;
    eventId: string;
    headline: string;
    wait: ThreadWait;
    turnId: string;
    notices: number;
  }) => Promise<"sent" | "unavailable">;
}

/** The one reminder per tick for this thread, or nothing. */
export async function reconcileThreadWaitBlocked(
  subject: ThreadWaitBlockedSubject,
  ports: ThreadWaitBlockedPorts,
): Promise<void> {
  const { now } = ports;
  if (!subject.open) return;
  const wait = readThreadWait({
    requestId: subject.requestId,
    childSessionKey: subject.childSessionKey,
    childSessionName: subject.childSessionName,
    now,
  });
  const record = getThreadWaitBlocked(subject.requestId);
  const action = decideThreadWaitBlocked({
    now,
    threadOpen: subject.open,
    wait,
    turn: subject.turn,
    health: subject.health,
    queuedPrompt: subject.queuedPrompt,
    retained: subject.retained,
    record,
    reinformMs: threadWaitReinformMs(),
  });
  if (action.kind === "none" || !wait) return;
  const claimedAt = claimThreadWaitBlocked(subject.requestId, record, action, now);
  if (claimedAt === null) return;
  const eventId = `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${subject.requestId}:${action.turnId}:${action.waitKey}:${action.notices}`;
  let outcome: "sent" | "unavailable";
  try {
    outcome = await ports.informParent({
      stamp: String(action.notices),
      eventId,
      headline: describeThreadWaitBlocked({
        wait,
        now,
        blockedSince: action.blockedSince,
        notices: action.notices,
        thread: subject.childSessionName ?? subject.childSessionKey,
      }),
      wait,
      turnId: action.turnId,
      notices: action.notices,
    });
  } catch (error) {
    restoreThreadWaitBlocked(subject.requestId, record, claimedAt);
    throw error;
  }
  // Nothing can be published for this turn: settle the episode (the claim stays at its last count and no
  // later reminder is attempted until a new turn or a different wait starts another one).
  if (outcome === "unavailable") settleThreadWaitBlocked(subject.requestId, action, now);
}

function settleThreadWaitBlocked(
  requestId: string,
  action: Extract<ThreadWaitBlockedAction, { kind: "inform" }>,
  now: number,
): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(
          "UPDATE slack_thread_wait_blocked SET notices = ?, updated_at = ? WHERE request_id = ? AND turn_id = ? AND wait_key = ?",
        )
        .run(THREAD_WAIT_BLOCKED_MAX_NOTICES, now + 1, requestId, action.turnId, action.waitKey),
    { label: "thread-wait-blocked-settle" },
  );
}

/** Quote a value for a copy-paste command line, leaving plain names as they are. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9_.:@%+=/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function hours(ms: number): string {
  const h = Math.max(1, Math.round(ms / 3_600_000));
  return h >= 48 ? `${Math.round(h / 24)} dias` : `${h} h`;
}

/** Fixed text: kind, ref, ages and counts only; no external text enters it. */
export function describeThreadWaitBlocked(input: {
  wait: ThreadWait;
  now: number;
  blockedSince: number;
  notices: number;
  thread: string;
}): string {
  const { wait } = input;
  const what = `${THREAD_WAIT_LABELS[wait.kind]}${wait.ref ? ` (${wait.ref})` : ""}`;
  const last = input.notices >= THREAD_WAIT_BLOCKED_MAX_NOTICES;
  const thread = shellArg(input.thread);
  return (
    `está aguardando ${what} há ${hours(input.now - wait.since)}, mas o último turno da thread falhou há ${hours(input.now - input.blockedSince)} ` +
    `e nada a acordará sozinho: um aviso anterior sobre essa espera não significa que a thread esteja viva. ` +
    `Lembrete ${input.notices} de ${THREAD_WAIT_BLOCKED_MAX_NOTICES}${last ? " (último: depois só um turno novo ou outra espera é avisado)" : ""}. ` +
    `Causa: ravi sessions trace ${thread} --explain. ` +
    `Para seguir, mande uma instrução à thread (ravi sessions thread-send ${thread} "<instrução>"); o turno que falhou pode ter rodado parte do trabalho, então confira o estado antes de repetir. ` +
    `Para desistir: ravi sessions close-thread --session ${thread} --return "<resultado>".`
  );
}
