import { executeWrite } from "../db/write-retry.js";
import { parsePrRef, prCiStateSignature, type PrCiState } from "../hooks/gh-pr-ci-state.js";
import { listDecisions } from "../decisions/store.js";
import { HANDOFF_KINDS, type HandoffKind, listHandoffs } from "../handoffs/store.js";
import { DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS } from "../runtime/background-work.js";
import { BACKGROUND_TASK_LOST_EVENT } from "../runtime/restart-background-tasks.js";
import type { TurnOrigin } from "../runtime/turn-provenance.js";
import { dbGetSetting, getDb } from "../router/router-db.js";
import type { SessionTurnRecord } from "../session-trace/types.js";
import { GH_FOLLOW_TRIGGER_PREFIX, isGhFollowTriggerName } from "../triggers/follow-trigger-names.js";
import { dbListTriggersByNamePrefix, dbListTriggersByReplySession } from "../triggers/triggers-db.js";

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

export const THREAD_WAIT_KINDS = ["ci", "task", ...HANDOFF_KINDS] as const satisfies readonly ThreadWaitKind[];

/**
 * Waits the thread itself can move: it looks at CI or its task and acts. Every other wait (review,
 * merge, dispatch, instruction, decision) is the parent's or the owner's to move; waking the thread's
 * model to look at it again teaches nothing, so those deadlines are checked by the core alone.
 */
export function threadWaitWakesThread(kind: ThreadWaitKind): boolean {
  return kind === "ci" || kind === "task";
}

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
/**
 * A person writing in the thread keeps the rule away (the thread is talking to them), but not forever: a
 * latest turn with no recorded origin (`unknown`) is also read as a person, and the runtime's own wakes used
 * to land there. After this long with no other turn the wait is counted again, without waking the thread.
 */
export const THREAD_WAIT_PERSON_QUIET_MS = 24 * 60 * 60_000;
/** How often a wait already told to the parent, on a PR still open, reads the PR again (state change only). */
export const THREAD_WAIT_PR_REPROBE_MS = 60 * 60_000;
/** A wait on a PR still open and still not moving is told to the parent again after this long. */
export const THREAD_WAIT_DEFAULT_REINFORM_MINUTES = 12 * 60;
export const THREAD_WAIT_REINFORM_SETTING = "threads.wait.reinformMinutes";
/**
 * A wait whose PR stays open and unchanged is told again at most this many times (after the re-inform
 * interval, doubling each time: 12 h, 24 h, 48 h by default). After that only a change of the PR is told:
 * the attention of the parent is the cost, and a decision already told is not repeated.
 */
export const THREAD_WAIT_MAX_UNCHANGED_REINFORMS = 3;
export const THREAD_WAIT_MAX_RECHECKS_SETTING = "threads.wait.maxRechecks";
export function threadWaitDeadlineSetting(kind: ThreadWaitKind): string {
  return `threads.wait.${kind}.deadlineMinutes`;
}
/** Event id prefix of the recheck turn. */
export const THREAD_WAIT_RECHECK_EVENT_PREFIX = "slack-thread-wait-recheck:";
/** Event id prefix of the turn that tells a thread its PR went into conflict. */
export const THREAD_WAIT_CONFLICT_EVENT_PREFIX = "slack-thread-wait-conflict:";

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
  /** Fingerprint of the PR (see `prCiStateSignature`) when the parent was last told; null when unread. */
  informedState?: string | null;
  /** When the PR of a wait already told to the parent was last read. */
  stateCheckedAt?: number | null;
  /** Notices since the last change of the PR that told it unchanged (see THREAD_WAIT_MAX_UNCHANGED_REINFORMS). */
  reinforms?: number;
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
  /**
   * The thread moved since `since` (the last recheck): a turn other than the recheck itself and the return
   * rule's follow-up of it (see `threadProgressedSince`).
   */
  progressSince: (since: number) => boolean;
  /** Any turn of the thread since the parent was told (no recheck echo to skip). Defaults to `progressSince`. */
  progressSinceInform?: (since: number) => boolean;
  /** The wait names a PR (`owner/repo#n` or `owner/repo#n@<sha>`): its state can be read again. */
  namesPr?: boolean;
  /** Minimum time between two reads of the PR of a wait the parent was already told about. */
  reprobeMs?: number;
}

