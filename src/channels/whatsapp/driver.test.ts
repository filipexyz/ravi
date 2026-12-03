import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelConfig } from "../../router/router-db.js";
import type { ChannelChatActionContent } from "../chat-actions.js";
import type { MessageTarget } from "../../runtime/message-types.js";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelDriverManager,
  NativeChannelDriverRegistry,
  NativeChannelRuntimeHealthSchema,
  type NativeChannelDriverRuntime,
} from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import {
  clientIdForIdempotencyKey,
  createWhatsAppNativeChannelDriver,
  type WhatsAppNativeChannelDriverOptions,
  whatsappNativeRuntimeHealth,
  WHATSAPP_NATIVE_DRIVER_ID,
} from "./driver.js";
import { sendLimitedError, type WhatsAppSendGate } from "./send-gate.js";
import type { ChatSendLanesOptions, SendLaneTimers } from "./send-lanes.js";
import { pairingDirFor, pairingSecretPathFor, writePairingSecret } from "./pairing-secret.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import {
  rejectEventByPolicy,
  WhatsAppTransportError,
  type SendMediaArgs,
  type WhatsAppTransportSnapshot,
} from "./transport/port.js";

const CHAT = "5511900000001@s.whatsapp.net";

function channel(name = "main"): ChannelConfig {
  return { name, provider: "whatsapp", enabled: true, createdAt: 1, updatedAt: 1 };
}

function target(chatId = CHAT, accountId = "main"): MessageTarget {
  return { channel: "whatsapp", accountId, chatId };
}

const lease: NativeChannelDriverHostLease = {
  host: {
    ingress: async () => {
      throw new Error("the WhatsApp driver does not ingest yet");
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

async function runtimeFor(
  fake = new FakeWhatsAppTransport({ now: () => 2_000 }),
  name = "main",
  sendLanes?: ChatSendLanesOptions,
  extra: Partial<WhatsAppNativeChannelDriverOptions> = {},
) {
  const driver = createWhatsAppNativeChannelDriver({
    createTransport: () => fake,
    ...(sendLanes ? { sendLanes } : {}),
    ...extra,
  });
  const runtime = await driver.createRuntime({
    channel: { name, provider: "whatsapp" },
    host: lease.host,
  });
  return { driver, runtime: runtime as NativeChannelDriverRuntime, fake };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Timers the test moves by hand, so a `rate_limited` hold never waits on the clock. */
class ManualTimers implements SendLaneTimers {
  private clock = 0;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; run: () => void }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.clock + ms, run: callback });
    return id;
  }

  now(): number {
    return this.clock;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  get pending(): number {
    return this.tasks.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock + ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.tasks.delete(due[0]);
      this.clock = due[1].at;
      due[1].run();
      await settle();
    }
    this.clock = target;
    await settle();
  }
}

const OTHER_CHAT = "5511900000002@s.whatsapp.net";

function sendTexts(fake: FakeWhatsAppTransport): string[] {
  return fake.calls.filter((call) => call.op === "sendText").map((call) => (call.args as { text: string }).text);
}

describe("whatsapp native channel driver", () => {
  it("declares inbound, text delivery, chat actions, media delivery and presence", () => {
    const driver = createWhatsAppNativeChannelDriver({ createTransport: () => new FakeWhatsAppTransport() });

    expect(driver.descriptor).toEqual({
      protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
      schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
      driverId: WHATSAPP_NATIVE_DRIVER_ID,
      provider: "whatsapp",
      capabilities: ["inbound", "text_delivery", "chat_actions", "media_delivery", "presence"],
    });
  });

  it("runs through the same manager lifecycle as Slack: start, health, delivery, stop", async () => {
    const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
    const registry = new NativeChannelDriverRegistry();
    registry.register(createWhatsAppNativeChannelDriver({ createTransport: () => fake }));
    const manager = new NativeChannelDriverManager({
      channels: { main: channel() },
      registry,
      createHostLease: () => lease,
    });

    await manager.start();

    expect(fake.starts).toBe(1);
    expect(manager.health()).toEqual([
      { id: "whatsapp:main:main", channelId: "whatsapp", status: "connected", connectedAt: 2_000, reconnectCount: 0 },
    ]);
    expect(manager.deliveries()).toHaveLength(1);
    expect(manager.presenceDeliveries()).toHaveLength(1);
    expect(manager.actionDeliveries()).toHaveLength(1);
    expect(manager.mediaDeliveries()).toHaveLength(1);

    await manager.stop();
    expect(fake.snapshot().phase).toBe("stopped");
    expect(manager.health()[0]).toMatchObject({ status: "disconnected" });
  });

  it("changes nothing when no channel is configured for the provider", async () => {
    let created = 0;
    const registry = new NativeChannelDriverRegistry();
    registry.register(
      createWhatsAppNativeChannelDriver({
        createTransport: () => {
          created += 1;
          return new FakeWhatsAppTransport();
        },
      }),
    );
    const manager = new NativeChannelDriverManager({ channels: {}, registry, createHostLease: () => lease });

    await manager.start();

    expect(created).toBe(0);
    expect(manager.health()).toEqual([]);
    expect(manager.deliveries()).toEqual([]);
  });

  it("reports a startup failure of the transport and stops it", async () => {
    class MissingBinary extends FakeWhatsAppTransport {
      stopped = 0;
      override async start(): Promise<void> {
        throw new WhatsAppTransportError("sidecar_not_found", "missing", false);
      }
      override async stop(): Promise<void> {
        this.stopped += 1;
        await super.stop();
      }
    }
    const transport = new MissingBinary();
    const registry = new NativeChannelDriverRegistry();
    registry.register(createWhatsAppNativeChannelDriver({ createTransport: () => transport }));
    const manager = new NativeChannelDriverManager({
      channels: { main: channel() },
      registry,
      createHostLease: () => lease,
    });

    await manager.start();

    expect(manager.health()).toMatchObject([{ id: "whatsapp:main", status: "failed", reason: "startup_failed" }]);
    expect(transport.stopped).toBe(1);
    expect(manager.deliveries()).toEqual([]);
  });

  it("refuses an instance name that cannot be a directory name", async () => {
    const driver = createWhatsAppNativeChannelDriver({ createTransport: () => new FakeWhatsAppTransport() });

    await expect(
      driver.createRuntime({ channel: { name: "../etc", provider: "whatsapp" }, host: lease.host }),
    ).rejects.toMatchObject({ reason: "invalid_channel_configuration" });
  });
});

