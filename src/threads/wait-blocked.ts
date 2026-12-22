import { executeWrite } from "../db/write-retry.js";
import { THREAD_WAIT_BLOCKED_EVENT_PREFIX } from "./wait-blocked-event.js";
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
 *
 * A reminder is reserved, published and then confirmed (22/12 review of #1525): the count the schedule reads
 * advances only on confirmation, so a process that stops between the reservation and the publication leaves a
 * pending reservation that the next tick resumes with the same delivery id, never a reminder counted and never
 * told. Delivery is at least once; the parent's own durable receipt of each delivery id
 * (`thread-wait-blocked-admission.ts`) admits one delivery id once, whatever the transport's duplicate window.
 */

/** A failure is not told again before this long: the failed-turn notice already told the parent at the time. */
export const THREAD_WAIT_BLOCKED_FIRST_MS = 6 * 3_600_000;
/** Reminders per failed turn and wait. After the last one only a new turn or a different wait is told. */
export const THREAD_WAIT_BLOCKED_MAX_NOTICES = 4;
/** A reservation nobody confirmed or released for this long is resumed (its holder stopped). */
export const THREAD_WAIT_BLOCKED_RESERVATION_LEASE_MS = 2 * 60_000;
/** Event id prefix of the reminder (named in `wait-blocked-event.ts`). */
export { THREAD_WAIT_BLOCKED_EVENT_PREFIX };

/** The persisted episode: one failed turn blocking one wait. A new turn or a different wait starts another. */
export interface ThreadWaitBlockedRecord {
  requestId: string;
  turnId: string;
  waitKey: string;
  /** Reminders confirmed as published for this episode. */
  notices: number;
  /** When the last confirmed reminder was published. */
  notifiedAt: number | null;
  /**
   * When this episode began (its first reservation). The delivery id carries it, so a wait that goes A, B, A again
   * is a new episode with its own delivery ids and never reuses an id the transport may still hold as a duplicate.
   */
  episodeAt: number;
  /** The number of the reminder reserved and not yet confirmed, or null. */
  pendingNotice: number | null;
  /** When the reservation was made or last resumed. */
  pendingAt: number | null;
  /** The version of the row: every write moves it, and every later write is conditioned on it. */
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
  leaseMs?: number;
}

export type ThreadWaitBlockedAction =
  | { kind: "none" }
  | {
      kind: "inform";
      waitKey: string;
      turnId: string;
      /** The number of the reminder to publish (confirmed count + 1, or the pending reservation's number). */
      notices: number;
      blockedSince: number;
      /** Resuming a reservation whose holder stopped: same number, same delivery id. */
      resume: boolean;
    };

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
  const failedAt = turn.completedAt;
  const told = sameEpisode ? record.notices : 0;
  if (told >= (input.maxNotices ?? THREAD_WAIT_BLOCKED_MAX_NOTICES)) return NONE;
  // A reservation of this episode that nobody confirmed: another tick holds it, or its holder stopped. While its
  // lease runs nothing is done; after it the same reminder (same number, same delivery id) is resumed at once,
  // however late: it was already due when it was reserved.
  if (sameEpisode && record.pendingNotice !== null) {
    const leaseMs = input.leaseMs ?? THREAD_WAIT_BLOCKED_RESERVATION_LEASE_MS;
    if (now - (record.pendingAt ?? 0) < leaseMs) return NONE;
    return {
      kind: "inform",
      waitKey,
      turnId: turn.turnId,
      notices: record.pendingNotice,
      blockedSince: failedAt,
      resume: true,
    };
  }
  // The failure's age is the turn's own end, not when the reconciler first looked at it: a failure first seen
  // days late (an upgrade, a long outage) is already old. First reminder after the failure had time to be seen;
  // then the re-inform interval, doubling each time.
  const dueAt =
    told === 0 || !sameEpisode
      ? failedAt + (input.firstMs ?? THREAD_WAIT_BLOCKED_FIRST_MS)
      : (record.notifiedAt ?? failedAt) + input.reinformMs * 2 ** (told - 1);
  if (now < dueAt) return NONE;
  return { kind: "inform", waitKey, turnId: turn.turnId, notices: told + 1, blockedSince: failedAt, resume: false };
}

