import { describe, expect, it, mock } from "bun:test";
import { JSONCodec } from "nats";
import {
  DEFAULT_CHANNEL_RUNNER_HEALTH_ATTEMPT_TIMEOUTS_MS,
  CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION,
  channelRunnerHealthSubject,
  createChannelRunnerHealthSnapshot,
  isChannelRunnerHealthSnapshot,
  probeChannelRunnerHealth,
  startChannelRunnerHealthResponder,
  type ChannelRunnerHealthMessage,
  type ChannelRunnerHealthRequestConnection,
  type ChannelRunnerHealthSubscription,
  type ChannelRunnerRuntimeStatus,
} from "./health.js";

const codec = JSONCodec<unknown>();

function runtimeStatus(pid = 4242): ChannelRunnerRuntimeStatus {
  return {
    running: true,
    startedAt: 1_721_563_200_000,
    pid,
    outbound: {
      stream: "CHANNEL_OUTBOUND",
      consumer: "ravi-channels-outbound",
      enabled: true,
      infrastructureReady: true,
      consuming: true,
    },
    adapters: [
      {
        id: "slack:hana-slack",
        channelId: "slack",
        status: "connected",
        connectedAt: 1_721_563_201_000,
        lastPongAt: 1_721_563_202_000,
        reconnectCount: 1,
      },
    ],
  };
}

class TestSubscription implements ChannelRunnerHealthSubscription {
  private readonly messages: ChannelRunnerHealthMessage[] = [];
  private waiter: (() => void) | null = null;
  private stopped = false;
  unsubscribe = mock(() => {
    this.stopped = true;
    this.waiter?.();
  });

