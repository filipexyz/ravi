import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { MessageMetadata } from "../router/router-db.js";
import type { RouteConfig } from "../router/types.js";

const actualRouterDbModule = await import("../router/router-db.js");
const actualRouterIndexModule = await import("../router/index.js");
const actualRouterSessionsModule = await import("../router/sessions.js");
const actualSessionStreamModule = await import("./session-stream.js");
// Cópia: o namespace é mutado in-place por mock.module.
const actualContactsModule = { ...(await import("../contacts.js")) };
const actualNatsModule = { ...(await import("../nats.js")) };
const actualDbSaveMessageMeta = actualRouterDbModule.dbSaveMessageMeta;
const actualDbGetMessageMeta = actualRouterDbModule.dbGetMessageMeta;
const actualDbUpsertChat = actualRouterDbModule.dbUpsertChat;
const actualDbCanonicalizeDmChatForContact = actualRouterDbModule.dbCanonicalizeDmChatForContact;
const actualDbContactDmNormalizedChatId = actualRouterDbModule.dbContactDmNormalizedChatId;
const actualDbUpsertChatMessage = actualRouterDbModule.dbUpsertChatMessage;
const actualDbUpsertChatParticipant = actualRouterDbModule.dbUpsertChatParticipant;
const actualDbUpsertSessionParticipant = actualRouterDbModule.dbUpsertSessionParticipant;
const actualGetOrCreateSession = actualRouterSessionsModule.getOrCreateSession;

const promptCalls: Array<[string, Record<string, unknown>]> = [];
let publishSessionPromptError: Error | null = null;
const chatMessageCalls: Array<Parameters<typeof actualDbUpsertChatMessage>[0]> = [];
const chatParticipantCalls: Array<Parameters<typeof actualDbUpsertChatParticipant>[0]> = [];
const sessionParticipantCalls: Array<Parameters<typeof actualDbUpsertSessionParticipant>[0]> = [];
const messageMetaSaveCalls: Array<[string, string, Record<string, unknown>]> = [];
const agentPlatformIdentityCalls: Array<Record<string, unknown>> = [];
const ensureContactFromInboundCalls: Array<Record<string, unknown>> = [];
const platformIdentityByUser = new Map<string, Record<string, unknown>>();
const platformIdentityByLookup = new Map<string, Record<string, unknown>>();
const agentPlatformIdentityByUser = new Map<string, Record<string, unknown>>();
const contactByRef = new Map<string, Record<string, unknown>>();
const messageMetaById = new Map<string, MessageMetadata>();
const recordInboundCalls: string[] = [];
const channelMessageTraceCalls: Array<Record<string, unknown>> = [];
const fetchCachedOmniMediaMock = mock(async () => null as Buffer | null);
const fetchOmniMediaMock = mock(async () => null as Buffer | null);
const saveToAgentAttachmentsMock = mock(async () => null as string | null);
const transcribeAudioMock = mock(async () => ({ text: "" }));
const handleSlashCommandMock = mock(async (_input: Record<string, unknown>) => false);
let stateDir: string | null = null;
let agentCwd = "/tmp/ravi-agent";
let contactIntakeMode: "off" | "discovered" | "pending" = "off";
let routeResult: Record<string, unknown> | null = null;
let configuredAgentMode: "active" | "sentinel" = "active";
let configuredRoutes: RouteConfig[] = [];
let useAccountAgentFallback = true;
const commitMatchedRouteCalls: Array<{
  matched: { agentId: string; sessionKey: string; route?: { pattern?: string; session?: string } };
  params: { phone: string };
}> = [];

function defaultRouteResult(): Record<string, unknown> {
  return {
    sessionKey: "agent:main:whatsapp:main:group:120363424772797713",
    sessionName: "dev",
    dmScope: "main",
    route: { pattern: "group:120363424772797713", priority: 0, session: "dev" },
    agent: {
      id: "main",
      cwd: agentCwd,
      mode: configuredAgentMode,
    },
  };
}

function platformIdentityLookupKey(input: {
  channel?: string | null;
  instanceId?: string | null;
  platformUserId: string;
}) {
  return `${input.channel ?? ""}:${input.instanceId ?? ""}:${input.platformUserId}`;
}

mock.module("../nats.js", () => ({
  getNats: () => {
    throw new Error("not used in this test");
  },
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  nats: {
    emit: mock(async () => {}),
    subscribe: async function* () {},
    close: mock(async () => {}),
  },
}));

mock.module("./session-stream.js", () => ({
  ...actualSessionStreamModule,
  publishSessionPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
    if (publishSessionPromptError) throw publishSessionPromptError;
    promptCalls.push([sessionName, payload]);
  }),
}));

