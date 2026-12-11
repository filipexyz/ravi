import { beforeEach, describe, expect, it, mock } from "bun:test";

/**
 * A fake bus that behaves like `nats.subscribe` with a signal: the subscription stays open (counted)
 * until its AbortSignal fires, exactly the resource the gateway leaked before.
 */
let open = 0;
let replyWith: ((topic: string) => Record<string, unknown> | null) | null = null;
/** The subscription ends at once, with no event (a closed connection). */
let endWithoutAnswer = false;
/** Publishing never completes (a connection that never comes up). */
let emitHangs = false;
const waiters = new Map<string, (data: Record<string, unknown>) => void>();

mock.module("../nats.js", () => ({
  nats: {
    subscribe(topic: string, options?: { signal?: AbortSignal }) {
      return (async function* () {
        open += 1;
        try {
          if (endWithoutAnswer) return;
          while (!options?.signal?.aborted) {
            const data = await new Promise<Record<string, unknown> | null>((resolve) => {
              waiters.set(topic, resolve);
              options?.signal?.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (data === null) return;
            yield { topic, data };
          }
        } finally {
          waiters.delete(topic);
          open -= 1;
        }
      })();
    },
    async emit(_topic: string, payload: Record<string, unknown>) {
      if (emitHangs) await new Promise(() => {});
      const replyTopic = payload.replyTopic as string;
      const answer = replyWith?.(replyTopic) ?? null;
      if (answer) setTimeout(() => waiters.get(replyTopic)?.(answer), 1);
    },
  },
}));

const { requestReply, RequestReplyTimeoutError } = await import("./request-reply.js");

beforeEach(() => {
  open = 0;
  replyWith = null;
  endWithoutAnswer = false;
  emitHangs = false;
  waiters.clear();
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("requestReply subscriptions", () => {
  it("closes the reply subscription after each timeout: two timeouts leave none open", async () => {
    await expect(requestReply("ravi.session.queue.snapshot", {}, 20)).rejects.toBeInstanceOf(RequestReplyTimeoutError);
    await expect(requestReply("ravi.session.queue.snapshot", {}, 20)).rejects.toBeInstanceOf(RequestReplyTimeoutError);
    await settle();
    expect(open).toBe(0);
  });

  it("closes the reply subscription after a reply", async () => {
    replyWith = () => ({ snapshot: { ok: true } });
    await expect(requestReply("ravi.session.queue.snapshot", {}, 500)).resolves.toEqual({ snapshot: { ok: true } });
    await settle();
    expect(open).toBe(0);
  });

  it("closes the reply subscription after an error reply and keeps the error", async () => {
    replyWith = () => ({ error: "boom" });
    await expect(requestReply("ravi.x", {}, 500)).rejects.toThrow("boom");
    await settle();
    expect(open).toBe(0);
  });

  it("a subscription that ends without an answer is a timeout, not a failed reply", async () => {
    endWithoutAnswer = true;
    const started = Date.now();
    await expect(requestReply("ravi.x", {}, 40)).rejects.toBeInstanceOf(RequestReplyTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });

  it("the deadline covers publishing: a publish that never completes times out", async () => {
    emitHangs = true;
    // Bounded here too: without the deadline on publishing the request would hang, and that must fail fast.
    const hung = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("requestReply hung")), 500));
    await expect(Promise.race([requestReply("ravi.x", {}, 30), hung])).rejects.toBeInstanceOf(RequestReplyTimeoutError);
    await settle();
    expect(open).toBe(0);
  });

  it("leaves no deadline timer pending after a reply", async () => {
    replyWith = () => ({ ok: true });
    const pending = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) => {
      const handle = realSet(handler, delay, ...rest);
      if (delay === 4321) pending.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      pending.delete(handle);
      return realClear(handle);
    }) as typeof clearTimeout;
    try {
      await expect(requestReply("ravi.x", {}, 4321)).resolves.toEqual({ ok: true });
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
    expect(pending.size).toBe(0);
  });
});
