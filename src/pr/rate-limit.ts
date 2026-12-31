import { prError } from "./contracts.js";
import { GithubError, type GithubRequest } from "./github.js";

/** Attempts of one request refused by a rate limit before the refusal is returned. */
export const RATE_LIMIT_MAX_ATTEMPTS = 6;
/** GitHub's guidance when a rate-limit refusal names no wait: at least one minute. */
export const RATE_LIMIT_DEFAULT_WAIT_MS = 60_000;

/**
 * How long a rate-limit refusal asks to wait, in GitHub's order: `retry-after`; then, with nothing
 * remaining, until `x-ratelimit-reset`; otherwise one minute, doubled for each refusal of the same
 * request (GitHub: "wait for an exponentially increasing amount of time between retries").
 */
export function rateLimitWaitMs(error: GithubError, attempt: number, now: number): number {
  const { retryAfterSeconds, remaining, resetEpochSeconds } = error.rateLimit;
  if (retryAfterSeconds !== null) return retryAfterSeconds * 1000;
  if (remaining === 0 && resetEpochSeconds !== null) return Math.max(0, resetEpochSeconds * 1000 - now) + 1000;
  return RATE_LIMIT_DEFAULT_WAIT_MS * 2 ** Math.max(0, attempt - 1);
}

/**
 * A request client that waits out GitHub's rate limits instead of failing the publication. A refusal
 * pauses every request of this publication (concurrent ones too, since the limit is per user), then the
 * same request is sent again: a rate-limited request was not processed, so this repeats no effect. The
 * wait never outlives the publication: when its deadline ends first, the request fails with
 * `PUBLICATION_TIMEOUT`, whose message says to rerun with the same --expect-sha.
 */
export function withRateLimitPause(
  request: GithubRequest,
  options: {
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    maxAttempts?: number;
  } = {},
): GithubRequest {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const maxAttempts = options.maxAttempts ?? RATE_LIMIT_MAX_ATTEMPTS;
  let pausedUntil = 0;
  const waitForPause = async () => {
    for (let left = pausedUntil - now(); left > 0; left = pausedUntil - now()) {
      await sleep(left, options.signal);
      if (options.signal?.aborted)
        throw prError(
          "PUBLICATION_TIMEOUT",
          "Publication exceeded its time budget while waiting out a GitHub rate limit; nothing was sent after the pause began.",
          { retryable: true },
        );
    }
  };
  return async (endpoint, method, body) => {
    for (let attempt = 1; ; attempt++) {
      await waitForPause();
      try {
        return await request(endpoint, method, body);
      } catch (error) {
        if (!(error instanceof GithubError) || !error.rateLimited || attempt >= maxAttempts) throw error;
        pausedUntil = Math.max(pausedUntil, now() + rateLimitWaitMs(error, attempt, now()));
      }
    }
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