mock.module("../slash/index.js", () => ({
  handleSlashCommand: handleSlashCommandMock,
}));

// Note: we intentionally do NOT override `matchRoute` here. Overriding a
// re-exported symbol in `../router/index.js` leaks into direct imports
// from `../router/resolver.js` (a bun quirk where the live binding is
// mutated in place), which would break `resolver.test.ts`. Instead we
// fix the config so the real `matchRoute` returns a valid match, and
// only override `commitMatchedRoute` to inject the test's routeResult.
mock.module("../router/index.js", () => ({
  ...actualRouterIndexModule,
  expandHome: (cwd: string) => cwd,
  commitMatchedRoute: (
    matched: { agentId: string; sessionKey: string; route?: { pattern?: string; session?: string } },
    params: { phone: string },
  ) => {
    commitMatchedRouteCalls.push({ matched, params });
    return routeResult;
  },
}));

mock.module("../config-store.js", () => ({
  configStore: {
    getConfig: () => ({
      instanceToAccount: { "instance-1": "main" },
      instances: {
        main: {
          name: "main",
          agent: "main",
          enabled: true,
          groupPolicy: "open",
          dmPolicy: "open",
          contactIntakeMode,
        },
      },
      routes: configuredRoutes,
      agents: {
        main: {
          id: "main",
          cwd: agentCwd,
          dmScope: "main",
          mode: configuredAgentMode,
        },
        john: {
          id: "john",
          cwd: agentCwd,
          dmScope: "per-peer",
          mode: configuredAgentMode,
        },
      },
      defaultAgent: "main",
      defaultDmScope: "main",
      // When routeResult is null, the test wants to exercise the "no route"
      // fallback in the consumer. We mirror that by leaving accountAgents
      // empty so the real matchRoute hits its "no route for account, skip"
      // branch. When routeResult is set, accountAgents maps main→main so
      // matchRoute returns a valid match; commitMatchedRoute is then mocked
      // to inject the test's routeResult for downstream assertions.
      accountAgents: useAccountAgentFallback && routeResult ? { main: "main" } : {},
      ignoredOmniInstanceIds: [],
    }),
  },
}));

mock.module("../contacts.js", () => ({
  ...actualContactsModule,
  isContactAllowedForAgent: () => true,
  saveAccountPending: () => false,
  buildMentionedContactPromptContexts: mock((input: { mentions?: Array<{ id: string; displayName?: string }> }) =>
    (input.mentions ?? []).map((mention) => ({
      displayName: mention.displayName ?? "Contato mencionado",
      summaryLines: ["Contexto CRM de teste para a pessoa mencionada."],
    })),
  ),
  recordInbound: mock((contactRef: string) => {
    recordInboundCalls.push(contactRef);
  }),
  ensureContactFromInbound: mock((input: Record<string, unknown>) => {
    ensureContactFromInboundCalls.push(input);
    return {
      contact: {
        id: "contact_auto",
        phone: input.contactIdentity,
        name: input.displayName ?? null,
        status: input.intakeMode ?? "pending",
      },
      policy: {
        contactId: "contact_auto",
        status: input.intakeMode ?? "pending",
      },
      platformIdentity: {
        id: "pi_auto",
        ownerType: "contact",
        ownerId: "contact_auto",
        channel: input.channel,
        instanceId: input.instanceId,
        platformUserId: input.platformSenderId,
        normalizedPlatformUserId: input.contactIdentity,
        confidence: 1,
      },
      createdContact: true,
      createdPlatformIdentity: true,
      eventIds: [],
    };
  }),
  resolvePlatformIdentity: (input: { channel?: string | null; instanceId?: string | null; platformUserId: string }) =>
    platformIdentityByLookup.get(platformIdentityLookupKey(input)) ??
    platformIdentityByUser.get(input.platformUserId) ??
    null,
  resolveAgentPlatformIdentity: (input: { platformUserId: string }) =>
    agentPlatformIdentityByUser.get(input.platformUserId) ?? null,
  upsertAgentPlatformIdentity: mock((input: Record<string, unknown>) => {
    agentPlatformIdentityCalls.push(input);
    return {
      id: "pi_agent_connected",
      ownerType: "agent",
      ownerId: input.agentId,
      channel: input.channel,
      instanceId: input.instanceId,
      platformUserId: input.platformUserId,
      normalizedPlatformUserId: input.platformUserId,
      confidence: 1,
    };
  }),
  getContact: (identity: string) => contactByRef.get(identity) ?? { status: "allowed" },
  getContactName: (identity: string) => {
    if (identity === "group:120363424772797713") return "Ravi - Dev";
    if (identity === "5511947879044") return "Luis";
    return null;
  },
}));

