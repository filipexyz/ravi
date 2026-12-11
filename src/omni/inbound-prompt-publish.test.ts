import { describe, expect, it } from "bun:test";
import {
  INBOUND_FAILURE_NOTICE_COOLDOWN_MS,
  INBOUND_PROMPT_PUBLISH_BUDGET_MS,
  INBOUND_PROMPT_RETRY_DELAYS_MS,
  InboundFailureNoticeGate,
  InboundPromptPublishError,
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
  const run = (dedupKey: string | undefined) =>
    publishInboundPromptWithRetry({
      dedupKey,
      now: () => clock,
      delay: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      publish: async (options) => {
        calls.push(options);
        clock += clockStepMs;
        const failure = failures.shift();
        if (failure) throw failure(options);
      },
    });
  return { run, calls, waits };
}

async function failureOf(promise: Promise<void>): Promise<InboundPromptPublishError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(InboundPromptPublishError);
    return error as InboundPromptPublishError;
  }
  throw new Error("expected the publish to fail");
}

describe("publishInboundPromptWithRetry", () => {
  it("retries timeouts that sent nothing and succeeds with the same stable message id", async () => {
    const h = harness([() => timeout("infrastructure"), () => timeout("connect")]);
    await h.run("inst:chat@g.us:MSG1");
    expect(h.calls).toHaveLength(3);
    expect(h.waits).toEqual([2_000, 8_000]);
    for (const call of h.calls) {
      expect(call.messageId).toBe(inboundPromptMessageId("inst:chat@g.us:MSG1"));
      expect(call.repeatable).toBe(true);
    }
    // One hard budget for the whole call: every attempt shares the same deadline.
    expect(new Set(h.calls.map((call) => call.deadlineAt)).size).toBe(1);
    expect(h.calls[0]?.deadlineAt).toBe(1_000_000 + INBOUND_PROMPT_PUBLISH_BUDGET_MS);
  });

  it("a lost ack after the stream stored the prompt still leaves exactly one prompt", async () => {
    // A stream that deduplicates by message id, like SESSION_PROMPTS inside its duplicate window.
    const stored = new Set<string>();
    let acks = 0;
    let clock = 1_000_000;
    await publishInboundPromptWithRetry({
      dedupKey: "inst:chat@g.us:MSG-ACK",
      now: () => clock,
      delay: async (ms) => {
        clock += ms;
      },
      publish: async (options) => {
        const id = options.messageId ?? `random-${Math.random()}`;
        stored.add(id);
        // The first two acks are lost after the store; the third comes back.
        acks++;
        if (acks < 3) throw timeout("publish", options);
      },
    });
    expect(acks).toBe(3);
    expect(stored.size).toBe(1);
  });

  it("reports an unconfirmed failure when a publish may have reached the stream", async () => {
    const h = harness(
      Array.from({ length: 10 }, () => (options: PublishSessionPromptOptions) => timeout("publish", options)),
    );
    const failure = await failureOf(h.run("inst:chat@g.us:MSG2"));
    expect(failure.unconfirmed).toBe(true);
  });

  it("reports a confirmed failure when no attempt sent anything", async () => {
    const h = harness(Array.from({ length: 10 }, () => () => timeout("infrastructure")));
    const failure = await failureOf(h.run("inst:chat@g.us:MSG3"));
    expect(failure.unconfirmed).toBe(false);
    expect(h.calls).toHaveLength(INBOUND_PROMPT_RETRY_DELAYS_MS.length + 1);
    expect(h.waits).toEqual([...INBOUND_PROMPT_RETRY_DELAYS_MS]);
  });

  it("does not repeat a publish that may have reached the stream without a message id", async () => {
    const h = harness([(options) => timeout("publish", options)]);
    const failure = await failureOf(h.run(undefined));
    expect(failure.unconfirmed).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.messageId).toBeUndefined();
    // Without a key the publish still carries the hard deadline.
    expect(h.calls[0]?.deadlineAt).toBe(1_000_000 + INBOUND_PROMPT_PUBLISH_BUDGET_MS);
  });

  it("still retries a timeout that sent nothing when there is no message key", async () => {
    const h = harness([() => timeout("infrastructure")]);
    await h.run(undefined);
    expect(h.calls).toHaveLength(2);
  });

  it("wraps any other error at once, keeping it as the cause", async () => {
    const h = harness([() => new Error("nats unavailable")]);
    const failure = await failureOf(h.run("inst:chat@g.us:MSG4"));
    expect(failure.unconfirmed).toBe(false);
    expect((failure.cause as Error).message).toBe("nats unavailable");
    expect(h.calls).toHaveLength(1);
  });

  it("starts no attempt that would not have a minimum slot before the deadline", async () => {
    // Each attempt takes 12 s: the third ends at 46 s, so a 20 s wait plus a 1 s slot would pass the 45 s deadline.
    const h = harness(
      Array.from({ length: 10 }, () => () => timeout("infrastructure")),
      12_000,
    );
    await failureOf(h.run("inst:chat@g.us:MSG5"));
    expect(h.waits).toEqual([2_000, 8_000]);
    expect(h.calls).toHaveLength(3);
  });

  it("keeps a minimum attempt slot: a wait that would end 0.5 s before the deadline is not taken", async () => {
    // The first attempt takes 42.5 s; waiting 2 s would leave 0.5 s, less than the 1 s minimum attempt.
    const h = harness(
      Array.from({ length: 10 }, () => () => timeout("infrastructure")),
      42_500,
    );
    await failureOf(h.run("inst:chat@g.us:MSG6"));
    expect(h.calls).toHaveLength(1);
    expect(h.waits).toEqual([]);
  });
});

describe("InboundFailureNoticeGate", () => {
  it("notices an envelope once, however often it is redelivered", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    const input = { envelopeKey: "inst:g@g.us:M1", conversationKey: "inst:g@g.us:" };
    expect(gate.claim(input)).toBe(true);
    clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS * 2;
    expect(gate.claim(input)).toBe(false);
    expect(gate.claim(input)).toBe(false);
  });

  it("sends one notice per conversation inside the cooldown, and again after it", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    expect(gate.claim({ envelopeKey: "k1", conversationKey: "c" })).toBe(true);
    expect(gate.claim({ envelopeKey: "k2", conversationKey: "c" })).toBe(false);
    expect(gate.claim({ envelopeKey: "k3", conversationKey: "other" })).toBe(true);
    clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS;
    expect(gate.claim({ envelopeKey: "k4", conversationKey: "c" })).toBe(true);
  });

  it("a message without an envelope key is limited by the conversation cooldown only", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    expect(gate.claim({ envelopeKey: undefined, conversationKey: "c" })).toBe(true);
    expect(gate.claim({ envelopeKey: undefined, conversationKey: "c" })).toBe(false);
    clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS;
    expect(gate.claim({ envelopeKey: undefined, conversationKey: "c" })).toBe(true);
  });
});