describe("whatsapp text delivery", () => {
  it("supports only WhatsApp targets of its own instance", async () => {
    const { runtime } = await runtimeFor();

    expect(runtime.delivery!.supports(target())).toBe(true);
    expect(runtime.delivery!.supports(target(CHAT, "other"))).toBe(false);
    expect(runtime.delivery!.supports({ ...target(), channel: "slack" })).toBe(false);
    expect(runtime.presence!.supports(target())).toBe(true);
  });

  it("sends the text to the normalized chat with the idempotency key as clientId", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const result = await runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "out-1",
      target: target("5511900000001:12@s.whatsapp.net"),
      text: "olá",
    });

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.args).toEqual({ to: CHAT, text: "olá", clientId: "out-1" });
    expect(result).toEqual({
      provider: "whatsapp",
      platformMessageId: fake.sent[0]!.result.messageId,
      providerTimestamp: fake.sent[0]!.result.timestamp,
    });
  });

  it("delivers a repeated job once: the same idempotency key is the same clientId", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    const request = { sessionName: "s", idempotencyKey: "out-1", target: target(), text: "oi" };

    const first = await runtime.delivery!.deliverText(request);
    const again = await runtime.delivery!.deliverText(request);

    expect(again).toEqual(first);
    expect(fake.sent).toHaveLength(1);
  });

  it("keeps the order of replies to one chat when several deliveries start together", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    const hold = fake.holdNext("sendText");

    const deliveries = ["um", "dois", "três"].map((text, index) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `part-${index}`, target: target(), text }),
    );
    await settle();
    hold.release();
    await Promise.all(deliveries);

    expect(
      fake.calls.filter((call) => call.op === "sendText").map((call) => (call.args as { text: string }).text),
    ).toEqual(["um", "dois", "três"]);
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["um", "dois", "três"]);
  });

  it("holds the chat on rate_limited and sends the same clientId again, without loss", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers });
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "the per-chat send queue is full", true));
    const request = { sessionName: "s", idempotencyKey: "out-9", target: target(), text: "importante" };

    const delivery = runtime.delivery!.deliverText(request);
    await settle();
    expect(fake.sent).toHaveLength(0);
    await timers.advance(250);
    await delivery;

    expect(fake.sent).toHaveLength(1);
    expect(
      fake.calls.filter((call) => call.op === "sendText").map((call) => (call.args as { clientId: string }).clientId),
    ).toEqual(["out-9", "out-9"]);
  });

  it("keeps the order of a chat after a rate_limited: the next message waits, other chats do not", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers });
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true));
    const deliver = (chat: string, text: string) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(chat), text });

    const a = deliver(CHAT, "A");
    const b = deliver(CHAT, "B");
    const c = deliver(OTHER_CHAT, "C");
    await settle();

    // A was refused and is held; B (same chat) did not reach the transport; C (another chat) went through.
    expect(sendTexts(fake)).toEqual(["A", "C"]);
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C"]);

    await timers.advance(250);
    await Promise.all([a, b, c]);

    expect(sendTexts(fake)).toEqual(["A", "C", "A", "B"]);
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C", "A", "B"]);
  });

  it("resends one at a time: a second refusal repeats the same message and the next one still waits", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers });
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true));
    const deliver = (chat: string, text: string) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(chat), text });

    const a = deliver(CHAT, "A");
    const b = deliver(CHAT, "B");
    const c = deliver(OTHER_CHAT, "C");
    await settle();
    expect(sendTexts(fake)).toEqual(["A", "C"]);

    // The sidecar keeps refusing the chat until its queue drains: the first resend of A is refused again.
    fake.failNext(
      "sendText",
      new WhatsAppTransportError("rate_limited", "this chat is refusing until its queue drains", true),
    );
    await timers.advance(250);
    expect(sendTexts(fake)).toEqual(["A", "C", "A"]);
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C"]);

    await timers.advance(500); // A goes out, and only then B
    await Promise.all([a, b, c]);
    expect(sendTexts(fake)).toEqual(["A", "C", "A", "A", "B"]);
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C", "A", "B"]);
  });

  it("never has two sends of one chat in flight: the next goes out only after the previous answered", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    const hold = fake.holdNext("sendText");
    const deliver = (text: string) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(), text });

    const first = deliver("um");
    const second = deliver("dois");
    await settle();
    expect(sendTexts(fake)).toEqual(["um"]);

    hold.release();
    await Promise.all([first, second]);
    expect(sendTexts(fake)).toEqual(["um", "dois"]);
  });

  it("gives up after a bounded hold: the refused message and the ones behind it fail retryably, unsent, in order", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", {
      timers,
      initialDelayMs: 100,
      maxDelayMs: 100,
      maxHoldMs: 250,
    });
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true), 3);
    const deliver = (text: string) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(), text });

    const a = deliver("A").catch((e) => e);
    const b = deliver("B").catch((e) => e);
    await settle();
    await timers.advance(250);
    const [errorA, errorB] = await Promise.all([a, b]);

    for (const error of [errorA, errorB]) {
      expect(error).toBeInstanceOf(WhatsAppTransportError);
      expect(error).toMatchObject({ code: "rate_limited", retryable: true });
    }
    expect(sendTexts(fake)).toEqual(["A", "A", "A"]);
    expect(fake.sent).toHaveLength(0);

    // The consumer redelivers both, in order, and now they go out.
    await runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: "k-A", target: target(), text: "A" });
    await runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: "k-B", target: target(), text: "B" });
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["A", "B"]);
  });

  it("does not hold a chat for any other failure: the next message is still tried", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("not_connected", "offline", true));
    const deliver = (text: string) =>
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(), text });

    const a = deliver("A").catch((e) => e);
    const b = deliver("B");
    await Promise.all([a, b]);

    expect(await a).toMatchObject({ code: "not_connected" });
    expect(sendTexts(fake)).toEqual(["A", "B"]);
  });

  it("fails a held send retryably when the runtime stops, and leaves no timer behind", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers });
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true));

    const held = runtime
      .delivery!.deliverText({ sessionName: "s", idempotencyKey: "k", target: target(), text: "A" })
      .catch((e) => e);
    await settle();
    expect(timers.pending).toBe(1);
    await runtime.stop();

    expect(await held).toMatchObject({ code: "transport_stopped", retryable: true });
    expect(timers.pending).toBe(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("fails retryably while the sidecar is restarting, and sends after it recovers", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.crash();
    const request = { sessionName: "s", idempotencyKey: "out-3", target: target(), text: "oi" };

    await expect(runtime.delivery!.deliverText(request)).rejects.toMatchObject({
      code: "transport_unavailable",
      retryable: true,
    });
    fake.recover();
    await runtime.delivery!.deliverText(request);

    expect(fake.sent).toHaveLength(1);
  });

  it("may send again after the sidecar restarted: the clientId memory is per process, so across a restart it is at least once", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    const request = { sessionName: "s", idempotencyKey: "out-5", target: target(), text: "oi" };

    await runtime.delivery!.deliverText(request);
    await runtime.delivery!.deliverText(request);
    expect(fake.sent).toHaveLength(1);

    fake.crash();
    fake.recover();
    await runtime.delivery!.deliverText(request);

    expect(fake.sent).toHaveLength(2);
  });

  it("refuses a target that is not a WhatsApp chat, without retrying and without echoing the id", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const error = await runtime
      .delivery!.deliverText({ sessionName: "s", idempotencyKey: "k", target: target("C0CMY3ACT99"), text: "oi" })
      .catch((e) => e);

    expect(error).toMatchObject({ code: "invalid_target", retryable: false });
    expect(String(error.message)).not.toContain("C0CMY3ACT99");
    expect(fake.calls).toHaveLength(0);
  });

  it("keeps a clientId within 64 characters and stable for the same key", () => {
    const long = `channel-output:${"x".repeat(120)}`;

    expect(clientIdForIdempotencyKey("out-1")).toBe("out-1");
    expect(clientIdForIdempotencyKey(long)).toHaveLength(51);
    expect(clientIdForIdempotencyKey(long)).toBe(clientIdForIdempotencyKey(long));
    expect(clientIdForIdempotencyKey(`${long}y`)).not.toBe(clientIdForIdempotencyKey(long));
    expect(clientIdForIdempotencyKey("with space")).toMatch(/^rv-[0-9a-f]{48}$/);
  });
});

