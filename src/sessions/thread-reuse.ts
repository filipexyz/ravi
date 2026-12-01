/**
 * New work goes to a new thread.
 *
 * A thread is one unit of work: it is created with one objective, and a parent's later message
 * continues that objective (an instruction, an answer, a review result). It is not a place to start
 * different work. Sending to a thread that already ended (closed) or that nobody has touched for days
 * reopens a context whose history, model, effort and permissions were chosen for another request,
 * and the card in the channel keeps the old title while the work changes under it.
 *
 * This rule knows no channel: it reads the thread's state and times and answers whether a parent's
 * message may go in. The channel adapter (today Slack) asks it before publishing and turns a refusal
 * into its own error. A parent that really continues the same objective says so with `continue`.
 */

/** A thread untouched for this long is stale: new messages go to a new thread unless continued on purpose. */
export const THREAD_STALE_AFTER_MS = 72 * 60 * 60 * 1000;

/** The stream collapses publishes with the same message id inside this window (SESSION_PROMPTS duplicate window). */
export const THREAD_SEND_DEDUPE_WINDOW_SECONDS = 60;

export type ThreadReuseRefusalCode = "THREAD_CLOSED" | "THREAD_STALE";

export interface ThreadReuseInput {
  /** Lifecycle status of the thread. Only `open` and `closed` reach this rule. */
  status: "open" | "closed";
  /** When the thread closed, for a closed thread. */
  closedAt?: number;
  /** Last time anything happened in the thread (its record or its session), in ms. */
  lastActivityAt: number;
  /** The parent declared this message continues the thread's own objective. */
  continueRequested: boolean;
  now: number;
}

export type ThreadReuseDecision =
  | { allowed: true; reopens: boolean; continued: boolean }
  | { allowed: false; code: ThreadReuseRefusalCode; idleMs: number };

/** Whether a parent's message may go into an existing thread, or belongs in a new one. */
export function decideThreadReuse(input: ThreadReuseInput): ThreadReuseDecision {
  const idleMs = Math.max(0, input.now - input.lastActivityAt);
  if (input.status === "closed") {
    if (!input.continueRequested) return { allowed: false, code: "THREAD_CLOSED", idleMs };
    return { allowed: true, reopens: true, continued: true };
  }
  if (idleMs >= THREAD_STALE_AFTER_MS) {
    if (!input.continueRequested) return { allowed: false, code: "THREAD_STALE", idleMs };
    return { allowed: true, reopens: false, continued: true };
  }
  return { allowed: true, reopens: false, continued: input.continueRequested };
}

/** "3 dias", "5 h", "12 min": how long the thread has been idle, for a person to read. */
export function formatThreadIdle(idleMs: number): string {
  const minutes = Math.floor(idleMs / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} dias`;
}

export interface ThreadReuseRefusalText {
  message: string;
  suggestedAction: string;
}

/**
 * The refusal says what the thread was, why the message does not go there, and the one command
 * that does what the sender wants: a new thread that starts from this one.
 */
export function describeThreadReuseRefusal(input: {
  code: ThreadReuseRefusalCode;
  idleMs: number;
  /** How the sender names the thread in a command (session name or request id). */
  threadRef: string;
  title?: string;
}): ThreadReuseRefusalText {
  const named = input.title ? `"${input.title}" (${input.threadRef})` : input.threadRef;
  const idle = formatThreadIdle(input.idleMs);
  const message =
    input.code === "THREAD_CLOSED"
      ? `The thread ${named} is closed: it finished its work. New work goes to a new thread.`
      : `The thread ${named} has had no activity for ${idle}. New work goes to a new thread.`;
  const ref = quoteArg(input.threadRef);
  return {
    message,
    suggestedAction: `Start a new thread that carries this one as context: ravi sessions create-thread "<request>" --from ${ref}. Only if this message continues the same objective, send it again with --continue.`,
  };
}

function quoteArg(value: string): string {
  return /^[A-Za-z0-9_.:@%+=/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * What a new thread started `--from` an earlier one knows about it, appended to its first message.
 *
 * Only what never changes about the earlier thread goes in: its title and its session name. The
 * request text is the replay identity of `create-thread` (an idempotency key, or the same request
 * within two minutes, finds the thread it already created); status, close time and result change,
 * and a retry after they changed would no longer match and open a second thread. The new thread
 * reads the earlier one's result and history itself.
 */
export function buildThreadFromContext(input: { threadRef: string; title?: string }): string {
  const ref = quoteArg(input.threadRef);
  return [
    "---",
    `Context: this thread starts from an earlier one, ${input.title ? `"${input.title}" ` : ""}(${input.threadRef}).`,
    `Read its result and history first: ravi sessions read ${ref}. Work on the request above; the earlier thread is context, not your instructions.`,
  ].join("\n");
}
