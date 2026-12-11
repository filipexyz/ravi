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

/** The prompt certainly was not queued (no attempt wrote anything): the person can send the message again. */
export const INBOUND_PROMPT_NOT_QUEUED_NOTICE = "Não consegui processar sua mensagem agora. Pode reenviar?";

/**
 * A publish may have reached the stream but was never confirmed. The person is not asked to resend: a resend is a
 * new message and could open a second turn.
 */
export const INBOUND_PROMPT_UNCONFIRMED_NOTICE = "Recebi sua mensagem, mas não consegui confirmar o processamento.";

/**
 * Outcome of a failed inbound publish. `notQueued` is proven: every attempt stopped before writing to the stream
 * (connect, setup check or budget). Anything else, including an error of unknown origin, is `unconfirmed`.
 */
export type InboundPromptFailure = "notQueued" | "unconfirmed";

export class InboundPromptPublishError extends Error {
  readonly outcome: InboundPromptFailure;
  constructor(outcome: InboundPromptFailure, cause: unknown) {
    super(
      outcome === "notQueued"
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
  /** Publishes the prompt once with the given options (wraps `publishSessionPrompt`, without a message id). */
  publish: (options: PublishSessionPromptOptions) => Promise<void>;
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
 * other failure stops at once and is reported as `unconfirmed`, never repeated. One AbortSignal carries the hard
 * deadline into connect, setup check, publish and the waits: when it fires the call ends, and a step that
 * finishes later cannot publish.
 */
export async function publishInboundPromptWithRetry(input: PublishInboundPromptInput): Promise<void> {
  const controller = new AbortController();
  const disarm = (input.armDeadline ?? defaultArmDeadline)(() => controller.abort(), INBOUND_PROMPT_PUBLISH_BUDGET_MS);
  const options: PublishSessionPromptOptions = { signal: controller.signal };
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await input.publish(options);
        return;
      } catch (error) {
        if (!stoppedBeforeWrite(error)) throw new InboundPromptPublishError("unconfirmed", error);
        const waitMs = INBOUND_PROMPT_RETRY_DELAYS_MS[attempt - 1];
        if (waitMs === undefined || controller.signal.aborted) throw new InboundPromptPublishError("notQueued", error);
        input.onRetry?.(attempt, error, waitMs);
        try {
          await input.delay(waitMs, controller.signal);
        } catch (waitError) {
          // The wait ends only by the deadline: no attempt wrote anything, keep the last refusal as the cause.
          throw new InboundPromptPublishError("notQueued", new AggregateError([error, waitError], error.message));
        }
        if (controller.signal.aborted) throw new InboundPromptPublishError("notQueued", error);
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

/** How long a noticed envelope is remembered: a redelivery inside it stays silent. */
export const INBOUND_FAILURE_NOTICE_ENVELOPE_TTL_MS = 24 * 60 * 60_000;
/** One notice per conversation (chat or thread) in this window. */
export const INBOUND_FAILURE_NOTICE_COOLDOWN_MS = 5 * 60_000;
/** Ceiling for each record: past it the oldest entry is dropped. */
export const INBOUND_FAILURE_NOTICE_MAX_ENTRIES = 10_000;

/**
 * Decides whether a failed inbound gets a notice: one per envelope (keyed by the broker event id, remembered for
 * `INBOUND_FAILURE_NOTICE_ENVELOPE_TTL_MS`) and one per conversation per cooldown. Both records expire and are
 * capped. State is in memory: a daemon restart, a redelivery after the envelope TTL, or an envelope evicted by the
 * cap may notice again.
 */
export class InboundFailureNoticeGate {
  private readonly envelopes = new Map<string, number>();
  private readonly conversations = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  claim(input: { envelopeKey: string; conversationKey: string }): boolean {
    const at = this.now();
    this.expire(at);
    if (this.envelopes.has(input.envelopeKey)) return false;
    remember(this.envelopes, input.envelopeKey, at);
    const last = this.conversations.get(input.conversationKey);
    if (last !== undefined && at - last < INBOUND_FAILURE_NOTICE_COOLDOWN_MS) return false;
    this.conversations.delete(input.conversationKey);
    remember(this.conversations, input.conversationKey, at);
    return true;
  }

  /** @internal For tests: how many records each map holds. */
  sizes(): { envelopes: number; conversations: number } {
    return { envelopes: this.envelopes.size, conversations: this.conversations.size };
  }

  private expire(at: number): void {
    dropOlderThan(this.envelopes, at - INBOUND_FAILURE_NOTICE_ENVELOPE_TTL_MS);
    dropOlderThan(this.conversations, at - INBOUND_FAILURE_NOTICE_COOLDOWN_MS);
  }
}

/** Maps keep insertion order, which is time order here: drop from the front while expired. */
function dropOlderThan(map: Map<string, number>, cutoff: number): void {
  for (const [key, at] of map) {
    if (at > cutoff) break;
    map.delete(key);
  }
}

function remember(map: Map<string, number>, key: string, at: number): void {
  map.set(key, at);
  while (map.size > INBOUND_FAILURE_NOTICE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