export type ThreadWaitAction =
  | { kind: "none" }
  /** `wakeThread: false`: the core counts the deadline without a turn (see `threadWaitWakesThread`). */
  | { kind: "recheck"; waitKey: string; attempt: number; deadlineAt: number; wakeThread: boolean }
  | { kind: "inform"; waitKey: string; rechecks: number }
  /**
   * The parent was told about this wait and nothing moved since, but the wait names a PR still worth
   * reading: read it again and tell the parent only when it changed (conflict, new head, CI result) or
   * after the long re-inform interval.
   */
  | { kind: "reprobe"; waitKey: string; rechecks: number };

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
  return input.progressSince(watch.lastRecheckAt) ? 0 : watch.rechecks;
}

/** Pure decision. The reconciliation applies it with compare-and-set writes. */
export function decideThreadWait(input: ThreadWaitInput): ThreadWaitAction {
  const { wait, turn, now, watch } = input;
  if (!input.threadOpen || !wait) return NONE;
  if (turn && turn.completedAt === null) return NONE;
  if (input.queuedPrompt) return NONE;
  // A person in the thread is there to read it; the thread is talking to them. A turn with no recorded
  // origin counts as a person, but only for a while: past THREAD_WAIT_PERSON_QUIET_MS with no other turn
  // nobody is talking, and the wait is counted again without waking the thread's model.
  const personTurn = turn !== null && (input.turnOrigin === "human" || input.turnOrigin === "unknown");
  if (personTurn && now - (turn.completedAt ?? turn.startedAt) < THREAD_WAIT_PERSON_QUIET_MS) return NONE;
  const waitKey = threadWaitKey(wait);
  const deadlineAt = threadWaitDeadlineAt(wait, turn, watch, input.deadlineMs);
  if (now < deadlineAt) return NONE;
  // The parent was already told about this wait (settled CI, or the recheck limit): asking again waits
  // for progress or a new wait. A wait on a PR is read again now and then: a PR that went into conflict
  // or got a new head after the notice must not sit unseen (#1089, 28/11 → 04/12).
  if (
    watch?.waitKey === waitKey &&
    watch.informedAt !== null &&
    watch.informedAt !== undefined &&
    !(input.progressSinceInform ?? input.progressSince)(watch.informedAt)
  ) {
    if (!input.namesPr) return NONE;
    const lastRead = Math.max(watch.informedAt, watch.stateCheckedAt ?? 0);
    if (now - lastRead < (input.reprobeMs ?? THREAD_WAIT_PR_REPROBE_MS)) return NONE;
    return { kind: "reprobe", waitKey, rechecks: watch.rechecks };
  }
  const rechecks = rechecksWithoutProgress(input, waitKey);
  if (rechecks >= input.maxRechecks) {
    // Told once; asking again waits for progress or a new wait.
    if (watch?.informedAt !== null && watch?.informedAt !== undefined && watch.waitKey === waitKey) return NONE;
    return { kind: "inform", waitKey, rechecks };
  }
  return {
    kind: "recheck",
    waitKey,
    attempt: rechecks + 1,
    deadlineAt,
    // Never wake a thread whose latest turn was a person's: only the core counts its deadline.
    wakeThread: threadWaitWakesThread(wait.kind) && !personTurn,
  };
}

/** The PR a wait names, when it names one: a CI follow (`owner/repo#n`) or a handoff ref (`owner/repo#n@<sha>`). */
export function threadWaitPrRef(wait: ThreadWait): string | null {
  return wait.ref && parsePrRef(wait.ref) ? wait.ref : null;
}

export function threadWaitReinformMs(): number {
  return positiveSetting(THREAD_WAIT_REINFORM_SETTING, THREAD_WAIT_DEFAULT_REINFORM_MINUTES) * 60_000;
}

export { prCiStateSignature };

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