describe("whatsapp chat blocked after a spent hold", () => {
  const SPENT: ChatSendLanesOptions = { initialDelayMs: 100, maxDelayMs: 100, maxHoldMs: 250, blockTtlMs: 1_000 };

  async function blockedSetup() {
    const timers = new ManualTimers();
    const ctx = await runtimeFor(undefined, "main", { ...SPENT, timers });
    await ctx.runtime.start();
    const deliver = (text: string, chat = CHAT) =>
      ctx.runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(chat), text });
    /** A is refused until its hold is spent: the lane fails it retryably and the chat waits for it. */
    const spendHoldOnA = async () => {
      ctx.fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true), 3);
      const a = deliver("A").catch((e) => e);
      await settle();
      await timers.advance(250);
      return a;
    };
    return { ...ctx, timers, deliver, spendHoldOnA };
  }

  it("refuses the next message of the chat, unsent, until the refused one is redelivered and goes out", async () => {
    const { fake, deliver, spendHoldOnA } = await blockedSetup();

    const errorA = await spendHoldOnA();
    expect(errorA).toMatchObject({ code: "rate_limited", retryable: true });
    // The serial consumer moves on to B of the same chat. It must not overtake A.
    const errorB = await deliver("B").catch((e) => e);

    expect(errorB).toMatchObject({ code: "chat_blocked", retryable: true });
    expect(fake.sent).toHaveLength(0);
    expect(sendTexts(fake)).toEqual(["A", "A", "A"]);

    // The consumer redelivers both; A goes out first and lifts the block, then B.
    await deliver("A");
    await deliver("B");
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["A", "B"]);
  });

  it("keeps refusing the chat when B is redelivered before A, and lets B through right after A", async () => {
    const { fake, deliver, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    await expect(deliver("B")).rejects.toMatchObject({ code: "chat_blocked" });
    await expect(deliver("B")).rejects.toMatchObject({ code: "chat_blocked" });
    await deliver("A");
    await deliver("B");

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["A", "B"]);
  });

  it("does not block other chats", async () => {
    const { fake, deliver, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    await deliver("C", OTHER_CHAT);

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C"]);
  });

  it("blocks the chat for a chat action too, not only for text", async () => {
    const { runtime, fake, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    const error = await runtime
      .actions!.executeChatAction({
        sessionName: "s",
        idempotencyKey: "react-1",
        target: target(),
        action: { type: "chat_action", actionId: "message.react", providerMessageId: "M1", emoji: "👍" },
      })
      .catch((e) => e);

    expect(error).toMatchObject({ code: "chat_blocked", retryable: true });
    expect(fake.calls.some((call) => call.op === "sendReaction")).toBe(false);
  });

  it("keeps the block when the redelivery of A is refused again, and lifts it once A goes out", async () => {
    const { fake, deliver, timers, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "full", true), 3);
    const again = deliver("A").catch((e) => e);
    await settle();
    await timers.advance(250);
    expect(await again).toMatchObject({ code: "rate_limited" });
    await expect(deliver("B")).rejects.toMatchObject({ code: "chat_blocked" });

    await deliver("A");
    await deliver("B");
    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["A", "B"]);
  });

  it("lifts the block when A ends for any other reason, so a lost request cannot hold the chat", async () => {
    const { fake, deliver, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    fake.failNext("sendText", new WhatsAppTransportError("not_connected", "offline", false));
    await expect(deliver("A")).rejects.toMatchObject({ code: "not_connected" });
    await deliver("B");

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["B"]);
  });

  it("lets the chat go after the block expires, when the consumer never redelivers A", async () => {
    const { fake, deliver, timers, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();

    await timers.advance(900);
    await expect(deliver("B")).rejects.toMatchObject({ code: "chat_blocked" });
    await timers.advance(200);
    await deliver("B");

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["B"]);
  });

  it("forgets the blocks when the runtime stops", async () => {
    const { runtime, spendHoldOnA } = await blockedSetup();
    await spendHoldOnA();
    await runtime.stop();

    await expect(
      runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: "k-B", target: target(), text: "B" }),
    ).rejects.toMatchObject({ code: "transport_stopped" });
  });
});

describe("whatsapp chat actions", () => {
  const react: ChannelChatActionContent = {
    type: "chat_action",
    actionId: "message.react",
    providerMessageId: "M1",
    emoji: "👍",
  };
  const edit: ChannelChatActionContent = {
    type: "chat_action",
    actionId: "message.edit",
    providerMessageId: "M2",
    text: "corrigido",
  };
  const remove: ChannelChatActionContent = { type: "chat_action", actionId: "message.delete", providerMessageId: "M3" };
  const act = (
    runtime: NativeChannelDriverRuntime,
    idempotencyKey: string,
    action: ChannelChatActionContent,
    chat = CHAT,
  ) => runtime.actions!.executeChatAction({ sessionName: "s", idempotencyKey, target: target(chat), action });
  const ops = (fake: FakeWhatsAppTransport) => fake.calls.map((call) => call.op);

  it("supports only WhatsApp targets of its own instance", async () => {
    const { runtime } = await runtimeFor();

    expect(runtime.actions!.supports(target())).toBe(true);
    expect(runtime.actions!.supports(target(CHAT, "other"))).toBe(false);
    expect(runtime.actions!.supports({ ...target(), channel: "slack" })).toBe(false);
  });

  it("reacts, edits and deletes on the normalized chat", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const reacted = await act(runtime, "a-1", react, "5511900000001:12@s.whatsapp.net");
    const edited = await act(runtime, "a-2", edit);
    const deleted = await act(runtime, "a-3", remove);

    expect(fake.calls.map((call) => [call.op, call.args])).toEqual([
      ["sendReaction", { chat: CHAT, messageId: "M1", emoji: "👍" }],
      ["editMessage", { chat: CHAT, messageId: "M2", text: "corrigido" }],
      ["deleteMessage", { chat: CHAT, messageId: "M3", forEveryone: true }],
    ]);
    expect(reacted).toMatchObject({ provider: "whatsapp", platformMessageId: expect.any(String) });
    expect(edited).toMatchObject({ provider: "whatsapp", platformMessageId: expect.any(String) });
    expect(deleted).toEqual({ provider: "whatsapp" });
  });

  it("takes a reaction back with an empty emoji", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    await act(runtime, "a-1", { ...react, operation: "remove" } as ChannelChatActionContent);

    expect(fake.calls[0]).toMatchObject({ op: "sendReaction", args: { emoji: "" } });
  });

  it("never has a text and an action of one chat in flight together, and other chats go free", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    const slow = fake.holdNext("sendText");

    const text = runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "t-1",
      target: target(),
      text: "A",
    });
    const reaction = act(runtime, "a-1", react);
    const other = act(runtime, "a-2", react, OTHER_CHAT);
    await settle();

    // The reaction waits behind the text of its chat; the other chat's reaction is not held up.
    expect(ops(fake)).toEqual(["sendText", "sendReaction"]);
    expect(fake.calls[1]!.args).toMatchObject({ chat: OTHER_CHAT });

    slow.release();
    await Promise.all([text, reaction, other]);
    expect(ops(fake)).toEqual(["sendText", "sendReaction", "sendReaction"]);
    expect(fake.calls[2]!.args).toMatchObject({ chat: CHAT });
  });

  it("holds a refused reaction in the same lane: the text behind it waits and the order is kept", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers });
    await runtime.start();
    fake.failNext("sendReaction", new WhatsAppTransportError("rate_limited", "full", true));

    const reaction = act(runtime, "a-1", react);
    const text = runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "t-1",
      target: target(),
      text: "B",
    });
    await settle();
    expect(ops(fake)).toEqual(["sendReaction"]);

    await timers.advance(250);
    await Promise.all([reaction, text]);

    expect(ops(fake)).toEqual(["sendReaction", "sendReaction", "sendText"]);
  });

  it("does not run a redelivered action again, also after the sidecar restarted", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const first = await act(runtime, "a-3", remove);
    fake.crash();
    fake.recover();
    const second = await act(runtime, "a-3", remove);

    expect(second).toEqual(first);
    expect(ops(fake)).toEqual(["deleteMessage"]);
  });

  it("runs an action again when the first attempt failed", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.crash();

    await expect(act(runtime, "a-3", remove)).rejects.toMatchObject({ code: "transport_unavailable", retryable: true });
    fake.recover();
    await act(runtime, "a-3", remove);

    // The refused attempt is on record too; the retry after the recovery is what proves the action ran again.
    expect(ops(fake).filter((op) => op === "deleteMessage")).toHaveLength(2);
    expect(fake.calls.at(-1)).toMatchObject({ op: "deleteMessage", args: { messageId: "M3" } });
  });

  it("surfaces the sidecar's unsupported answer as a typed error and holds nothing", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.failNext("sendReaction", new WhatsAppTransportError("unsupported", "not implemented", false));

    await expect(act(runtime, "a-1", react)).rejects.toMatchObject({ code: "unsupported", retryable: false });
    await runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: "t-1", target: target(), text: "oi" });

    expect(fake.sent).toHaveLength(1);
  });

  it("refuses a thread action for good, without touching the transport", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const error = await act(runtime, "a-9", { type: "chat_action", actionId: "thread.create", text: "x" }).catch(
      (e) => e,
    );

    expect(error).toMatchObject({ code: "unsupported_action", retryable: false });
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses a target that is not a WhatsApp chat, without echoing the id", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const error = await act(runtime, "a-1", react, "C0CMY3ACT99").catch((e) => e);

    expect(error).toMatchObject({ code: "invalid_target", retryable: false });
    expect(String(error.message)).not.toContain("C0CMY3ACT99");
    expect(fake.calls).toHaveLength(0);
  });
});

