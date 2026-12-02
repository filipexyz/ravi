import { describe, expect, it } from "bun:test";
import { ChannelHeldMessageRegistry, type ChannelHeldMessageStore } from "../held-messages.js";
import type { MessageTarget } from "../../runtime/message-types.js";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import { createWhatsAppNativeChannelDriver } from "./driver.js";
import type { WhatsAppInboundDeps, WhatsAppInboundDispatchInput } from "./inbound.js";
import {
  buildLegacyOmniBridgeEvent,
  isLegacyOmniBridgeEnabled,
  LegacyOmniBridgeDispatcher,
  type LegacyOmniBridgeConfig,
  type OmniBridgeEvent,
} from "./legacy-omni-bridge.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

const CHAT = "5511900000002@s.whatsapp.net";
const OMNI_UUID = "11111111-2222-4333-8444-555555555555";
const MAPPED: LegacyOmniBridgeConfig = {
  instanceToAccount: { [OMNI_UUID]: "main", "99999999-0000-4000-8000-000000000000": "other" },
  instances: { main: { channel: "whatsapp-baileys" } },
};

function input(overrides: Partial<WhatsAppInboundDispatchInput> = {}): WhatsAppInboundDispatchInput {
  return {
    instance: "main",
    accountId: "main",
    chatJid: CHAT,
    canonicalChatId: "chat_1",
    canonicalMessageId: "cm_row_1",
    externalId: "3EB0A1B2C3D4",
    dedupKey: "main:5511900000002@s.whatsapp.net:3EB0A1B2C3D4",
    from: CHAT,
    senderPhone: "5511900000002",
    resolvedSenderPhone: "5511900000002",
    routePhone: "5511900000002",
    pushName: "Contact Two",
    text: "oi",
    content: { type: "text", text: "oi" },
    replyToId: undefined,
    msgTs: 1_796_070_099_000,
    actor: {} as WhatsAppInboundDispatchInput["actor"],
    actorMetadata: {} as WhatsAppInboundDispatchInput["actorMetadata"],
    providerSelfEcho: false,
    rawPayload: { pushName: "Contact Two", resolvedSenderPhone: "5511900000002" },
    provenance: {} as WhatsAppInboundDispatchInput["provenance"],
    announcedQuoteReply: false,
    ...overrides,
  };
}

function bridge(config: LegacyOmniBridgeConfig = MAPPED, publish?: (event: OmniBridgeEvent) => Promise<void>) {
  const published: OmniBridgeEvent[] = [];
  const dispatcher = new LegacyOmniBridgeDispatcher({
    readConfig: () => config,
    publishDurable: async (event) => {
      published.push(event);
      if (publish) await publish(event);
    },
  });
  return { dispatcher, published };
}

describe("legacy Omni bridge: the event it hands the consumer", () => {
  it("publishes the message as an Omni message.received on the account's Omni instance, flagged as native", async () => {
    const { dispatcher, published } = bridge();

    expect(await dispatcher.dispatch(input())).toEqual({ status: "accepted" });

    expect(published).toHaveLength(1);
    const [only] = published;
    expect(only?.subject).toBe(`message.received.whatsapp-baileys.${OMNI_UUID}`);
    expect(only?.msgId).toBe("native-bridge:main:5511900000002@s.whatsapp.net:3EB0A1B2C3D4");
    expect(only?.event).toMatchObject({
      id: only?.msgId,
      type: "message.received",
      timestamp: 1_796_070_099_000,
      metadata: { instanceId: OMNI_UUID, channelType: "whatsapp-baileys", nativeBridge: true, ingestMode: "realtime" },
      payload: {
        externalId: "3EB0A1B2C3D4",
        chatId: CHAT,
        from: CHAT,
        content: { type: "text", text: "oi" },
        platformTimestamp: 1_796_070_099_000,
        rawPayload: { pushName: "Contact Two", resolvedSenderPhone: "5511900000002" },
      },
    });
  });

  it("carries the quoted message id and no replyToId when the message quotes nothing", () => {
    const omni = { instanceId: OMNI_UUID, channelType: "whatsapp-baileys" };
    const quoted = buildLegacyOmniBridgeEvent(input({ replyToId: "QUOTED1" }), omni);
    const plain = buildLegacyOmniBridgeEvent(input(), omni);

    expect((quoted.event.payload as { replyToId?: string }).replyToId).toBe("QUOTED1");
    expect("replyToId" in (plain.event.payload as object)).toBe(false);
  });

  it("uses the channel type the instance is configured with", async () => {
    const { dispatcher, published } = bridge({
      instanceToAccount: { [OMNI_UUID]: "main" },
      instances: { main: { channel: "whatsapp" } },
    });
    await dispatcher.dispatch(input());
    expect(published[0]?.subject).toBe(`message.received.whatsapp.${OMNI_UUID}`);
  });

  it("gives the same message the same id, so the stream drops a redelivery", async () => {
    const { dispatcher, published } = bridge();
    await dispatcher.dispatch(input());
    await dispatcher.dispatch(input());
    expect(published[0]?.msgId).toBe(published[1]?.msgId);
  });
});

