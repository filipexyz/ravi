import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { hashShadowText, shadowMessageKey } from "../channels/shadow.js";
import { dbListShadowObservations } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";

const actualRouterIndexModule = await import("../router/index.js");
const actualContactsModule = { ...(await import("../contacts.js")) };
const actualSessionStreamModule = await import("./session-stream.js");
// Cópia: o namespace é mutado in-place por mock.module.
const actualNatsModule = { ...(await import("../nats.js")) };
const { logger } = await import("../utils/logger.js");

const publishCalls: Array<[string, Record<string, unknown>]> = [];
const warnCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const infoCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const debugCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const errorCalls: Array<[string, Record<string, unknown> | undefined]> = [];

let configValue = {
  instanceToAccount: {} as Record<string, string>,
  instances: {} as Record<string, Record<string, unknown>>,
  agents: {},
  routes: [],
  defaultAgent: "main",
  defaultDmScope: "per-peer",
  accountAgents: {},
  ignoredOmniInstanceIds: [] as string[],
};

const publishMock = mock(async (topic: string, payload: Record<string, unknown>) => {
  publishCalls.push([topic, payload]);
});

mock.module("../nats.js", () => ({
  getNats: () => {
    throw new Error("not used in this test");
  },
  isExplicitConnect: () => false,
  publish: publishMock,
  nats: {
    emit: mock(async () => {}),
    subscribe: async function* () {},
    close: mock(async () => {}),
  },
}));

mock.module("./session-stream.js", () => ({
  ...actualSessionStreamModule,
  publishSessionPrompt: mock(async () => {}),
}));

mock.module("../slash/index.js", () => ({
  handleSlashCommand: mock(async () => false),
}));

mock.module("../router/index.js", () => ({
  ...actualRouterIndexModule,
  expandHome: (cwd: string) => cwd,
  resolveRoute: () => null,
}));

mock.module("../config-store.js", () => ({
  configStore: {
    getConfig: () => configValue,
  },
}));

mock.module("../contacts.js", () => ({
  ...actualContactsModule,
  isContactAllowedForAgent: () => true,
  saveAccountPending: () => false,
  getContactName: () => undefined,
  getContact: () => null,
}));

const capturedLogger = {
  info: (message: string, meta?: Record<string, unknown>) => {
    infoCalls.push([message, meta]);
  },
  error: (message: string, meta?: Record<string, unknown>) => {
    errorCalls.push([message, meta]);
  },
  warn: (message: string, meta?: Record<string, unknown>) => {
    warnCalls.push([message, meta]);
  },
  debug: (message: string, meta?: Record<string, unknown>) => {
    debugCalls.push([message, meta]);
  },
};

const loggerChildSpy = spyOn(logger, "child").mockImplementation(() => capturedLogger as never);

// Spread the real module: a partial mock leaks to later files in the same process and breaks any import
// of an export it left out (MAX_MEDIA_BYTES broke the CLI registry in src/permissions tests).
const actualMediaModule = { ...(await import("../utils/media.js")) };
mock.module("../utils/media.js", () => ({
  ...actualMediaModule,
  fetchCachedOmniMedia: mock(async () => null),
  fetchOmniMedia: mock(async () => null),
  saveToAgentAttachments: mock(async () => null),
  MAX_AUDIO_BYTES: 16 * 1024 * 1024,
}));

mock.module("../transcribe/openai.js", () => ({
  transcribeAudio: mock(async () => ""),
}));

const { OmniConsumer } = await import("./consumer.js");

afterAll(() => {
  loggerChildSpy.mockRestore();
  mock.restore();
  // mock.restore() não desfaz mock.module: sem isso o `nats` fake vaza para
  // outros arquivos, e um spyOn(nats, "emit") + mockRestore() posterior zera o
  // mock() de emit (passa a retornar undefined e quebra `nats.emit(...).catch`).
  mock.module("../nats.js", () => actualNatsModule);
  // Same for contacts: a later file reading getContact() would get null.
  mock.module("../contacts.js", () => actualContactsModule);
});

function makeEvent(instanceId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `evt-${instanceId}`,
    type: "message.received",
    payload: {
      externalId: "msg-1",
      chatId: "5511999999999@s.whatsapp.net",
      from: "5511999999999@s.whatsapp.net",
      content: { type: "text", text: "segredo da conversa" },
      ...overrides,
    },
    metadata: { instanceId, channelType: "whatsapp-baileys" },
    timestamp: Date.now(),
  };
}

