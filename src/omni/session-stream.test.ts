import { beforeEach, describe, expect, it, mock } from "bun:test";
import {
  ensureSessionConsumer,
  ensureSessionPromptInfrastructure,
  ensureSessionPromptsStream,
  resetSessionPromptInfrastructureCacheForTests,
  isSessionPromptPublishAckTimeout,
  isSessionPromptPublishTimeoutError,
  publishSessionPromptWithRetry,
  reportSessionPromptPublishAck,
  resolveSessionPromptPublishOptions,
  SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS,
  SESSION_PROMPT_PUBLISH_ATTEMPTS,
  SessionPromptPublishTimeoutError,
} from "./session-stream.js";
import { publishSessionPromptPublication } from "./session-prompt-publication.js";
import { inferDeliveryBarrier, requireDeliveryBarrier } from "../delivery-barriers.js";

let currentJsm: PromptJsm;

beforeEach(() => {
  resetSessionPromptInfrastructureCacheForTests();
  currentJsm = makePromptJsm();
});

describe("session prompt JetStream infrastructure", () => {
  it("accepts producer-normalized immediate delivery at the publication boundary", () => {
    const barrier = inferDeliveryBarrier({ deliveryBarrier: "p0" });
    expect(barrier).toBe("immediate_interrupt");
    expect(requireDeliveryBarrier(barrier, "deliveryBarrier")).toBe(barrier);
  });

  it("shares concurrent infrastructure recovery in one process", async () => {
    const streamAddGate = deferred<void>();
    const calls = {
      streamAdds: 0,
      consumerAdds: 0,
    };
    let streamExists = false;
    let consumerExists = false;

    currentJsm = makePromptJsm({
      streams: {
        info: mock(async () => {
          if (!streamExists) throw new Error("stream not found");
          return {};
        }),
        add: mock(async () => {
          calls.streamAdds++;
          await streamAddGate.promise;
          streamExists = true;
          return {};
        }),
      },
      consumers: {
        info: mock(async () => {
          if (!consumerExists) throw new Error("consumer not found");
          return {};
        }),
        add: mock(async () => {
          calls.consumerAdds++;
          consumerExists = true;
          return {};
        }),
      },
    });

    const firstEnsure = ensureSessionPromptInfrastructure(currentJsm as never);
    await waitUntil(() => calls.streamAdds === 1);
    const secondEnsure = ensureSessionPromptInfrastructure(currentJsm as never);

    streamAddGate.resolve();
    await Promise.all([firstEnsure, secondEnsure]);

    expect(calls.streamAdds).toBe(1);
    expect(calls.consumerAdds).toBe(1);
  });

  it("caches successful infrastructure validation off the publish hot path", async () => {
    const streamInfo = mock(async () => ({}));
    const consumerInfo = mock(async () => ({}));
    currentJsm = makePromptJsm({
      streams: { info: streamInfo },
      consumers: { info: consumerInfo },
    });

    await ensureSessionPromptInfrastructure(currentJsm as never);
    await ensureSessionPromptInfrastructure(currentJsm as never);

    expect(streamInfo).toHaveBeenCalledTimes(2);
    expect(consumerInfo).toHaveBeenCalledTimes(1);
  });

  it("maps a stable prompt message id to JetStream deduplication options", () => {
    expect(resolveSessionPromptPublishOptions({ messageId: "channel_ingress_a" })).toEqual({
      msgID: "channel_ingress_a",
    });
    expect(resolveSessionPromptPublishOptions({})).toBeUndefined();
  });

  it("tells the caller whether the stream already held the prompt, without leaking the callback to NATS", () => {
    const seen: Array<{ duplicate: boolean }> = [];
    const onAck = (ack: { duplicate: boolean }) => void seen.push(ack);

    // The callback is ours: JetStream gets only the message id.
    expect(resolveSessionPromptPublishOptions({ messageId: "slack-thread-send:a:b", onAck })).toEqual({
      msgID: "slack-thread-send:a:b",
    });

    reportSessionPromptPublishAck({ onAck }, { duplicate: true });
    reportSessionPromptPublishAck({ onAck }, { duplicate: false });
    reportSessionPromptPublishAck({ onAck }, {});
    reportSessionPromptPublishAck({ onAck }, undefined);
    expect(seen).toEqual([{ duplicate: true }, { duplicate: false }, { duplicate: false }, { duplicate: false }]);

    // No callback asked for: nothing to tell, and nothing breaks.
    expect(() => reportSessionPromptPublishAck({}, { duplicate: true })).not.toThrow();
  });

  it("force revalidates cached infrastructure for health checks and recovery", async () => {
    const streamInfo = mock(async () => ({}));
    const consumerInfo = mock(async () => ({}));
    currentJsm = makePromptJsm({
      streams: { info: streamInfo },
      consumers: { info: consumerInfo },
    });

    await ensureSessionPromptInfrastructure(currentJsm as never);
    await ensureSessionPromptInfrastructure(currentJsm as never, { force: true });

    expect(streamInfo).toHaveBeenCalledTimes(4);
    expect(consumerInfo).toHaveBeenCalledTimes(2);
  });

  it("treats stream add conflicts as success when the stream now exists", async () => {
    let streamExists = false;
    const streamInfo = mock(async () => {
      if (!streamExists) throw new Error("stream not found");
      return {};
    });
    const streamAdd = mock(async () => {
      streamExists = true;
      throw new Error("stream name already in use");
    });
    currentJsm = makePromptJsm({
      streams: {
        info: streamInfo,
        add: streamAdd,
      },
    });

    await ensureSessionPromptsStream(currentJsm as never);

    expect(streamAdd).toHaveBeenCalledTimes(1);
    expect(streamInfo).toHaveBeenCalledTimes(2);
  });

  it("treats consumer add conflicts as success when the consumer now exists", async () => {
    let consumerExists = false;
    const consumerInfo = mock(async () => {
      if (!consumerExists) throw new Error("consumer not found");
      return {};
    });
    const consumerAdd = mock(async () => {
      consumerExists = true;
      throw new Error("consumer already exists");
    });
    currentJsm = makePromptJsm({
      consumers: {
        info: consumerInfo,
        add: consumerAdd,
      },
    });

    await ensureSessionConsumer(currentJsm as never);

    expect(consumerAdd).toHaveBeenCalledTimes(1);
    expect(consumerInfo).toHaveBeenCalledTimes(2);
  });

  it("recreates a stale consumer when its sequence is ahead of the stream", async () => {
    const consumerDelete = mock(async () => true);
    const consumerAdd = mock(async () => ({}));
    currentJsm = makePromptJsm({
      streams: {
        info: mock(async () => ({ state: { last_seq: 16 } })),
      },
      consumers: {
        info: mock(async () => ({ ack_floor: { stream_seq: 3_276 }, delivered: { stream_seq: 3_276 } })),
        delete: consumerDelete,
        add: consumerAdd,
      },
    });

    await ensureSessionConsumer(currentJsm as never);

    expect(consumerDelete).toHaveBeenCalledWith("SESSION_PROMPTS", "ravi-prompts");
    expect(consumerAdd).toHaveBeenCalledTimes(1);
  });

  it("announces a sourced prompt to the runtime after its durable publish", async () => {
    const publishGate = deferred<void>();
    const callOrder: string[] = [];
    const runtimeEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const publishedTraces: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const errors: unknown[] = [];
    const source = {
      channel: "slack",
      accountId: "hana-slack",
      instanceId: "slack-main",
      chatId: "C123",
      sourceMessageId: "1784824412.623669",
    };
    const publish = publishSessionPromptPublication({
      sessionName: "ravi-slack-channel",
      payload: {
        prompt: "deixa eu testar",
        source,
        deliveryBarrier: "after_tool",
        deliveryBarrierSource: "default",
      },
      publishDurably: async () => {
        callOrder.push("prompt:start");
        await publishGate.promise;
        callOrder.push("prompt:durable");
      },
      emitRuntimeEvent: async (topic, payload) => {
        callOrder.push("runtime");
        runtimeEvents.push({ topic, payload });
      },
      recordPublishedTrace: (input) => {
        publishedTraces.push(input);
      },
      onRuntimeEventError: (error) => {
        errors.push(error);
      },
      onTraceError: (error) => {
        errors.push(error);
      },
    });
    await waitUntil(() => callOrder.includes("prompt:start"));

    expect(callOrder).toEqual(["prompt:start"]);

    publishGate.resolve();
    await publish;

    expect(callOrder).toEqual(["prompt:start", "prompt:durable", "runtime"]);
    expect(runtimeEvents).toEqual([
      {
        topic: "ravi.session.ravi-slack-channel.runtime",
        payload: expect.objectContaining({
          type: "prompt.published",
          sessionName: "ravi-slack-channel",
          _source: source,
          deliveryBarrier: "after_tool",
          deliveryBarrierSource: "default",
        }),
      },
    ]);
    expect(publishedTraces).toEqual([
      {
        sessionName: "ravi-slack-channel",
        payload: expect.objectContaining({
          prompt: "deixa eu testar",
          source,
          deliveryBarrier: "after_tool",
          deliveryBarrierSource: "default",
        }),
      },
    ]);
    expect(errors).toEqual([]);
  });

  it("does not announce a skip-turn prompt to runtime presence but still traces it", async () => {
    const runtimeEvents: unknown[] = [];
    const publishedTraces: unknown[] = [];
    const errors: unknown[] = [];
    let durable = false;

    await publishSessionPromptPublication({
      sessionName: "ravi-slack-channel",
      payload: {
        prompt: "o orçamento é 10k",
        source: { channel: "slack", accountId: "hana-slack", chatId: "C123" },
        _skipTurn: true,
      },
      publishDurably: async () => {
        durable = true;
      },
      emitRuntimeEvent: async (_topic, payload) => {
        runtimeEvents.push(payload);
      },
      recordPublishedTrace: (input) => {
        publishedTraces.push(input);
      },
      onRuntimeEventError: (error) => {
        errors.push(error);
      },
      onTraceError: (error) => {
        errors.push(error);
      },
    });

    expect(durable).toBe(true);
    expect(runtimeEvents).toEqual([]);
    expect(publishedTraces).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ _skipTurn: true }) }),
    ]);
    expect(errors).toEqual([]);
  });
});