const FILE = "/srv/ravi/out/relatorio.pdf";
const okFile = async () => ({ size: 1_000, isFile: true });

describe("whatsapp media delivery", () => {
  const send = (
    runtime: NativeChannelDriverRuntime,
    idempotencyKey: string,
    overrides: Partial<Parameters<NonNullable<NativeChannelDriverRuntime["media"]>["deliverMedia"]>[0]> = {},
  ) =>
    runtime.media!.deliverMedia({
      sessionName: "s",
      idempotencyKey,
      target: target(),
      type: "document",
      filePath: FILE,
      ...overrides,
    });
  const mediaOf = (fake: FakeWhatsAppTransport) => fake.calls.filter((call) => call.op === "sendMedia");

  it("supports only WhatsApp targets of its own instance", async () => {
    const { runtime } = await runtimeFor();

    expect(runtime.media!.supports(target())).toBe(true);
    expect(runtime.media!.supports(target(CHAT, "other"))).toBe(false);
    expect(runtime.media!.supports({ ...target(), channel: "slack" })).toBe(false);
  });

  it("sends the file to the normalized chat with its caption, type and the idempotency key as clientId, and no name for an image", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();

    const result = await send(runtime, "m-1", {
      target: target("5511900000001:12@s.whatsapp.net"),
      type: "image",
      filePath: "/srv/ravi/out/foto.png",
      filename: "foto-do-pedido.png",
      caption: "segue",
    });

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.args).toEqual({
      to: CHAT,
      kind: "image",
      path: "/srv/ravi/out/foto.png",
      mimeType: "image/png",
      caption: "segue",
      clientId: "m-1",
    });
    expect(result).toEqual({
      provider: "whatsapp",
      platformMessageId: fake.sent[0]!.result.messageId,
      providerTimestamp: fake.sent[0]!.result.timestamp,
    });
  });

  it("sends to the transport, for each kind, exactly the arguments the sidecar's validator accepts", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();
    const base = { to: CHAT };
    const cases: Array<{
      request: Record<string, unknown>;
      args: Record<string, unknown>;
    }> = [
      {
        request: { type: "image", filePath: "/srv/o/foto.png", filename: "nome.png", caption: "legenda" },
        args: { kind: "image", path: "/srv/o/foto.png", mimeType: "image/png", caption: "legenda" },
      },
      {
        request: { type: "video", filePath: "/srv/o/clip.mp4", filename: "nome.mp4", caption: "legenda" },
        args: { kind: "video", path: "/srv/o/clip.mp4", mimeType: "video/mp4", caption: "legenda" },
      },
      {
        request: { type: "audio", filePath: "/srv/o/musica.mp3", filename: "nome.mp3", caption: "legenda" },
        args: { kind: "audio", path: "/srv/o/musica.mp3", mimeType: "audio/mpeg" },
      },
      {
        request: {
          type: "audio",
          filePath: "/srv/o/nota.ogg",
          filename: "nota.ogg",
          caption: "legenda",
          voiceNote: true,
        },
        args: { kind: "voice", path: "/srv/o/nota.ogg", mimeType: "audio/ogg" },
      },
      {
        request: { type: "document", filePath: "/srv/o/relatorio.pdf", filename: "Relatório.pdf", caption: "legenda" },
        args: {
          kind: "document",
          path: "/srv/o/relatorio.pdf",
          mimeType: "application/pdf",
          caption: "legenda",
          fileName: "Relatório.pdf",
        },
      },
      {
        request: { type: "document", filePath: "/srv/o/relatorio.pdf" },
        args: {
          kind: "document",
          path: "/srv/o/relatorio.pdf",
          mimeType: "application/pdf",
          fileName: "relatorio.pdf",
        },
      },
    ];

    for (const [index, { request }] of cases.entries()) await send(runtime, `k-${index}`, request);

    expect(fake.sent.map((entry) => entry.args)).toEqual(
      cases.map(({ args }, index) => ({ ...base, ...args, clientId: `k-${index}` }) as SendMediaArgs),
    );
  });

  it("sends a voice note as plain audio unless the file is Ogg, because only Ogg can be a voice note", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();

    await send(runtime, "v-1", { type: "audio", filePath: "/srv/a/nota.mp3", voiceNote: true });
    await send(runtime, "v-2", { type: "audio", filePath: "/srv/a/nota.m4a", voiceNote: true });
    await send(runtime, "v-3", { type: "audio", filePath: "/srv/a/nota.opus", voiceNote: true });
    await send(runtime, "v-4", {
      type: "audio",
      filePath: "/srv/a/sem-extensao",
      voiceNote: true,
      mimeType: "audio/ogg; codecs=opus",
    });
    await send(runtime, "v-5", { type: "audio", filePath: "/srv/a/nota.ogg", voiceNote: true, mimeType: "audio/mpeg" });

    expect(fake.sent.map((entry) => (entry.args as { kind: string }).kind)).toEqual([
      "audio",
      "audio",
      "voice",
      "voice",
      "audio",
    ]);
  });

  it("sends a voice note as a voice and any other audio as audio", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();

    await send(runtime, "m-1", { type: "audio", filePath: "/srv/a/nota.ogg", voiceNote: true });
    await send(runtime, "m-2", { type: "audio", filePath: "/srv/a/musica.mp3" });

    expect(fake.sent.map((entry) => (entry.args as { kind: string }).kind)).toEqual(["voice", "audio"]);
  });

  it("takes the type from the file name when none is given, and keeps one that is", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();

    await send(runtime, "m-1", { filePath: "/srv/a/x.PDF" });
    await send(runtime, "m-2", { filePath: "/srv/a/x.unknown" });
    await send(runtime, "m-3", { filePath: "/srv/a/x.unknown", mimeType: "application/x-custom" });

    expect(fake.sent.map((entry) => (entry.args as { mimeType: string }).mimeType)).toEqual([
      "application/pdf",
      "application/octet-stream",
      "application/x-custom",
    ]);
  });

  describe("stickers", () => {
    const webpHead =
      (bytes: Uint8Array = Buffer.from("RIFF\0\0\0\0WEBPVP8L")) =>
      () =>
        bytes;

    it("sends a sticker to the transport as kind sticker: image/webp, no caption, no display name", async () => {
      const { runtime, fake } = await runtimeFor(undefined, "main", undefined, {
        media: { statFile: okFile, readHead: webpHead() },
      });
      await runtime.start();

      await send(runtime, "s-1", {
        type: "sticker",
        filePath: "/srv/o/wave.webp",
        filename: "wave.webp",
        mimeType: "image/webp",
        caption: "oi",
      });

      // The sidecar refuses a caption or a fileName on a sticker (invalid_args, final): neither is sent.
      expect(fake.sent.map((entry) => entry.args)).toEqual([
        { to: CHAT, kind: "sticker", path: "/srv/o/wave.webp", mimeType: "image/webp", clientId: "s-1" },
      ]);
    });

    it("takes the WebP mime type from the file name, and refuses any other format for good", async () => {
      const { runtime, fake } = await runtimeFor(undefined, "main", undefined, {
        media: { statFile: okFile, readHead: webpHead() },
      });
      await runtime.start();

      await send(runtime, "s-1", { type: "sticker", filePath: "/srv/o/wave.webp" });
      const png = await send(runtime, "s-2", { type: "sticker", filePath: "/srv/o/wave.png" }).catch((e) => e);
      const forced = await send(runtime, "s-3", {
        type: "sticker",
        filePath: "/srv/o/wave.webp",
        mimeType: "image/png",
      }).catch((e) => e);

      expect(fake.sent).toHaveLength(1);
      for (const error of [png, forced]) {
        expect(error).toMatchObject({
          code: "invalid_media",
          retryable: false,
          message: "the sticker must be a WebP image (convert it to WebP first)",
        });
      }
    });

    it("refuses a file whose BYTES are not WebP even when the name and the mime type say so", async () => {
      const png = Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR");
      const { runtime, fake } = await runtimeFor(undefined, "main", undefined, {
        media: { statFile: okFile, readHead: webpHead(png) },
      });
      await runtime.start();

      const error = await send(runtime, "s-1", {
        type: "sticker",
        filePath: "/srv/o/wave.webp",
        mimeType: "image/webp",
      }).catch((e) => e);

      expect(error).toMatchObject({ code: "invalid_media", retryable: false });
      expect(String(error.message)).not.toContain("/srv/");
      expect(mediaOf(fake)).toHaveLength(0);
    });

    it("refuses a sticker over 1 MiB with the words the producer uses, and takes a custom limit", async () => {
      const over = { size: 1024 * 1024 + 1, isFile: true };
      const { runtime, fake } = await runtimeFor(undefined, "main", undefined, {
        media: { statFile: async () => over, readHead: webpHead() },
      });
      await runtime.start();

      const error = await send(runtime, "s-1", { type: "sticker", filePath: "/srv/o/wave.webp" }).catch((e) => e);

      expect(error).toMatchObject({
        code: "media_too_large",
        retryable: false,
        message: "the sticker is larger than 1048576 bytes",
      });
      expect(mediaOf(fake)).toHaveLength(0);

      const custom = await runtimeFor(undefined, "main", undefined, {
        media: { statFile: async () => over, readHead: webpHead(), maxBytes: { sticker: 2 * 1024 * 1024 } },
      });
      await custom.runtime.start();
      await send(custom.runtime, "s-2", { type: "sticker", filePath: "/srv/o/wave.webp" });
      expect(custom.fake.sent).toHaveLength(1);
    });
  });

  it("delivers a repeated job once: the same idempotency key is the same clientId", async () => {
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: okFile } });
    await runtime.start();

    const first = await send(runtime, "m-1");
    const second = await send(runtime, "m-1");

    expect(second).toEqual(first);
    expect(fake.sent).toHaveLength(1);
  });

  it("refuses a file that cannot be sent, for good and without the transport or the path in the error", async () => {
    const tooBig = 16 * 1024 * 1024 + 1;
    const cases: Array<
      [string, Record<string, unknown>, string, (path: string) => Promise<{ size: number; isFile: boolean }>]
    > = [
      ["relative path", { filePath: "relatorio.pdf" }, "invalid_media", okFile],
      ["missing file", {}, "media_not_found", async () => Promise.reject(new Error("ENOENT " + FILE))],
      ["not a regular file", {}, "invalid_media", async () => ({ size: 10, isFile: false })],
      ["empty file", {}, "invalid_media", async () => ({ size: 0, isFile: true })],
      [
        "image over its limit",
        { type: "image", filePath: "/srv/a/foto.png" },
        "media_too_large",
        async () => ({ size: tooBig, isFile: true }),
      ],
    ];
    for (const [label, overrides, code, statFile] of cases) {
      const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile } });
      await runtime.start();

      const error = await send(runtime, "m-1", overrides).catch((e) => e);

      expect({ label, code: error.code, retryable: error.retryable }).toEqual({ label, code, retryable: false });
      expect(String(error.message)).not.toContain("/srv/");
      expect(mediaOf(fake)).toHaveLength(0);
    }
  });

  it("allows a document up to its own, larger limit, and takes a custom limit", async () => {
    const mib = 1024 * 1024;
    const big = { media: { statFile: async () => ({ size: 50 * mib, isFile: true }) } };
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, big);
    await runtime.start();
    await send(runtime, "m-1");
    expect(fake.sent).toHaveLength(1);

    const small = { media: { statFile: okFile, maxBytes: { document: 500 } } };
    const other = await runtimeFor(undefined, "main", undefined, small);
    await other.runtime.start();
    await expect(send(other.runtime, "m-2")).rejects.toMatchObject({ code: "media_too_large" });
  });

  it("checks a real file on disk by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-wa-media-"));
    try {
      const file = join(dir, "nota.txt");
      writeFileSync(file, "ola");
      const { runtime, fake } = await runtimeFor();
      await runtime.start();

      await send(runtime, "m-1", { filePath: file });
      await expect(send(runtime, "m-2", { filePath: join(dir, "nao-existe.txt") })).rejects.toMatchObject({
        code: "media_not_found",
      });
      await expect(send(runtime, "m-3", { filePath: dir })).rejects.toMatchObject({ code: "invalid_media" });

      expect(fake.sent).toHaveLength(1);
      expect((fake.sent[0]!.args as { mimeType: string }).mimeType).toBe("text/plain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never has a media and a text of one chat in flight together, and the wait on the disk does not let the text overtake", async () => {
    let releaseStat: () => void = () => {};
    const slowStat = () =>
      new Promise<{ size: number; isFile: boolean }>((resolve) => {
        releaseStat = () => resolve({ size: 10, isFile: true });
      });
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, { media: { statFile: slowStat } });
    await runtime.start();

    const media = send(runtime, "m-1");
    const text = runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "t-1",
      target: target(),
      text: "depois",
    });
    await settle();
    expect(fake.calls).toHaveLength(0);

    releaseStat();
    await Promise.all([media, text]);

    expect(fake.calls.map((call) => call.op)).toEqual(["sendMedia", "sendText"]);
  });

  it("holds a refused media in the lane: the text behind it waits and the order is kept", async () => {
    const timers = new ManualTimers();
    const { runtime, fake } = await runtimeFor(undefined, "main", { timers }, { media: { statFile: okFile } });
    await runtime.start();
    fake.failNext("sendMedia", new WhatsAppTransportError("rate_limited", "full", true));

    const media = send(runtime, "m-1");
    const text = runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "t-1",
      target: target(),
      text: "B",
    });
    await settle();
    expect(fake.calls.map((call) => call.op)).toEqual(["sendMedia"]);

    await timers.advance(250);
    await Promise.all([media, text]);

    expect(fake.calls.map((call) => call.op)).toEqual(["sendMedia", "sendMedia", "sendText"]);
  });

  it("blocks the chat for the next text when a media's hold is spent", async () => {
    const timers = new ManualTimers();
    const lanes: ChatSendLanesOptions = { timers, initialDelayMs: 100, maxDelayMs: 100, maxHoldMs: 250 };
    const { runtime, fake } = await runtimeFor(undefined, "main", lanes, { media: { statFile: okFile } });
    await runtime.start();
    fake.failNext("sendMedia", new WhatsAppTransportError("rate_limited", "full", true), 3);

    const media = send(runtime, "m-1").catch((e) => e);
    await settle();
    await timers.advance(250);
    expect(await media).toMatchObject({ code: "rate_limited" });

    const text = runtime.delivery!.deliverText({
      sessionName: "s",
      idempotencyKey: "t-1",
      target: target(),
      text: "B",
    });
    await expect(text).rejects.toMatchObject({ code: "chat_blocked", retryable: true });
    await send(runtime, "m-1");
    await runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: "t-1", target: target(), text: "B" });

    expect(fake.sent.map((entry) => entry.op)).toEqual(["sendMedia", "sendText"]);
  });
});

