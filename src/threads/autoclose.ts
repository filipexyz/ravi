import type { TurnOrigin } from "../runtime/turn-provenance.js";
import type { SessionTurnRecord } from "../session-trace/types.js";
import type { ThreadWait } from "./wait.js";

/**
 * A thread that delivered closes by itself.
 *
 * A thread finishes its work by handing the result to its parent session. Until now only
 * `close-thread` closed it, so a thread that handed the result with `sessions report` (and nothing
 * more) stayed "open" for hours: the person reading the Slack thread saw it still working, and the
 * parent had to close it by hand.
 *
 * The rule: an open thread closes by itself when its latest turn (or, behind a silent runtime wake, the turn
 * that delivered: see below)
 *   - ended (it is not running) and ended well (`complete`), and was not started by a person
 *     writing in the thread (that turn works for the person, who reads the reply there);
 *   - sent its parent a return (`sessions report`, or a decision) at or after the turn started;
 * and the thread has nothing pending:
 *   - no wait (an `--awaiting` handoff, an open decision, an enabled `gh-follow:*` trigger replying
 *     to it, a background task of its session: see `readThreadWait`);
 *   - no other active trigger replying to it;
 *   - no detached job of its session still pending or running (not only the one that woke it);
 *   - no prompt published to it that has not started a turn;
 *   - no turn-health attention on its latest turn (a failure the parent must hear about first);
 * for `THREAD_AUTOCLOSE_IDLE_MS` after the later of the end of the latest turn and that return.
 *
 * A silent runtime wake does not hide the delivery. A finished background task or detached job wakes the
 * thread after its report; that turn says nothing and asks for nothing. When the latest turn is such a wake
 * (`isSilentWake`: origin `background`, ended `complete` in silence, no `response.emitted` and no `delivery.*` record: absence of both is the only evidence of silence) the rule
 * judges the turn before it, again while that one is also a wake with no return of its own, at most
 * `THREAD_AUTOCLOSE_LOOKBACK_TURNS` turns back. Fail closed: any other turn stops the walk and the thread is
 * judged on it as before (a person, including one with no linked contact, published as `unknown`; a parent's
 * instruction, an `agent` turn; a wake that commented before its final silence; a turn whose output is unknown).
 *
 * A report that means "I still wait for you" says so with `--awaiting <kind>`; a report without it is
 * the thread's last word. The close sends nothing new to the parent (it already has the report) and
 * shows "concluída" on the thread's card. A parent message to a closed thread is refused with
 * `THREAD_CLOSED` (new work goes to a new thread; `--continue` only for the same objective), and a
 * person writing in the thread reopens it, as before.
 *
 * Inputs are Ravi's own records; no model call, no text read, the same for every provider and channel.
 */

/** Idle time after the turn and its return before a delivered thread closes. */
export const THREAD_AUTOCLOSE_IDLE_MS = 2 * 60_000;
/** Closes per reconciliation tick, so a backlog of delivered threads closes in batches. */
export const THREAD_AUTOCLOSE_PER_TICK = 25;
/** Card note of a thread that closed by itself. */
export const THREAD_AUTOCLOSE_CARD_NOTE = "Concluída: entregou o resultado ao pai e não espera nada.";

export type ThreadAutoCloseTurn = Pick<SessionTurnRecord, "turnId" | "status" | "startedAt" | "completedAt"> & {
  /** `silent` when the turn ended with intentional silence (`session_turns.output_state`). */
  outputState?: SessionTurnRecord["outputState"];
  /**
   * The turn emitted something to a chat while it ran (`response.emitted`), a comment or media included:
   * a final silence does not undo it. Unknown (undefined) reads as emitted.
   */
  emittedOutput?: boolean;
};

/** A turn that ended before the latest one, with its recorded origin. */
export interface ThreadAutoCloseEarlierTurn {
  turn: ThreadAutoCloseTurn;
  origin: TurnOrigin | null;
}

/** How many turns before the latest one the rule looks back over silent wakes. */
export const THREAD_AUTOCLOSE_LOOKBACK_TURNS = 5;

export interface ThreadAutoCloseInput {
  now: number;
  threadOpen: boolean;
  /** An automation run's thread: the core returns the run and closes it. Never this rule's. */
  automationRun: boolean;
  /** The child session's latest turn. */
  turn: ThreadAutoCloseTurn | null;
  /** `turn_provenance.origin` of that turn; null when not recorded. */
  turnOrigin: TurnOrigin | null;
  /**
   * The turns before the latest, newest first, read one at a time and only while the walk needs the next
   * (at most THREAD_AUTOCLOSE_LOOKBACK_TURNS). Used to see through runtime wakes that came after the delivery;
   * absent means the latest turn is the only one.
   */
  earlierTurns?: () => Iterable<ThreadAutoCloseEarlierTurn>;
  /** When the thread last sent its parent a return (report, close --return); null when never. */
  lastReturnAt: number | null;
  /** The thread opened a decision at or after `since` (also a return). */
  decisionSince: (since: number) => boolean;
  /** What the thread waits for, from its records (`readThreadWait`); null when nothing. */
  wait: ThreadWait | null;
  /** An active trigger other than a PR follow replies to the thread. */
  otherActiveTrigger: boolean;
  /**
   * A detached job of the thread's session is still pending or running (not only the one that woke it). Asked last,
   * only for a thread the other checks would close: it reads the session's names and its jobs.
   */
  liveJob: () => boolean;
  /** A prompt was published to the thread after its latest turn started and has not started a turn yet. */
  queuedPrompt: boolean;
  /** Turn health raised attention on the latest turn (failed, no signal, owner lost). */
  attention: boolean;
}

