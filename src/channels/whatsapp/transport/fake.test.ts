import { describe, expect, it } from "bun:test";
import { FakeWhatsAppTransport } from "./fake.js";
import { acceptEvent, rejectEventByPolicy, retryEvent, WhatsAppTransportError } from "./port.js";

const CHAT_A = "5511900000001@s.whatsapp.net";
const CHAT_B = "5511900000002@s.whatsapp.net";

async function started(options: ConstructorParameters<typeof FakeWhatsAppTransport>[0] = {}) {
  const fake = new FakeWhatsAppTransport({ now: () => 1_000, ...options });
  await fake.start();
  return fake;
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("FakeWhatsAppTransport", () => {
  it("starts connected and reports it in the snapshot", async () => {
    const fake = await started();

    expect(fake.snapshot()).toMatchObject({
      phase: "running",
      connection: "connected",
      connectedAt: 1_000,
      restartCount: 0,
    });
  });

  it("sends a text once for the same clientId and returns the same result", async () => {
    const fake = await started();

    const first = await fake.sendText({ to: CHAT_A, text: "oi", clientId: "c1" });
    const again = await fake.sendText({ to: CHAT_A, text: "oi", clientId: "c1" });

    expect(again).toEqual(first);
    expect(fake.sent).toHaveLength(1);
    expect(fake.calls.filter((call) => call.op === "sendText")).toHaveLength(2);
  });

  it("runs chat-ordered requests one at a time per chat, in call order, and other chats in parallel", async () => {
    const fake = await started();
    const slow = fake.holdNext("sendText");
    const order: string[] = [];

    const a1 = fake.sendText({ to: CHAT_A, text: "1", clientId: "a1" }).then(() => order.push("a1"));
    const a2 = fake.sendText({ to: CHAT_A, text: "2", clientId: "a2" }).then(() => order.push("a2"));
    const b1 = fake.sendText({ to: CHAT_B, text: "b", clientId: "b1" }).then(() => order.push("b1"));
    await settle();

    // a1 is held, so a2 waits behind it; chat B is not blocked by chat A.
    expect(order).toEqual(["b1"]);
    slow.release();
    await Promise.all([a1, a2, b1]);

    expect(order).toEqual(["b1", "a1", "a2"]);
    expect(fake.sent.map((entry) => (entry.args as { clientId: string }).clientId)).toEqual(["b1", "a1", "a2"]);
  });

  it("treats the same chat in another device form as the same queue", async () => {
    const fake = await started();
    const slow = fake.holdNext("sendText");
    const order: string[] = [];

    const first = fake.sendText({ to: "5511900000001:12@s.whatsapp.net", text: "1" }).then(() => order.push("first"));
    const second = fake.sendText({ to: CHAT_A, text: "2" }).then(() => order.push("second"));
    await settle();
    expect(order).toEqual([]);
    slow.release();
    await Promise.all([first, second]);

    expect(order).toEqual(["first", "second"]);
  });

  it("answers rate_limited, retryable, when a chat has too many requests in flight", async () => {
    const fake = await started({ maxQueuePerChat: 2 });
    const slow = fake.holdNext("sendText");
    const inFlight = [
      fake.sendText({ to: CHAT_A, text: "1", clientId: "q1" }),
      fake.sendText({ to: CHAT_A, text: "2", clientId: "q2" }),
    ];

    const error = await fake.sendText({ to: CHAT_A, text: "3", clientId: "q3" }).catch((e) => e);
    expect(error).toBeInstanceOf(WhatsAppTransportError);
    expect(error).toMatchObject({ code: "rate_limited", retryable: true });

    slow.release();
    await Promise.all(inFlight);
    // The refused text was not sent; a retry with the same clientId goes through.
    expect(fake.sent.map((entry) => (entry.args as { clientId: string }).clientId)).toEqual(["q1", "q2"]);
    await fake.sendText({ to: CHAT_A, text: "3", clientId: "q3" });
    expect(fake.sent).toHaveLength(3);
  });

  it("forgets which clientIds were sent when the process crashes, like the sidecar does", async () => {
    const fake = await started();
    await fake.sendText({ to: CHAT_A, text: "1", clientId: "same" });
    await fake.sendText({ to: CHAT_A, text: "1", clientId: "same" });
    expect(fake.sent).toHaveLength(1);

    fake.crash();
    fake.recover();
    await fake.sendText({ to: CHAT_A, text: "1", clientId: "same" });

    expect(fake.sent).toHaveLength(2);
  });

  it("fails the scripted number of requests and then recovers", async () => {
    const fake = await started();
    fake.failNext("sendText", new WhatsAppTransportError("rate_limited", "slow down", true), 2);

    await expect(fake.sendText({ to: CHAT_A, text: "x", clientId: "c" })).rejects.toMatchObject({
      code: "rate_limited",
    });
    await expect(fake.sendText({ to: CHAT_A, text: "x", clientId: "c" })).rejects.toMatchObject({
      code: "rate_limited",
    });
    await expect(fake.sendText({ to: CHAT_A, text: "x", clientId: "c" })).resolves.toMatchObject({
      messageId: expect.any(String),
    });
    expect(fake.sent).toHaveLength(1);
  });

  it("refuses requests while stopped or restarting, with a retryable error", async () => {
    const fake = await started();
    fake.crash();

    await expect(fake.status()).rejects.toMatchObject({ code: "transport_unavailable", retryable: true });
    expect(fake.snapshot()).toMatchObject({ phase: "restarting", restartCount: 1 });

    fake.recover();
    await expect(fake.status()).resolves.toMatchObject({ state: "connected" });

    await fake.stop();
    await expect(fake.status()).rejects.toMatchObject({ code: "transport_unavailable" });
  });
});

describe("FakeWhatsAppTransport events and acks", () => {
  const message = { chat: CHAT_A, messageId: "M1" };

  it("answers retry when nobody handles an event that needs an ack", async () => {
    const fake = await started();

    expect(await fake.emit("message", message)).toEqual(retryEvent("no_handler"));
  });

  it("answers accepted when a handler explicitly accepts", async () => {
    const fake = await started();
    fake.onEvent(() => acceptEvent());

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
  });

  it("answers retry, not accepted, when every handler abstains", async () => {
    const fake = await started();
    fake.onEvent(() => undefined);

    expect(await fake.emit("message", message)).toEqual(retryEvent("no_handler"));
  });

  it("answers retry, never rejected, when the handler throws", async () => {
    const fake = await started();
    fake.onEvent(() => {
      throw new Error("nats is down");
    });

    expect(await fake.emit("message", message)).toEqual(retryEvent("handler_error"));
  });

  it("answers rejected only for an explicit policy refusal", async () => {
    const fake = await started();
    fake.onEvent(() => rejectEventByPolicy("blocked sender"));

    expect(await fake.emit("message", message)).toEqual({ status: "rejected", reason: "blocked sender" });
  });

  it("does not need an ack for presence and receipts", async () => {
    const fake = await started();
    const seen: string[] = [];
    fake.onEvent((event) => {
      seen.push(`${event.name}:${event.ack}`);
    });

    await fake.emit("presence", { chat: CHAT_A });
    await fake.emit("receipt", { chat: CHAT_A });

    expect(seen).toEqual(["presence:false", "receipt:false"]);
    expect(fake.ackOutcomes).toHaveLength(0);
  });

  it("stops delivering to a handler once it unregisters", async () => {
    const fake = await started();
    const seen: string[] = [];
    const off = fake.onEvent((event) => {
      seen.push(event.eventId);
    });

    await fake.emit("message", message);
    off();
    const outcome = await fake.emit("message", message);

    expect(seen).toHaveLength(1);
    expect(outcome).toEqual(retryEvent("no_handler"));
  });
});

describe("FakeWhatsAppTransport sendMedia refuses what the real sidecar refuses", () => {
  const ok = { to: CHAT_A, path: "/srv/out/file", mimeType: "image/png" };

  it("takes the arguments the sidecar accepts for each kind", async () => {
    const fake = await started();

    await fake.sendMedia({ ...ok, kind: "image", caption: "legenda" });
    await fake.sendMedia({ ...ok, kind: "video", mimeType: "video/mp4", caption: "legenda" });
    await fake.sendMedia({ ...ok, kind: "audio", mimeType: "audio/mpeg" });
    await fake.sendMedia({ ...ok, kind: "voice", mimeType: "audio/ogg" });
    await fake.sendMedia({ ...ok, kind: "sticker", mimeType: "image/webp" });
    await fake.sendMedia({ ...ok, kind: "document", mimeType: "application/pdf", caption: "c", fileName: "a.pdf" });

    expect(fake.sent).toHaveLength(6);
  });

  it.each([
    ["a file name on an image", { kind: "image", fileName: "foto.png" }],
    ["a file name on a video", { kind: "video", fileName: "clip.mp4" }],
    ["a file name on an audio", { kind: "audio", fileName: "a.mp3" }],
    ["a file name on a voice note", { kind: "voice", fileName: "a.ogg" }],
    ["a caption on an audio", { kind: "audio", caption: "legenda" }],
    ["a caption on a voice note", { kind: "voice", caption: "legenda" }],
    ["a caption on a sticker", { kind: "sticker", caption: "legenda" }],
    ["a relative path", { kind: "image", path: "foto.png" }],
    ["a malformed mime type", { kind: "image", mimeType: "png" }],
    ["an unknown kind", { kind: "gif" }],
  ])("answers invalid_args, final and unsent, for %s", async (_name, overrides) => {
    const fake = await started();

    const error = await fake
      .sendMedia({ ...ok, ...overrides } as Parameters<typeof fake.sendMedia>[0])
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(WhatsAppTransportError);
    expect(error).toMatchObject({ code: "invalid_args", retryable: false });
    expect(fake.sent).toHaveLength(0);
  });
});