function makePromptJsm(overrides: PromptJsmOverrides = {}): PromptJsm {
  return {
    streams: {
      info: mock(async () => ({})),
      add: mock(async () => ({})),
      ...(overrides.streams ?? {}),
    },
    consumers: {
      list: mock(() => ({
        next: mock(async () => []),
      })),
      delete: mock(async () => true),
      info: mock(async () => ({})),
      add: mock(async () => ({})),
      ...(overrides.consumers ?? {}),
    },
  };
}

interface PromptJsm {
  streams: {
    info: ReturnType<typeof mock>;
    add: ReturnType<typeof mock>;
  };
  consumers: {
    list: ReturnType<typeof mock>;
    delete: ReturnType<typeof mock>;
    info: ReturnType<typeof mock>;
    add: ReturnType<typeof mock>;
  };
}

interface PromptJsmOverrides {
  streams?: Partial<PromptJsm["streams"]>;
  consumers?: Partial<PromptJsm["consumers"]>;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** nats.js rejects a publish whose ack never came back with code TIMEOUT. */
function natsTimeout(): Error {
  return Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT", name: "NatsError" });
}

describe("idempotent session prompt publish under a saturated daemon", () => {
  const noDelay = async () => {};

  it("repeats an ack timeout with the same message id and reports the prompt queued once", async () => {
    const calls: Array<{ msgID?: string; timeout?: number } | undefined> = [];
    const verdicts: boolean[] = [];
    await publishSessionPromptWithRetry(
      async (publishOptions) => {
        calls.push(publishOptions);
        // The first attempt reached the stream but its ack was lost: the retry is that copy.
        if (calls.length === 1) throw natsTimeout();
        return { duplicate: true };
      },
      { messageId: "slack-thread-send:r:k", onAck: (ack) => verdicts.push(ack.duplicate) },
      { delay: noDelay },
    );
    expect(calls).toEqual([
      { msgID: "slack-thread-send:r:k", timeout: SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS },
      { msgID: "slack-thread-send:r:k", timeout: SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS },
    ]);
    // The duplicate is this call's own timed-out attempt, not an earlier send: queued, not duplicate.
    expect(verdicts).toEqual([false]);
  });

  it("keeps the duplicate verdict when the first ack already says an earlier send queued it", async () => {
    const verdicts: boolean[] = [];
    await publishSessionPromptWithRetry(
      async () => ({ duplicate: true }),
      { messageId: "slack-thread-send:r:k", onAck: (ack) => verdicts.push(ack.duplicate) },
      { delay: noDelay },
    );
    expect(verdicts).toEqual([true]);
  });

  it("gives up after the attempt budget with a typed timeout that names the message id", async () => {
    let attempts = 0;
    const retried: number[] = [];
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        throw natsTimeout();
      },
      { messageId: "slack-thread-send:r:k" },
      { delay: noDelay, onRetry: (attempt) => retried.push(attempt) },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(SESSION_PROMPT_PUBLISH_ATTEMPTS);
    expect(retried).toEqual([1, 2]);
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    expect((failure as SessionPromptPublishTimeoutError).code).toBe("PROMPT_PUBLISH_TIMEOUT");
    expect((failure as SessionPromptPublishTimeoutError).messageId).toBe("slack-thread-send:r:k");
    expect((failure as SessionPromptPublishTimeoutError).attempts).toBe(SESSION_PROMPT_PUBLISH_ATTEMPTS);
  });

  it("never repeats a publish without a message id: a second copy could not be told apart", async () => {
    let attempts = 0;
    const failure = await publishSessionPromptWithRetry(
      async (publishOptions) => {
        attempts++;
        expect(publishOptions).toBeUndefined();
        throw natsTimeout();
      },
      {},
      { delay: noDelay },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(1);
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(false);
    expect(isSessionPromptPublishAckTimeout(failure)).toBe(true);
  });

  it("does not retry a failure that is not an ack timeout", async () => {
    let attempts = 0;
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        throw new Error("stream not found");
      },
      { messageId: "slack-thread-send:r:k" },
      { delay: noDelay },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(1);
    expect((failure as Error).message).toBe("stream not found");
  });

  it("keeps the whole retry inside the CLI gateway's 30 s budget", () => {
    expect(SESSION_PROMPT_PUBLISH_ATTEMPTS * SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS).toBeLessThan(30_000 - 5_000);
  });
});
