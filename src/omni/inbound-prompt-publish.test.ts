import { describe, expect, it } from "bun:test";
import {
  abortableDelay,
  INBOUND_FAILURE_NOTICE_COOLDOWN_MS,
  INBOUND_FAILURE_NOTICE_ENVELOPE_TTL_MS,
  INBOUND_FAILURE_NOTICE_MAX_ENTRIES,
  INBOUND_PROMPT_PUBLISH_BUDGET_MS,
  INBOUND_PROMPT_RETRY_DELAYS_MS,
  InboundFailureNoticeGate,
  InboundPromptPublishError,
  publishInboundPromptWithRetry,
} from "./inbound-prompt-publish.js";
import {
  type PublishSessionPromptOptions,
  runSessionPromptPrePublishStep,
  SessionPromptPublishTimeoutError,
} from "./session-stream.js";

function timeout(phase: "connect" | "infrastructure" | "budget" | "publish") {
  return new SessionPromptPublishTimeoutError({
    phase,
    attempts: phase === "publish" ? 1 : 0,
    messageId: undefined,
    waitedMs: 1_000,
    cause: new Error("TIMEOUT"),
  });
}

/** A manual deadline: `fire()` aborts the publish like the 45 s timer would. */
function manualDeadline() {
  let abort: (() => void) | undefined;
  let armedMs: number | undefined;
  let disarmed = false;
  return {
    armDeadline: (fn: () => void, ms: number) => {
      abort = fn;
      armedMs = ms;
      return () => {
        disarmed = true;
      };
    },
    fire: () => abort?.(),
    get armedMs() {
      return armedMs;
    },
    get disarmed() {
      return disarmed;
    },
  };
}

function harness(failures: Array<() => Error>) {
  const calls: PublishSessionPromptOptions[] = [];
  const waits: number[] = [];
  const deadline = manualDeadline();
  const run = () =>
    publishInboundPromptWithRetry({
      armDeadline: deadline.armDeadline,
      delay: async (ms) => {
        waits.push(ms);
      },
      publish: async (options) => {
        calls.push(options);
        const failure = failures.shift();
        if (failure) throw failure();
      },
    });
  return { run, calls, waits, deadline };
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
  it("retries only attempts that stopped before writing, then succeeds", async () => {
    const h = harness([() => timeout("infrastructure"), () => timeout("connect"), () => timeout("budget")]);
    await h.run();
    expect(h.calls).toHaveLength(4);
    expect(h.waits).toEqual([2_000, 8_000, 20_000]);
    // No message id: nothing in this path repeats a write.
    for (const call of h.calls) {
      expect(call.messageId).toBeUndefined();
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
    expect(h.deadline.armedMs).toBe(INBOUND_PROMPT_PUBLISH_BUDGET_MS);
    expect(h.deadline.disarmed).toBe(true);
  });

  it("never repeats a publish that may have reached the stream, and reports it unconfirmed", async () => {
    const h = harness([() => timeout("publish")]);
    const failure = await failureOf(h.run());
    expect(failure.outcome).toBe("unconfirmed");
    expect(h.calls).toHaveLength(1);
    expect(h.waits).toEqual([]);
  });

  it("an error of unknown origin (connection closed after a write) is unconfirmed and never repeated", async () => {
    const h = harness([() => new Error("CONNECTION_CLOSED")]);
    const failure = await failureOf(h.run());
    expect(failure.outcome).toBe("unconfirmed");
    expect(h.calls).toHaveLength(1);
  });

  it("a lost ack followed by another error stays unconfirmed: the first write is never forgotten", async () => {
    // Only the first failure matters: a publish-phase timeout stops the loop, so a later error cannot mask it.
    const h = harness([() => timeout("publish"), () => new Error("CONNECTION_CLOSED")]);
    const failure = await failureOf(h.run());
    expect(failure.outcome).toBe("unconfirmed");
    expect(h.calls).toHaveLength(1);
  });

  it("reports notQueued after the last refusal before any write", async () => {
    const h = harness(Array.from({ length: 10 }, () => () => timeout("infrastructure")));
    const failure = await failureOf(h.run());
    expect(failure.outcome).toBe("notQueued");
    expect(h.calls).toHaveLength(INBOUND_PROMPT_RETRY_DELAYS_MS.length + 1);
  });

  it("at the deadline a step still pending ends the call, and its late completion publishes nothing", async () => {
    // The real pre-publish step, held pending like a connect that never answers.
    let releaseConnect: (() => void) | undefined;
    const connectPending = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let published = 0;
    const deadline = manualDeadline();
    const result = publishInboundPromptWithRetry({
      armDeadline: deadline.armDeadline,
      delay: (ms, signal) => abortableDelay(ms, signal),
      publish: async (options) => {
        await runSessionPromptPrePublishStep("connect", options, () => connectPending);
        published++;
      },
    });
    // 45 s pass with the connect still pending: the deadline fires.
    deadline.fire();
    const failure = await failureOf(result);
    expect(failure.outcome).toBe("notQueued");
    // The connect answers later: nothing chained to it may publish.
    releaseConnect?.();
    await connectPending;
    await Promise.resolve();
    expect(published).toBe(0);
  });

  it("a deadline during the wait between attempts ends the call without another attempt", async () => {
    const deadline = manualDeadline();
    const calls: number[] = [];
    const result = publishInboundPromptWithRetry({
      armDeadline: deadline.armDeadline,
      delay: (ms, signal) => {
        const waiting = abortableDelay(ms, signal);
        deadline.fire();
        return waiting;
      },
      publish: async () => {
        calls.push(1);
        throw timeout("connect");
      },
    });
    const failure = await failureOf(result);
    expect(failure.outcome).toBe("notQueued");
    expect(calls).toHaveLength(1);
  });

  it("a deadline that fires while a wait still completes normally starts no further attempt", async () => {
    const deadline = manualDeadline();
    const calls: number[] = [];
    const result = publishInboundPromptWithRetry({
      armDeadline: deadline.armDeadline,
      // A wait that ignores the signal and resolves, with the deadline firing during it.
      delay: async () => {
        deadline.fire();
      },
      publish: async () => {
        calls.push(1);
        throw timeout("connect");
      },
    });
    const failure = await failureOf(result);
    expect(failure.outcome).toBe("notQueued");
    expect(calls).toHaveLength(1);
  });
});

