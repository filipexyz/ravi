import { describe, expect, it, spyOn } from "bun:test";
import { Gateway } from "./gateway.js";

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
