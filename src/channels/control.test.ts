import { describe, expect, it, mock, spyOn } from "bun:test";
import { JSONCodec } from "nats";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelControlRequestSchema,
  NativeChannelControlResultSchema,
  type NativeChannelControlHandler,
  type NativeChannelControlRequest,
  type NativeChannelControlResult,
} from "./native/driver.js";
import {
  dispatchNativeChannelControl,
  NATIVE_CHANNEL_CONTROL_SUBJECT,
  NativeChannelControlError,
  pollNativeChannelControl,
  requestNativeChannelControl,
  startNativeChannelControlResponder,
  type NativeChannelControlMessage,
  type NativeChannelControlSubscription,
} from "./control.js";
import { assertLocalOperator, pollChannelControl, requestChannelControl } from "../cli/channel-control.js";
import { ContractError } from "../cli/agent-contract.js";
import { runWithContext, type ToolContext } from "../cli/context.js";

const codec = JSONCodec<unknown>();

function request(overrides: Partial<NativeChannelControlRequest> = {}): NativeChannelControlRequest {
  return NativeChannelControlRequestSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId: "control-request-a",
    channel: "channel-a",
    action: "example.status.read",
    args: {},
    actor: { kind: "operator", source: "local-cli" },
    requestedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  });
}

function okResult(requestId: string, result: Record<string, unknown> = { state: "ready" }): NativeChannelControlResult {
  return NativeChannelControlResultSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId,
    ok: true,
    result,
    completedAt: "2026-12-01T00:00:01.000Z",
  });
}

function failResult(requestId: string, code: string, retryable = false): NativeChannelControlResult {
  return NativeChannelControlResultSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: { code, retryable, message: "Refused by the driver." },
    completedAt: "2026-12-01T00:00:01.000Z",
  });
}

function handler(
  actions: readonly string[],
  handle: NativeChannelControlHandler["handle"] = async (req) => okResult(req.requestId),
): NativeChannelControlHandler {
  return { supports: mock((action: string) => actions.includes(action)), handle: mock(handle) };
}