describe("legacy Omni bridge: the ack answers what the stream stored", () => {
  it("accepts only after the stream stored the event", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { dispatcher } = bridge(MAPPED, () => gate);
    let outcome: unknown;
    const pending = dispatcher.dispatch(input()).then((value) => {
      outcome = value;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(outcome).toBeUndefined();
    release();
    await pending;
    expect(outcome).toEqual({ status: "accepted" });
  });

  it("holds the message when the stream is down, and never refuses it", async () => {
    const { dispatcher } = bridge(MAPPED, async () => {
      throw new Error("nats: connection closed");
    });
    expect(await dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "bridge_publish_failed" });
  });

  it("holds the message when the account has no Omni instance, publishing nothing", async () => {
    const { dispatcher, published } = bridge({ instanceToAccount: {}, instances: {} });
    expect(await dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "bridge_account_unmapped" });
    expect(published).toHaveLength(0);
  });

  it("does not map the account by a different account's instance", async () => {
    const { dispatcher, published } = bridge({ instanceToAccount: { [OMNI_UUID]: "other" }, instances: {} });
    expect(await dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "bridge_account_unmapped" });
    expect(published).toHaveLength(0);
  });

  it("holds a media message: the consumer downloads from the Omni endpoint and a native message has none", async () => {
    const { dispatcher, published } = bridge();
    const media = input({
      text: "foto",
      content: { type: "image", text: "foto" } as WhatsAppInboundDispatchInput["content"],
      mediaRef: "ref-1",
    });
    expect(await dispatcher.dispatch(media)).toEqual({ status: "retry", reason: "bridge_media_unsupported" });
    expect(published).toHaveLength(0);
  });

  it("holds the message when the router config cannot be read", async () => {
    const dispatcher = new LegacyOmniBridgeDispatcher({
      readConfig: () => {
        throw new Error("db busy");
      },
      publishDurable: async () => {},
    });
    expect(await dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "bridge_config_unavailable" });
  });
});

describe("legacy Omni bridge: off unless the channel row turns it on", () => {
  it("is on only for a literal true in channels.defaults", () => {
    expect(isLegacyOmniBridgeEnabled({})).toBe(false);
    expect(isLegacyOmniBridgeEnabled({ defaults: {} })).toBe(false);
    expect(isLegacyOmniBridgeEnabled({ defaults: { legacyOmniBridge: false } })).toBe(false);
    expect(isLegacyOmniBridgeEnabled({ defaults: { legacyOmniBridge: "true" } })).toBe(false);
    expect(isLegacyOmniBridgeEnabled({ defaults: { legacyOmniBridge: 1 } })).toBe(false);
    expect(isLegacyOmniBridgeEnabled({ defaults: { legacyOmniBridge: true } })).toBe(true);
  });
});

const lease: NativeChannelDriverHostLease = {
  host: {
    ingress: async () => {
      throw new Error("the bridge never enters through host.ingress()");
    },
    interrupt: async () => {
      throw new Error("unused");
    },
    readback: async () => {
      throw new Error("unused");
    },
    registerOutputSink: () => () => {},
    registerRuntimeEventSink: () => () => {},
  },
  dispose() {},
};

/**
 * The held-message registry of the driver under test, kept in memory. The default registry writes to the shared test
 * database, and a message these tests hold (`dispatch_unavailable`) would then show up as `held.count` 1 in the first
 * health read of any later file in the same process (the order of files changes from run to run).
 */
function memoryHeldStore(): ChannelHeldMessageStore {
  const rows = new Map<string, { reason: string; heldAt: number }>();
  return {
    record: (input) => void rows.set(input.messageRef, { reason: input.reason, heldAt: input.heldAt }),
    clear: (_instance, ref) => rows.delete(ref),
    prune: () => 0,
    summarize: (channelInstance) => ({
      channelInstance,
      count: rows.size,
      oldestHeldAt: rows.size ? Math.min(...[...rows.values()].map((row) => row.heldAt)) : null,
      lastHeldAt: rows.size ? Math.max(...[...rows.values()].map((row) => row.heldAt)) : null,
      reasons: [...rows.values()].length ? [{ reason: [...rows.values()][0]!.reason, count: rows.size }] : [],
    }),
  };
}

let ledgerWrites = 0;
const stubDeps: Partial<WhatsAppInboundDeps> = {
  resolveInboundChat: (() => ({
    canonicalChat: { id: "chat_1" },
    senderPlatformIdentity: null,
    senderContact: null,
  })) as never,
  recordInboundLedger: (() => {
    ledgerWrites += 1;
    return { canonicalMessageId: "cm_test" };
  }) as never,
  grantQuoteReplyAnnouncement: () => null,
};

function wireMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat: CHAT,
    messageId: "3EB0A1B2C3D4",
    timestamp: 1_796_070_099_000,
    sender: { jid: CHAT },
    isGroup: false,
    isFromMe: false,
    addressingMode: "pn",
    pushName: "Contact Two",
    ingestMode: "realtime",
    body: { type: "text", text: "oi" },
    ...overrides,
  };
}

