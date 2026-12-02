import { CliExpectedError } from "../cli/expected-error.js";
import { THREAD_SEND_DEDUPE_WINDOW_SECONDS } from "./thread-reuse.js";

/**
 * The prompt stream never acknowledged the instruction, even after retrying with the same message id: it may or
 * may not be queued. That is a busy daemon or NATS, not an internal failure, and the send is safe to repeat: the
 * same message (or the same --idempotency-key) collapses in the stream, and the receipt then says duplicate.
 */
export function threadSendPublishTimeoutError(error: Error): CliExpectedError {
  return new CliExpectedError(
    "The thread did not confirm the instruction in time (the daemon is busy). It may or may not be queued.",
    "THREAD_SEND_TIMEOUT",
    1,
    `Repeat the exact same command within ${THREAD_SEND_DEDUPE_WINDOW_SECONDS} s (same message, or the same --idempotency-key): it never queues twice, and "Receipt: duplicate" confirms the first one was queued.`,
    { retryable: true, transient: true, mayHaveRun: true, cause: error.message },
  );
}

/**
 * The session stream's typed ack timeout (`SessionPromptPublishTimeoutError`), recognised by its code so the
 * CLI does not import the stream module for a type check.
 */
export function isPromptPublishTimeout(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === "PROMPT_PUBLISH_TIMEOUT";
}