mock.module("../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbSaveMessageMeta: mock((messageId: string, chatId: string, opts: Record<string, unknown>) => {
    messageMetaSaveCalls.push([messageId, chatId, opts]);
    return actualDbSaveMessageMeta(messageId, chatId, opts);
  }),
  dbGetMessageMeta: mock((messageId: string) => messageMetaById.get(messageId) ?? actualDbGetMessageMeta(messageId)),
  dbUpsertChat: mock((input: Parameters<typeof actualDbUpsertChat>[0]) => actualDbUpsertChat(input)),
  dbCanonicalizeDmChatForContact: mock((input: Parameters<typeof actualDbCanonicalizeDmChatForContact>[0]) =>
    actualDbCanonicalizeDmChatForContact(input),
  ),
  dbContactDmNormalizedChatId: actualDbContactDmNormalizedChatId,
  dbUpsertChatMessage: mock((input: Parameters<typeof actualDbUpsertChatMessage>[0]) => {
    chatMessageCalls.push(input);
    return actualDbUpsertChatMessage(input);
  }),
  dbUpsertChatParticipant: mock((input: Parameters<typeof actualDbUpsertChatParticipant>[0]) => {
    chatParticipantCalls.push(input);
    return actualDbUpsertChatParticipant(input);
  }),
  dbUpsertSessionParticipant: mock((input: Parameters<typeof actualDbUpsertSessionParticipant>[0]) => {
    sessionParticipantCalls.push(input);
    return actualDbUpsertSessionParticipant(input);
  }),
}));

mock.module("../session-trace/channel-trace.js", () => ({
  recordChannelMessageReceivedTrace: mock((input: Record<string, unknown>) => {
    channelMessageTraceCalls.push(input);
    return {};
  }),
  recordPresenceTrace: mock(() => ({})),
  recordRouteRejectedTrace: mock(() => ({})),
  recordRouteResolvedTrace: mock(() => ({})),
}));

mock.module("../session-trace/runtime-trace.js", () => ({
  recordRuntimeTraceEvent: mock(() => ({})),
}));

mock.module("../utils/media.js", () => ({
  fetchCachedOmniMedia: fetchCachedOmniMediaMock,
  fetchOmniMedia: fetchOmniMediaMock,
  saveToAgentAttachments: saveToAgentAttachmentsMock,
  MAX_AUDIO_BYTES: 16 * 1024 * 1024,
}));

mock.module("../transcribe/openai.js", () => ({
  transcribeAudio: transcribeAudioMock,
}));

const loggerChildSpy = spyOn(logger, "child").mockImplementation(
  () =>
    ({
      info: () => {},
      error: () => {},
      warn: () => {},
      debug: () => {},
    }) as never,
);

const { OmniConsumer } = await import("./consumer.js");

afterAll(() => {
  loggerChildSpy.mockRestore();
  mock.restore();
  // mock.restore() não desfaz mock.module: o getContact fake (fallback
  // { status: "allowed" } sem identities) vazava para outros arquivos.
  mock.module("../contacts.js", () => actualContactsModule);
  // Idem para nats: o `nats.emit` fake é um mock(); um spyOn(nats, "emit")
  // + mockRestore() posterior (ephemeral/runner.test.ts) zera a implementação
  // e emit passa a retornar undefined, quebrando `nats.emit(...).catch`.
  mock.module("../nats.js", () => actualNatsModule);
});

/**
 * Pipeline golden for the inbound WhatsApp path of the Omni consumer.
 *
 * Masked payloads (synthetic ids, no real message content) go through
 * `handleMessageEvent` / `handleReactionEvent` and everything the consumer
 * writes or publishes is snapshotted into `consumer-golden.json`. The snapshot
 * was captured from the code before the WhatsApp semantics were moved into
 * `src/channels/whatsapp/semantics/`; any later extraction must reproduce it
 * byte for byte. Regenerate on purpose with `RAVI_GOLDEN_WRITE=1`.
 */

const GOLDEN_URL = new URL("./consumer-golden.json", import.meta.url);
const FIXED_TS = 1_790_000_000_000;
let nowSpy: ReturnType<typeof spyOn> | null = null;

const goldenStore: Record<string, unknown> = {};
const writeMode = process.env.RAVI_GOLDEN_WRITE === "1";
const expectedGolden: Record<string, unknown> = writeMode ? {} : JSON.parse(readFileSync(GOLDEN_URL, "utf8"));