describe("InboundFailureNoticeGate", () => {
  it("notices an envelope once, however often or late it is redelivered inside the envelope memory", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    const input = { envelopeKey: "inst:evt-1", conversationKey: "inst:g@g.us:" };
    expect(gate.claim(input)).toBe(true);
    clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS * 3;
    expect(gate.claim(input)).toBe(false);
    clock = INBOUND_FAILURE_NOTICE_ENVELOPE_TTL_MS - 1;
    expect(gate.claim(input)).toBe(false);
  });

  it("sends one notice per conversation inside the cooldown, and again after it", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    expect(gate.claim({ envelopeKey: "e1", conversationKey: "c" })).toBe(true);
    expect(gate.claim({ envelopeKey: "e2", conversationKey: "c" })).toBe(false);
    expect(gate.claim({ envelopeKey: "e3", conversationKey: "other" })).toBe(true);
    clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS;
    expect(gate.claim({ envelopeKey: "e4", conversationKey: "c" })).toBe(true);
  });

  it("expires conversation records after the cooldown without reopening one still inside it", () => {
    let clock = 0;
    const gate = new InboundFailureNoticeGate(() => clock);
    for (let i = 0; i < 50; i++) gate.claim({ envelopeKey: `old-${i}`, conversationKey: `conv-${i}` });
    clock = INBOUND_FAILURE_NOTICE_COOLDOWN_MS - 1;
    gate.claim({ envelopeKey: "recent", conversationKey: "recent-conv" });
    clock = INBOUND_FAILURE_NOTICE_COOLDOWN_MS + 1;
    expect(gate.claim({ envelopeKey: "probe", conversationKey: "probe-conv" })).toBe(true);
    // The 50 old conversations expired; the recent one is still inside its cooldown and stays blocked.
    expect(gate.sizes().conversations).toBe(2);
    expect(gate.claim({ envelopeKey: "recent-2", conversationKey: "recent-conv" })).toBe(false);
  });

  it("caps both records", () => {
    const gate = new InboundFailureNoticeGate(() => 0);
    for (let i = 0; i < INBOUND_FAILURE_NOTICE_MAX_ENTRIES + 5; i++) {
      gate.claim({ envelopeKey: `e-${i}`, conversationKey: `c-${i}` });
    }
    expect(gate.sizes().envelopes).toBe(INBOUND_FAILURE_NOTICE_MAX_ENTRIES);
    expect(gate.sizes().conversations).toBe(INBOUND_FAILURE_NOTICE_MAX_ENTRIES);
  });
});
