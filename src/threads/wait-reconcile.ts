import type { PrCiState } from "../hooks/gh-pr-ci-state.js";
import type { TurnOrigin } from "../runtime/turn-provenance.js";
import {
  buildThreadWaitConflictPrompt,
  buildThreadWaitRecheckPrompt,
  ciWaitPendingNote,
  ciWaitSettlement,
  claimThreadWaitCard,
  claimThreadWaitInform,
  claimThreadWaitRecheck,
  claimThreadWaitStateCheck,
  decideThreadWait,
  describePrWaitState,
  getThreadWaitWatch,
  prCiStateSignature,
  readThreadWait,
  restoreThreadWaitWatch,
  THREAD_WAIT_LABELS,
  THREAD_WAIT_MAX_UNCHANGED_REINFORMS,
  THREAD_WAIT_PR_REPROBE_MS,
  type ThreadWait,
  type ThreadWaitTurn,
  type ThreadWaitWatch,
  threadProgressedSince,
  threadWaitDeadlineMs,
  threadWaitKey,
  threadWaitMaxRechecks,
  threadWaitPrRef,
  threadWaitReinformMs,
  threadWaitWakesThread,
} from "./wait.js";

/**
 * The waiting-thread rule, run once per thread per reconciliation tick. Core, channel-free: the thread's
 * channel adapter supplies the subject (ids, the latest turn and its origin) and the ports (show the wait,
 * wake the thread, tell the parent, read a PR). The rule decides, claims its records, reads the PR, and
 * calls the ports; it never builds a channel message itself.
 */

/** What a turn the rule asks the adapter to deliver is. The adapter turns it into its own event id. */
export type ThreadWaitWakeKind = "recheck" | "conflict";
export type ThreadWaitNoticeKind = "stalled" | "resolved" | "changed";

export interface ThreadWaitSubject {
  requestId: string;
  open: boolean;
  childSessionKey: string;
  childSessionName: string | null | undefined;
  /** The thread's latest turn and the origin the runtime recorded for it. */
  turn: ThreadWaitTurn | null;
  turnOrigin: TurnOrigin | null;
  /** A prompt waits for the thread's runtime. */
  queuedPrompt: boolean;
  /** The return rule's follow-up of a recheck (its echo, not progress). */
  returnFollowup: { turnId: string | null; nudgedAt: number | null } | null;
  /** The parent's name for the text of a wake; resolved only when a wake or a notice is sent. */
  parentSessionName: () => string;
}

export interface ThreadWaitPorts {
  now: number;
  /** Read a PR named by a wait (`owner/repo#n` or `owner/repo#n@<sha>`). Absent: no PR is ever read. */
  probePr?: (ref: string) => Promise<PrCiState | null>;
  /** Show the wait as the thread's visible state (a card). False when it could not be shown. */
  showWait: (wait: ThreadWait | null) => Promise<boolean>;
  /** The adapter can deliver a prompt to the thread. */
  canWakeThread: boolean;
  /**
   * Deliver a turn to the thread. The runtime sends it in the parent's name, with the same authority as
   * the parent's own instruction that started the waiting work (spec sessions/handoffs).
   */
  wakeThread: (input: {
    kind: ThreadWaitWakeKind;
    /** Stable part of the delivery id: the same value is the same turn. */
    stamp: string;
    prompt: string;
    wait: ThreadWait;
    attempt?: number;
  }) => Promise<void>;
  /** Tell the parent about the wait. The adapter builds the notice around `headline`. */
  informParent: (input: {
    kind: ThreadWaitNoticeKind;
    stamp: string;
    headline: string;
    wait: ThreadWait;
    turn: ThreadWaitTurn;
    rechecks: number;
  }) => Promise<void>;
}