export type ThreadAutoCloseAction =
  | { kind: "none"; reason: ThreadAutoCloseSkip }
  | { kind: "close"; turnId: string; deliveredAt: number };

export type ThreadAutoCloseSkip =
  | "closed"
  | "automation_run"
  | "no_turn"
  | "turn_running"
  | "turn_not_complete"
  | "person_turn"
  | "no_return"
  | "waiting"
  | "trigger"
  | "job"
  | "queued"
  | "attention"
  | "idle";

const none = (reason: ThreadAutoCloseSkip): ThreadAutoCloseAction => ({ kind: "none", reason });

/** A turn a person started in the thread, or one with no recorded origin, is read as a person's. */
function isDelegatedOrigin(origin: TurnOrigin | null): boolean {
  return origin !== null && origin !== "human" && origin !== "unknown";
}

/**
 * A turn the runtime woke on its own after the delivery: it ended well, its origin is `background` (a finished
 * background task or job: `prompt._backgroundTask`, `prompt._jobOutcome`), it ended in silence and it emitted
 * nothing to any chat. Such a turn delivers nothing and asks for nothing.
 *
 * Fail closed: an origin that is `unknown`, missing, `human` or any other (a parent's instruction is `agent`)
 * is never a wake, a turn that said anything is not one either, and neither is one whose output is unknown.
 */
export function isSilentWake(turn: ThreadAutoCloseTurn, origin: TurnOrigin | null): boolean {
  return (
    origin === "background" &&
    turn.status === "complete" &&
    turn.completedAt !== null &&
    turn.outputState === "silent" &&
    turn.emittedOutput === false
  );
}

/** Pure decision. The reconciliation applies it and the close re-checks decisions and triggers atomically. */
export function decideThreadAutoClose(input: ThreadAutoCloseInput): ThreadAutoCloseAction {
  if (!input.threadOpen) return none("closed");
  if (input.automationRun) return none("automation_run");
  const latest = input.turn;
  if (!latest) return none("no_turn");
  if (latest.completedAt === null) return none("turn_running");
  if (latest.status !== "complete") return none("turn_not_complete");
  // The turn that delivered, seen through the silent wakes that ran after it (a finished background job
  // wakes the thread once the report is sent: without this the thread never closes).
  let turn: ThreadAutoCloseTurn = latest;
  let turnOrigin = input.turnOrigin;
  let lookedBack = 0;
  if (input.earlierTurns) {
    const earlierTurns = input.earlierTurns()[Symbol.iterator]();
    // The next turn is read only when the one in hand is a wake that delivered nothing itself.
    while (isSilentWake(turn, turnOrigin)) {
      const returned = input.lastReturnAt !== null && input.lastReturnAt >= turn.startedAt;
      if (returned || input.decisionSince(turn.startedAt)) break;
      if (++lookedBack > THREAD_AUTOCLOSE_LOOKBACK_TURNS) break;
      const next = earlierTurns.next();
      if (next.done) break;
      if (next.value.turn.completedAt === null) return none("turn_running");
      if (next.value.turn.status !== "complete") return none("turn_not_complete");
      turn = next.value.turn;
      turnOrigin = next.value.origin;
    }
  }
  if (!isDelegatedOrigin(turnOrigin)) return none("person_turn");
  const returnedInTurn = input.lastReturnAt !== null && input.lastReturnAt >= turn.startedAt;
  if (!returnedInTurn && !input.decisionSince(turn.startedAt)) return none("no_return");
  if (input.wait) return none("waiting");
  if (input.otherActiveTrigger) return none("trigger");
  if (input.queuedPrompt) return none("queued");
  if (input.attention) return none("attention");
  // The idle time runs from the end of the latest turn, wakes included.
  const deliveredAt = Math.max(latest.completedAt, returnedInTurn ? input.lastReturnAt! : latest.completedAt);
  if (input.now - deliveredAt < THREAD_AUTOCLOSE_IDLE_MS) return none("idle");
  // Last, and only for a thread everything else would close: it reads the session's names and its jobs.
  if (input.liveJob()) return none("job");
  return { kind: "close", turnId: turn.turnId, deliveredAt };
}
