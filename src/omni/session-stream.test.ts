import { beforeEach, describe, expect, it, mock } from "bun:test";
import {
  assertSessionPromptPublishBudget,
  ensureSessionConsumer,
  ensureSessionPromptInfrastructure,
  ensureSessionPromptsStream,
  resetSessionPromptInfrastructureCacheForTests,
  isSessionPromptPublishAckTimeout,
  isSessionPromptPublishTimeoutError,
  publishSessionPromptWithRetry,
  reportSessionPromptPublishAck,
  resolveSessionPromptPublishOptions,
  runSessionPromptPrePublishStep,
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

  it("repeats an ack timeout with the same message id and reports it queued, confirmed after the timeout", async () => {
    const calls: Array<{ msgID?: string; timeout?: number } | undefined> = [];
    const verdicts: Array<{ duplicate: boolean; confirmedAfterTimeout?: boolean }> = [];
    await publishSessionPromptWithRetry(
      async (publishOptions) => {
        calls.push(publishOptions);
        // The first attempt reached the stream but its ack was lost: the retry finds that copy.
        if (calls.length === 1) throw natsTimeout();
        return { duplicate: true };
      },
      { messageId: "slack-thread-send:r:k", onAck: (ack) => verdicts.push(ack) },
      { delay: noDelay },
    );
    expect(calls).toEqual([
      { msgID: "slack-thread-send:r:k", timeout: SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS },
      { msgID: "slack-thread-send:r:k", timeout: SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS },
    ]);
    // Queued once; the stream cannot say whether the copy is this call's lost attempt or an identical send.
    expect(verdicts).toEqual([{ duplicate: false, confirmedAfterTimeout: true }]);
  });

  it("keeps the duplicate verdict when the first ack already says an earlier send queued it", async () => {
    const verdicts: Array<{ duplicate: boolean; confirmedAfterTimeout?: boolean }> = [];
    await publishSessionPromptWithRetry(
      async () => ({ duplicate: true }),
      { messageId: "slack-thread-send:r:k", onAck: (ack) => verdicts.push(ack) },
      { delay: noDelay },
    );
    expect(verdicts).toEqual([{ duplicate: true }]);
  });

  it("gives up after the attempt budget with a typed timeout that says it may already be queued", async () => {
    let attempts = 0;
    const retried: number[] = [];
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        throw natsTimeout();
      },
      { messageId: "slack-thread-send:r:k", repeatable: true },
      { delay: noDelay, onRetry: (attempt) => retried.push(attempt) },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(SESSION_PROMPT_PUBLISH_ATTEMPTS);
    expect(retried).toEqual([1, 2]);
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    const timeout = failure as SessionPromptPublishTimeoutError;
    expect(timeout.code).toBe("PROMPT_PUBLISH_TIMEOUT");
    expect(timeout.phase).toBe("publish");
    expect(timeout.messageId).toBe("slack-thread-send:r:k");
    expect(timeout.attempts).toBe(SESSION_PROMPT_PUBLISH_ATTEMPTS);
    expect(timeout.mayHaveRun).toBe(true);
    expect(timeout.idempotent).toBe(true);
  });

  it("retries with a random per-call id but never calls repeating the command safe", async () => {
    // `sessions report`: a new id on every run (`...:${randomUUID()}`). The id still collapses this call's own
    // retries, but a second run of the command is a second prompt, so the timeout must not promise otherwise.
    let attempts = 0;
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        throw natsTimeout();
      },
      { messageId: "automation-run-report:run:9b1f" },
      { delay: noDelay },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(SESSION_PROMPT_PUBLISH_ATTEMPTS);
    const timeout = failure as SessionPromptPublishTimeoutError;
    expect(timeout.messageId).toBe("automation-run-report:run:9b1f");
    expect(timeout.mayHaveRun).toBe(true);
    expect(timeout.idempotent).toBe(false);
  });

  it("never repeats a publish without a message id, and still answers a typed timeout, not a bare TIMEOUT", async () => {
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
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    const timeout = failure as SessionPromptPublishTimeoutError;
    expect(timeout.phase).toBe("publish");
    expect(timeout.attempts).toBe(1);
    expect(timeout.mayHaveRun).toBe(true);
    expect(timeout.idempotent).toBe(false);
    expect(isSessionPromptPublishAckTimeout(timeout.cause)).toBe(true);
  });

  it("a publish without a message id waits only what is left of the deadline", async () => {
    const seen: Array<{ timeout?: number } | undefined> = [];
    const clock = 10_000;
    await publishSessionPromptWithRetry(
      async (publishOptions) => {
        seen.push(publishOptions);
        return {};
      },
      { deadlineAt: 13_000 },
      { delay: noDelay, now: () => clock },
    );
    expect(seen).toEqual([{ timeout: 3_000 }]);
  });

  it("a publish without a message id never starts past its deadline", async () => {
    let attempts = 0;
    const clock = 50_000;
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        return {};
      },
      { deadlineAt: 45_000 },
      { delay: noDelay, now: () => clock },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(0);
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    expect((failure as SessionPromptPublishTimeoutError).phase).toBe("budget");
    expect((failure as SessionPromptPublishTimeoutError).mayHaveRun).toBe(false);
  });

  it("assertSessionPromptPublishBudget stops a publish once the deadline has no minimum slot left", () => {
    expect(() => assertSessionPromptPublishBudget({}, 0, () => 99_999)).not.toThrow();
    expect(() => assertSessionPromptPublishBudget({ deadlineAt: 45_000 }, 0, () => 10_000)).not.toThrow();
    // A connect or setup check that took 46 s leaves nothing: the publish is refused, nothing was sent.
    let caught: unknown;
    try {
      assertSessionPromptPublishBudget({ deadlineAt: 45_000, messageId: "m" }, 0, () => 46_000);
    } catch (error) {
      caught = error;
    }
    expect(isSessionPromptPublishTimeoutError(caught)).toBe(true);
    expect((caught as SessionPromptPublishTimeoutError).phase).toBe("budget");
    expect((caught as SessionPromptPublishTimeoutError).waitedMs).toBe(46_000);
  });

  it("an abort while a pre-publish step is pending ends it at once as nothing sent", async () => {
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const pending = new Promise<string>((resolve) => {
      release = () => resolve("connected");
    });
    const result = runSessionPromptPrePublishStep("connect", { signal: controller.signal }, () => pending).catch(
      (error: unknown) => error,
    );
    controller.abort();
    const failure = await result;
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    expect((failure as SessionPromptPublishTimeoutError).phase).toBe("connect");
    expect((failure as SessionPromptPublishTimeoutError).mayHaveRun).toBe(false);
    release?.();
  });

  it("an aborted signal stops a step before it starts", async () => {
    const controller = new AbortController();
    controller.abort();
    let started = 0;
    const failure = await runSessionPromptPrePublishStep("infrastructure", { signal: controller.signal }, async () => {
      started++;
    }).catch((error: unknown) => error);
    expect(started).toBe(0);
    expect((failure as SessionPromptPublishTimeoutError).phase).toBe("infrastructure");
  });

  it("an abort while a publish without a message id waits for its ack is a may-have-run timeout", async () => {
    const controller = new AbortController();
    const result = publishSessionPromptWithRetry(
      () => new Promise<{ duplicate?: boolean }>(() => {}),
      { signal: controller.signal },
      { delay: noDelay },
    ).catch((error: unknown) => error);
    controller.abort();
    const failure = await result;
    expect(isSessionPromptPublishTimeoutError(failure)).toBe(true);
    expect((failure as SessionPromptPublishTimeoutError).phase).toBe("publish");
    expect((failure as SessionPromptPublishTimeoutError).mayHaveRun).toBe(true);
  });

  it("an aborted signal refuses a publish without a message id before it is sent", async () => {
    const controller = new AbortController();
    controller.abort();
    let attempts = 0;
    const failure = await publishSessionPromptWithRetry(
      async () => {
        attempts++;
        return {};
      },
      { signal: controller.signal },
      { delay: noDelay },
    ).catch((error: unknown) => error);
    expect(attempts).toBe(0);
    expect((failure as SessionPromptPublishTimeoutError).phase).toBe("budget");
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

  it("waits only what is left of the caller's deadline, and stops before an attempt it has no time for", async () => {
    let clock = 0;
    const timeouts: number[] = [];
    const failure = await publishSessionPromptWithRetry(
      async (publishOptions) => {
        timeouts.push(publishOptions?.timeout ?? -1);
        clock += publishOptions?.timeout ?? 0;
        throw natsTimeout();
      },
      { messageId: "m", deadlineAt: 10_000 },
      { delay: async (ms) => void (clock += ms), now: () => clock },
    ).catch((error: unknown) => error);
    // 7 s, then the 2.75 s left; a third attempt would have under 1 s and is not started.
    expect(timeouts).toEqual([SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS, 10_000 - 7_250]);
    expect((failure as SessionPromptPublishTimeoutError).attempts).toBe(2);
    expect(clock).toBeLessThanOrEqual(10_000);
  });

  it("says nothing was sent when the earlier steps used up the whole budget", async () => {
    let published = false;
    const failure = await publishSessionPromptWithRetry(
      async () => {
        published = true;
        return {};
      },
      { messageId: "m", deadlineAt: 500 },
      { delay: async () => {}, now: () => 0 },
    ).catch((error: unknown) => error);
    expect(published).toBe(false);
    const timeout = failure as SessionPromptPublishTimeoutError;
    expect(timeout.phase).toBe("budget");
    expect(timeout.attempts).toBe(0);
    expect(timeout.mayHaveRun).toBe(false);
  });

  it("turns a timeout before the publish into a typed failure that says nothing was sent", async () => {
    const failure = await runSessionPromptPrePublishStep("infrastructure", { messageId: "m" }, async () => {
      throw natsTimeout();
    }).catch((error: unknown) => error);
    const timeout = failure as SessionPromptPublishTimeoutError;
    expect(isSessionPromptPublishTimeoutError(timeout)).toBe(true);
    expect(timeout.phase).toBe("infrastructure");
    expect(timeout.mayHaveRun).toBe(false);
    expect(timeout.message).toContain("nothing was sent");
    // Any other failure is left as it was.
    const other = await runSessionPromptPrePublishStep("connect", { messageId: "m" }, async () => {
      throw new Error("auth failed");
    }).catch((error: unknown) => error);
    expect((other as Error).message).toBe("auth failed");
  });

  it("keeps the whole retry inside the CLI gateway's 30 s budget", () => {
    expect(SESSION_PROMPT_PUBLISH_ATTEMPTS * SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS).toBeLessThan(30_000 - 5_000);
  });
});