describe("whatsapp send gate", () => {
  const admissions: Array<{ chat: string; kind: string; key: string }> = [];
  const recordingGate: WhatsAppSendGate = (send) => {
    admissions.push({ ...send });
  };
  const deliverText = (runtime: NativeChannelDriverRuntime, text: string, chat = CHAT) =>
    runtime.delivery!.deliverText({ sessionName: "s", idempotencyKey: `k-${text}`, target: target(chat), text });
  const deliverMedia = (runtime: NativeChannelDriverRuntime, key: string) =>
    runtime.media!.deliverMedia({
      sessionName: "s",
      idempotencyKey: key,
      target: target(),
      type: "document",
      filePath: FILE,
    });

  it("asks the gate once per send, right before the transport call, for text and for media", async () => {
    admissions.length = 0;
    const { runtime, fake } = await runtimeFor(undefined, "main", undefined, {
      sendGate: (send) => {
        recordingGate(send);
        expect(fake.calls).toHaveLength(admissions.length - 1);
      },
      media: { statFile: okFile },
    });
    await runtime.start();

    await deliverText(runtime, "A");
    await deliverMedia(runtime, "m-1");

    expect(admissions).toEqual([
      { chat: CHAT, kind: "text", key: "k-A" },
      { chat: CHAT, kind: "media", key: "m-1" },
    ]);
  });

  it("holds a send the gate refuses with send_limited, sends the same clientId after it lets go, and keeps the order", async () => {
    const timers = new ManualTimers();
    let refusals = 1;
    const { runtime, fake } = await runtimeFor(
      undefined,
      "main",
      { timers },
      {
        sendGate: () => {
          if (refusals-- > 0) throw sendLimitedError("20 per minute");
        },
      },
    );
    await runtime.start();

    const a = deliverText(runtime, "A");
    const b = deliverText(runtime, "B");
    const c = deliverText(runtime, "C", OTHER_CHAT);
    await settle();
    // A is refused by the gate and held; B waits behind it; the transport saw nothing of A. The gate runs again for C.
    expect(fake.calls.map((call) => (call.args as { text: string }).text)).toEqual(["C"]);

    await timers.advance(250);
    await Promise.all([a, b, c]);

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["C", "A", "B"]);
  });

  it("blocks the chat when the gate keeps refusing past the hold, like a rate_limited", async () => {
    const timers = new ManualTimers();
    let open = false;
    const lanes: ChatSendLanesOptions = { timers, initialDelayMs: 100, maxDelayMs: 100, maxHoldMs: 250 };
    const { runtime, fake } = await runtimeFor(undefined, "main", lanes, {
      sendGate: () => {
        if (!open) throw sendLimitedError("limit");
      },
    });
    await runtime.start();

    const a = deliverText(runtime, "A").catch((e) => e);
    await settle();
    await timers.advance(250);
    expect(await a).toMatchObject({ code: "send_limited", retryable: true });
    await expect(deliverText(runtime, "B")).rejects.toMatchObject({ code: "chat_blocked" });

    open = true;
    await deliverText(runtime, "A");
    await deliverText(runtime, "B");

    expect(fake.sent.map((entry) => (entry.args as { text: string }).text)).toEqual(["A", "B"]);
  });

  it("does not ask the gate for a send that never gets to the lane, and a failing file never spends an admission", async () => {
    admissions.length = 0;
    const { runtime } = await runtimeFor(undefined, "main", undefined, {
      sendGate: recordingGate,
      media: { statFile: async () => Promise.reject(new Error("gone")) },
    });
    await runtime.start();

    await expect(deliverText(runtime, "A", "C0CMY3ACT99")).rejects.toMatchObject({ code: "invalid_target" });
    await expect(deliverMedia(runtime, "m-1")).rejects.toMatchObject({ code: "media_not_found" });

    expect(admissions).toEqual([]);
  });
});

