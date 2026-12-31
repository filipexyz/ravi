import { describe, expect, it } from "bun:test";
import { GithubError, parseRateLimitHeaders } from "./github.js";
import { RATE_LIMIT_DEFAULT_WAIT_MS, rateLimitWaitMs, withRateLimitPause } from "./rate-limit.js";

const secondary = (
  rateLimit = {
    retryAfterSeconds: null as number | null,
    remaining: null as number | null,
    resetEpochSeconds: null as number | null,
  },
) => new GithubError(403, { message: "You have exceeded a secondary rate limit.", secretTokenTypes: [] }, rateLimit);

describe("GitHub rate limits", () => {
  it("reads the headers GitHub sends with a refusal", () => {
    const block =
      "HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1798730000\r\n\r\n";
    expect(parseRateLimitHeaders(block)).toEqual({
      retryAfterSeconds: 60,
      remaining: 0,
      resetEpochSeconds: 1798730000,
    });
    expect(parseRateLimitHeaders("HTTP/2.0 403 Forbidden\r\nRetry-After: soon\r\n\r\n").retryAfterSeconds).toBeNull();
  });

  it("tells a rate limit from a refusal", () => {
    expect(new GithubError(429).rateLimited).toBe(true);
    expect(secondary().rateLimited).toBe(true);
    expect(secondary().definitive).toBe(false);
    expect(
      new GithubError(403, { message: "Resource not accessible by integration", secretTokenTypes: [] }).rateLimited,
    ).toBe(false);
    expect(new GithubError(403).definitive).toBe(true);
    expect(
      new GithubError(403, undefined, { retryAfterSeconds: 5, remaining: null, resetEpochSeconds: null }).rateLimited,
    ).toBe(true);
  });

  it("waits in GitHub's order: retry-after, then the reset, then a minute doubled per refusal", () => {
    expect(
      rateLimitWaitMs(secondary({ retryAfterSeconds: 7, remaining: 0, resetEpochSeconds: 9_999_999_999 }), 1, 0),
    ).toBe(7_000);
    expect(
      rateLimitWaitMs(secondary({ retryAfterSeconds: null, remaining: 0, resetEpochSeconds: 100 }), 1, 90_000),
    ).toBe(11_000);
    expect(rateLimitWaitMs(secondary(), 1, 0)).toBe(RATE_LIMIT_DEFAULT_WAIT_MS);
    expect(rateLimitWaitMs(secondary(), 3, 0)).toBe(RATE_LIMIT_DEFAULT_WAIT_MS * 4);
  });

  it("pauses every request of the publication, then sends the refused one again", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let refused = false;
    const sent: string[] = [];
    const request = withRateLimitPause(
      async (endpoint) => {
        sent.push(`${endpoint}@${clock}`);
        if (endpoint === "a" && !refused) {
          refused = true;
          throw secondary({ retryAfterSeconds: 2, remaining: null, resetEpochSeconds: null });
        }
        return endpoint;
      },
      {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    expect(await request("a", "POST")).toBe("a");
    expect(await request("b", "POST")).toBe("b");
    expect(sleeps).toEqual([2_000]);
    expect(sent).toEqual(["a@0", "a@2000", "b@2000"]);
  });

  it("returns the refusal after the attempts run out, retryable", async () => {
    let calls = 0;
    let clock = 0;
    const request = withRateLimitPause(
      async () => {
        calls++;
        throw secondary();
      },
      // The fake clock moves only when the pause sleeps; a clock that stood still would wait forever.
      {
        maxAttempts: 3,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
    const error = await Promise.resolve(request("a", "POST")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GithubError);
    expect((error as GithubError).definitive).toBe(false);
    expect(calls).toBe(3);
  });

  it("ends the wait with PUBLICATION_TIMEOUT when the publication's deadline ends first", async () => {
    const controller = new AbortController();
    let clock = 0;
    const request = withRateLimitPause(
      async () => {
        throw secondary({ retryAfterSeconds: 600, remaining: null, resetEpochSeconds: null });
      },
      {
        signal: controller.signal,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms / 2;
          controller.abort();
        },
      },
    );
    await expect(request("a", "POST")).rejects.toMatchObject({ code: "PUBLICATION_TIMEOUT" });
  });
});