  push(message: ChannelRunnerHealthMessage): void {
    this.messages.push(message);
    this.waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ChannelRunnerHealthMessage> {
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

describe("channel runner health contract", () => {
  it("uses a PID-scoped internal NATS subject", () => {
    expect(channelRunnerHealthSubject(4242)).toBe("_RAVI.channels.health.4242");
    expect(() => channelRunnerHealthSubject(0)).toThrow("positive integer");
    expect(() => channelRunnerHealthSubject(1.5)).toThrow("positive integer");
  });

  it("builds an isolated versioned snapshot", () => {
    const status = runtimeStatus();
    const snapshot = createChannelRunnerHealthSnapshot(status, 1_721_563_203_000);

    expect(snapshot).toEqual({
      schemaVersion: CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION,
      observedAt: 1_721_563_203_000,
      ...status,
    });
    status.adapters[0]!.status = "failed";
    expect(snapshot.adapters[0]?.status).toBe("connected");
  });

  it("accepts a non-secret failure detail on an adapter and rejects a non-string one", () => {
    const failed = {
      ...runtimeStatus(),
      adapters: [
        {
          id: "slack:primary",
          channelId: "slack",
          status: "failed",
          reason: "missing_credentials",
          detail: "connection_not_found",
        },
      ],
    } as ChannelRunnerRuntimeStatus;
    const snapshot = createChannelRunnerHealthSnapshot(failed, 1_721_563_203_000);
    expect(isChannelRunnerHealthSnapshot(snapshot)).toBe(true);
    expect(snapshot.adapters[0]?.detail).toBe("connection_not_found");
    expect(isChannelRunnerHealthSnapshot({ ...snapshot, adapters: [{ ...snapshot.adapters[0], detail: 42 }] })).toBe(
      false,
    );
  });

  it("validates outbound consumer and publish outbox telemetry", () => {
    const snapshot = createChannelRunnerHealthSnapshot({
      ...runtimeStatus(),
      outbound: {
        ...runtimeStatus().outbound,
        lastMessageAt: 1_721_563_202_500,
        lastError: {
          phase: "consume_loop",
          message: "temporary consumer failure",
          at: 1_721_563_202_600,
        },
        publishOutbox: {
          pendingCount: 2,
          oldestPendingAt: 1_721_563_200_500,
          nextAttemptAt: 1_721_563_204_000,
          lastPublishedAt: 1_721_563_202_000,
          lastError: {
            message: "temporary publish failure",
            at: 1_721_563_202_700,
          },
        },
      },
    });

    expect(isChannelRunnerHealthSnapshot(snapshot)).toBe(true);
    expect(
      isChannelRunnerHealthSnapshot({
        ...snapshot,
        outbound: {
          ...snapshot.outbound,
          publishOutbox: { ...snapshot.outbound.publishOutbox, pendingCount: -1 },
        },
      }),
    ).toBe(false);
    expect(
      isChannelRunnerHealthSnapshot({
        ...snapshot,
        outbound: {
          ...snapshot.outbound,
          lastError: { ...snapshot.outbound.lastError, phase: "publish" },
        },
      }),
    ).toBe(false);
  });

  it("responds with the current snapshot and stops the subscription", async () => {
    const subscription = new TestSubscription();
    const subscribe = mock((_subject: string) => subscription);
    const getStatus = mock(() => runtimeStatus());
    let response: Uint8Array | undefined;
    const responder = startChannelRunnerHealthResponder({
      pid: 4242,
      getStatus,
      connection: { subscribe },
      now: () => 1_721_563_203_000,
    });

    subscription.push({
      data: codec.encode({}),
      respond(data) {
        response = data;
        return true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(responder.subject).toBe("_RAVI.channels.health.4242");
    expect(subscribe).toHaveBeenCalledWith(responder.subject);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(codec.decode(response!)).toEqual(createChannelRunnerHealthSnapshot(runtimeStatus(), 1_721_563_203_000));

    await responder.stop();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("channel runner health probe", () => {
  it("accepts a valid snapshot from the exact PM2 PID", async () => {
    const snapshot = createChannelRunnerHealthSnapshot(runtimeStatus(), 1_721_563_203_000);
    const request = mock(async () => ({ data: codec.encode(snapshot) }));

    const result = await probeChannelRunnerHealth({
      pid: 4242,
      timeoutMs: 123,
      connect: async () => ({ request }),
    });

    expect(result).toEqual({ reachable: true, snapshot });
    expect(request).toHaveBeenCalledWith("_RAVI.channels.health.4242", expect.any(Uint8Array), { timeout: 123 });
  });

  it("rejects malformed and mismatched responses", async () => {
    const invalid = await probeChannelRunnerHealth({
      pid: 4242,
      connect: async () => ({
        request: async () => ({ data: codec.encode({ schemaVersion: 1, pid: 4242 }) }),
      }),
    });
    const mismatch = await probeChannelRunnerHealth({
      pid: 4242,
      connect: async () => ({
        request: async () => ({ data: codec.encode(createChannelRunnerHealthSnapshot(runtimeStatus(7777))) }),
      }),
    });

    expect(invalid).toEqual({ reachable: false, reason: "invalid_response" });
    expect(mismatch).toEqual({ reachable: false, reason: "pid_mismatch" });
  });

  it("distinguishes timeout, no responders, and unavailable NATS", async () => {
    const failingConnection = (error: Error & { code?: string }): ChannelRunnerHealthRequestConnection => ({
      request: async () => {
        throw error;
      },
    });
    const timeoutError = Object.assign(new Error("request timeout"), { code: "TIMEOUT" });
    const noRespondersError = Object.assign(new Error("503"), { code: "503" });

    await expect(
      probeChannelRunnerHealth({ pid: 4242, connect: async () => failingConnection(timeoutError) }),
    ).resolves.toMatchObject({ reachable: false, reason: "timeout", attempts: 2 });
    await expect(
      probeChannelRunnerHealth({ pid: 4242, connect: async () => failingConnection(noRespondersError) }),
    ).resolves.toMatchObject({ reachable: false, reason: "no_responders", attempts: 1 });
    await expect(
      probeChannelRunnerHealth({
        pid: 4242,
        connect: async () => {
          throw new Error("NATS down");
        },
      }),
    ).resolves.toEqual({ reachable: false, reason: "nats_unavailable" });
  });

  /**
   * WA-8 (audit of 02/12): a busy runner answered after 2.2 s to 3.6 s in 4 of 30 live reads while the probe waited
   * 750 ms once, so `channels status` said `unreachable` and `channels start` bounced a live runner.
   */
  describe("a busy runner is not unreachable, a gone one still is", () => {
    const timeoutError = () => Object.assign(new Error("request timeout"), { code: "TIMEOUT" });
    /** A runner that answers `delayMs` after the request: a request whose wait is shorter times out. */
    function busyRunner(delayMs: number, clock: { now: number }) {
      const timeouts: number[] = [];
      const snapshot = createChannelRunnerHealthSnapshot(runtimeStatus(), 1_721_563_203_000);
      return {
        timeouts,
        connection: {
          request: async (_subject: string, _data: Uint8Array, options: { timeout: number }) => {
            timeouts.push(options.timeout);
            if (options.timeout < delayMs) {
              clock.now += options.timeout;
              throw timeoutError();
            }
            clock.now += delayMs;
            return { data: codec.encode(snapshot) };
          },
        } satisfies ChannelRunnerHealthRequestConnection,
      };
    }

    it("a runner that answers in 2.4 s is reachable: the second, longer attempt gets the answer", async () => {
      const clock = { now: 0 };
      const runner = busyRunner(2_400, clock);
      const result = await probeChannelRunnerHealth({
        pid: 4242,
        connect: async () => runner.connection,
        now: () => clock.now,
      });
      expect(result.reachable).toBe(true);
      expect(runner.timeouts).toEqual([...DEFAULT_CHANNEL_RUNNER_HEALTH_ATTEMPT_TIMEOUTS_MS]);
    });

    it("a runner that never answers is unreachable, with the whole wait and the attempts", async () => {
      const clock = { now: 0 };
      const runner = busyRunner(Number.POSITIVE_INFINITY, clock);
      const result = await probeChannelRunnerHealth({
        pid: 4242,
        connect: async () => runner.connection,
        now: () => clock.now,
      });
      expect(result).toEqual({ reachable: false, reason: "timeout", waitedMs: 6_500, attempts: 2 });
    });

    it("nobody listening (a runner that is gone) fails at once, without a second attempt", async () => {
      const calls: number[] = [];
      const result = await probeChannelRunnerHealth({
        pid: 4242,
        connect: async () => ({
          request: async (_subject: string, _data: Uint8Array, options: { timeout: number }) => {
            calls.push(options.timeout);
            throw Object.assign(new Error("503"), { code: "503" });
          },
        }),
        now: () => 0,
      });
      expect(result).toEqual({ reachable: false, reason: "no_responders", waitedMs: 0, attempts: 1 });
      expect(calls).toHaveLength(1);
    });
  });
});
