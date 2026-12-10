/**
 * How a clone delivers its seed when the prompt stream is busy, and how long the whole clone may take.
 *
 * These live outside `src/cli/commands/sessions.ts` on purpose: every export of a command module is
 * registered as a command class (`src/cli/index.ts`), and a number there breaks the whole CLI.
 *
 * Spec: sessions/clone.
 */

/** The longest the seed is retried after the chat exists. */
export const SESSION_CLONE_SEED_BUDGET_MS = 45_000;
/** Waits between seed attempts: a busy daemon needs seconds, not milliseconds. */
export const SESSION_CLONE_SEED_RETRY_DELAYS_MS = [1_000, 3_000, 6_000] as const;
/**
 * The whole clone, provisioning included: no seed attempt starts after this. A slow provisioning
 * leaves the seed less time; it never pushes the clone past this budget.
 */
export const SESSION_CLONE_BUDGET_MS = 75_000;
/**
 * What an attempt started inside the budget can still take after it: one prompt-stream setup step
 * (connect or infrastructure, which take no deadline) and the reply back to the caller.
 */
export const SESSION_CLONE_OVERRUN_MARGIN_MS = 30_000;
/** What a remote caller of `sessions clone` waits for: the budget plus one started attempt. */
export const SESSION_CLONE_REMOTE_TIMEOUT_MS = SESSION_CLONE_BUDGET_MS + SESSION_CLONE_OVERRUN_MARGIN_MS;
/** No attempt starts with less time than this left. */
const SESSION_CLONE_SEED_MIN_ATTEMPT_MS = 1_000;

/** The code of the prompt stream's typed timeout (`SessionPromptPublishTimeoutError`). */
const PROMPT_PUBLISH_TIMEOUT = "PROMPT_PUBLISH_TIMEOUT";

/**
 * The seed did not reach the new session. `mayHaveRun` is true when ANY attempt may have queued it
 * (a publish whose ack was lost, or an error that does not say): the seed may still arrive. `busy` is
 * true when every attempt timed out, so the stream was overloaded rather than refusing.
 */
export class SessionCloneSeedDeliveryError extends Error {
  readonly code = "CLONE_SEED_DELIVERY_FAILED";
  constructor(
    readonly mayHaveRun: boolean,
    readonly busy: boolean,
    readonly attempts: number,
    cause: unknown,
  ) {
    super(
      `The clone's context ${mayHaveRun ? "may not have been" : "was not"} queued after ${attempts} attempt(s)${
        cause instanceof Error ? `: ${cause.message}` : ""
      }`,
      { cause },
    );
    this.name = "SessionCloneSeedDeliveryError";
  }
}

function isPromptPublishTimeout(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === PROMPT_PUBLISH_TIMEOUT;
}

/**
 * Whether one failed attempt may have queued the seed. Only an error that says `mayHaveRun: false`
 * (a timeout before anything was sent) proves nothing was queued; anything else may have been.
 */
function attemptMayHaveRun(error: unknown): boolean {
  const flag = (error as { mayHaveRun?: unknown } | null)?.mayHaveRun;
  return flag !== false;
}

/**
 * Deliver the seed through `send`, retrying only the prompt stream's timeout, with waits from
 * {@link SESSION_CLONE_SEED_RETRY_DELAYS_MS}, until `deadlineAt`. The deadline is checked before
 * every attempt, including after a wait (a timer can wake late). Every attempt passes the same
 * options (the caller's stable message id), so a retry never queues the seed twice.
 */
export async function deliverSessionCloneSeed(
  send: () => Promise<void>,
  deadlineAt: number,
  timing: { now?: () => number; delay?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const now = timing.now ?? Date.now;
  const delay = timing.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let attempts = 0;
  let mayHaveRun = false;
  let busy = true;
  let lastError: unknown;
  for (;;) {
    if (deadlineAt - now() < SESSION_CLONE_SEED_MIN_ATTEMPT_MS) {
      throw new SessionCloneSeedDeliveryError(
        mayHaveRun,
        busy,
        attempts,
        lastError ?? new Error("no time left in the clone's budget to deliver the context"),
      );
    }
    try {
      attempts++;
      await send();
      return;
    } catch (error) {
      lastError = error;
      if (attemptMayHaveRun(error)) mayHaveRun = true;
      const timedOut = isPromptPublishTimeout(error);
      if (!timedOut) busy = false;
      const wait = SESSION_CLONE_SEED_RETRY_DELAYS_MS[attempts - 1];
      if (!timedOut || wait === undefined || deadlineAt - now() - wait < SESSION_CLONE_SEED_MIN_ATTEMPT_MS) {
        throw new SessionCloneSeedDeliveryError(mayHaveRun, busy, attempts, error);
      }
      await delay(wait);
    }
  }
}
