import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbListShadowObservations } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  buildShadowReport,
  recordShadowObservation,
  resetShadowHmacKeyCache,
  resetShadowPruneClock,
  shadowMessageKey,
} from "../shadow.js";
import { createWhatsAppInboundHandler } from "./inbound.js";
import { StoreShadowSink } from "./shadow-sink.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

const DM = "5511900000002@s.whatsapp.net";
const LID = "100000000000002@lid";
const GROUP = "120363000000000001@g.us";
const NOW = 5_000_000;

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat: DM,
    messageId: "3EB0A1B2C3D4",
    timestamp: 1_796_070_099_000,
    sender: { jid: DM },
    isGroup: false,
    isFromMe: false,
    addressingMode: "pn",
    pushName: "Contact Two",
    ingestMode: "realtime",
    body: { type: "text", text: "segredo da conversa" },
    ...overrides,
  };
}

let stateDir: string | null = null;

async function nativeHandler() {
  const fake = new FakeWhatsAppTransport({ now: () => NOW });
  fake.onEvent(
    createWhatsAppInboundHandler({
      instance: "main",
      accountId: "luis",
      now: () => NOW,
      mode: () => "shadow",
      shadowSink: new StoreShadowSink(),
    }),
  );
  await fake.start();
  return fake;
}

describe("the durable shadow sink of the native driver", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-wa-shadow-sink-");
    resetShadowHmacKeyCache();
    resetShadowPruneClock();
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("stores a DM under a key without the instance name, accepts after the store, and keeps no text", async () => {
    const fake = await nativeHandler();
    expect(await fake.emit("message", message())).toEqual({ status: "accepted" });
    const rows = dbListShadowObservations("luis", 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      account: "luis",
      source: "native",
      messageKey: shadowMessageKey("luis", "5511900000002", "3EB0A1B2C3D4"),
    });
    expect(rows[0]!.messageKey).not.toContain("main");
    const fingerprint = JSON.parse(rows[0]!.fingerprintJson);
    expect(fingerprint).toMatchObject({
      chat: "5511900000002",
      sender: "5511900000002",
      isGroup: false,
      senderLid: false,
      kind: "text",
      fromMe: false,
      history: false,
    });
    expect(rows[0]!.fingerprintJson).not.toContain("segredo");
    expect(fingerprint.textHash).toMatch(/^[0-9a-f]{32}$/);
  });

  it("a redelivery is accepted again and stores nothing new", async () => {
    const fake = await nativeHandler();
    await fake.emit("message", message());
    expect(await fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(dbListShadowObservations("luis", 0)).toHaveLength(1);
  });

  it("records a voice note as audio, the kind the Omni side reports", async () => {
    const fake = await nativeHandler();
    await fake.emit(
      "message",
      message({
        messageId: "VN1",
        body: { type: "media", kind: "voice", mimeType: "audio/ogg", fileLength: 4096, mediaRef: "r" },
      }),
    );
    const row = dbListShadowObservations("luis", 0).find((r) => r.messageKey.endsWith(":VN1"));
    expect(JSON.parse(row!.fingerprintJson)).toMatchObject({ kind: "media", mediaKind: "audio" });
  });

  it("stores a group message with a LID sender, marks history apart, and holds when the store is unavailable", async () => {
    const fake = await nativeHandler();
    await fake.emit(
      "message",
      message({ chat: GROUP, isGroup: true, messageId: "G1", sender: { jid: LID, lid: LID, pn: DM } }),
    );
    await fake.emit("message", message({ messageId: "H1", ingestMode: "history_sync" }));
    const byId = new Map(
      dbListShadowObservations("luis", 0).map((row) => [row.messageKey, JSON.parse(row.fingerprintJson)]),
    );
    expect(byId.get(shadowMessageKey("luis", "120363000000000001@g.us", "G1"))).toMatchObject({
      isGroup: true,
      senderLid: true,
      sender: "5511900000002",
    });
    expect(byId.get(shadowMessageKey("luis", "5511900000002", "H1"))).toMatchObject({ history: true });

    const broken = new FakeWhatsAppTransport({ now: () => NOW });
    broken.onEvent(
      createWhatsAppInboundHandler({
        instance: "main",
        accountId: "luis",
        mode: () => "shadow",
        shadowSink: {
          record: () => {
            throw new Error("store down");
          },
        },
      }),
    );
    await broken.start();
    expect(await broken.emit("message", message({ messageId: "X" }))).toEqual({
      status: "retry",
      reason: "shadow_record_failed",
    });
  });

  it("the report matches a native observation with the reference side that recorded the same message", async () => {
    const fake = await nativeHandler();
    await fake.emit("message", message());
    const native = JSON.parse(dbListShadowObservations("luis", 0)[0]!.fingerprintJson);
    recordShadowObservation(
      {
        account: "luis",
        source: "reference",
        messageKey: shadowMessageKey("luis", "5511900000002", "3EB0A1B2C3D4"),
        fingerprint: native,
        observedAt: NOW,
      },
      NOW,
    );
    const report = buildShadowReport("luis", { now: NOW + 5 * 60_000, minMessages: 1, minGroups: 0 });
    expect(report.counts).toMatchObject({ matched: 1, identical: 1, divergent: 0, onlyNative: 0, onlyReference: 0 });
    expect(report.verdict).toBe("PASSA");
  });
});