function registeredAccount(channels: Record<string, Record<string, unknown>>) {
  configValue = {
    ...configValue,
    instanceToAccount: { "luis-instance": "luis" },
    instances: { luis: { name: "luis", channel: "whatsapp", dmPolicy: "open", groupPolicy: "open", enabled: true } },
    channels,
  } as typeof configValue;
}

async function receive(event = makeEvent("luis-instance"), metadata: Record<string, unknown> = {}) {
  const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");
  // Past the hook the consumer needs the whole pipeline, which this harness does not mock: only the hook matters.
  await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.luis-instance", {
    ...event,
    metadata: { ...event.metadata, ...metadata },
  }).catch(() => {});
}

const shadowRow = { luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "shadow" } };

describe("OmniConsumer as the shadow reference observer", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-omni-shadow-reference-");
    configValue = {
      instanceToAccount: {},
      instances: {},
      agents: {},
      routes: [],
      defaultAgent: "main",
      defaultDmScope: "per-peer",
      accountAgents: {},
      ignoredOmniInstanceIds: [],
    };
    publishCalls.length = 0;
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("records what it saw for an account whose native row is in shadow, keyed like the native side", async () => {
    registeredAccount(shadowRow);

    await receive();

    const rows = dbListShadowObservations("luis", 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "reference",
      messageKey: shadowMessageKey("luis", "5511999999999", "msg-1"),
    });
    const fingerprint = JSON.parse(rows[0]!.fingerprintJson);
    expect(fingerprint).toMatchObject({
      chat: "5511999999999",
      sender: "5511999999999",
      isGroup: false,
      senderLid: false,
      kind: "text",
      fromMe: false,
      history: false,
    });
    expect(fingerprint.textHash).toBe(hashShadowText("segredo da conversa"));
    expect(rows[0]!.fingerprintJson).not.toContain("segredo");
  });

  it("hashes the text as the event carried it, before the mention rewrite", async () => {
    registeredAccount(shadowRow);
    const text = "oi @5511988887777";
    await receive(
      makeEvent("luis-instance", {
        externalId: "msg-2",
        content: { type: "text", text },
        rawPayload: { mentionedContacts: [{ jid: "5511988887777@s.whatsapp.net", name: "Ana" }] },
      }),
    );
    const row = dbListShadowObservations("luis", 0).find((r) => r.messageKey.endsWith(":msg-2"));
    expect(JSON.parse(row!.fingerprintJson).textHash).toBe(hashShadowText(text));
  });

  it("records nothing for an active row (the gate discards first), a row of another provider, or no row", async () => {
    const rows: Array<Record<string, Record<string, unknown>>> = [
      { luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "active" } },
      { luis: { name: "luis", provider: "telegram", enabled: true, mode: "shadow" } },
      {},
    ];
    for (const channels of rows) {
      registeredAccount(channels);
      await receive();
    }
    expect(dbListShadowObservations("luis", 0)).toEqual([]);
  });

  it("does not record the native bridge's own event, an edit, or a reaction", async () => {
    registeredAccount(shadowRow);
    await receive(makeEvent("luis-instance"), { nativeBridge: true });
    await receive(
      makeEvent("luis-instance", {
        externalId: "msg-3",
        content: { type: "text", text: "editado" },
        rawPayload: { isEdited: true, editedMessageId: "msg-1" },
      }),
    );
    await receive(makeEvent("luis-instance", { externalId: "msg-4", content: { type: "reaction", text: "👍" } }));
    expect(dbListShadowObservations("luis", 0)).toEqual([]);
  });

  it("carries the group flag, the group as the chat, a LID sender, the echo flag and the quote", async () => {
    registeredAccount(shadowRow);
    await receive(
      makeEvent("luis-instance", {
        externalId: "msg-6",
        chatId: "120363000000000001@g.us",
        from: "100000000000002@lid",
        replyToId: "q9",
        rawPayload: { isFromMe: true },
      }),
    );
    const row = dbListShadowObservations("luis", 0).find((r) => r.messageKey.endsWith(":msg-6"));
    expect(row?.messageKey).toBe(shadowMessageKey("luis", "120363000000000001@g.us", "msg-6"));
    expect(JSON.parse(row!.fingerprintJson)).toMatchObject({
      chat: "120363000000000001@g.us",
      isGroup: true,
      senderLid: true,
      fromMe: true,
      quotedId: "q9",
    });
  });

  it("marks a history-sync delivery as history", async () => {
    registeredAccount(shadowRow);
    await receive(makeEvent("luis-instance", { externalId: "msg-5" }), { ingestMode: "history-sync" });
    const row = dbListShadowObservations("luis", 0).find((r) => r.messageKey.endsWith(":msg-5"));
    expect(JSON.parse(row!.fingerprintJson).history).toBe(true);
  });
});
