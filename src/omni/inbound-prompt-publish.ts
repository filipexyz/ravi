import {
  isSessionPromptPublishTimeoutError,
  type PublishSessionPromptOptions,
  type SessionPromptPublishTimeoutError,
} from "./session-stream.js";

/**
 * Waits between publish attempts for an inbound channel message. The Omni consumer acks the JetStream event before
 * it handles it, so a prompt that is not queued here is never delivered again: these attempts are the only retry.
 */
export const INBOUND_PROMPT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/**
 * Total time an inbound message may spend trying to queue its prompt. It stays under the SESSION_PROMPTS
 * duplicate window (60 s), so a repeat with the same message id after a publish that may have reached the stream
 * still collapses into one prompt.
 */
export const INBOUND_PROMPT_PUBLISH_BUDGET_MS = 45_000;

/** Sent to the chat when the prompt could not be queued: the person learns the message was not handled. */
export const INBOUND_PROMPT_FAILURE_NOTICE =
  "Não consegui processar sua última mensagem agora porque o sistema está sobrecarregado. Pode reenviar daqui a alguns minutos?";

/** Stable JetStream message id for an inbound message's prompt, derived from the provider's message key. */
export function inboundPromptMessageId(dedupKey: string): string {
  return `omni-inbound:${dedupKey}`;
}

export interface PublishInboundPromptInput {
  /** Publishes the prompt once with the given options (wraps `publishSessionPrompt`). */
  publish: (options: PublishSessionPromptOptions) => Promise<void>;
  /** The inbound message key; without it a repeat after a possibly-sent publish could queue the prompt twice. */
  dedupKey: string | undefined;
  delay: (ms: number) => Promise<void>;
  now?: () => number;
  onRetry?: (attempt: number, error: SessionPromptPublishTimeoutError, waitMs: number) => void;
}

/**
 * Queue an inbound message's prompt, retrying a prompt-stream timeout while a repeat cannot queue it twice:
 * nothing was sent (connect, setup check, budget) or the publish carried a stable message id. Any other error,
 * or the last timeout, is thrown to the caller.
 */
export async function publishInboundPromptWithRetry(input: PublishInboundPromptInput): Promise<void> {
  const now = input.now ?? Date.now;
  const deadlineAt = now() + INBOUND_PROMPT_PUBLISH_BUDGET_MS;
  const options: PublishSessionPromptOptions = input.dedupKey
    ? { messageId: inboundPromptMessageId(input.dedupKey), repeatable: true, deadlineAt }
    : { deadlineAt };
  for (let attempt = 1; ; attempt++) {
    try {
      await input.publish(options);
      return;
    } catch (error) {
      if (!isSessionPromptPublishTimeoutError(error)) throw error;
      const safeToRepeat = !error.mayHaveRun || error.idempotent;
      const waitMs = INBOUND_PROMPT_RETRY_DELAYS_MS[attempt - 1];
      if (!safeToRepeat || waitMs === undefined || now() + waitMs >= deadlineAt) throw error;
      input.onRetry?.(attempt, error, waitMs);
      await input.delay(waitMs);
    }
  }
}