interface BlockedRow {
  request_id: string;
  turn_id: string;
  wait_key: string;
  notices: number;
  notified_at: number | null;
  episode_at: number;
  pending_notice: number | null;
  pending_at: number | null;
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
        episodeAt: row.episode_at,
        pendingNotice: row.pending_notice,
        pendingAt: row.pending_at,
        updatedAt: row.updated_at,
      }
    : null;
}

/**
 * Reserve one reminder (or resume a reservation whose holder stopped). Compare-and-set against the record read:
 * null when another tick or a restarted process moved it first, so a reminder is reserved by one reconciler at a
 * time. Returns the reservation's version: confirming, releasing or settling it is conditioned on that version,
 * so a late holder can never undo or overwrite what another one wrote since (22/12 review of #1525, B2).
 *
 * The confirmed count is NOT moved here. A reservation of another episode replaces the row: the new episode starts
 * with nothing confirmed.
 */
export function reserveThreadWaitBlocked(
  requestId: string,
  previous: ThreadWaitBlockedRecord | null,
  next: { turnId: string; waitKey: string; notices: number },
  now: number,
): number | null {
  const version = Math.max(now, (previous?.updatedAt ?? 0) + 1);
  const sameEpisode = previous?.turnId === next.turnId && previous.waitKey === next.waitKey;
  const reserved = executeWrite(
    getDb(),
    (db) => {
      if (!previous) {
        return (
          db
            .prepare(`
        INSERT INTO slack_thread_wait_blocked
          (request_id, turn_id, wait_key, notices, notified_at, episode_at, pending_notice, pending_at, updated_at)
        VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING
      `)
            .run(requestId, next.turnId, next.waitKey, now, next.notices, now, version).changes > 0
        );
      }
      return (
        db
          .prepare(`
        UPDATE slack_thread_wait_blocked
        SET turn_id = ?, wait_key = ?, notices = ?, notified_at = ?, episode_at = ?, pending_notice = ?, pending_at = ?,
            updated_at = ?
        WHERE request_id = ? AND updated_at = ? AND turn_id = ? AND wait_key = ? AND notices = ?
      `)
          .run(
            next.turnId,
            next.waitKey,
            sameEpisode ? previous.notices : 0,
            sameEpisode ? previous.notifiedAt : null,
            sameEpisode ? previous.episodeAt : now,
            next.notices,
            now,
            version,
            requestId,
            previous.updatedAt,
            previous.turnId,
            previous.waitKey,
            previous.notices,
          ).changes > 0
      );
    },
    { label: "thread-wait-blocked-reserve" },
  );
  return reserved ? version : null;
}

/** The reminder was published: it counts now, and the schedule goes on from this moment. False when the row moved. */
export function confirmThreadWaitBlocked(requestId: string, version: number, now: number): boolean {
  return executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
      UPDATE slack_thread_wait_blocked
      SET notices = pending_notice, notified_at = ?, pending_notice = NULL, pending_at = NULL, updated_at = ?
      WHERE request_id = ? AND updated_at = ? AND pending_notice IS NOT NULL
    `)
        .run(now, Math.max(now, version + 1), requestId, version).changes > 0,
    { label: "thread-wait-blocked-confirm" },
  );
}

/**
 * The reminder could not be published: give the reservation back so the next tick tries again (same number, so the
 * same delivery id). Only the reservation it made: a row another tick wrote since is left as it is.
 */
export function releaseThreadWaitBlocked(requestId: string, version: number, now: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
      UPDATE slack_thread_wait_blocked
      SET pending_notice = NULL, pending_at = NULL, updated_at = ?
      WHERE request_id = ? AND updated_at = ?
    `)
        .run(Math.max(now, version + 1), requestId, version),
    { label: "thread-wait-blocked-release" },
  );
}