async function driverRuntime(defaults: Record<string, unknown> | undefined) {
  const fake = new FakeWhatsAppTransport({ now: () => 5_000 });
  const published: OmniBridgeEvent[] = [];
  const driver = createWhatsAppNativeChannelDriver({
    createTransport: () => fake,
    inbound: {
      heldMessages: new ChannelHeldMessageRegistry("main", { store: memoryHeldStore() }),
      legacyBridge: {
        readConfig: () => MAPPED,
        publishDurable: async (event) => {
          published.push(event);
        },
      },
      deps: stubDeps,
      guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
    },
  });
  // The bridge is the fallback of a line that switched the native dispatcher off: every test here does that first.
  const channel = { name: "main", provider: "whatsapp", defaults: { neutralDispatch: false, ...(defaults ?? {}) } };
  const runtime = (await driver.createRuntime({ channel, host: lease.host } as never)) as NativeChannelDriverRuntime;
  await runtime.start();
  return { fake, runtime, published, channel };
}

describe("legacy Omni bridge: through the driver and the FakeTransport", () => {
  it("takes a direct message, hands it to the consumer, and the agent's answer leaves through the chat lane", async () => {
    const { fake, runtime, published } = await driverRuntime({ legacyOmniBridge: true });

    // In: the WhatsApp message is acknowledged only once the Omni stream stored it.
    expect(await fake.emit("message", wireMessage())).toEqual({ status: "accepted" });
    expect(published).toHaveLength(1);
    expect(published[0]?.subject).toBe(`message.received.whatsapp-baileys.${OMNI_UUID}`);
    const payload = published[0]?.event.payload as { chatId: string; content: { text: string } };
    expect(payload.chatId).toBe(CHAT);
    expect(payload.content.text).toBe("oi");

    // Out: what the consumer would do for the agent's answer on a native-owned account, through the driver's delivery.
    const target: MessageTarget = { channel: "whatsapp", accountId: "main", chatId: payload.chatId };
    await runtime.delivery!.deliverText({
      sessionName: "agent:main:whatsapp:main:dm:5511900000002",
      idempotencyKey: "out-1",
      target,
      text: "olá! sou o ravi",
    });
    expect(fake.sent.map((entry) => (entry.args as { text: string; to: string }).text)).toEqual(["olá! sou o ravi"]);
    expect(fake.sent.map((entry) => (entry.args as { to: string }).to)).toEqual([CHAT]);
    await runtime.stop();
  });

  it("is off when the native dispatcher is off and the bridge is not on: the message is held, nothing is written and nothing reaches the consumer", async () => {
    ledgerWrites = 0;
    const { fake, runtime, published } = await driverRuntime(undefined);
    expect(await fake.emit("message", wireMessage())).toEqual({ status: "retry", reason: "dispatch_unavailable" });
    expect(published).toHaveLength(0);
    expect(ledgerWrites).toBe(0);
    await runtime.stop();
  });

  it("is off when the row says anything but true", async () => {
    const { fake, runtime, published } = await driverRuntime({ legacyOmniBridge: "yes" });
    expect(await fake.emit("message", wireMessage())).toEqual({ status: "retry", reason: "dispatch_unavailable" });
    expect(published).toHaveLength(0);
    await runtime.stop();
  });

  it("reads the flag from the channel row it holds at each message (the runner hands the row over when the runtime starts)", async () => {
    const { fake, runtime, published, channel } = await driverRuntime(undefined);
    expect(await fake.emit("message", wireMessage({ messageId: "A1" }))).toEqual({
      status: "retry",
      reason: "dispatch_unavailable",
    });

    (channel as { defaults?: Record<string, unknown> }).defaults = { neutralDispatch: false, legacyOmniBridge: true };
    expect(await fake.emit("message", wireMessage({ messageId: "A2" }))).toEqual({ status: "accepted" });
    expect(published).toHaveLength(1);

    (channel as { defaults?: Record<string, unknown> }).defaults = { neutralDispatch: false, legacyOmniBridge: false };
    expect(await fake.emit("message", wireMessage({ messageId: "A3" }))).toEqual({
      status: "retry",
      reason: "dispatch_unavailable",
    });
    expect(published).toHaveLength(1);
    await runtime.stop();
  });

  it("holds a media message in the driver instead of losing it", async () => {
    const { fake, runtime, published } = await driverRuntime({ legacyOmniBridge: true });
    const outcome = await fake.emit(
      "message",
      wireMessage({
        body: { type: "media", kind: "image", mimeType: "image/jpeg", mediaRef: "ref-1" },
      }),
    );
    expect(outcome).toEqual({ status: "retry", reason: "bridge_media_unsupported" });
    expect(published).toHaveLength(0);
    await runtime.stop();
  });

  it("a redelivery of a message the stream already took does not publish a second turn", async () => {
    const { fake, runtime, published } = await driverRuntime({ legacyOmniBridge: true });
    expect(await fake.emit("message", wireMessage())).toEqual({ status: "accepted" });
    expect(await fake.emit("message", wireMessage())).toEqual({ status: "accepted" });
    expect(published).toHaveLength(1);
    await runtime.stop();
  });
});
