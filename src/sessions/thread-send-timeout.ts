import { CliExpectedError } from "../cli/expected-error.js";
import { THREAD_SEND_DEDUPE_WINDOW_SECONDS } from "./thread-reuse.js";

/**
 * Budget for the whole `thread-send` on the daemon side. The CLI gateway gives a command 30 s; the publish
 * retries only inside what is left of this, so the agent gets a typed answer before the gateway gives up.
 */
export const THREAD_SEND_BUDGET_MS = 25_000;

/**
 * The prompt stream did not confirm the instruction in time. A busy daemon or NATS, not an internal failure:
 * the error says where it stopped and whether the instruction may already be queued. A thread-send always carries
 * a message id, so repeating the same command is safe either way: it queues the instruction or reports duplicate.
 */
export function threadSendPublishTimeoutError(error: Error): CliExpectedError {
  const timeout = error as Error & { phase?: unknown; mayHaveRun?: unknown };
  // Unknown counts as "may have run": the safe side for a write.
  const mayHaveRun = timeout.mayHaveRun !== false;
  const phase = typeof timeout.phase === "string" ? timeout.phase : "publish";
  return new CliExpectedError(
    mayHaveRun
      ? "The thread did not confirm the instruction in time (the daemon is busy). It may or may not be queued."
      : `The instruction was not sent: the daemon was busy before the publish (stopped at ${phase}). Nothing was queued.`,
    "THREAD_SEND_TIMEOUT",
    1,
    mayHaveRun
      ? `Repeat the exact same command within ${THREAD_SEND_DEDUPE_WINDOW_SECONDS} s (same message, or the same --idempotency-key): it never queues twice, and "Receipt: duplicate" confirms the first one was queued.`
      : "Repeat the same command; nothing was queued.",
    { retryable: true, transient: true, mayHaveRun, cause: error.message, context: { code: "THREAD_SEND_TIMEOUT" } },
  );
}

/**
 * The session stream's typed timeout (`SessionPromptPublishTimeoutError`), recognised by its code so the CLI does
 * not import the stream module for a type check.
 */
export function isPromptPublishTimeout(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === "PROMPT_PUBLISH_TIMEOUT";
}