function scrub(value: unknown): unknown {
  const text = JSON.stringify(value, (key, v) => {
    if (typeof v === "number" && /(At|Ts|Timestamp|Time|Ms)$/.test(key)) return "<time>";
    return v;
  });
  const scrubbed = text
    .split(stateDir ?? "<no-state>")
    .join("<state>")
    .replace(/chat_[0-9a-f]{12,}/g, "<chat-id>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2} [a-z]{3}/g, "<envelope-time>")
    .replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?/g, "<datetime>")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g, "<dow>");
  return JSON.parse(scrubbed);
}

function snapshot() {
  return scrub({
    prompts: promptCalls,
    chatMessages: chatMessageCalls,
    chatParticipants: chatParticipantCalls,
    sessionParticipants: sessionParticipantCalls,
    messageMeta: messageMetaSaveCalls,
    ensureContact: ensureContactFromInboundCalls,
    recordInbound: recordInboundCalls,
    commitRoute: commitMatchedRouteCalls,
    channelTrace: channelMessageTraceCalls,
  });
}

type Scenario = {
  name: string;
  subject?: string;
  payload: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  setup?: () => void;
};

const GROUP = "120363000000000001@g.us";
const PHONE_A = "5511999990001";
const PHONE_B = "5511999990002";
const LID_A = "100000000000001";
const LID_B = "100000000000002";

const dmRoute = (peer: string) => {
  actualGetOrCreateSession(`agent:main:whatsapp:main:dm:${peer}`, "main", agentCwd);
  return dmRouteResult(peer);
};

const dmRouteResult = (peer: string) => ({
  sessionKey: `agent:main:whatsapp:main:dm:${peer}`,
  sessionName: `dm-${peer}`,
  dmScope: "per-peer",
  route: { pattern: peer, priority: 0, session: `dm-${peer}` },
  agent: { id: "main", cwd: agentCwd, mode: configuredAgentMode },
});

const scenarios: Scenario[] = [
  {
    name: "group text, participant LID resolved to a phone",
    payload: {
      externalId: "m-g1",
      chatId: GROUP,
      from: `${LID_A}@lid`,
      content: { type: "text", text: "oi grupo" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        resolvedSenderPhone: `${PHONE_A}@s.whatsapp.net`,
        isGroup: true,
      },
    },
  },
  {
    name: "group text, participant LID without a resolved phone",
    payload: {
      externalId: "m-g2",
      chatId: GROUP,
      from: `${LID_B}@lid`,
      content: { type: "text", text: "sem telefone" },
      rawPayload: { pushName: "Bruno", chatName: "Grupo Teste", isGroup: true },
    },
  },
  {
    name: "group text, participant phone with device suffix and member list",
    payload: {
      externalId: "m-g3",
      chatId: GROUP,
      from: `${PHONE_A}:12@s.whatsapp.net`,
      content: { type: "text", text: "do aparelho 12" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        participants: [`${PHONE_A}@s.whatsapp.net`, { id: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" }, `${LID_B}@lid`],
      },
    },
  },
  {
    name: "group text with a mention of a participant",
    payload: {
      externalId: "m-g4",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} veja isso` },
      rawPayload: {
        pushName: "Alice",
        isGroup: true,
        message: {
          extendedTextMessage: {
            text: `@${PHONE_B} veja isso`,
            contextInfo: { mentionedJid: [`${PHONE_B}@s.whatsapp.net`] },
          },
        },
      },
    },
  },
  {
    name: "dm by phone",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-d1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "oi" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm by phone with device suffix",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-d2",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}:12@s.whatsapp.net`,
      content: { type: "text", text: "do aparelho" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm by LID resolved to a phone",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-d3",
      chatId: `${LID_A}@lid`,
      from: `${LID_A}@lid`,
      content: { type: "text", text: "via lid" },
      rawPayload: { pushName: "Alice", resolvedSenderPhone: `${PHONE_A}@s.whatsapp.net` },
    },
  },
  {
    name: "dm by LID resolved through the message key alternative",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-d4",
      chatId: `${LID_A}@lid`,
      from: `${LID_A}:7@lid`,
      content: { type: "text", text: "via key alt" },
      rawPayload: { pushName: "Alice", key: { participantAlt: `${PHONE_A}:12@s.whatsapp.net` } },
    },
  },
  {
    name: "dm by LID without a phone, intake pending",
    setup: () => {
      contactIntakeMode = "pending";
      routeResult = dmRoute(`lid:${LID_B}`);
    },
    payload: {
      externalId: "m-d5",
      chatId: `${LID_B}@lid`,
      from: `${LID_B}@lid`,
      content: { type: "text", text: "quem sou eu" },
      rawPayload: { pushName: "Bruno" },
    },
  },
  {
    name: "dm known contact through the platform identity",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      platformIdentityByUser.set(PHONE_A, {
        id: "pi_alice",
        ownerType: "contact",
        ownerId: "contact_alice",
        channel: "whatsapp",
        instanceId: "instance-1",
        platformUserId: PHONE_A,
        normalizedPlatformUserId: PHONE_A,
        confidence: 1,
      });
      contactByRef.set("contact_alice", { id: "contact_alice", phone: PHONE_A, name: "Alice", status: "allowed" });
    },
    payload: {
      externalId: "m-d6",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "contato conhecido" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm image with a caption",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-image"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-i1.jpg");
    },
    payload: {
      externalId: "m-i1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "image", text: "olha isso", mediaUrl: "/media/m-i1.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm voice note transcribed",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-v1.ogg");
      transcribeAudioMock.mockImplementation(async () => ({ text: "mensagem de voz transcrita" }));
    },
    payload: {
      externalId: "m-v1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "voice", mediaUrl: "/media/m-v1.ogg", mimeType: "audio/ogg", isVoiceNote: true },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "group quote reply",
    payload: {
      externalId: "m-q1",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-orig",
      content: { type: "text", text: "respondendo" },
      rawPayload: {
        pushName: "Alice",
        isGroup: true,
        message: {
          extendedTextMessage: {
            text: "respondendo",
            contextInfo: {
              stanzaId: "m-orig",
              participant: `${PHONE_B}:3@s.whatsapp.net`,
              quotedMessage: { conversation: "mensagem original" },
            },
          },
        },
      },
    },
  },
];

