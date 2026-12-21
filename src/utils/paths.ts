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

/**
 * Fetch with timeout to prevent hanging requests. A caller `signal` in `options` is honored: when the caller aborts,
 * the abort reaches the caller as it is (never as a timeout); when the local deadline elapses first, the rejection is
 * a {@link FetchTimeoutError}.
 */
export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = options.signal ?? undefined;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) onCallerAbort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut && callerSignal?.aborted !== true) throw new FetchTimeoutError(timeoutMs, { cause: error });
    throw error;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}