describe("whatsapp presence", () => {
  it("shows typing while a turn runs and clears it after", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    const on = await runtime.presence!.sendPresence({ sessionName: "s", target: target(), active: true });
    const off = await runtime.presence!.sendPresence({ sessionName: "s", target: target(), active: false });

    expect(on).toEqual({ provider: "whatsapp", status: "active" });
    expect(off).toEqual({ provider: "whatsapp", status: "inactive" });
    expect(fake.calls.map((call) => call.args)).toEqual([
      { chat: CHAT, state: "composing" },
      { chat: CHAT, state: "paused" },
    ]);
  });

  it("skips instead of failing when the link is down, the transport errors or the target is not a chat", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    fake.failNext("setTyping", new WhatsAppTransportError("rate_limited", "slow", true));
    expect(await runtime.presence!.sendPresence({ sessionName: "s", target: target(), active: true })).toEqual({
      provider: "whatsapp",
      status: "skipped",
      reason: "rate_limited",
    });
    expect(
      await runtime.presence!.sendPresence({ sessionName: "s", target: target("C0CMY3ACT99"), active: true }),
    ).toMatchObject({
      status: "skipped",
      reason: "invalid_target",
    });
    fake.setConnection("reconnecting");
    expect(await runtime.presence!.sendPresence({ sessionName: "s", target: target(), active: true })).toMatchObject({
      status: "skipped",
      reason: "not_connected",
    });
  });
});

