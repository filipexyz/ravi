/**
 * How a clone delivers its seed when the prompt stream is busy, and how long the whole clone may take.
 *
 * These live outside `src/cli/commands/sessions.ts` on purpose: every export of a command module is
 * registered as a command class (`src/cli/index.ts`), and a number there breaks the whole CLI.
 *
 * Spec: sessions/clone.
 */

/** The longest the seed is retried after the session exists. */
export const SESSION_CLONE_SEED_BUDGET_MS = 45_000;
/** Waits between seed attempts: a busy daemon needs seconds, not milliseconds. */
export const SESSION_CLONE_SEED_RETRY_DELAYS_MS = [1_000, 3_000, 6_000] as const;
/** The longest the clone waits for the channel to be created, routed and the asker invited. */
export const SESSION_CLONE_PROVISION_TIMEOUT_MS = 30_000;
/**
 * The whole clone, provisioning included. Provisioning is cut at its own timeout and every seed
 * attempt is cut at this deadline, so the clone answers by then whatever the stream or Slack do.
 */
export const SESSION_CLONE_BUDGET_MS = 75_000;
/** What a remote caller of `sessions clone` waits for: the clone's budget plus the reply's way back. */
export const SESSION_CLONE_REMOTE_TIMEOUT_MS = SESSION_CLONE_BUDGET_MS + 15_000;
/** No attempt starts with less time than this left. */
const SESSION_CLONE_SEED_MIN_ATTEMPT_MS = 1_000;

/** The code of the prompt stream's typed timeout (`SessionPromptPublishTimeoutError`). */
const PROMPT_PUBLISH_TIMEOUT = "PROMPT_PUBLISH_TIMEOUT";

/**
 * What became of a seed that did not arrive:
 * - `unconfirmed`: an attempt may have queued it (a lost ack, an error that does not say, an attempt
 *   still running at the deadline); it may still arrive, and nobody should paste it again;
 * - `not_sent`: every attempt stopped before publishing (the stream's connection or setup check did
 *   not answer in time);
 * - `no_time`: the clone's budget ended before any attempt started.
 */
export type SessionCloneSeedOutcome = "unconfirmed" | "not_sent" | "no_time";

export class SessionCloneSeedDeliveryError extends Error {
  readonly code = "CLONE_SEED_DELIVERY_FAILED";
  constructor(
    readonly outcome: SessionCloneSeedOutcome,
    readonly attempts: number,
    cause: unknown,
  ) {
    super(
      `The clone's context ${
        outcome === "unconfirmed" ? "may not have been" : "was not"
      } queued after ${attempts} attempt(s)${cause instanceof Error ? `: ${cause.message}` : ""}`,
      { cause },
    );
    this.name = "SessionCloneSeedDeliveryError";
  }

  /** The generic "may have run" every caller reads. */
  get mayHaveRun(): boolean {
    return this.outcome === "unconfirmed";
  }
}

function isPromptPublishTimeout(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === PROMPT_PUBLISH_TIMEOUT;
}

/**
 * Whether one failed attempt proves nothing was queued. Only the stream's typed timeout from the
 * steps that run before any publish of that call (`connect`, `infrastructure`) proves it. A `budget`
 * timeout does not: `publishSessionPrompt` revalidates the stream after a failed publish and publishes
 * again, and that second cycle reports `budget` with `mayHaveRun: false` even when the first cycle
 * published and lost its ack. Anything else (a lost ack, an error that does not say) may have queued it.
 */
function attemptProvesNotSent(error: unknown): boolean {
  if (!isPromptPublishTimeout(error)) return false;
  const phase = (error as { phase?: unknown }).phase;
  return phase === "connect" || phase === "infrastructure";
}

const DEADLINE = Symbol("deadline");

/**
 * Deliver the seed through `send`, retrying only the prompt stream's timeout, with waits from
 * {@link SESSION_CLONE_SEED_RETRY_DELAYS_MS}, until `deadlineAt`. No attempt starts after the deadline
 * (checked again after every wait, which can wake late), and an attempt still running at the deadline
 * is no longer waited for: it counts as possibly queued. Every attempt passes the same options (the
 * caller's stable message id), so a retry never queues the seed twice.
 */
export async function deliverSessionCloneSeed(
  send: () => Promise<void>,
  deadlineAt: number,
  timing: {
    now?: () => number;
    delay?: (ms: number) => Promise<void>;
    /** Resolves when the deadline passes (tests replace it). */
    deadline?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const now = timing.now ?? Date.now;
  const delay = timing.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline =
    timing.deadline ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as { unref?: () => void }).unref?.();
      }));
  let attempts = 0;
  let mayHaveQueued = false;
  let lastError: unknown;
  const fail = (cause: unknown): never => {
    const outcome: SessionCloneSeedOutcome = mayHaveQueued ? "unconfirmed" : attempts === 0 ? "no_time" : "not_sent";
    throw new SessionCloneSeedDeliveryError(outcome, attempts, cause);
  };
  for (;;) {
    const left = deadlineAt - now();
    if (left < SESSION_CLONE_SEED_MIN_ATTEMPT_MS) {
      fail(lastError ?? new Error("the clone's time ran out before the context was sent"));
    }
    attempts++;
    let result: unknown;
    try {
      result = await Promise.race([send().then(() => undefined), deadline(left).then(() => DEADLINE)]);
    } catch (error) {
      lastError = error;
      if (!attemptProvesNotSent(error)) mayHaveQueued = true;
      const wait = SESSION_CLONE_SEED_RETRY_DELAYS_MS[attempts - 1];
      if (
        !isPromptPublishTimeout(error) ||
        wait === undefined ||
        deadlineAt - now() - wait < SESSION_CLONE_SEED_MIN_ATTEMPT_MS
      ) {
        fail(error);
      }
      await delay(wait as number);
      continue;
    }
    if (result === DEADLINE) {
      // The attempt is still running: it may publish after we stop waiting.
      mayHaveQueued = true;
      fail(new Error("the clone's time ran out while the context was being sent"));
    }
    return;
  }
}