/** Nothing can ever be published for this episode (its authority is gone): close it so no tick tries again. */
function settleThreadWaitBlocked(requestId: string, version: number, now: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(`
      UPDATE slack_thread_wait_blocked
      SET notices = ?, pending_notice = NULL, pending_at = NULL, updated_at = ?
      WHERE request_id = ? AND updated_at = ?
    `)
        .run(THREAD_WAIT_BLOCKED_MAX_NOTICES, Math.max(now, version + 1), requestId, version),
    { label: "thread-wait-blocked-settle" },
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
  /**
   * Whether a request for this thread is still saved or being started, read only when a reminder is due (it lists
   * the runtime's retained requests): "none", "present", or "unknown" when that read was not complete. Anything but
   * "none" sends nothing now and reads again on the next tick: a failed read is never taken as "none".
   */
  retainedWork?: () => "none" | "present" | "unknown";
}

export interface ThreadWaitBlockedPorts {
  /** The tick's time: what the decision reads. */
  now: number;
  /**
   * The clock read again at each write (reserve, confirm, release, settle). A reservation's lease and the schedule's
   * last-notice time start when the write happens, not when the tick began: a slow PR read or transport must not
   * shorten the lease nor pull the next reminder earlier (22/12 review of #1525, N3). Defaults to `now`.
   */
  clock?: () => number;
  /**
   * Tell the parent. `"unavailable"`: the notice can never be published for this turn (its authority is gone);
   * the episode is settled so the next tick does not try forever. A thrown error is a transient failure: the
   * reservation is released and the next tick tries again with the same event id.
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
  if (subject.retainedWork && subject.retainedWork() !== "none") return;
  const at = ports.clock ?? (() => now);
  const version = reserveThreadWaitBlocked(subject.requestId, record, action, at());
  if (version === null) return;
  const held = getThreadWaitBlocked(subject.requestId);
  if (!held || held.updatedAt !== version) return;
  const eventId = `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${subject.requestId}:${action.turnId}:${held.episodeAt}:${action.waitKey}:${action.notices}`;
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
    releaseThreadWaitBlocked(subject.requestId, version, at());
    throw error;
  }
  if (outcome === "unavailable") settleThreadWaitBlocked(subject.requestId, version, at());
  else confirmThreadWaitBlocked(subject.requestId, version, at());
}

/** Quote a value for a copy-paste command line, leaving plain names as they are. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9_.:@%+=/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function hours(ms: number): string {
  const h = Math.max(1, Math.round(ms / 3_600_000));
  return h >= 48 ? `${Math.round(h / 24)} dias` : `${h} h`;
}

/**
 * Fixed text built from the wait's kind, its ref (written by the waiting thread, so thread-controlled text, like the
 * `--ref` of its own report), ages, counts and the quoted thread name. No provider error text enters it.
 */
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
    `e esse turno não será retomado sozinho (só uma instrução, ou o evento de um follow de CI ativo, inicia outro): um aviso anterior sobre essa espera não significa que a thread esteja viva. ` +
    `Lembrete ${input.notices} de ${THREAD_WAIT_BLOCKED_MAX_NOTICES}${last ? " (último: depois só um turno novo ou outra espera é avisado)" : ""}. ` +
    `Causa: ravi sessions trace ${thread} --explain. ` +
    `Para seguir, mande uma instrução à thread (ravi sessions thread-send ${thread} "<instrução>"); o turno que falhou pode ter rodado parte do trabalho, então confira o estado antes de repetir. ` +
    `Para desistir: ravi sessions close-thread --session ${thread} --return "<resultado>" (recusa enquanto houver decisão aberta ou follow ativo: resolva antes).`
  );
}
