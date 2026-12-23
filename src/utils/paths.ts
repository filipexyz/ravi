/**
 * Shared path and network utilities
 */

import path from "node:path";
import os from "node:os";

/**
 * Get the Ravi state directory (~/.ravi)
 */
export function getRaviStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RAVI_STATE_DIR || path.join(os.homedir(), ".ravi");
}

/**
 * Normalize a URL by removing trailing slashes
 */
export function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/**
 * The local deadline of a {@link fetchWithTimeout} call elapsed. It says only that this process stopped waiting: the
 * server may have received and finished the request, so it is not evidence that the server was down.
 */
export class FetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, options?: { cause?: unknown }) {
    super(`The request did not finish within ${timeoutMs} ms.`, options);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isFetchTimeoutError(error: unknown): error is FetchTimeoutError {
  return error instanceof FetchTimeoutError;
}

/** The caller's own signal ended the wait. Named `AbortError` so every classifier reads it as a cancel, never a timeout. */
export class FetchCallerAbortError extends Error {
  /** The signal was already aborted: nothing was sent. */
  readonly beforeSend: boolean;

  constructor(options?: { cause?: unknown; beforeSend?: boolean }) {
    super("The request was cancelled by its caller.", options);
    this.name = "AbortError";
    this.beforeSend = options?.beforeSend === true;
  }
}

/**
 * Fetch with timeout to prevent hanging requests. The deadline covers the whole exchange: it stays armed until the body
 * has been read (or discarded), so a response that sends its headers and then stalls ends in a
 * {@link FetchTimeoutError} too, and a caller `signal` ends a body read as well. A caller signal is honored and
 * reaches the caller as an `AbortError` whatever reason it carried (never as a timeout); when both end the wait, the
 * one that came first decides. An already aborted signal sends nothing. With `bodyDeadline: "idle"` (downloads) the wait
 * for each chunk of the body gets the whole deadline again, instead of the exchange as a whole.
 */
export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
  bodyDeadline: "total" | "idle" = "total",
): Promise<Response> {
  const callerSignal = options.signal ?? undefined;
  if (callerSignal?.aborted) throw new FetchCallerAbortError({ cause: callerSignal.reason, beforeSend: true });
  const controller = new AbortController();
  let endedBy: "timeout" | "caller" | null = null;
  const onCallerAbort = () => {
    if (endedBy) return;
    endedBy = "caller";
    controller.abort(callerSignal?.reason);
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const onTimeout = () => {
    if (endedBy) return;
    endedBy = "timeout";
    controller.abort();
  };
  let timeoutId = setTimeout(onTimeout, timeoutMs);
  // A body nobody reads must not keep a short-lived process alive until the deadline.
  (timeoutId as { unref?: () => void }).unref?.();
  // "idle": the wait for each chunk of the body gets the whole deadline again, so a download that keeps arriving never
  // times out, while one that stalls does.
  const rearm = () => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(onTimeout, timeoutMs);
    (timeoutId as { unref?: () => void }).unref?.();
  };
  const cleanup = () => {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };
  const named = (error: unknown): unknown => {
    if (endedBy === "timeout") return new FetchTimeoutError(timeoutMs, { cause: error });
    if (endedBy === "caller") return new FetchCallerAbortError({ cause: error });
    return error;
  };

  let response: Response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw named(error);
  }
  if (!response.body) {
    cleanup();
    return response;
  }
  // Keep the deadline and the signal armed until the body is done: the reader sees them as a named error.
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        if (bodyDeadline === "idle" && endedBy === null) rearm();
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          streamController.close();
        } else {
          streamController.enqueue(value);
        }
      } catch (error) {
        cleanup();
        streamController.error(named(error));
      }
    },
    cancel(reason) {
      cleanup();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