describe("whatsapp inbound wiring", () => {
  it("holds what the neutral layer cannot take yet, so nothing is accepted or lost", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    expect(await fake.emit("message", { chat: CHAT })).toEqual({ status: "retry", reason: "invalid_payload" });
    expect(await fake.emit("undecryptable", { chat: CHAT })).toEqual({
      status: "retry",
      reason: "event_not_supported",
    });
    expect(await fake.emit("presence", { chat: CHAT })).toEqual({ status: "accepted" });
  });

  it("takes a direct message through the injected dispatcher and acks it only after the dispatcher answers", async () => {
    const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
    const dispatched: string[] = [];
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      inbound: {
        dispatcher: {
          dispatch: async (input) => {
            dispatched.push(input.externalId);
            return { status: "accepted" };
          },
        },
        deps: {
          resolveInboundChat: (() => ({
            canonicalChat: { id: "chat_1" },
            senderPlatformIdentity: null,
            senderContact: null,
          })) as never,
          recordInboundLedger: (() => ({ canonicalMessageId: "cm_test" })) as never,
        },
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
      },
    });
    const runtime = (await driver.createRuntime({
      channel: { name: "main", provider: "whatsapp" },
      host: lease.host,
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    const data = {
      chat: CHAT,
      messageId: "M1",
      timestamp: 1,
      sender: { jid: CHAT },
      isGroup: false,
      isFromMe: false,
      addressingMode: "pn",
      ingestMode: "realtime",
      body: { type: "text", text: "oi" },
    };
    expect(await fake.emit("message", data)).toEqual({ status: "accepted" });
    expect(dispatched).toEqual(["M1"]);
    await runtime.stop();
  });

  it("reads the mode from the channel row: a shadow channel records and never dispatches", async () => {
    const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
    const dispatched: string[] = [];
    const recorded: string[] = [];
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      inbound: {
        dispatcher: {
          dispatch: async (input) => {
            dispatched.push(input.externalId);
            return { status: "accepted" };
          },
        },
        shadowSink: { record: (observation) => void recorded.push(observation.messageId) },
      },
    });
    const runtime = (await driver.createRuntime({
      channel: { name: "main", provider: "whatsapp", mode: "shadow" } as never,
      host: lease.host,
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    const outcome = await fake.emit("message", {
      chat: CHAT,
      messageId: "M2",
      timestamp: 1,
      sender: { jid: CHAT },
      isGroup: false,
      isFromMe: false,
      addressingMode: "pn",
      ingestMode: "realtime",
      body: { type: "text", text: "oi" },
    });
    expect(outcome).toEqual({ status: "accepted" });
    expect(recorded).toEqual(["M2"]);
    expect(dispatched).toEqual([]);
    await runtime.stop();
  });

  describe("the read receipt after an accepted message", () => {
    function dm(messageId: string, overrides: Record<string, unknown> = {}) {
      return {
        chat: CHAT,
        messageId,
        timestamp: 1,
        sender: { jid: CHAT },
        isGroup: false,
        isFromMe: false,
        addressingMode: "pn",
        ingestMode: "realtime",
        body: { type: "text", text: "oi" },
        ...overrides,
      };
    }

    async function readReceiptRuntime(
      options: { mode?: "shadow"; outcome?: { status: "accepted" | "retry"; reason?: string } } = {},
    ) {
      const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
      const driver = createWhatsAppNativeChannelDriver({
        createTransport: () => fake,
        inbound: {
          dispatcher: { dispatch: async () => (options.outcome ?? { status: "accepted" }) as never },
          shadowSink: { record: () => {} },
          deps: {
            resolveInboundChat: (() => ({
              canonicalChat: { id: "chat_1" },
              senderPlatformIdentity: null,
              senderContact: null,
            })) as never,
            recordInboundLedger: (() => ({ canonicalMessageId: "cm_test" })) as never,
            grantQuoteReplyAnnouncement: () => null,
          },
          guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
        },
      });
      const runtime = (await driver.createRuntime({
        channel: { name: "main", provider: "whatsapp", ...(options.mode ? { mode: options.mode } : {}) } as never,
        host: lease.host,
      })) as NativeChannelDriverRuntime;
      await runtime.start();
      const reads = () => fake.calls.filter((call) => call.op === "markRead").map((call) => call.args);
      return { fake, runtime, reads };
    }

    it("marks the message read once the dispatcher accepted it, without waiting for the transport", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime();
      const hold = fake.holdNext("markRead");
      const outcome = await fake.emit("message", dm("R1"));
      expect(outcome).toEqual({ status: "accepted" });
      await settle();
      expect(reads()).toEqual([{ chat: CHAT, messageIds: ["R1"] }]);
      hold.release();
      await runtime.stop();
    });

    it("keeps the ack accepted when the read receipt fails", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime();
      fake.failNext("markRead", new WhatsAppTransportError("not_connected", "the link is down", true));
      expect(await fake.emit("message", dm("R2"))).toEqual({ status: "accepted" });
      await settle();
      expect(reads()).toHaveLength(1);
      await runtime.stop();
    });

    it("does not mark a shadow message: the Omni path answers there", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime({ mode: "shadow" });
      expect(await fake.emit("message", dm("R3"))).toEqual({ status: "accepted" });
      await settle();
      expect(reads()).toEqual([]);
      await runtime.stop();
    });

    it("does not mark a message the dispatcher held", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime({ outcome: { status: "retry", reason: "later" } });
      expect(await fake.emit("message", dm("R4"))).toEqual({ status: "retry", reason: "later" });
      await settle();
      expect(reads()).toEqual([]);
      await runtime.stop();
    });

    it("does not mark the account's own message, a redelivery of a finished one, or history sync", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime();
      await fake.emit("message", dm("R5", { isFromMe: true }));
      await fake.emit("message", dm("R6"));
      await fake.emit("message", dm("R6"));
      await fake.emit("message", dm("R7", { ingestMode: "history_sync" }));
      await settle();
      expect(reads()).toEqual([{ chat: CHAT, messageIds: ["R6"] }]);
      await runtime.stop();
    });

    it("does not send the read receipt through the chat send lane", async () => {
      const { fake, runtime, reads } = await readReceiptRuntime();
      const hold = fake.holdNext("sendText");
      const pending = runtime.delivery!.deliverText({
        sessionName: "s",
        idempotencyKey: "k",
        target: target(),
        text: "x",
      });
      await settle();
      await fake.emit("message", dm("R8"));
      await settle();
      expect(reads()).toEqual([{ chat: CHAT, messageIds: ["R8"] }]);
      hold.release();
      await pending;
      await runtime.stop();
    });
  });

  it("stops guarding when the runtime stops", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    await runtime.stop();
    await fake.start();

    expect(await fake.emit("message", { chat: CHAT })).toEqual({ status: "retry", reason: "no_handler" });
  });

  it("never turns a handler failure into a rejection", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.onEvent(() => {
      throw new Error("database is locked");
    });

    const outcome = await fake.emit("message", { chat: CHAT });

    expect(outcome.status).toBe("retry");
    // A refusal is an explicit, separate decision.
    fake.onEvent(() => rejectEventByPolicy("blocked"));
    expect((await fake.emit("message", { chat: CHAT })).status).toBe("retry");
  });
});