describe("dispatchNativeChannelControl", () => {
  it("routes to the one runtime whose channel matches and that supports the action", async () => {
    const other = handler(["example.status.read"]);
    const mine = handler(["example.status.read"]);
    const result = await dispatchNativeChannelControl(
      [
        { channel: "channel-b", handler: other },
        { channel: "channel-a", handler: mine },
      ],
      request(),
    );
    expect(result.ok).toBe(true);
    expect(mine.handle).toHaveBeenCalledTimes(1);
    expect(other.handle).not.toHaveBeenCalled();
    expect(other.supports).not.toHaveBeenCalled();
  });

  it("answers CHANNEL_NOT_RUNNING when no runtime serves the channel", async () => {
    const result = await dispatchNativeChannelControl(
      [{ channel: "channel-b", handler: handler(["example.status.read"]) }],
      request(),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("CHANNEL_NOT_RUNNING");
    expect((await dispatchNativeChannelControl([], request())).error?.code).toBe("CHANNEL_NOT_RUNNING");
  });

  it("answers CONTROL_ACTION_UNSUPPORTED for an action no handler knows, without calling handle", async () => {
    const mine = handler(["example.status.read"]);
    const result = await dispatchNativeChannelControl(
      [{ channel: "channel-a", handler: mine }],
      request({ action: "example.unknown.thing" }),
    );
    expect(result.error?.code).toBe("CONTROL_ACTION_UNSUPPORTED");
    expect(mine.handle).not.toHaveBeenCalled();
  });

  it("refuses two handlers for the same action instead of picking one", async () => {
    const a = handler(["example.status.read"]);
    const b = handler(["example.status.read"]);
    const result = await dispatchNativeChannelControl(
      [
        { channel: "channel-a", handler: a },
        { channel: "channel-a", handler: b },
      ],
      request(),
    );
    expect(result.error?.code).toBe("CONTROL_ACTION_AMBIGUOUS");
    expect(a.handle).not.toHaveBeenCalled();
    expect(b.handle).not.toHaveBeenCalled();
  });

  it("passes the driver's own failure code through untouched", async () => {
    const failing = handler(["example.status.read"], async (req) =>
      failResult(req.requestId, "EXAMPLE_NOT_PAIRED", true),
    );
    const result = await dispatchNativeChannelControl([{ channel: "channel-a", handler: failing }], request());
    expect(result.error).toEqual({ code: "EXAMPLE_NOT_PAIRED", retryable: true, message: "Refused by the driver." });
  });

  it("turns a throwing handler into CONTROL_INTERNAL without leaking the arguments", async () => {
    const secret = "5511999990000";
    const throwing = handler(["example.status.read"], async () => {
      throw new Error("driver exploded");
    });
    const result = await dispatchNativeChannelControl(
      [{ channel: "channel-a", handler: throwing }],
      request({ args: { phone: secret } }),
    );
    expect(result.error?.code).toBe("CONTROL_INTERNAL");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("turns an answer for another request id into CONTROL_INTERNAL", async () => {
    const wrong = handler(["example.status.read"], async () => okResult("another-request"));
    const result = await dispatchNativeChannelControl([{ channel: "channel-a", handler: wrong }], request());
    expect(result.error?.code).toBe("CONTROL_INTERNAL");
  });

  it("turns a handler answer that breaks the result schema into CONTROL_INTERNAL", async () => {
    const bad = handler(["example.status.read"], async () => ({ requestId: "control-request-a", ok: true }) as never);
    const result = await dispatchNativeChannelControl([{ channel: "channel-a", handler: bad }], request());
    expect(result.error?.code).toBe("CONTROL_INTERNAL");
  });

  it("treats a supports() that throws as not supporting", async () => {
    const throwingSupports: NativeChannelControlHandler = {
      supports: () => {
        throw new Error("nope");
      },
      handle: async (req) => okResult(req.requestId),
    };
    const result = await dispatchNativeChannelControl([{ channel: "channel-a", handler: throwingSupports }], request());
    expect(result.error?.code).toBe("CONTROL_ACTION_UNSUPPORTED");
  });
});

class TestSubscription implements NativeChannelControlSubscription {
  private readonly messages: NativeChannelControlMessage[] = [];
  private waiter: (() => void) | null = null;
  private stopped = false;
  unsubscribe = mock(() => {
    this.stopped = true;
    this.waiter?.();
  });
  push(message: NativeChannelControlMessage): void {
    this.messages.push(message);
    this.waiter?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<NativeChannelControlMessage> {
    while (!this.stopped) {
      const message = this.messages.shift();
      if (message) {
        yield message;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
      this.waiter = null;
    }
  }
}

describe("startNativeChannelControlResponder", () => {
  it("listens on the control subject, replies with the dispatch result and drops what is not a request", async () => {
    const subscription = new TestSubscription();
    const subscribe = mock((_subject: string) => subscription);
    const responder = startNativeChannelControlResponder({
      connection: { subscribe },
      routes: [{ channel: "channel-a", handler: handler(["example.status.read"]) }],
    });
    expect(subscribe).toHaveBeenCalledWith(NATIVE_CHANNEL_CONTROL_SUBJECT);
    expect(NATIVE_CHANNEL_CONTROL_SUBJECT).toBe("_RAVI.channels.control");

    const replies: Uint8Array[] = [];
    const respond = (data: Uint8Array) => {
      replies.push(data);
      return true;
    };
    subscription.push({ data: new TextEncoder().encode("not json"), reply: "inbox.1", respond });
    subscription.push({ data: codec.encode({ nonsense: true }), reply: "inbox.2", respond });
    subscription.push({ data: codec.encode(request()), respond });
    subscription.push({ data: codec.encode(request()), reply: "inbox.3", respond });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await responder.stop();

    expect(replies).toHaveLength(1);
    const answered = NativeChannelControlResultSchema.parse(codec.decode(replies[0]!));
    expect(answered.ok).toBe(true);
    expect(answered.requestId).toBe("control-request-a");
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

function connectionReturning(reply: unknown) {
  const calls: Array<{ subject: string; data: Uint8Array; timeout: number }> = [];
  return {
    calls,
    connection: {
      request: async (subject: string, data: Uint8Array, options: { timeout: number }) => {
        calls.push({ subject, data, timeout: options.timeout });
        return { data: codec.encode(reply) };
      },
    },
  };
}

function connectionFailing(error: unknown) {
  return {
    connection: {
      request: async () => {
        throw error;
      },
    },
  };
}

describe("requestNativeChannelControl", () => {
  it("sends one operator request on the control subject and returns the runner's answer", async () => {
    const fake = connectionReturning(okResult("req-1", { paired: true }));
    const result = await requestNativeChannelControl(
      { channel: "channel-a", action: "example.pair.start", args: { n: 1 }, requestId: "req-1" },
      { connection: fake.connection },
    );
    expect(result.result).toEqual({ paired: true });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.subject).toBe("_RAVI.channels.control");
    expect(fake.calls[0]!.timeout).toBe(5_000);
    const sent = NativeChannelControlRequestSchema.parse(codec.decode(fake.calls[0]!.data));
    expect(sent.actor).toEqual({ kind: "operator", source: "local-cli" });
    expect(sent.args).toEqual({ n: 1 });
  });

  it("returns ok:false as an answer, not an exception", async () => {
    const fake = connectionReturning(failResult("req-1", "CHANNEL_NOT_RUNNING"));
    const result = await requestNativeChannelControl(
      { channel: "channel-a", action: "example.pair.start", requestId: "req-1" },
      { connection: fake.connection },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("CHANNEL_NOT_RUNNING");
  });

  it("maps no responders to RUNNER_UNAVAILABLE with the start hint", async () => {
    const error = Object.assign(new Error("503"), { code: "503" });
    const failure = await requestNativeChannelControl(
      { channel: "channel-a", action: "example.pair.start" },
      connectionFailing(error),
    ).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(NativeChannelControlError);
    expect((failure as NativeChannelControlError).code).toBe("RUNNER_UNAVAILABLE");
    expect((failure as NativeChannelControlError).options.hint).toContain("ravi channels start");
  });

  it("maps a timeout to a retryable CONTROL_TIMEOUT that says the action may have run", async () => {
    const error = Object.assign(new Error("request timed out"), { code: "TIMEOUT" });
    const failure = (await requestNativeChannelControl(
      { channel: "channel-a", action: "example.pair.start" },
      connectionFailing(error),
    ).catch((caught: unknown) => caught)) as NativeChannelControlError;
    expect(failure.code).toBe("CONTROL_TIMEOUT");
    expect(failure.retryable).toBe(true);
    expect(failure.options.mayHaveRun).toBe(true);
  });

  it("rejects an answer that is not JSON, malformed, or for another request", async () => {
    const notJson = {
      connection: { request: async () => ({ data: new TextEncoder().encode("garbage") }) },
    };
    for (const connection of [
      notJson.connection,
      connectionReturning({ ok: true }).connection,
      connectionReturning(okResult("other")).connection,
    ]) {
      const failure = (await requestNativeChannelControl(
        { channel: "channel-a", action: "example.pair.start", requestId: "req-1" },
        { connection },
      ).catch((caught: unknown) => caught)) as NativeChannelControlError;
      expect(failure.code).toBe("CONTROL_RESPONSE_INVALID");
      expect(failure.options.mayHaveRun).toBe(true);
    }
  });

  it("rejects a malformed request and out-of-range timeouts before touching the bus", async () => {
    const fake = connectionReturning(okResult("req-1"));
    const invalid = (await requestNativeChannelControl(
      { channel: "channel-a", action: "Not A Kind" },
      { connection: fake.connection },
    ).catch((caught: unknown) => caught)) as NativeChannelControlError;
    expect(invalid.code).toBe("CONTROL_REQUEST_INVALID");
    const oversize = (await requestNativeChannelControl(
      { channel: "channel-a", action: "example.pair.start", args: { blob: "x".repeat(9_000) } },
      { connection: fake.connection },
    ).catch((caught: unknown) => caught)) as NativeChannelControlError;
    expect(oversize.code).toBe("CONTROL_REQUEST_INVALID");
    for (const timeoutMs of [0, 30_001, 1.5]) {
      await expect(
        requestNativeChannelControl(
          { channel: "channel-a", action: "example.pair.start" },
          { connection: fake.connection, timeoutMs },
        ),
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe("pollNativeChannelControl", () => {
  it("asks again until done and stops at the first ok:false", async () => {
    const answers = [
      okResult("r", { state: "waiting" }),
      okResult("r", { state: "waiting" }),
      okResult("r", { state: "paired" }),
    ];
    const sleep = mock(async (_ms: number) => {});
    const done = await pollNativeChannelControl({
      poll: async () => answers.shift()!,
      isDone: (result) => result.result?.state === "paired",
      timeoutMs: 60_000,
      sleep,
      now: () => 0,
    });
    expect(done.result?.state).toBe("paired");
    expect(sleep).toHaveBeenCalledTimes(2);

    const failed = await pollNativeChannelControl({
      poll: async () => failResult("r", "EXAMPLE_PAIR_FAILED"),
      isDone: () => false,
      timeoutMs: 60_000,
      sleep,
      now: () => 0,
    });
    expect(failed.ok).toBe(false);
  });

  it("gives up at the deadline", async () => {
    let clock = 0;
    const failure = (await pollNativeChannelControl({
      poll: async () => okResult("r", { state: "waiting" }),
      isDone: () => false,
      timeoutMs: 3_000,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }).catch((caught: unknown) => caught)) as NativeChannelControlError;
    expect(failure.code).toBe("CONTROL_POLL_TIMEOUT");
  });
});

describe("local CLI helper", () => {
  const operatorEnv = {} as NodeJS.ProcessEnv;

  it("lets the operator's terminal through the generic context every local command runs in (the registry wraps each handler)", async () => {
    // Regression: the registry runs every handler inside runWithContext, so a context store always exists in the
    // terminal. Treating that store as a turn refused `ravi whatsapp pair` for everyone with CLI_ONLY_COMMAND.
    const connection = mock(async () => ({
      request: async (_s: string, data: Uint8Array) => {
        const sent = NativeChannelControlRequestSchema.parse(codec.decode(data));
        return { data: codec.encode(okResult(sent.requestId)) };
      },
    }));
    for (const store of [{}, { contextOrigin: "default-credential" as const, agentId: "main" }] as ToolContext[]) {
      const result = await runWithContext(store, () =>
        requestChannelControl(
          { channel: "channel-a", action: "example.status.read" },
          { env: operatorEnv, transport: { connection } },
        ),
      ).catch((caught: unknown) => caught);
      expect(result).not.toBeInstanceOf(ContractError);
    }
    expect(connection).toHaveBeenCalledTimes(2);
  });

  it("refuses a tool or gateway call in process, and names the environment marker of a turn without its value", async () => {
    for (const transport of ["tool", "gateway"] as const) {
      expect(() => runWithContext({ transport }, () => assertLocalOperator("channels control", operatorEnv))).toThrow(
        ContractError,
      );
    }
    const refusal = (() => {
      try {
        assertLocalOperator("whatsapp pair", { RAVI_CONTEXT_KEY: "rctx_secret_value_123" } as NodeJS.ProcessEnv);
      } catch (error) {
        return error as ContractError;
      }
      throw new Error("expected a refusal");
    })();
    expect(refusal.code).toBe("CLI_ONLY_COMMAND");
    expect(refusal.exitCode).toBe(2);
    const envelope = JSON.stringify(refusal.envelope());
    expect(envelope).toContain("RAVI_CONTEXT_KEY is set in this process");
    expect(envelope).toContain("ravi whatsapp link");
    expect(envelope).not.toContain("rctx_secret_value_123");
  });

  it("refuses a runtime turn before touching the bus", async () => {
    const connection = mock(async () => connectionReturning(okResult("x")).connection);
    const failure = (await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      { env: { RAVI_CONTEXT_KEY: "rctx_example" } as NodeJS.ProcessEnv, transport: { connection } },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(failure).toBeInstanceOf(ContractError);
    expect(failure.code).toBe("CLI_ONLY_COMMAND");
    expect(connection).not.toHaveBeenCalled();
  });

  it("refuses a remote gateway session before touching the bus", async () => {
    const connection = mock(async () => connectionReturning(okResult("x")).connection);
    const failure = (await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      { env: { RAVI_GATEWAY_URL: "https://gateway.example.invalid" } as NodeJS.ProcessEnv, transport: { connection } },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(failure.code).toBe("CLI_ONLY_COMMAND");
    expect(connection).not.toHaveBeenCalled();
    expect(() => assertLocalOperator("channels control", operatorEnv)).not.toThrow();
  });

  it("returns the runner's result for the operator and turns ok:false into the driver's code", async () => {
    const ok = await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      {
        env: operatorEnv,
        transport: {
          connection: async () => ({
            request: async (_s: string, data: Uint8Array) => {
              const sent = NativeChannelControlRequestSchema.parse(codec.decode(data));
              return { data: codec.encode(okResult(sent.requestId, { state: "ready" })) };
            },
          }),
        },
      },
    );
    expect(ok).toEqual({ state: "ready" });

    const failure = (await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      {
        env: operatorEnv,
        transport: {
          connection: async () => ({
            request: async (_s: string, data: Uint8Array) => {
              const sent = NativeChannelControlRequestSchema.parse(codec.decode(data));
              return { data: codec.encode(failResult(sent.requestId, "EXAMPLE_NOT_PAIRED", true)) };
            },
          }),
        },
      },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(failure.code).toBe("EXAMPLE_NOT_PAIRED");
    expect(failure.details.retryable).toBe(true);
  });

  it("reports an unreachable bus and a missing runner as RUNNER_UNAVAILABLE", async () => {
    const unreachable = (await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      {
        env: operatorEnv,
        transport: {
          connection: async () => {
            throw new Error("connect ECONNREFUSED 127.0.0.1:1");
          },
        },
      },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(unreachable.code).toBe("RUNNER_UNAVAILABLE");

    const noRunner = (await requestChannelControl(
      { channel: "channel-a", action: "example.status.read" },
      {
        env: operatorEnv,
        transport: {
          connection: async () => ({
            request: async () => {
              throw Object.assign(new Error("503"), { code: "503" });
            },
          }),
        },
      },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(noRunner.code).toBe("RUNNER_UNAVAILABLE");
    expect(noRunner.details.suggestedAction).toContain("ravi channels start");
  });

  it("polls until the predicate holds and refuses a runtime turn", async () => {
    let calls = 0;
    const transport = {
      connection: async () => ({
        request: async (_s: string, data: Uint8Array) => {
          calls += 1;
          const sent = NativeChannelControlRequestSchema.parse(codec.decode(data));
          return { data: codec.encode(okResult(sent.requestId, { state: calls >= 3 ? "paired" : "waiting" })) };
        },
      }),
    };
    const done = await pollChannelControl(
      { channel: "channel-a", action: "example.pair.status" },
      {
        env: operatorEnv,
        transport,
        isDone: (result) => result.state === "paired",
        timeoutMs: 60_000,
        sleep: async () => {},
        now: () => 0,
      },
    );
    expect(done).toEqual({ state: "paired" });
    expect(calls).toBe(3);

    const denied = (await pollChannelControl(
      { channel: "channel-a", action: "example.pair.status" },
      {
        env: { RAVI_CONTEXT_KEY: "rctx_example" } as NodeJS.ProcessEnv,
        transport,
        isDone: () => true,
        timeoutMs: 1_000,
      },
    ).catch((caught: unknown) => caught)) as ContractError;
    expect(denied.code).toBe("CLI_ONLY_COMMAND");
    expect(calls).toBe(3);
  });
});

describe("control request audit and deadline (B2: N1 and N3 of the B1 review)", () => {
  it("logs every accepted request with its id, channel and action, and never the arguments", async () => {
    const lines: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    }) as never);
    try {
      await dispatchNativeChannelControl(
        [{ channel: "channel-a", handler: handler(["example.status.read"]) }],
        request({ requestId: "audit-req-1", args: { phone: "5511987654321" } }),
      );
    } finally {
      stderr.mockRestore();
    }
    const audit = lines.join("");
    expect(audit).toContain("Channel control request accepted");
    expect(audit).toContain("audit-req-1");
    expect(audit).toContain("channel-a");
    expect(audit).toContain("example.status.read");
    expect(audit).not.toContain("5511987654321");
  });

  it("does not log a request that no runtime serves", async () => {
    const lines: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    }) as never);
    try {
      await dispatchNativeChannelControl([], request());
    } finally {
      stderr.mockRestore();
    }
    expect(lines.join("")).not.toContain("Channel control request accepted");
  });

  it("a handler that never answers is cut at the deadline with a retryable CONTROL_TIMEOUT", async () => {
    const hung = handler(["example.status.read"], () => new Promise<NativeChannelControlResult>(() => {}));
    const started = Date.now();
    const result = await dispatchNativeChannelControl([{ channel: "channel-a", handler: hung }], request(), {
      deadlineMs: 30,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "CONTROL_TIMEOUT", retryable: true });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a hung handler does not hold the requests behind it in the responder", async () => {
    let calls = 0;
    const flaky = handler(["example.status.read"], (req) => {
      calls += 1;
      return calls === 1 ? new Promise<NativeChannelControlResult>(() => {}) : Promise.resolve(okResult(req.requestId));
    });
    const first = await dispatchNativeChannelControl(
      [{ channel: "channel-a", handler: flaky }],
      request({ requestId: "hung-1" }),
      {
        deadlineMs: 20,
      },
    );
    const second = await dispatchNativeChannelControl(
      [{ channel: "channel-a", handler: flaky }],
      request({ requestId: "next-2" }),
      {
        deadlineMs: 20,
      },
    );
    expect(first.error?.code).toBe("CONTROL_TIMEOUT");
    expect(second.ok).toBe(true);
  });

  it("a fast handler is not cut and the deadline timer is released", async () => {
    const result = await dispatchNativeChannelControl(
      [{ channel: "channel-a", handler: handler(["example.status.read"]) }],
      request(),
      { deadlineMs: 5_000 },
    );
    expect(result.ok).toBe(true);
  });
});

describe("assertLocalOperator inside the daemon (B2: N2 of the B1 review)", () => {
  it("refuses a call made inside an in-process runtime context, not only a RAVI_CONTEXT_KEY env", () => {
    let caught: unknown;
    runWithContext({ sessionKey: "agent:main:main" } as ToolContext, () => {
      try {
        assertLocalOperator("whatsapp pair", {} as NodeJS.ProcessEnv);
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(ContractError);
    expect((caught as ContractError).code).toBe("CLI_ONLY_COMMAND");
    expect(() => assertLocalOperator("whatsapp pair", {} as NodeJS.ProcessEnv)).not.toThrow();
  });
});