/** The newest enabled `gh-follow:*` trigger that replies to the thread: it will wake it on CI and PR events. */
export function findThreadCiFollow(
  childSessionKey: string,
  childSessionName: string | null | undefined,
): { name: string; createdAt: number } | null {
  return (
    dbListTriggersByReplySession([childSessionKey, childSessionName], { enabledOnly: true })
      .filter(
        (trigger) =>
          isGhFollowTriggerName(trigger.name) &&
          trigger.replySession !== undefined &&
          (trigger.replySession === childSessionKey || (childSessionName && trigger.replySession === childSessionName)),
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null
  );
}

/**
 * The newest background task of the session that has neither finished nor been declared lost, younger than
 * the background-task TTL (after which the runtime drops it).
 */
export function findThreadBackgroundTask(
  childSessionKey: string,
  now: number,
): { taskId: string | null; startedAt: number } | null {
  const row = getDb()
    .prepare(`
    SELECT json_extract(s.payload_json, '$.taskId') AS task_id, s.timestamp AS started_at FROM session_events s
    WHERE s.session_key = ? AND s.event_type = 'background_task.started' AND s.timestamp >= ?
      AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM session_events e
        WHERE e.session_key = s.session_key
          AND (e.timestamp, e.id) > (s.timestamp, s.id)
          AND e.event_type IN ('background_task.finished', '${BACKGROUND_TASK_LOST_EVENT}')
          AND json_extract(e.payload_json, '$.taskId') = json_extract(s.payload_json, '$.taskId')
      )
    ORDER BY s.timestamp DESC, s.id DESC LIMIT 1
  `)
    .get(childSessionKey, now - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS) as
    | { task_id: unknown; started_at: number }
    | undefined
    | null;
  return row ? { taskId: typeof row.task_id === "string" ? row.task_id : null, startedAt: row.started_at } : null;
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
  const follow = findThreadCiFollow(input.childSessionKey, input.childSessionName);
  if (follow) return { kind: "ci", ref: follow.name.slice(GH_FOLLOW_TRIGGER_PREFIX.length), since: follow.createdAt };
  const task = findThreadBackgroundTask(input.childSessionKey, input.now);
  if (task) return { kind: "task", ref: task.taskId, since: task.startedAt };
  return null;
}

/**
 * Every session's wait in one pass, for the session queue: the same precedence as `readThreadWait`
 * (handoff, then open thread decision, then CI follow, then background task), but each source is read
 * ONCE per call instead of once per session (with hundreds of followed sessions the per-session reader
 * scanned every trigger for each of them). Discovery covers every wait kind, so a session whose only
 * wait is a decision or a background task is found too. Keyed by session key.
 */
export interface ThreadWaitBatchSources {
  handoffs(): ReturnType<typeof listHandoffs>;
  decisions(): ReturnType<typeof listDecisions>;
  triggers(): ReturnType<typeof dbListTriggersByNamePrefix>;
  tasks(since: number): { session_key: string; task_id: unknown; started_at: number }[];
}

function readOpenBackgroundTasks(since: number): { session_key: string; task_id: unknown; started_at: number }[] {
  return getDb()
    .prepare(`
    SELECT s.session_key AS session_key, json_extract(s.payload_json, '$.taskId') AS task_id, s.timestamp AS started_at
    FROM session_events s
    WHERE s.event_type = 'background_task.started' AND s.timestamp >= ?
      AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM session_events e
        WHERE e.session_key = s.session_key
          AND (e.timestamp, e.id) > (s.timestamp, s.id)
          AND e.event_type IN ('background_task.finished', '${BACKGROUND_TASK_LOST_EVENT}')
          AND json_extract(e.payload_json, '$.taskId') = json_extract(s.payload_json, '$.taskId')
      )
    ORDER BY s.timestamp ASC, s.id ASC
  `)
    .all(since) as { session_key: string; task_id: unknown; started_at: number }[];
}

/** The stores the batch reads; tests pass their own so they never depend on shared state. */
export const defaultThreadWaitBatchSources: ThreadWaitBatchSources = {
  handoffs: () => listHandoffs(),
  decisions: () => listDecisions(undefined, true),
  // Only the PR follows are read here (the loop below skips every other trigger).
  triggers: () => dbListTriggersByNamePrefix(GH_FOLLOW_TRIGGER_PREFIX, { enabledOnly: true }),
  tasks: readOpenBackgroundTasks,
};

export function readThreadWaitsBatch(
  now: number,
  resolveKey: (replySession: string) => string | null,
  sources: ThreadWaitBatchSources = defaultThreadWaitBatchSources,
): Map<string, ThreadWait> {
  const handoffByKey = new Map<string, ThreadWait>();
  for (const handoff of sources.handoffs()) {
    // listHandoffs is oldest first: the latest one per thread wins, as in readThreadWait.
    handoffByKey.set(handoff.childSessionKey, { kind: handoff.kind, ref: handoff.ref, since: handoff.createdAt });
  }
  const decisionByKey = new Map<string, ThreadWait>();
  for (const decision of sources.decisions()) {
    if (decision.origin.type !== "thread" || !decision.origin.sessionKey) continue;
    decisionByKey.set(decision.origin.sessionKey, { kind: "decision", ref: decision.id, since: decision.createdAt });
  }
  const followByReply = new Map<string, { name: string; createdAt: number }>();
  for (const trigger of sources.triggers()) {
    if (!isGhFollowTriggerName(trigger.name) || trigger.replySession === undefined) continue;
    const previous = followByReply.get(trigger.replySession);
    if (!previous || trigger.createdAt > previous.createdAt) {
      followByReply.set(trigger.replySession, { name: trigger.name, createdAt: trigger.createdAt });
    }
  }
  const taskRows = sources.tasks(now - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS);
  const taskByKey = new Map<string, ThreadWait>();
  for (const row of taskRows) {
    taskByKey.set(row.session_key, {
      kind: "task",
      ref: typeof row.task_id === "string" ? row.task_id : null,
      since: row.started_at,
    });
  }

  const keys = new Set<string>([...handoffByKey.keys(), ...decisionByKey.keys(), ...taskByKey.keys()]);
  const followKeys = new Map<string, ThreadWait>();
  for (const [reply, follow] of followByReply) {
    const key = resolveKey(reply);
    if (!key) continue;
    const wait: ThreadWait = {
      kind: "ci",
      ref: follow.name.slice(GH_FOLLOW_TRIGGER_PREFIX.length),
      since: follow.createdAt,
    };
    const previous = followKeys.get(key);
    if (!previous || wait.since > previous.since) followKeys.set(key, wait);
    keys.add(key);
  }
  const out = new Map<string, ThreadWait>();
  for (const key of keys) {
    const wait = handoffByKey.get(key) ?? decisionByKey.get(key) ?? followKeys.get(key) ?? taskByKey.get(key);
    if (wait) out.set(key, wait);
  }
  return out;
}

/**
 * Whether the thread moved since the last recheck. The recheck's own turn (the first one after it, when
 * the recheck woke the thread) and the return rule's follow-up of that turn (it asks a turn that replied
 * with text for a return) are the rule's own echo, not progress; any other turn (a CI event, an
 * instruction, a person) is.
 */
export function threadProgressedSince(input: {
  childSessionKey: string;
  since: number;
  wokeThread: boolean;
  /** The return rule's watch: `turnId` is the turn it asked, `nudgedAt` when. */
  returnWatch: { turnId: string | null; nudgedAt: number | null } | null;
}): boolean {
  const turns = getDb()
    .prepare(
      "SELECT turn_id, started_at FROM session_turns WHERE session_key = ? AND started_at >= ? ORDER BY started_at ASC, turn_id ASC",
    )
    .all(input.childSessionKey, input.since) as Array<{ turn_id: string; started_at: number }>;
  if (!input.wokeThread) return turns.length > 0;
  const [recheckTurn, ...rest] = turns;
  if (!recheckTurn) return false;
  const nudge = input.returnWatch;
  if (nudge?.turnId === recheckTurn.turn_id && nudge.nudgedAt !== null) {
    const followup = rest.findIndex((turn) => turn.started_at >= (nudge.nudgedAt as number));
    if (followup !== -1) rest.splice(followup, 1);
  }
  return rest.length > 0;
}

interface WatchRow {
  request_id: string;
  wait_key: string | null;
  rechecks: number;
  last_recheck_at: number | null;
  informed_at: number | null;
  card_wait_key: string | null;
  updated_at: number;
  informed_state: string | null;
  state_checked_at: number | null;
  reinforms: number | null;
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
        informedState: row.informed_state ?? null,
        stateCheckedAt: row.state_checked_at ?? null,
        reinforms: row.reinforms ?? 0,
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
          (request_id, wait_key, rechecks, last_recheck_at, informed_at, card_wait_key, updated_at,
           informed_state, state_checked_at, reinforms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING
      `)
            .run(
              requestId,
              next.waitKey,
              next.rechecks,
              next.lastRecheckAt,
              next.informedAt,
              next.cardWaitKey,
              next.updatedAt,
              next.informedState ?? null,
              next.stateCheckedAt ?? null,
              next.reinforms ?? 0,
            ).changes > 0
        );
      }
      return (
        db
          .prepare(`
        UPDATE slack_thread_wait_watch
        SET wait_key = ?, rechecks = ?, last_recheck_at = ?, informed_at = ?, card_wait_key = ?, updated_at = ?,
            informed_state = ?, state_checked_at = ?, reinforms = ?
        WHERE request_id = ? AND updated_at = ? AND wait_key IS ? AND rechecks = ?
      `)
          .run(
            next.waitKey,
            next.rechecks,
            next.lastRecheckAt,
            next.informedAt,
            next.cardWaitKey,
            next.updatedAt,
            next.informedState ?? null,
            next.stateCheckedAt ?? null,
            next.reinforms ?? 0,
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
    informedState: watch?.informedState ?? null,
    stateCheckedAt: watch?.stateCheckedAt ?? null,
    reinforms: watch?.reinforms ?? 0,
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
      informedState: null,
      stateCheckedAt: null,
      reinforms: 0,
      updatedAt: Math.max(now, (watch?.updatedAt ?? 0) + 1),
    },
    "thread-wait-recheck-claim",
  );
}

/** Claim the parent notice for this wait, with the PR fingerprint it tells (null when no PR was read). */
export function claimThreadWaitInform(
  requestId: string,
  watch: ThreadWaitWatch | null,
  action: { waitKey: string; rechecks: number },
  now: number,
  informedState: string | null = null,
  reinforms = 0,
): boolean {
  return writeThreadWaitWatch(
    requestId,
    watch,
    {
      ...baseWatch(watch),
      waitKey: action.waitKey,
      rechecks: action.rechecks,
      informedAt: now,
      informedState,
      stateCheckedAt: now,
      reinforms,
      updatedAt: Math.max(now, (watch?.updatedAt ?? 0) + 1),
    },
    "thread-wait-inform-claim",
  );
}

/**
 * Record that the PR of an already-told wait was read now and nothing is told: the next read waits again.
 * `seed` records the fingerprint of a wait told before fingerprints existed, without a notice.
 */
export function claimThreadWaitStateCheck(
  requestId: string,
  watch: ThreadWaitWatch,
  now: number,
  seed?: string,
): boolean {
  return writeThreadWaitWatch(
    requestId,
    watch,
    {
      ...baseWatch(watch),
      stateCheckedAt: now,
      ...(seed !== undefined ? { informedState: seed } : {}),
      updatedAt: Math.max(now, watch.updatedAt + 1),
    },
    "thread-wait-state-check",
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
        SET wait_key = ?, rechecks = ?, last_recheck_at = ?, informed_at = ?, card_wait_key = ?, updated_at = ?,
            informed_state = ?, state_checked_at = ?, reinforms = ?
        WHERE request_id = ?
      `).run(
        previous.waitKey,
        previous.rechecks,
        previous.lastRecheckAt,
        previous.informedAt,
        previous.cardWaitKey,
        previous.updatedAt,
        previous.informedState ?? null,
        previous.stateCheckedAt ?? null,
        previous.reinforms ?? 0,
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

/**
 * Another path rewrote the card (a progress report, a reopen): forget which wait it shows, so the next
 * reconciliation puts the wait back on it.
 */
export function forgetThreadWaitCard(requestId: string): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(
          "UPDATE slack_thread_wait_watch SET card_wait_key = NULL WHERE request_id = ? AND card_wait_key IS NOT NULL",
        )
        .run(requestId),
    { label: "thread-wait-card-forget" },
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
    '- The work is done: hand the result with `ravi sessions report "<result>"`; once nothing is waited on, the thread closes by itself about 2 min after this turn ends.',
    `After ${input.maxRechecks} rechecks in a row with no progress, ${input.parentSessionName} is told. End with @@SILENT@@ so nothing new is posted in the thread.`,
  ].join("\n");
}

/** The turn that tells a waiting thread its PR went into conflict with the base: cause, next step, way out. */
export function buildThreadWaitConflictPrompt(input: {
  parentSessionName: string;
  wait: ThreadWait;
  state: PrCiState;
}): string {
  const head = input.state.headSha ? ` (head ${input.state.headSha.slice(0, 8)})` : "";
  return [
    `[System] Execute: [from: ravi runtime] This thread waits on ${input.wait.kind}${input.wait.ref ? ` (${input.wait.ref})` : ""}, but the PR no longer merges into its base${head}: GitHub runs no CI on a conflicted head, so this wait never ends by itself.`,
    "Next step: integrate the base by merge (never rebase), resolve the conflict, publish again, and report with `--awaiting review` once the quality gate of the new head is green.",
    `If the PR is no longer this thread's work, or it was abandoned, close the thread with \`ravi sessions close-thread --return "<why>"\`. ${input.parentSessionName} was told the same cause.`,
    "End with @@SILENT@@ so nothing new is posted in the thread.",
  ].join("\n");
}

/**
 * A CI wait whose PR or check-runs already ended. The deadline passing on such a wait is not "CI is slow":
 * the thread missed (or never got) the event that ends it. The core reads the state itself and tells the
 * parent once, instead of waking the thread's model to look again. A run still in progress is not settled.
 */
export function ciWaitSettlement(state: PrCiState | null): { settled: true; headline: string } | { settled: false } {
  if (!state) return { settled: false };
  const head = state.headSha ? ` (head ${state.headSha.slice(0, 8)})` : "";
  if (state.pr === "merged") return { settled: true, headline: "esperava CI, mas a PR já foi mergeada." };
  if (state.pr === "closed") return { settled: true, headline: "esperava CI, mas a PR foi fechada sem merge." };
  if (state.conflict === true)
    return {
      settled: true,
      headline:
        `esperava CI, mas a PR está em conflito com a base${head}: nenhum CI roda num head em conflito, então ` +
        "essa espera não termina sozinha. Próximo passo: integrar a base por merge (nunca rebase) e publicar de novo.",
    };
  if (state.checks === "success") return { settled: true, headline: `esperava CI, que já terminou verde${head}.` };
  if (state.checks === "failure") return { settled: true, headline: `esperava CI, que já terminou vermelho${head}.` };
  if (state.checks === "none")
    return { settled: true, headline: `esperava CI, mas o SHA não tem nenhum check-run${head}.` };
  if (state.checks === "inconclusive")
    return {
      settled: true,
      headline: `esperava CI, mas nenhum check-run do SHA terminou com sucesso, só cancelados ou pulados${head}.`,
    };
  return { settled: false };
}

/**
 * What the PR of a wait looks like now, in one line for the parent, with the next step when there is one.
 * Used by every wait that names a PR (CI, review, merge): the parent reads the real cause, not "still waiting".
 */
export function describePrWaitState(state: PrCiState): string {
  const head = state.headSha ? ` (head ${state.headSha.slice(0, 8)})` : "";
  if (state.pr === "merged") return `a PR já foi mergeada${head}.`;
  if (state.pr === "closed") return `a PR foi fechada sem merge${head}.`;
  if (state.conflict === true)
    return `a PR está em conflito com a base${head}: o CI não roda até integrar a base por merge e publicar de novo.`;
  switch (state.checks) {
    case "failure":
      return `a PR está aberta e o CI do head terminou vermelho${head}.`;
    case "pending":
      return `a PR está aberta e o CI do head ainda roda${head}.`;
    case "none":
      return `a PR está aberta e o head não tem nenhum check-run${head}: o CI não começou.`;
    case "inconclusive":
      return `a PR está aberta e nenhum check-run do head terminou com sucesso, só cancelados ou pulados${head}: rodar o CI de novo.`;
    default:
      return `a PR está aberta com o CI do head verde${head}, sem merge.`;
  }
}

/** One line for the recheck-limit notice of a CI wait still running. */
export function ciWaitPendingNote(state: PrCiState | null): string | null {
  if (!state || state.pr !== "open" || state.checks !== "pending") return null;
  return `CI ainda rodando${state.headSha ? ` no head ${state.headSha.slice(0, 8)}` : ""}.`;
}