describe("whatsapp inbound handover by message instant", () => {
  async function handoverRuntime(rowRef: { current: ChannelConfig | null }, now = () => 5_000) {
    const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
    const dispatched: string[] = [];
    const recorded: string[] = [];
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      readChannel: () => rowRef.current,
      now,
      inbound: {
        dispatcher: {
          dispatch: async (input) => {
            dispatched.push(input.externalId);
            return { status: "accepted" };
          },
        },
        shadowSink: { record: (observation) => void recorded.push(observation.messageId) },
        deps: {
          resolveInboundChat: (() => ({
            canonicalChat: { id: "chat_1" },
            senderPlatformIdentity: null,
            senderContact: null,
          })) as never,
          recordInboundLedger: (() => ({ canonicalMessageId: "cm_test" })) as never,
        },
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
      },
    });
    const runtime = (await driver.createRuntime({
      channel: { name: "main", provider: "whatsapp", mode: "shadow" } as never,
      host: lease.host,
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    const send = (messageId: string, timestamp: number) =>
      fake.emit("message", {
        chat: CHAT,
        messageId,
        timestamp,
        sender: { jid: CHAT },
        isGroup: false,
        isFromMe: false,
        addressingMode: "pn",
        ingestMode: "realtime",
        body: { type: "text", text: "oi" },
      });
    return { runtime, send, dispatched, recorded };
  }

  it("applies a change of mode to the next message without restarting the runtime", async () => {
    const row = { current: { ...channel(), mode: "shadow", modeSince: 1_000 } as ChannelConfig | null };
    const { runtime, send, dispatched, recorded } = await handoverRuntime(row);

    expect(await send("M1", 3_000)).toEqual({ status: "accepted" });
    expect(recorded).toEqual(["M1"]);
    expect(dispatched).toEqual([]);

    // `ravi channels set main mode active`: only the stored row changes; the runtime keeps running.
    row.current = { ...channel(), mode: "active", modeSince: 4_000 };

    expect(await send("M2", 3_999)).toEqual({ status: "accepted" });
    expect(await send("M3", 4_000)).toEqual({ status: "accepted" });
    expect(await send("M4", 4_500)).toEqual({ status: "accepted" });
    // Sent before the switch: still the reference path's (recorded only). At or after it: the native channel's.
    expect(recorded).toEqual(["M1", "M2"]);
    expect(dispatched).toEqual(["M3", "M4"]);

    // The way back: new messages are the reference path's again, even a late redelivery of one the native took.
    row.current = { ...channel(), mode: "shadow", modeSince: 6_000 };
    expect(await send("M5", 6_500)).toEqual({ status: "accepted" });
    expect(recorded).toEqual(["M1", "M2", "M5"]);
    expect(dispatched).toEqual(["M3", "M4"]);
    await runtime.stop();
  });

  it("decides a redelivered or history message by its own instant, not by when it arrives", async () => {
    const row = { current: { ...channel(), mode: "active", modeSince: 10_000 } as ChannelConfig | null };
    const { runtime, send, dispatched, recorded } = await handoverRuntime(row, () => 99_000);

    expect(await send("OLD", 9_999)).toEqual({ status: "accepted" });
    expect(await send("NEW", 10_000)).toEqual({ status: "accepted" });
    expect(recorded).toEqual(["OLD"]);
    expect(dispatched).toEqual(["NEW"]);
    await runtime.stop();
  });

  it("falls back to the row the runtime started with when the stored row is missing or unreadable", async () => {
    const row = { current: null as ChannelConfig | null };
    const { runtime, send, dispatched, recorded } = await handoverRuntime(row);
    // Started as `shadow`: record only.
    expect(await send("M1", 7_000)).toEqual({ status: "accepted" });
    expect(recorded).toEqual(["M1"]);
    expect(dispatched).toEqual([]);
    await runtime.stop();
  });
});

describe("whatsappNativeRuntimeHealth", () => {
  const base: WhatsAppTransportSnapshot = { phase: "running", connection: "connected", restartCount: 2 };

  it.each([
    [{ ...base, phase: "stopped", connection: "disconnected" }, "disconnected", undefined],
    [{ ...base, phase: "starting", connection: "disconnected" }, "starting", undefined],
    [{ ...base, phase: "restarting", connection: "disconnected" }, "reconnecting", "sidecar_restarting"],
    [
      { ...base, phase: "failed", connection: "disconnected", reason: "protocol_version" },
      "failed",
      "protocol_version",
    ],
    [{ ...base, phase: "failed", connection: "disconnected" }, "failed", "sidecar_failed"],
    [{ ...base, connection: "connected", connectedAt: 5 }, "connected", undefined],
    [{ ...base, connection: "connecting" }, "starting", "connecting"],
    [{ ...base, connection: "reconnecting" }, "reconnecting", "link_lost"],
    [{ ...base, connection: "disconnected" }, "reconnecting", "link_lost"],
    [{ ...base, connection: "pairing" }, "degraded", "pairing"],
    [{ ...base, connection: "logged_out", reason: "not_paired" }, "degraded", "not_paired"],
    [{ ...base, connection: "logged_out" }, "degraded", "logged_out"],
    [{ ...base, connection: "failed" }, "failed", "connection_failed"],
  ] as const)("maps %j to %s (%s) and passes the health schema", (snapshot, status, reason) => {
    const health = whatsappNativeRuntimeHealth(snapshot);

    expect(health.status).toBe(status);
    expect(health.reason).toBe(reason);
    expect(health.reconnectCount).toBe(2);
    expect(NativeChannelRuntimeHealthSchema.safeParse(health).success).toBe(true);
  });

  it("never copies the sidecar's free text into the reason", () => {
    const health = whatsappNativeRuntimeHealth({
      ...base,
      connection: "reconnecting",
      reason: "Connection closed by 5511900000001 at 10:32",
    });

    expect(health.reason).toBe("link_lost");
  });

  it("reads a connected line with a message the backend refused for good as degraded, ingress_refused", () => {
    const refused = whatsappNativeRuntimeHealth({ ...base, connectedAt: 10 }, { code: "INTERNAL", at: 30 });

    expect(refused).toMatchObject({ status: "degraded", reason: "ingress_refused", reconnectCount: 2 });
    expect(NativeChannelRuntimeHealthSchema.safeParse(refused).success).toBe(true);
    // A link problem still wins: the refusal says nothing about a line that is not connected.
    expect(whatsappNativeRuntimeHealth({ ...base, connection: "pairing" }, { code: "INTERNAL", at: 30 })).toMatchObject(
      {
        status: "degraded",
        reason: "pairing",
      },
    );
    expect(whatsappNativeRuntimeHealth({ ...base, connectedAt: 10 }).status).toBe("connected");
  });

  it("a connected line with held messages stays connected and carries the count and the reasons (WA-6)", () => {
    const held = {
      count: 3,
      oldestHeldAt: 5,
      lastHeldAt: 30,
      reasons: [
        { reason: "native_media_unsupported", count: 2 },
        { reason: "ingress_failed", count: 1 },
      ],
    };
    const health = whatsappNativeRuntimeHealth({ ...base, connectedAt: 10 }, undefined, held);
    expect(health).toMatchObject({ status: "connected", held });
    expect(NativeChannelRuntimeHealthSchema.safeParse(health).success).toBe(true);
    // Nothing held: no field at all.
    expect(
      whatsappNativeRuntimeHealth({ ...base, connectedAt: 10 }, undefined, { count: 0, reasons: [] }),
    ).not.toHaveProperty("held");
    // Held messages are reported in other states too.
    expect(whatsappNativeRuntimeHealth({ ...base, connection: "reconnecting" }, undefined, held)).toMatchObject({
      status: "reconnecting",
      held: { count: 3 },
    });
  });

  it("carries the connection time and the last event time", () => {
    const health = whatsappNativeRuntimeHealth({ ...base, connectedAt: 10, lastEventAt: 20 });

    expect(health).toMatchObject({ connectedAt: 10, lastPongAt: 20 });
  });
});

describe("pairing controls on the runtime (B2)", () => {
  it("exposes the pairing actions, sweeps stale secrets once per process and removes an open one on stop", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ravi-wa-driver-pairing-"));
    try {
      writePairingSecret(stateDir, "main", "STALE-ONE");
      writePairingSecret(stateDir, "other", "STALE-TWO");
      const first = new FakeWhatsAppTransport({ now: () => 2_000, initialConnection: "disconnected" });
      const driver = createWhatsAppNativeChannelDriver({ createTransport: () => first, stateDir });
      const runtime = (await driver.createRuntime({
        channel: { name: "main", provider: "whatsapp" },
        host: lease.host,
      })) as NativeChannelDriverRuntime;

      expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
      expect(existsSync(pairingDirFor(stateDir, "other"))).toBe(false);
      expect(runtime.controls?.supports("whatsapp.pair.start")).toBe(true);
      expect(runtime.controls?.supports("whatsapp.logout")).toBe(true);
      expect(runtime.controls?.supports("whatsapp.group.promote")).toBe(false);

      await runtime.start();
      const started = await runtime.controls?.handle({
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        requestId: "r1",
        channel: "main",
        action: "whatsapp.pair.start",
        args: {},
        actor: { kind: "operator", source: "local-cli" },
        requestedAt: "2026-12-01T00:00:00.000Z",
      });
      expect(started?.ok).toBe(true);
      await first.emit("pairing.qr", { code: "OPEN-WINDOW-SECRET", expiresAt: Date.now() + 60_000 });
      expect(existsSync(pairingSecretPathFor(stateDir, "main"))).toBe(true);

      // A second runtime in the same process must not sweep the first one's open window.
      const second = new FakeWhatsAppTransport({ now: () => 2_000 });
      const driver2 = createWhatsAppNativeChannelDriver({ createTransport: () => second, stateDir });
      await driver2.createRuntime({ channel: { name: "other", provider: "whatsapp" }, host: lease.host });
      expect(existsSync(pairingSecretPathFor(stateDir, "main"))).toBe(true);

      await runtime.stop();
      expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
