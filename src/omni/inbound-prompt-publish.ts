import {
  isSessionPromptPublishTimeoutError,
  type PublishSessionPromptOptions,
  type SessionPromptPublishTimeoutError,
} from "./session-stream.js";

/**
 * Waits between attempts for an inbound channel message. The Omni consumer acks the JetStream event before it
 * handles it, so a prompt that is not queued here is never delivered again: these attempts are the only retry.
 */
export const INBOUND_PROMPT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/** Hard limit for queuing an inbound prompt: at this point every pending step is aborted. */
export const INBOUND_PROMPT_PUBLISH_BUDGET_MS = 45_000;

/** Stable JetStream message id for an inbound prompt, derived from the broker event that carried it. */
export function inboundPromptMessageId(instanceId: string, eventId: string): string {
  return `omni-inbound:${instanceId}:${eventId}`;
}

/**
 * Outcome of a failed inbound publish. `not_queued` is proven: every attempt stopped before writing to the stream
 * (connect, setup check or budget). Anything else, including an error of unknown origin, is `unconfirmed`.
 */
export type InboundPromptFailure = "not_queued" | "unconfirmed";

export class InboundPromptPublishError extends Error {
  readonly outcome: InboundPromptFailure;
  constructor(outcome: InboundPromptFailure, cause: unknown) {
    super(
      outcome === "not_queued"
        ? "The inbound prompt was not queued: no attempt wrote to the stream."
        : "The inbound prompt may have been queued, but it was not confirmed.",
      { cause },
    );
    this.name = "InboundPromptPublishError";
    this.outcome = outcome;
  }
}

/** Typed proof that the attempt stopped before anything was written to the stream. */
function stoppedBeforeWrite(error: unknown): error is SessionPromptPublishTimeoutError {
  return isSessionPromptPublishTimeoutError(error) && !error.mayHaveRun;
}

export interface PublishInboundPromptInput {
  /** Publishes the prompt once with the given options (wraps `publishSessionPrompt`). */
  publish: (options: PublishSessionPromptOptions) => Promise<void>;
  /** Stable id for every write of this prompt: the stream keeps one copy of any repeat with it. */
  messageId: string;
  delay: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Arms the hard deadline; returns a disarm function. Injectable for tests. */
  armDeadline?: (abort: () => void, ms: number) => () => void;
  onRetry?: (attempt: number, error: SessionPromptPublishTimeoutError, waitMs: number) => void;
}

const defaultArmDeadline = (abort: () => void, ms: number) => {
  const timer = setTimeout(abort, ms);
  return () => clearTimeout(timer);
};

/**
 * Queue an inbound message's prompt. An attempt is repeated only with typed proof that it wrote nothing; every
 * other failure stops at once as `unconfirmed`. Every write carries the same message id, so a write repeated below
 * this call (an ack retry, an infrastructure revalidation) is kept once by the stream. One AbortSignal carries the
 * hard deadline into connect, setup check, publish and the waits: when it fires the call ends, and a step that
 * finishes later cannot publish.
 */
export async function publishInboundPromptWithRetry(input: PublishInboundPromptInput): Promise<void> {
  const controller = new AbortController();
  const disarm = (input.armDeadline ?? defaultArmDeadline)(() => controller.abort(), INBOUND_PROMPT_PUBLISH_BUDGET_MS);
  const options: PublishSessionPromptOptions = {
    messageId: input.messageId,
    repeatable: true,
    signal: controller.signal,
  };
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await input.publish(options);
        return;
      } catch (error) {
        if (!stoppedBeforeWrite(error)) throw new InboundPromptPublishError("unconfirmed", error);
        const waitMs = INBOUND_PROMPT_RETRY_DELAYS_MS[attempt - 1];
        if (waitMs === undefined || controller.signal.aborted) throw new InboundPromptPublishError("not_queued", error);
        input.onRetry?.(attempt, error, waitMs);
        try {
          await input.delay(waitMs, controller.signal);
        } catch (waitError) {
          // The wait ends only by the deadline: no attempt wrote anything, keep the last refusal as the cause.
          throw new InboundPromptPublishError("not_queued", new AggregateError([error, waitError], error.message));
        }
        if (controller.signal.aborted) throw new InboundPromptPublishError("not_queued", error);
      }
    }
  } finally {
    disarm();
  }
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
