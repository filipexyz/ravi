import { beforeEach, describe, expect, it, mock } from "bun:test";

/**
 * A fake bus that behaves like `nats.subscribe` with a signal: the subscription stays open (counted)
 * until its AbortSignal fires, exactly the resource the gateway leaked before.
 */
let open = 0;
let replyWith: ((topic: string) => Record<string, unknown> | null) | null = null;
const waiters = new Map<string, (data: Record<string, unknown>) => void>();

mock.module("../nats.js", () => ({
  nats: {
    subscribe(topic: string, options?: { signal?: AbortSignal }) {
      return (async function* () {
        open += 1;
        try {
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
});
