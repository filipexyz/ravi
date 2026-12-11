import { describe, expect, it } from "bun:test";
import {
  INBOUND_PROMPT_PUBLISH_BUDGET_MS,
  INBOUND_PROMPT_RETRY_DELAYS_MS,
  inboundPromptMessageId,
  publishInboundPromptWithRetry,
} from "./inbound-prompt-publish.js";
import { type PublishSessionPromptOptions, SessionPromptPublishTimeoutError } from "./session-stream.js";

function timeout(phase: "connect" | "infrastructure" | "budget" | "publish", options?: PublishSessionPromptOptions) {
  return new SessionPromptPublishTimeoutError({
    phase,
    attempts: phase === "publish" ? 3 : 0,
    messageId: options?.messageId,
    repeatable: options?.repeatable,
    waitedMs: 1_000,
    cause: new Error("TIMEOUT"),
  });
}

function harness(failures: Array<(options: PublishSessionPromptOptions) => Error>, clockStepMs = 0) {
  let clock = 1_000_000;
  const calls: PublishSessionPromptOptions[] = [];
  const waits: number[] = [];
  const retries: Array<{ attempt: number; phase: string; waitMs: number }> = [];
  const run = (dedupKey: string | undefined) =>
    publishInboundPromptWithRetry({
      dedupKey,
      now: () => clock,
      delay: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      onRetry: (attempt, error, waitMs) => retries.push({ attempt, phase: error.phase, waitMs }),
      publish: async (options) => {
        calls.push(options);
        clock += clockStepMs;
        const failure = failures.shift();
        if (failure) throw failure(options);
      },
    });
  return { run, calls, waits, retries };
}

describe("publishInboundPromptWithRetry", () => {
  it("retries timeouts that sent nothing and succeeds with the same stable message id", async () => {
    const h = harness([() => timeout("infrastructure"), () => timeout("connect")]);
    await h.run("inst:chat@g.us:MSG1");
    expect(h.calls).toHaveLength(3);
    expect(h.waits).toEqual([2_000, 8_000]);
    expect(h.retries.map((retry) => retry.phase)).toEqual(["infrastructure", "connect"]);
    for (const call of h.calls) {
      expect(call.messageId).toBe(inboundPromptMessageId("inst:chat@g.us:MSG1"));
      expect(call.repeatable).toBe(true);
    }
    // One budget for the whole call: every attempt shares the same deadline.
    expect(new Set(h.calls.map((call) => call.deadlineAt)).size).toBe(1);
    expect(h.calls[0]?.deadlineAt).toBe(1_000_000 + INBOUND_PROMPT_PUBLISH_BUDGET_MS);
  });

  it("retries a publish that may have reached the stream only when the message id makes it idempotent", async () => {
    const withKey = harness([(options) => timeout("publish", options)]);
    await withKey.run("inst:chat@g.us:MSG2");
    expect(withKey.calls).toHaveLength(2);

    const withoutKey = harness([(options) => timeout("publish", options)]);
    await expect(withoutKey.run(undefined)).rejects.toBeInstanceOf(SessionPromptPublishTimeoutError);
    expect(withoutKey.calls).toHaveLength(1);
    expect(withoutKey.calls[0]?.messageId).toBeUndefined();
    expect(withoutKey.waits).toEqual([]);
  });

  it("still retries a timeout that sent nothing when there is no message key", async () => {
    const h = harness([() => timeout("infrastructure")]);
    await h.run(undefined);
    expect(h.calls).toHaveLength(2);
  });

  it("throws any other error at once", async () => {
    const h = harness([() => new Error("nats unavailable")]);
    await expect(h.run("inst:chat@g.us:MSG3")).rejects.toThrow("nats unavailable");
    expect(h.calls).toHaveLength(1);
    expect(h.waits).toEqual([]);
  });

  it("gives up after the last wait and rethrows the last timeout", async () => {
    const h = harness(Array.from({ length: 10 }, () => () => timeout("infrastructure")));
    await expect(h.run("inst:chat@g.us:MSG4")).rejects.toBeInstanceOf(SessionPromptPublishTimeoutError);
    expect(h.calls).toHaveLength(INBOUND_PROMPT_RETRY_DELAYS_MS.length + 1);
    expect(h.waits).toEqual([...INBOUND_PROMPT_RETRY_DELAYS_MS]);
  });

  it("does not wait past the budget, so a repeat stays inside the stream's duplicate window", async () => {
    // Each attempt takes 12 s: 12 + 2 + 12 + 8 = 34 s, then the next 20 s wait would end at 66 s > 45 s.
    const h = harness(
      Array.from({ length: 10 }, () => () => timeout("infrastructure")),
      12_000,
    );
    await expect(h.run("inst:chat@g.us:MSG5")).rejects.toBeInstanceOf(SessionPromptPublishTimeoutError);
    expect(h.waits).toEqual([2_000, 8_000]);
    expect(h.calls).toHaveLength(3);
  });
});
