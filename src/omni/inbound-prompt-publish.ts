import {
  isSessionPromptPublishTimeoutError,
  type PublishSessionPromptOptions,
  SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS,
} from "./session-stream.js";

/**
 * Waits between publish attempts for an inbound channel message. The Omni consumer acks the JetStream event before
 * it handles it, so a prompt that is not queued here is never delivered again: these attempts are the only retry.
 */
export const INBOUND_PROMPT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/**
 * Hard limit for an inbound message's attempts to queue its prompt. No attempt starts after it, and each publish
 * waits only what is left. It stays under the SESSION_PROMPTS duplicate window (60 s), so a repeat with the same
 * message id after a publish that may have reached the stream collapses into one prompt.
 */
export const INBOUND_PROMPT_PUBLISH_BUDGET_MS = 45_000;

/** Sent when no attempt reached the stream: the message was not handled and the person can send it again. */
export const INBOUND_PROMPT_NOT_QUEUED_NOTICE = "Não consegui processar sua mensagem agora. Pode reenviar?";

/**
 * Sent when a publish may have reached the stream but its confirmation never came: the prompt may still be
 * answered, so the person is not asked to repeat it (a resend would be a second prompt with a new id).
 */
export const INBOUND_PROMPT_UNCONFIRMED_NOTICE = "Recebi sua mensagem, mas a resposta pode demorar.";

/** One notice per conversation (chat or thread) in this window, however many messages fail in it. */
export const INBOUND_FAILURE_NOTICE_COOLDOWN_MS = 5 * 60_000;

const NOTICED_ENVELOPES_LIMIT = 2_000;

/** Stable JetStream message id for an inbound message's prompt, derived from the provider's message key. */
export function inboundPromptMessageId(dedupKey: string): string {
  return `omni-inbound:${dedupKey}`;
}

/** The prompt was not confirmed queued. `unconfirmed` is true when some attempt may have reached the stream. */
export class InboundPromptPublishError extends Error {
  readonly unconfirmed: boolean;
  constructor(unconfirmed: boolean, cause: unknown) {
    super(
      unconfirmed
        ? "The inbound prompt may be queued, but the stream never confirmed it."
        : "The inbound prompt was not queued.",
      { cause },
    );
    this.name = "InboundPromptPublishError";
    this.unconfirmed = unconfirmed;
  }
}

export interface PublishInboundPromptInput {
  /** Publishes the prompt once with the given options (wraps `publishSessionPrompt`). */
  publish: (options: PublishSessionPromptOptions) => Promise<void>;
  /** The inbound message key; without it a repeat after a possibly-sent publish could queue the prompt twice. */
  dedupKey: string | undefined;
  delay: (ms: number) => Promise<void>;
  now?: () => number;
  onRetry?: (attempt: number, error: Error & { phase: string }, waitMs: number) => void;
}

/**
 * Queue an inbound message's prompt, retrying a prompt-stream timeout while a repeat cannot queue it twice:
 * nothing was sent (connect, setup check, budget) or the publish carried a stable message id. Every attempt uses
 * the same id and one hard deadline. Any failure ends in `InboundPromptPublishError`, which says whether an
 * attempt may have reached the stream.
 */
export async function publishInboundPromptWithRetry(input: PublishInboundPromptInput): Promise<void> {
  const now = input.now ?? Date.now;
  const deadlineAt = now() + INBOUND_PROMPT_PUBLISH_BUDGET_MS;
  const options: PublishSessionPromptOptions = input.dedupKey
    ? { messageId: inboundPromptMessageId(input.dedupKey), repeatable: true, deadlineAt }
    : { deadlineAt };
  let unconfirmed = false;
  for (let attempt = 1; ; attempt++) {
    try {
      await input.publish(options);
      return;
    } catch (error) {
      if (!isSessionPromptPublishTimeoutError(error)) throw new InboundPromptPublishError(unconfirmed, error);
      if (error.mayHaveRun) unconfirmed = true;
      const safeToRepeat = !error.mayHaveRun || error.idempotent;
      const waitMs = INBOUND_PROMPT_RETRY_DELAYS_MS[attempt - 1];
      // The next attempt must still have a minimum slot inside the deadline once the wait is over.
      if (
        !safeToRepeat ||
        waitMs === undefined ||
        now() + waitMs + SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS > deadlineAt
      ) {
        throw new InboundPromptPublishError(unconfirmed, error);
      }
      input.onRetry?.(attempt, error, waitMs);
      await input.delay(waitMs);
    }
  }
}

/**
 * Decides whether a failed inbound gets a notice: at most one per envelope (a redelivery of the same message is
 * silent) and one per conversation inside `INBOUND_FAILURE_NOTICE_COOLDOWN_MS` (an outage does not flood a group).
 * State is in memory: a daemon restart may repeat a notice once.
 */
export class InboundFailureNoticeGate {
  private readonly noticedEnvelopes = new Map<string, number>();
  private readonly lastNoticeByConversation = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  claim(input: { envelopeKey: string | undefined; conversationKey: string }): boolean {
    const at = this.now();
    if (input.envelopeKey !== undefined && this.noticedEnvelopes.has(input.envelopeKey)) return false;
    if (input.envelopeKey !== undefined) this.rememberEnvelope(input.envelopeKey, at);
    const last = this.lastNoticeByConversation.get(input.conversationKey);
    if (last !== undefined && at - last < INBOUND_FAILURE_NOTICE_COOLDOWN_MS) return false;
    this.lastNoticeByConversation.set(input.conversationKey, at);
    return true;
  }

  private rememberEnvelope(key: string, at: number): void {
    this.noticedEnvelopes.set(key, at);
    if (this.noticedEnvelopes.size <= NOTICED_ENVELOPES_LIMIT) return;
    const oldest = this.noticedEnvelopes.keys().next().value;
    if (oldest !== undefined) this.noticedEnvelopes.delete(oldest);
  }
}
