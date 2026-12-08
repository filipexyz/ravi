import { describe, expect, it, mock } from "bun:test";
import {
  ChannelPresenceConsumer,
  processChannelPresenceRequest,
  subjectForChannelPresence,
} from "./presence-consumer.js";
import type { NativePresenceDelivery } from "./native/types.js";

describe("channel presence consumer", () => {
  it("routes native presence requests to the matching adapter", async () => {
    const sendPresence = mock(async () => ({
      provider: "slack",
      status: "active" as const,
    }));
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      sendPresence,
    };

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        reason: "runtime-turn.started",
        timestamp: 1783100000000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "1713000000.000100",
        },
      },
      { deliveries: [adapter] },
    );

    expect(sendPresence).toHaveBeenCalledWith({
      sessionName: "ravi-hil",
      active: true,
      reason: "runtime-turn.started",
      target: {
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
    });
  });

  it("keeps only one active status target per session", async () => {
    const sendPresence = mock(async () => ({
      provider: "slack",
      status: "active" as const,
    }));
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      sendPresence,
    };
    const presenceState = { activeTargetsBySession: new Map() };

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        timestamp: 1783100000000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        reason: "native-delivery-renew",
        timestamp: 1783100001000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "outbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: false,
        reason: "terminal-stop",
        timestamp: 1783100002000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    expect(sendPresence).toHaveBeenNthCalledWith(1, {
      sessionName: "ravi-hil",
      active: true,
      reason: undefined,
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(2, {
      sessionName: "ravi-hil",
      active: false,
      reason: "native-delivery-renew:replace-anchor",
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(3, {
      sessionName: "ravi-hil",
      active: true,
      reason: "native-delivery-renew",
      target: expect.objectContaining({ statusAnchorMessageId: "outbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(4, {
      sessionName: "ravi-hil",
      active: false,
      reason: "terminal-stop:current-anchor",
      target: expect.objectContaining({ statusAnchorMessageId: "outbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(5, {
      sessionName: "ravi-hil",
      active: false,
      reason: "terminal-stop",
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(presenceState.activeTargetsBySession.has("ravi-hil")).toBe(false);
  });

  it("clears the source fallback anchor when re-anchoring without local state", async () => {
    const sendPresence = mock(async () => ({
      provider: "slack",
      status: "active" as const,
    }));
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      sendPresence,
    };
    const presenceState = { activeTargetsBySession: new Map() };

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        reason: "native-delivery-renew",
        timestamp: 1783100001000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "outbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    expect(sendPresence).toHaveBeenNthCalledWith(1, {
      sessionName: "ravi-hil",
      active: false,
      reason: "native-delivery-renew:replace-anchor",
      target: expect.objectContaining({
        sourceMessageId: "inbound-1",
      }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(2, {
      sessionName: "ravi-hil",
      active: true,
      reason: "native-delivery-renew",
      target: expect.objectContaining({
        sourceMessageId: "inbound-1",
        statusAnchorMessageId: "outbound-1",
      }),
    });
  });

  it("retries clearing recent session anchors before activating a new source message", async () => {
    const sendPresence = mock(async () => ({
      provider: "slack",
      status: "active" as const,
    }));
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      sendPresence,
    };
    const presenceState = { activeTargetsBySession: new Map() };

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        reason: "runtime-turn.started",
        timestamp: 1783100000000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: false,
        reason: "terminal-stop",
        timestamp: 1783100001000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-1",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "ravi-hil",
        active: true,
        reason: "runtime-turn.started",
        timestamp: 1783100002000,
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "inbound-2",
        },
      },
      { deliveries: [adapter], presenceState },
    );

    expect(sendPresence).toHaveBeenNthCalledWith(1, {
      sessionName: "ravi-hil",
      active: true,
      reason: "runtime-turn.started",
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(2, {
      sessionName: "ravi-hil",
      active: false,
      reason: "terminal-stop",
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(3, {
      sessionName: "ravi-hil",
      active: false,
      reason: "runtime-turn.started:replace-anchor",
      target: expect.objectContaining({ sourceMessageId: "inbound-1" }),
    });
    expect(sendPresence).toHaveBeenNthCalledWith(4, {
      sessionName: "ravi-hil",
      active: true,
      reason: "runtime-turn.started",
      target: expect.objectContaining({ sourceMessageId: "inbound-2" }),
    });
  });

  it("isolates slow presence delivery by session and preserves start/stop order", async () => {
    let releaseSlow!: () => void;
    let fastStarted!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fast = new Promise<void>((resolve) => {
      fastStarted = resolve;
    });
    const calls: string[] = [];
    const consumer = new ChannelPresenceConsumer({
      deliveries: [
        {
          channelId: "slack",
          supports: () => true,
          sendPresence: async ({ sessionName, active }) => {
            calls.push(`${sessionName}:${active}`);
            if (sessionName === "slow" && active) await slow;
            if (sessionName === "fast") fastStarted();
            return { provider: "slack", status: active ? "active" : "inactive" };
          },
        },
      ],
    });
    const requests = [
      ["slow", true],
      ["slow", false],
      ["fast", true],
    ] as const;
    const messages = (async function* () {
      for (const [sessionName, active] of requests)
        yield {
          subject: "ravi.channel.presence.slack",
          data: new TextEncoder().encode(
            JSON.stringify({
              sessionName,
              active,
              channelId: "slack",
              timestamp: Date.now(),
              target: { channel: "slack", accountId: "test", chatId: sessionName },
            }),
          ),
        };
    })();
    const internals = consumer as unknown as { running: boolean; runLoop(input: typeof messages): Promise<void> };
    internals.running = true;
    try {
      await internals.runLoop(messages);
      await fast;
      expect(calls).toEqual(["slow:true", "fast:true"]);
    } finally {
      releaseSlow();
      await consumer.stop();
    }
    expect(calls).toEqual(["slow:true", "fast:true", "slow:false"]);
  });

  it("never clears the shown indicator for an active request the channel cannot show (05/12 12:35Z)", async () => {
    const calls: Array<{ active: boolean; reason?: string; anchor?: string }> = [];
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      canShow: (target) => Boolean(target.sourceMessageId ?? target.statusAnchorMessageId ?? target.threadId),
      sendPresence: async (request) => {
        calls.push({ active: request.active, reason: request.reason, anchor: request.target.sourceMessageId });
        return {
          provider: "slack",
          status: request.target.sourceMessageId ? ("active" as const) : ("skipped" as const),
        };
      },
    };
    const presenceState = { activeTargetsBySession: new Map() };
    const anchored = { channel: "slack", accountId: "ravi-slack", chatId: "C123", sourceMessageId: "owner-msg" };
    const anchorless = { channel: "slack", accountId: "ravi-slack", chatId: "C123" };

    // The owner's message lights the indicator under it.
    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "clone",
        active: true,
        reason: "runtime-prompt.received",
        timestamp: 1,
        target: anchored,
      },
      { deliveries: [adapter], presenceState },
    );
    // The interrupted turn's renew names no message: it must not wipe the owner's indicator.
    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "clone",
        active: true,
        reason: "fallback-renew",
        timestamp: 2,
        target: anchorless,
      },
      { deliveries: [adapter], presenceState },
    );

    expect(calls).toEqual([{ active: true, reason: "runtime-prompt.received", anchor: "owner-msg" }]);
    expect(presenceState.activeTargetsBySession.get("clone")).toMatchObject({ sourceMessageId: "owner-msg" });

    // The stop, even anchorless, still clears what is shown.
    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "clone",
        active: false,
        reason: "terminal-stop",
        timestamp: 3,
        target: anchorless,
      },
      { deliveries: [adapter], presenceState },
    );
    expect(calls).toContainEqual({ active: false, reason: "terminal-stop:current-anchor", anchor: "owner-msg" });
    expect(presenceState.activeTargetsBySession.has("clone")).toBe(false);
  });

  it("clears the shown indicator on its own adapter when the next target has no adapter", async () => {
    const calls: Array<{ active: boolean; anchor?: string }> = [];
    const adapter: NativePresenceDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack" && target.accountId === "first",
      canShow: (target) => Boolean(target.sourceMessageId),
      sendPresence: async (request) => {
        calls.push({ active: request.active, anchor: request.target.sourceMessageId });
        return { provider: "slack", status: request.active ? ("active" as const) : ("inactive" as const) };
      },
    };
    const presenceState = { activeTargetsBySession: new Map() };
    const first = { channel: "slack", accountId: "first", chatId: "C1", sourceMessageId: "m1" };
    const unserved = { channel: "slack", accountId: "second", chatId: "C2", sourceMessageId: "m2" };
    await processChannelPresenceRequest(
      { channelId: "slack", sessionName: "s", active: true, timestamp: 1, target: first },
      { deliveries: [adapter], presenceState },
    );
    await processChannelPresenceRequest(
      { channelId: "slack", sessionName: "s", active: false, timestamp: 2, target: unserved },
      { deliveries: [adapter], presenceState },
    );
    expect(calls).toEqual([
      { active: true, anchor: "m1" },
      { active: false, anchor: "m1" },
    ]);
    expect(presenceState.activeTargetsBySession.has("s")).toBe(false);
  });

  it("keeps the old replace-anchor order for adapters that do not declare canShow", async () => {
    const calls: Array<{ active: boolean; anchor?: string }> = [];
    const adapter: NativePresenceDelivery = {
      channelId: "whatsapp",
      supports: (target) => target.channel === "whatsapp",
      sendPresence: async (request) => {
        calls.push({ active: request.active, anchor: request.target.sourceMessageId });
        return { provider: "whatsapp", status: "active" as const };
      },
    };
    const presenceState = { activeTargetsBySession: new Map() };
    await processChannelPresenceRequest(
      {
        channelId: "whatsapp",
        sessionName: "s",
        active: true,
        timestamp: 1,
        target: { channel: "whatsapp", accountId: "w", chatId: "c", sourceMessageId: "m1" },
      },
      { deliveries: [adapter], presenceState },
    );
    await processChannelPresenceRequest(
      {
        channelId: "whatsapp",
        sessionName: "s",
        active: true,
        timestamp: 2,
        target: { channel: "whatsapp", accountId: "w", chatId: "c" },
      },
      { deliveries: [adapter], presenceState },
    );
    expect(calls).toEqual([
      { active: true, anchor: "m1" },
      { active: false, anchor: "m1" },
      { active: true, anchor: undefined },
    ]);
  });

  it("normalizes native presence subjects", () => {
    expect(subjectForChannelPresence("Slack Connect")).toBe("ravi.channel.presence.slack_connect");
    expect(subjectForChannelPresence("")).toBe("ravi.channel.presence.unknown");
  });
});