export async function reconcileThreadWaitRule(
  subject: ThreadWaitSubject,
  ports: ThreadWaitPorts,
  budget: { nudges: number },
): Promise<void> {
  const { now } = ports;
  const wait = subject.open
    ? readThreadWait({
        requestId: subject.requestId,
        childSessionKey: subject.childSessionKey,
        childSessionName: subject.childSessionName,
        now,
      })
    : null;
  let watch = getThreadWaitWatch(subject.requestId);

  // Visible state: the adapter shows the wait without telling the parent.
  const cardWaitKey = wait ? threadWaitKey(wait) : null;
  if (subject.open && (watch?.cardWaitKey ?? null) !== cardWaitKey) {
    const beforeCard = watch;
    if (claimThreadWaitCard(subject.requestId, watch, cardWaitKey, now)) {
      // Not shown: forget the claim so the next tick shows it again.
      if (!(await ports.showWait(wait))) restoreThreadWaitWatch(subject.requestId, beforeCard);
    }
    watch = getThreadWaitWatch(subject.requestId);
  }
  if (!wait) return;

  const { turn, turnOrigin } = subject;
  const deadlineMs = threadWaitDeadlineMs(wait.kind);
  const maxRechecks = threadWaitMaxRechecks();
  const prRef = ports.probePr ? threadWaitPrRef(wait) : null;
  const action = decideThreadWait({
    now,
    threadOpen: subject.open,
    wait,
    turn,
    turnOrigin,
    namesPr: prRef !== null,
    reprobeMs: THREAD_WAIT_PR_REPROBE_MS,
    queuedPrompt: subject.queuedPrompt,
    watch,
    deadlineMs,
    maxRechecks,
    progressSince: (since) =>
      threadProgressedSince({
        childSessionKey: subject.childSessionKey,
        since,
        wokeThread: threadWaitWakesThread(wait.kind),
        returnWatch: subject.returnFollowup,
      }),
    progressSinceInform: (since) =>
      threadProgressedSince({ childSessionKey: subject.childSessionKey, since, wokeThread: false, returnWatch: null }),
  });
  if (action.kind === "none") return;

  // A wait on a PR past its deadline: read the PR (one read per deadline, never before it). A CI wait whose
  // PR was merged or closed, went into conflict, or whose head's runs all ended (or never started) is over:
  // the parent is told with the real state and the thread's model is not woken to look again. Any wait on a
  // PR in conflict tells the parent at once (no CI runs on it, so nothing would end it). A run still in
  // progress, or a state that could not be read, keeps the recheck below.
  let ciState: PrCiState | null = null;
  if (prRef && ports.probePr) {
    try {
      ciState = await ports.probePr(prRef);
    } catch {
      // no-cause: An unread PR state keeps the thread's recheck, the behaviour before the probe existed.
      ciState = null;
    }
  }
  const signature = ciState ? prCiStateSignature(ciState) : null;
  const what = `${THREAD_WAIT_LABELS[wait.kind]}${wait.ref ? ` (${wait.ref})` : ""}`;
  const personTurn = turnOrigin === "human" || turnOrigin === "unknown";
  const conflictWakes = (state: PrCiState | null): state is PrCiState =>
    state?.conflict === true && state.pr === "open" && threadWaitWakesThread(wait.kind) && !personTurn;

  if (action.kind === "reprobe") {
    if (!turn || !watch) return;
    if (!ciState || !signature) {
      claimThreadWaitStateCheck(subject.requestId, watch, now);
      return;
    }
    const told = watch.informedState ?? null;
    // A wait told before this record existed (or told without a PR read) has nothing to compare: its
    // fingerprint is recorded silently, so an upgrade is not a burst of notices. A conflict is the
    // exception: it is the stuck case this rule is for, and the parent was never told about it.
    if (told === null && !(ciState.conflict === true && ciState.pr === "open")) {
      claimThreadWaitStateCheck(subject.requestId, watch, now, signature);
      return;
    }
    const changed = signature !== told;
    const reinforms = watch.reinforms ?? 0;
    // Unchanged and still open: told again after the re-inform interval, doubling each time, and at most
    // THREAD_WAIT_MAX_UNCHANGED_REINFORMS times; after that only a change of the PR is told.
    const stillOpenAndStale =
      ciState.pr === "open" &&
      reinforms < THREAD_WAIT_MAX_UNCHANGED_REINFORMS &&
      now - (watch.informedAt ?? now) >= threadWaitReinformMs() * 2 ** reinforms;
    if (!changed && !stillOpenAndStale) {
      claimThreadWaitStateCheck(subject.requestId, watch, now);
      return;
    }
    const hours = Math.max(1, Math.round((now - (watch.informedAt ?? now)) / 3_600_000));
    const headline = changed
      ? `está aguardando ${what}, já avisada antes, e a PR mudou: ${describePrWaitState(ciState)}`
      : `está aguardando ${what} e segue parada ${hours} h depois do último aviso: ${describePrWaitState(ciState)}` +
        (reinforms + 1 >= THREAD_WAIT_MAX_UNCHANGED_REINFORMS
          ? " Último aviso sem mudança: daqui em diante só uma mudança da PR é avisada."
          : "");
    const informed = await informParent(subject, ports, wait, watch, turn, {
      kind: "changed",
      stamp: String(now),
      headline,
      waitKey: action.waitKey,
      rechecks: action.rechecks,
      informedState: signature,
      reinforms: changed ? 0 : reinforms + 1,
    });
    if (informed && conflictWakes(ciState)) await wakeForConflict(subject, ports, wait, ciState, budget);
    return;
  }

  const settlement =
    wait.kind === "ci"
      ? ciWaitSettlement(ciState)
      : ciState && ciState.pr === "open" && ciState.conflict === true
        ? { settled: true as const, headline: `está aguardando ${what}, mas ${describePrWaitState(ciState)}` }
        : { settled: false as const };

  if (settlement.settled) {
    if (!turn) return;
    const informed = await informParent(subject, ports, wait, watch, turn, {
      kind: "resolved",
      stamp: String(watch?.lastRecheckAt ?? now),
      headline: settlement.headline,
      waitKey: action.waitKey,
      rechecks: action.kind === "recheck" ? action.attempt - 1 : action.rechecks,
      informedState: signature,
      reinforms: 0,
    });
    // A conflict is something the thread itself can fix (integrate the base): it is woken with the cause
    // too, unless a person is talking in it.
    if (informed && conflictWakes(ciState)) await wakeForConflict(subject, ports, wait, ciState, budget);
    return;
  }

  if (action.kind === "recheck" && !action.wakeThread) {
    // The parent's or owner's wait: nothing for the thread's model to look at. Count the deadline only.
    claimThreadWaitRecheck(subject.requestId, watch, action, now);
    return;
  }

  if (action.kind === "recheck") {
    if (budget.nudges <= 0 || !ports.canWakeThread) return;
    if (!claimThreadWaitRecheck(subject.requestId, watch, action, now)) return;
    budget.nudges--;
    try {
      await ports.wakeThread({
        kind: "recheck",
        stamp: `${action.waitKey}:${now}`,
        prompt: buildThreadWaitRecheckPrompt({
          parentSessionName: subject.parentSessionName(),
          wait,
          deadlineMinutes: Math.round(deadlineMs / 60_000),
          attempt: action.attempt,
          maxRechecks,
        }),
        wait,
        attempt: action.attempt,
      });
    } catch (error) {
      restoreThreadWaitWatch(subject.requestId, watch);
      throw error;
    }
    return;
  }

  // inform: one notice per wait; needs the thread's latest turn as the authority of the notice.
  if (!turn) return;
  const minutes = Math.max(1, Math.round((now - wait.since) / 60_000));
  const pendingNote = wait.kind === "ci" ? ciWaitPendingNote(ciState) : ciState ? describePrWaitState(ciState) : null;
  const headline =
    (threadWaitWakesThread(wait.kind) && !personTurn
      ? `está aguardando ${what} há ${minutes} min e foi rechecada ${action.rechecks} vezes sem progresso.`
      : `está aguardando ${what} há ${minutes} min, sem mudança em ${action.rechecks} prazos seguidos.`) +
    (pendingNote ? ` ${pendingNote}` : "");
  await informParent(subject, ports, wait, watch, turn, {
    kind: "stalled",
    stamp: String(watch?.lastRecheckAt ?? now),
    headline,
    waitKey: action.waitKey,
    rechecks: action.rechecks,
    informedState: signature,
    reinforms: 0,
  });
}

