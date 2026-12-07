/**
 * Request/Reply via NATS
 *
 * Provides a request-reply pattern over NATS pub/sub.
 * CLI commands emit a request with a unique replyTopic,
 * then wait for the gateway/daemon to send the result back.
 */

import { randomUUID } from "node:crypto";
import { nats } from "../nats.js";

/** The request was sent and no reply came in time: the receiver may still have acted on it. */
export class RequestReplyTimeoutError extends Error {}

/**
 * Send a request and wait for a reply via NATS.
 *
 * The reply subscription is closed on EVERY exit (reply, error, timeout): a long-lived process (the
 * gateway) that answers many requests must not keep one subscription per timed-out request. Returning
 * an async generator that is waiting for its next event does not stop that wait, so the subscription is
 * tied to an AbortSignal that unsubscribes it. The deadline covers connecting and publishing too.
 *
 * @param topic - Topic to emit the request to
 * @param data - Request payload (replyTopic is injected automatically)
 * @param timeoutMs - Max time to wait for reply (default: 15s)
 * @returns The reply data
 */
export async function requestReply<T = Record<string, unknown>>(
  topic: string,
  data: Record<string, unknown>,
  timeoutMs = 15000,
): Promise<T> {
  const replyTopic = `ravi._reply.${randomUUID()}`;
  const controller = new AbortController();

  // Start listening BEFORE emitting to avoid race condition
  const stream = nats.subscribe(replyTopic, { signal: controller.signal });
  const firstEvent = stream.next();
  // The subscription is aborted on exit; a pending first event then settles and must not go unhandled.
  // no-cause: the caller awaits firstEvent below and receives its rejection there; this only marks it handled
  firstEvent.catch((_unhandledHere) => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new RequestReplyTimeoutError(`Request timeout (${timeoutMs}ms) on ${topic}`)),
      timeoutMs,
    );
  });
  // no-cause: the deadline is raced below, where its rejection reaches the caller
  deadline.catch((_unhandledHere) => {});

  try {
    // Emit the request with the reply topic
    await Promise.race([nats.emit(topic, { ...data, replyTopic }), deadline]);
    const next = await Promise.race([firstEvent, deadline]);
    if (next.done) {
      // A subscription that ends without an answer is no answer: callers tell a timeout apart from a
      // failed reply (and retry on it), so this waits out the same deadline instead of failing early.
      await deadline;
    }
    const result = next.value.data as Record<string, unknown>;
    if (result.error) {
      throw new Error(result.error as string);
    }
    return result as T;
  } finally {
    clearTimeout(timer);
    controller.abort();
    // no-cause: closing an aborted subscription can only fail after the answer was already decided
    void Promise.resolve(stream.return?.(undefined)).catch((_closeFailure) => {});
  }
}
