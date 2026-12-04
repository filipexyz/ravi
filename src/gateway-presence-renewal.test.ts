import { describe, expect, it, spyOn } from "bun:test";
import { Gateway } from "./gateway.js";
import { logger } from "./utils/logger.js";

type Target = { channel: string; accountId: string; chatId: string };

function harness() {
  const gateway = new Gateway({ omniSender: {} as never, omniConsumer: {} as never });
  const internals = gateway as unknown as {
    running: boolean;
    activeRuntimeSessions: Set<string>;
    terminalRuntimeSessions: Set<string>;
    runtimeActivitySequences: Map<string, number>;
    schedulePostDeliveryPresenceRenewal(session: string, target: Target, reason: string): void;
    forceRenewTyping(session: string, target: Target, reason: string): Promise<void>;
  };
  internals.running = true;
  return { gateway, internals };
}

/** Schedules the post-delivery renewal with a captured timer, fires it and reports whether it renewed. */
async function renewalFires(setup: (internals: ReturnType<typeof harness>["internals"], session: string) => void) {
  const { internals } = harness();
  const session = "presence-renewal-session";
  const target = { channel: "slack", accountId: "presence-account", chatId: "presence-chat" };
  setup(internals, session);
  const renew = spyOn(internals, "forceRenewTyping").mockResolvedValue(undefined);
  let fire: (() => void) | undefined;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
    fire = callback;
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  try {
    internals.schedulePostDeliveryPresenceRenewal(session, target, "test-renew");
    timer.mockRestore();
    if (!fire) return { scheduled: false, renewed: false };
    fire();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { scheduled: true, renewed: renew.mock.calls.length > 0 };
  } finally {
    timer.mockRestore();
    renew.mockRestore();
    internals.running = false;
  }
}

describe("post-delivery presence renewal", () => {
  it("renews the indicator after a posted message even when the runtime sent no event in between", async () => {
    // The platform clears the indicator when the message is posted; a quiet stretch of work sends no
    // runtime event for seconds. Renewing only on new activity left the indicator off (2026-12-01).
    const result = await renewalFires((internals, session) => {
      internals.activeRuntimeSessions.add(session);
      internals.runtimeActivitySequences.set(session, 5);
    });
    expect(result).toEqual({ scheduled: true, renewed: true });
  });

  it("does not light the indicator again once the turn is terminal", async () => {
    const result = await renewalFires((internals, session) => {
      internals.activeRuntimeSessions.add(session);
      internals.terminalRuntimeSessions.add(session);
    });
    expect(result.renewed).toBe(false);
  });

  it("does not schedule a renewal for a session with no turn in flight", async () => {
    const result = await renewalFires(() => {});
    expect(result.scheduled).toBe(false);
  });
});

describe("post-delivery presence renewal attempts", () => {
  /** Runs the renewal with a manual clock: records every timer delay and fires them in order. */
  async function runAttempts(setup?: (internals: ReturnType<typeof harness>["internals"], session: string) => void) {
    const { internals } = harness();
    const session = "presence-attempts-session";
    const target = { channel: "slack", accountId: "presence-account", chatId: "presence-chat" };
    internals.activeRuntimeSessions.add(session);
    setup?.(internals, session);
    const renew = spyOn(internals, "forceRenewTyping").mockResolvedValue(undefined);
    const delays: number[] = [];
    const pending: Array<() => void> = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      pending.push(callback);
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      internals.schedulePostDeliveryPresenceRenewal(session, target, "test-renew");
      const renewals: number[] = [];
      while (pending.length > 0) {
        pending.shift()?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
        renewals.push(renew.mock.calls.length);
      }
      return { delays, renewals };
    } finally {
      timer.mockRestore();
      renew.mockRestore();
      internals.running = false;
    }
  }

  it("re-asserts the indicator right after the delivery and again 1 s after it", async () => {
    const { delays, renewals } = await runAttempts();
    expect(delays).toEqual([100, 900]);
    expect(renewals).toEqual([1, 2]);
  });

  it("skips the second attempt when the turn finished after the first", async () => {
    const { internals } = harness();
    const session = "presence-attempts-session-2";
    const target = { channel: "slack", accountId: "presence-account", chatId: "presence-chat" };
    internals.activeRuntimeSessions.add(session);
    const renew = spyOn(internals, "forceRenewTyping").mockImplementation(async () => {
      internals.terminalRuntimeSessions.add(session);
    });
    const pending: Array<() => void> = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
      pending.push(callback);
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      internals.schedulePostDeliveryPresenceRenewal(session, target, "test-renew");
      while (pending.length > 0) {
        pending.shift()?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
      renew.mockRestore();
      internals.running = false;
    }
  });
});