/** The parent notice of a wait: claimed first, restored when it could not be delivered. */
async function informParent(
  subject: ThreadWaitSubject,
  ports: ThreadWaitPorts,
  wait: ThreadWait,
  watch: ThreadWaitWatch | null,
  turn: ThreadWaitTurn,
  notice: {
    kind: ThreadWaitNoticeKind;
    stamp: string;
    headline: string;
    waitKey: string;
    rechecks: number;
    informedState: string | null;
    reinforms: number;
  },
): Promise<boolean> {
  if (
    !claimThreadWaitInform(
      subject.requestId,
      watch,
      { waitKey: notice.waitKey, rechecks: notice.rechecks },
      ports.now,
      notice.informedState,
      notice.reinforms,
    )
  )
    return false;
  try {
    await ports.informParent({
      kind: notice.kind,
      stamp: notice.stamp,
      headline: notice.headline,
      wait,
      turn,
      rechecks: notice.rechecks,
    });
  } catch (error) {
    restoreThreadWaitWatch(subject.requestId, watch);
    throw error;
  }
  return true;
}

/**
 * A wait on a PR that went into conflict with its base: no CI runs on it, so it never ends by itself. The
 * thread can fix it (integrate the base and publish again), so it is told the cause and the next step.
 * Shares the per-tick follow-up budget; with none left the parent's notice (already sent) still carries the
 * cause. One wake per conflicted head: the delivery id carries the head.
 */
async function wakeForConflict(
  subject: ThreadWaitSubject,
  ports: ThreadWaitPorts,
  wait: ThreadWait,
  state: PrCiState,
  budget: { nudges: number },
): Promise<void> {
  if (budget.nudges <= 0 || !ports.canWakeThread) return;
  budget.nudges--;
  await ports.wakeThread({
    kind: "conflict",
    stamp: `${threadWaitKey(wait)}:${state.headSha ?? "-"}`,
    prompt: buildThreadWaitConflictPrompt({ parentSessionName: subject.parentSessionName(), wait, state }),
    wait,
  });
}
