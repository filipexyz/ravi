import { describe, expect, it } from "bun:test";
import type { ChannelConfig } from "../../router/router-db.js";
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
  whatsappNativeRuntimeHealth,
  WHATSAPP_NATIVE_DRIVER_ID,
} from "./driver.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import { rejectEventByPolicy, WhatsAppTransportError, type WhatsAppTransportSnapshot } from "./transport/port.js";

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

async function runtimeFor(fake = new FakeWhatsAppTransport({ now: () => 2_000 }), name = "main") {
  const driver = createWhatsAppNativeChannelDriver({ createTransport: () => fake });
  const runtime = await driver.createRuntime({
    channel: { name, provider: "whatsapp" },
    host: lease.host,
  });
  return { driver, runtime: runtime as NativeChannelDriverRuntime, fake };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("whatsapp native channel driver", () => {
  it("declares text delivery and presence, and no inbound until 1a-ii", () => {
    const driver = createWhatsAppNativeChannelDriver({ createTransport: () => new FakeWhatsAppTransport() });

    expect(driver.descriptor).toEqual({
      protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
      schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
      driverId: WHATSAPP_NATIVE_DRIVER_ID,
      provider: "whatsapp",
      capabilities: ["text_delivery", "presence"],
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
    expect(manager.actionDeliveries()).toHaveLength(0);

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

  it("throws a typed retryable error on queue_full and a retry sends the same clientId without loss", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();
    fake.failNext("sendText", new WhatsAppTransportError("queue_full", "the per-chat send queue is full", true));
    const request = { sessionName: "s", idempotencyKey: "out-9", target: target(), text: "importante" };

    const error = await runtime.delivery!.deliverText(request).catch((e) => e);
    expect(error).toBeInstanceOf(WhatsAppTransportError);
    expect(error).toMatchObject({ code: "queue_full", retryable: true });
    expect(fake.sent).toHaveLength(0);

    await runtime.delivery!.deliverText(request);
    expect(fake.sent).toHaveLength(1);
    expect(
      fake.calls.filter((call) => call.op === "sendText").map((call) => (call.args as { clientId: string }).clientId),
    ).toEqual(["out-9", "out-9"]);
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

describe("whatsapp inbound before slice 1a-ii", () => {
  it("answers retry to every event that needs an ack, so nothing is accepted or lost", async () => {
    const { runtime, fake } = await runtimeFor();
    await runtime.start();

    expect(await fake.emit("message", { chat: CHAT })).toEqual({ status: "retry", reason: "inbound_not_enabled" });
    expect(await fake.emit("undecryptable", { chat: CHAT })).toEqual({
      status: "retry",
      reason: "inbound_not_enabled",
    });
    expect(await fake.emit("presence", { chat: CHAT })).toEqual({ status: "accepted" });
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

  it("carries the connection time and the last event time", () => {
    const health = whatsappNativeRuntimeHealth({ ...base, connectedAt: 10, lastEventAt: 20 });

    expect(health).toMatchObject({ connectedAt: 10, lastPongAt: 20 });
  });
});