describe("presence transition log", () => {
  it("logs a clear, then the gap until the indicator is set again, and nothing for plain renewals", () => {
    const { internals } = harness();
    const transitions = internals as unknown as {
      logPresenceTransition(session: string, active: boolean, reason: string): void;
    };
    const info = spyOn(Object.getPrototypeOf(logger.child("gateway")), "info").mockImplementation(() => {});
    const now = spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000);
      transitions.logPresenceTransition("s", true, "start"); // first set: no clear before it, no line
      transitions.logPresenceTransition("s", true, "renew"); // renewal: no line
      now.mockReturnValue(2_000);
      transitions.logPresenceTransition("s", false, "delivery"); // clear
      transitions.logPresenceTransition("s", false, "delivery"); // repeated clear: no second line
      now.mockReturnValue(2_150);
      transitions.logPresenceTransition("s", true, "post-delivery-renew"); // set again after 150 ms
      expect(info.mock.calls.map((call) => [call[0], call[1]])).toEqual([
        ["Presence indicator cleared", { sessionName: "s", reason: "delivery" }],
        ["Presence indicator set after a clear", { sessionName: "s", reason: "post-delivery-renew", gapMs: 150 }],
      ]);
    } finally {
      info.mockRestore();
      now.mockRestore();
    }
  });
});

describe("native status set once per anchor", () => {
  /**
   * Runtime activity renews the indicator every few seconds. On a native status (Slack setStatus) each
   * call restarts the animation; the platform keeps the status until the app posts in the conversation.
   * The fake counts every renewal that would reach the platform.
   */
  function statusHarness() {
    const { gateway, internals } = harness();
    const inner = gateway as unknown as {
      nativeStatusSetAt: Map<string, { key: string; at: number }>;
      nativeStatusRefreshMs: number;
      presenceRenewedAt: Map<string, number>;
      shouldUseNativePresence(target: unknown): boolean;
      renewActiveTargetIfCurrent(session: string, target: unknown): Promise<boolean>;
      renewTypingForRuntimeActivity(session: string, data: { type?: string; _source?: unknown }): Promise<void>;
      handleDeliveryObservationEvent(session: string, data: Record<string, unknown>): Promise<void>;
      nativeStatusKey(target: unknown): string;
    };
    const session = "native-status-session";
    const target = { channel: "slack", accountId: "acct", chatId: "D1", sourceMessageId: "m1" };
    internals.activeRuntimeSessions.add(session);
    spyOn(inner, "shouldUseNativePresence").mockReturnValue(true);
    let calls = 0;
    spyOn(inner, "renewActiveTargetIfCurrent").mockImplementation(async (_session, renewed) => {
      calls += 1;
      inner.nativeStatusSetAt.set(session, { key: inner.nativeStatusKey(renewed), at: Date.now() });
      return true;
    });
    const activity = async (source: Record<string, unknown> = target) => {
      inner.presenceRenewedAt.delete(session); // past the 4 s throttle
      await inner.renewTypingForRuntimeActivity(session, { type: "tool", _source: source });
    };
    return { inner, session, target, activity, count: () => calls };
  }

  it("does not set the same status again while nothing was posted since", async () => {
    const h = statusHarness();
    await h.activity();
    await h.activity();
    await h.activity();
    expect(h.count()).toBe(1);
  });

  it("sets it again after the app posted or edited a message in the conversation", async () => {
    const h = statusHarness();
    await h.activity();
    await new Promise((resolve) => setTimeout(resolve, 2));
    await h.inner.handleDeliveryObservationEvent(h.session, { status: "delivered" });
    await h.activity();
    expect(h.count()).toBe(2);
  });

  it("sets it again once the refresh window passed", async () => {
    const h = statusHarness();
    h.inner.nativeStatusRefreshMs = 0;
    await h.activity();
    await h.activity();
    expect(h.count()).toBe(2);
  });

  it("sets it again when the anchor changed", async () => {
    const h = statusHarness();
    await h.activity();
    await h.activity({ ...h.target, sourceMessageId: "m2" });
    expect(h.count()).toBe(2);
  });
});
