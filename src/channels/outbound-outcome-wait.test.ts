import { describe, expect, it } from "bun:test";
import type { ChannelOutboundReceipt } from "./outbound-receipts.js";
import { waitForChannelOutboundOutcome } from "./outbound-outcome-wait.js";

const INPUT = { sessionName: "s1", jobId: "job-1", idempotencyKey: "key-1", timeoutMs: 80 };

type Event = { data: Record<string, unknown> };

/** An event source that yields the given events, then stays open until aborted (like the real subscription). */
function events(list: Event[]) {
  return (_topic: string, options: { signal: AbortSignal }): AsyncIterable<Event> => ({
    async *[Symbol.asyncIterator]() {
      for (const event of list) yield event;
      await new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
}

const noEvents = events([]);
const fastSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.min(ms, 5));
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

function receipt(overrides: Partial<ChannelOutboundReceipt>): ChannelOutboundReceipt {
  return { idempotencyKey: "key-1", state: "claimed", ...overrides } as ChannelOutboundReceipt;
}

describe("waitForChannelOutboundOutcome", () => {
  it("reports delivered from the delivery event of the same job", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: events([{ data: { jobId: "job-1", status: "delivered", provider: "whatsapp", messageId: "m1" } }]),
      getReceipt: () => null,
      sleep: fastSleep,
    });
    expect(outcome).toMatchObject({ status: "delivered", provider: "whatsapp", messageId: "m1" });
  });

  it("ignores the events of other jobs", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: events([{ data: { jobId: "other", idempotencyKey: "other", status: "delivered" } }]),
      getReceipt: () => null,
      sleep: fastSleep,
    });
    expect(outcome.status).toBe("pending");
  });

  it("reports failed for a final failure and for a dropped job", async () => {
    const failed = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: events([
        { data: { jobId: "job-1", status: "failed", retryable: false, reason: "invalid_media", error: "bad file" } },
      ]),
      getReceipt: () => null,
      sleep: fastSleep,
    });
    expect(failed).toMatchObject({ status: "failed", reason: "invalid_media", error: "bad file" });

    const dropped = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: events([{ data: { idempotencyKey: "key-1", status: "dropped", reason: "suppressed" } }]),
      getReceipt: () => null,
      sleep: fastSleep,
    });
    expect(dropped).toMatchObject({ status: "failed", reason: "suppressed" });
  });

  it("does not treat a failure the runner will retry as an outcome; the wait ends pending with the last error", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: events([{ data: { jobId: "job-1", status: "failed", retryable: true, error: "transport down" } }]),
      getReceipt: () => null,
      sleep: fastSleep,
    });
    expect(outcome).toEqual({ status: "pending", lastError: "transport down" });
  });

  it("reports delivered from the receipt when no event arrives (sent, persisted and complete all count)", async () => {
    for (const state of ["sent", "persisted", "complete"] as const) {
      const outcome = await waitForChannelOutboundOutcome(INPUT, {
        subscribe: noEvents,
        getReceipt: () => receipt({ state, provider: "whatsapp", platformMessageId: "p1" }),
        sleep: fastSleep,
      });
      expect(outcome).toMatchObject({ status: "delivered", provider: "whatsapp", messageId: "p1" });
    }
  });

  it("reports failed when the receipt says suppressed", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: noEvents,
      getReceipt: () =>
        receipt({ state: "suppressed", suppressionReason: "policy" } as Partial<ChannelOutboundReceipt>),
      sleep: fastSleep,
    });
    expect(outcome).toMatchObject({ status: "failed", reason: "policy" });
  });

  it("a claimed receipt is not an outcome yet; the wait ends pending", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: noEvents,
      getReceipt: () => receipt({ state: "claimed" }),
      sleep: fastSleep,
    });
    expect(outcome.status).toBe("pending");
  });

  it("picks up a receipt that appears after the first poll", async () => {
    let polls = 0;
    const outcome = await waitForChannelOutboundOutcome(
      { ...INPUT, timeoutMs: 500 },
      {
        subscribe: noEvents,
        getReceipt: () => (++polls < 3 ? null : receipt({ state: "sent" })),
        sleep: fastSleep,
      },
    );
    expect(outcome.status).toBe("delivered");
    expect(polls).toBe(3);
  });

  it("a lost event connection and a failing receipt read do not reject; the wait ends pending", async () => {
    const outcome = await waitForChannelOutboundOutcome(INPUT, {
      subscribe: () => {
        throw new Error("connection lost");
      },
      getReceipt: () => {
        throw new Error("db busy");
      },
      sleep: fastSleep,
    });
    expect(outcome.status).toBe("pending");
  });
});