describe("OmniConsumer inbound pipeline golden", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-omni-consumer-golden-");
    nowSpy = spyOn(Date, "now").mockReturnValue(FIXED_TS + 500);
    agentCwd = join(stateDir, "agent");
    configuredAgentMode = "active";
    routeResult = defaultRouteResult();
    contactIntakeMode = "off";
    configuredRoutes = [];
    useAccountAgentFallback = true;
    commitMatchedRouteCalls.length = 0;
    actualGetOrCreateSession("agent:main:whatsapp:main:group:120363424772797713", "main", agentCwd);
    promptCalls.length = 0;
    publishSessionPromptError = null;
    chatMessageCalls.length = 0;
    chatParticipantCalls.length = 0;
    sessionParticipantCalls.length = 0;
    messageMetaSaveCalls.length = 0;
    agentPlatformIdentityCalls.length = 0;
    ensureContactFromInboundCalls.length = 0;
    platformIdentityByUser.clear();
    platformIdentityByLookup.clear();
    agentPlatformIdentityByUser.clear();
    contactByRef.clear();
    messageMetaById.clear();
    recordInboundCalls.length = 0;
    channelMessageTraceCalls.length = 0;
    fetchCachedOmniMediaMock.mockClear();
    fetchOmniMediaMock.mockClear();
    saveToAgentAttachmentsMock.mockClear();
    transcribeAudioMock.mockClear();
    handleSlashCommandMock.mockClear();
    fetchCachedOmniMediaMock.mockImplementation(async () => null);
    fetchOmniMediaMock.mockImplementation(async () => null);
    saveToAgentAttachmentsMock.mockImplementation(async () => null);
    transcribeAudioMock.mockImplementation(async () => ({ text: "" }));
    handleSlashCommandMock.mockImplementation(async () => false);
  });

  afterEach(async () => {
    nowSpy?.mockRestore();
    nowSpy = null;
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      scenario.setup?.();
      const sender = { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) };
      const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });

      await consumer["handleMessageEvent"](scenario.subject ?? "message.received.whatsapp-baileys.instance-1", {
        id: `evt-${scenario.payload.externalId}`,
        type: "message.received",
        payload: { platformTimestamp: FIXED_TS, ...scenario.payload },
        metadata: {
          instanceId: "instance-1",
          channelType: "whatsapp-baileys",
          ingestMode: "realtime",
          ...scenario.metadata,
        },
        timestamp: FIXED_TS,
      } as never);

      const actual = snapshot();
      if (writeMode) {
        goldenStore[scenario.name] = actual;
        return;
      }
      expect(actual, scenario.name).toEqual(expectedGolden[scenario.name] as never);
    });
  }

  afterAll(() => {
    if (writeMode) writeFileSync(GOLDEN_URL, `${JSON.stringify(goldenStore, null, 2)}\n`);
  });
});
