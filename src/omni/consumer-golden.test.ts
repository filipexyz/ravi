import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const actualTagRulesModule = { ...(await import("../tag-rules/index.js")) };
const actualGrantRequestStoreModule = { ...(await import("../permissions/grant-requests/store.js")) };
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
const chatUpsertCalls: Array<Parameters<typeof actualDbUpsertChat>[0]> = [];
const chatCanonicalizeCalls: Array<Parameters<typeof actualDbCanonicalizeDmChatForContact>[0]> = [];
const tagRuleCalls: Array<Record<string, unknown>> = [];
const natsEmitCalls: Array<[string, unknown]> = [];
const grantDeliveryMessageIds = new Set<string>();
let grantDeliveryMatchesAnyRef = false;
let failReactionLedgerWrite = false;
let failConfigRead = false;
const channelMessageTraceCalls: Array<Record<string, unknown>> = [];
const fetchCachedOmniMediaMock = mock(async (..._args: unknown[]) => null as Buffer | null);
const fetchOmniMediaMock = mock(async (..._args: unknown[]) => null as Buffer | null);
const saveToAgentAttachmentsMock = mock(async (..._args: unknown[]) => null as string | null);
const transcribeAudioMock = mock(async (..._args: unknown[]) => ({ text: "" }));
const handleSlashCommandMock = mock(async (_input: Record<string, unknown>) => false);
let stateDir: string | null = null;
let agentCwd = "/tmp/ravi-agent";
let contactIntakeMode: "off" | "discovered" | "pending" = "off";
let defaultContactTags: string[] | null = null;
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
    emit: mock(async (topic: string, data: unknown) => {
      natsEmitCalls.push([topic, data]);
    }),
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
    getConfig: () => {
      if (failConfigRead) throw new Error("config load failed");
      return {
        instanceToAccount: { "instance-1": "main" },
        instances: {
          main: {
            name: "main",
            agent: "main",
            enabled: true,
            groupPolicy: "open",
            dmPolicy: "open",
            contactIntakeMode,
            ...(defaultContactTags ? { defaultContactTags } : {}),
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
      };
    },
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
  dbUpsertChat: mock((input: Parameters<typeof actualDbUpsertChat>[0]) => {
    chatUpsertCalls.push(input);
    return actualDbUpsertChat(input);
  }),
  dbCanonicalizeDmChatForContact: mock((input: Parameters<typeof actualDbCanonicalizeDmChatForContact>[0]) => {
    chatCanonicalizeCalls.push(input);
    return actualDbCanonicalizeDmChatForContact(input);
  }),
  dbContactDmNormalizedChatId: actualDbContactDmNormalizedChatId,
  dbUpsertChatMessage: mock((input: Parameters<typeof actualDbUpsertChatMessage>[0]) => {
    if (failReactionLedgerWrite && input.messageType === "reaction") throw new Error("ledger write failed");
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

mock.module("../tag-rules/index.js", () => ({
  ...actualTagRulesModule,
  runTagRulesForContact: mock((input: Record<string, unknown>) => {
    tagRuleCalls.push(input);
    return {};
  }),
}));

mock.module("../permissions/grant-requests/store.js", () => ({
  ...actualGrantRequestStoreModule,
  findGrantRequestDeliveryByRef: mock((_channel: string, _kind: string, ref: string) =>
    grantDeliveryMatchesAnyRef || grantDeliveryMessageIds.has(ref) ? { id: `delivery:${ref}` } : null,
  ),
}));

mock.module("../session-trace/channel-trace.js", () => ({
  recordChannelMessageReceivedTrace: mock((input: Record<string, unknown>) => {
    channelMessageTraceCalls.push(input);
    return {};
  }),
  recordPromptPublishFailedTrace: mock(() => ({})),
  recordPresenceTrace: mock(() => ({})),
  recordRouteRejectedTrace: mock(() => ({})),
  recordRouteResolvedTrace: mock(() => ({})),
}));

mock.module("../session-trace/runtime-trace.js", () => ({
  recordRuntimeTraceEvent: mock(() => ({})),
}));

// Spread the real module: a partial mock leaks to later files in the same process and breaks any import
// of an export it left out (MAX_MEDIA_BYTES broke the CLI registry in src/permissions tests).
const actualMediaModule = { ...(await import("../utils/media.js")) };
mock.module("../utils/media.js", () => ({
  ...actualMediaModule,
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
  mock.module("../tag-rules/index.js", () => actualTagRulesModule);
  mock.module("../permissions/grant-requests/store.js", () => actualGrantRequestStoreModule);
});

/**
 * Pipeline golden for the inbound WhatsApp path of the Omni consumer.
 *
 * Masked payloads (synthetic ids, no real message content) go through
 * `handleMessageEvent` / `handleReactionEvent` and everything the consumer
 * writes or publishes is snapshotted into `consumer-golden.json`. The snapshot
 * was captured from the consumer before the WhatsApp semantics were moved into
 * `src/channels/whatsapp/semantics/` (commit 5e7999f3, before the extraction
 * PRs); any later extraction must reproduce it byte for byte. Regenerate on
 * purpose with `RAVI_GOLDEN_WRITE=1`, from a checkout whose consumer is the
 * behavior to keep, and format the JSON with the project formatter.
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

/**
 * The 20 s typing heartbeat of any consumer that is still alive emits through the shared nats mock: one of another test
 * file in the same process fires into whichever scenario is running. The golden pins the first ("start") typing emit of
 * its own consumers, which it stops after each snapshot, so heartbeat emits are never part of it.
 */
const goldenNatsEmits = () =>
  natsEmitCalls.filter(
    ([topic, data]) =>
      !(topic === "ravi.presence.typing" && (data as { reason?: string } | null | undefined)?.reason === "heartbeat"),
  );

/** Buffers become their size, so the golden pins what was fetched without storing the bytes. */
const describeMediaArgs = (args: unknown[]) =>
  args.map((arg) => (Buffer.isBuffer(arg) ? `<buffer ${arg.length}>` : arg));

function snapshot() {
  return scrub({
    media: {
      fetchCached: fetchCachedOmniMediaMock.mock.calls.map(describeMediaArgs),
      fetch: fetchOmniMediaMock.mock.calls.map(describeMediaArgs),
      save: saveToAgentAttachmentsMock.mock.calls.map(describeMediaArgs),
      transcribe: transcribeAudioMock.mock.calls.map(describeMediaArgs),
    },
    prompts: promptCalls,
    chatMessages: chatMessageCalls,
    chatParticipants: chatParticipantCalls,
    sessionParticipants: sessionParticipantCalls,
    messageMeta: messageMetaSaveCalls,
    ensureContact: ensureContactFromInboundCalls,
    recordInbound: recordInboundCalls,
    chatUpserts: chatUpsertCalls,
    chatCanonicalizations: chatCanonicalizeCalls,
    tagRules: tagRuleCalls,
    natsEmits: goldenNatsEmits(),
    commitRoute: commitMatchedRouteCalls,
    channelTrace: channelMessageTraceCalls,
  });
}

type OmniConsumerInstance = InstanceType<typeof OmniConsumer>;

let consumerUnderTest: OmniConsumerInstance | null = null;

type Scenario = {
  name: string;
  subject?: string;
  payload?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  setup?: () => void;
  /** What the transport knows about the group; the consumer receives it from its metadata resolver. */
  groupMetadata?: Record<string, unknown> | null;
  /** Drives the consumer itself (several events, reactions); replaces the single message event. */
  run?: (consumer: OmniConsumerInstance) => Promise<void>;
};

const MESSAGE_SUBJECT = "message.received.whatsapp-baileys.instance-1";
const REACTION_SUBJECT = "reaction.received.whatsapp-baileys.instance-1";

async function deliverMessage(
  consumer: OmniConsumerInstance,
  payload: Record<string, unknown>,
  options: { subject?: string; metadata?: Record<string, unknown> } = {},
) {
  await consumer["handleMessageEvent"](options.subject ?? MESSAGE_SUBJECT, {
    id: `evt-${payload.externalId}`,
    type: "message.received",
    payload: { platformTimestamp: FIXED_TS, ...payload },
    metadata: {
      instanceId: "instance-1",
      channelType: "whatsapp-baileys",
      ingestMode: "realtime",
      ...options.metadata,
    },
    timestamp: FIXED_TS,
  } as never);
}

async function deliverReaction(
  consumer: OmniConsumerInstance,
  payload: { messageId: string; chatId: string; from: string; emoji: string },
  options: { subject?: string; eventId?: string; timestamp?: number } = {},
) {
  await consumer["handleReactionEvent"](options.subject ?? REACTION_SUBJECT, {
    id: options.eventId ?? `evt-reaction-${payload.messageId}-${payload.emoji}`,
    type: "reaction.received",
    payload,
    metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys" },
    timestamp: options.timestamp ?? FIXED_TS,
  } as never);
}

/** Lets the queued tag-rule microtask run before the snapshot. */
const settle = async () => {
  // The typing heartbeat starts without being awaited and the tag-rule job is a microtask, so both can finish after
  // the handler returns, and later on a loaded machine. Every dispatched prompt is followed by one typing emit: wait
  // for them, then until the emits stop arriving.
  const typingEmits = () => goldenNatsEmits().filter(([topic]) => topic === "ravi.presence.typing").length;
  for (let attempt = 0; attempt < 300 && typingEmits() < promptCalls.length; attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  let stable = 0;
  let seen = -1;
  for (let attempt = 0; attempt < 200 && stable < 3; attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const count = goldenNatsEmits().length + tagRuleCalls.length;
    stable = count === seen ? stable + 1 : 0;
    seen = count;
  }
};

/** Raw payload of a quote reply: the provider puts the quoted message in `contextInfo`. */
const quotedReplyPayload = (quotedId: string, quotedMessage: Record<string, unknown>) => ({
  pushName: "Alice",
  message: {
    extendedTextMessage: {
      text: "resposta",
      contextInfo: { stanzaId: quotedId, participant: `${PHONE_B}@s.whatsapp.net`, quotedMessage },
    },
  },
});

const knownContactAlice = () => {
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
};

const agentIdentityBruno = () => {
  agentPlatformIdentityByUser.set(PHONE_B, {
    id: "pi_agent_john",
    ownerType: "agent",
    ownerId: "john",
    channel: "whatsapp",
    instanceId: "instance-1",
    platformUserId: PHONE_B,
    normalizedPlatformUserId: PHONE_B,
    confidence: 1,
  });
};

const editedMessageMeta = (messageId: string, chatId: string) => ({
  messageId,
  chatId,
  canonicalChatId: "chat_original_author",
  actorType: "contact",
  contactId: "contact_alice",
  platformIdentityId: "pi_alice",
  rawSenderId: PHONE_A,
  normalizedSenderId: PHONE_A,
  identityConfidence: 1,
  identityProvenance: { source: "omni.message.received", eventId: "evt-original" },
  createdAt: FIXED_TS - 60_000,
});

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
  {
    name: "group text from a known contact, no tag rules",
    setup: knownContactAlice,
    payload: {
      externalId: "m-g5",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "contato conhecido no grupo" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
    },
  },
  {
    name: "dm by LID resolved to a phone, intake pending",
    setup: () => {
      contactIntakeMode = "pending";
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-d7",
      chatId: `${LID_A}@lid`,
      from: `${LID_A}@lid`,
      content: { type: "text", text: "lid com telefone e intake" },
      rawPayload: { pushName: "Alice", chatName: "Alice", resolvedSenderPhone: `${PHONE_A}@s.whatsapp.net` },
    },
  },
  {
    name: "dm by phone, intake discovered",
    setup: () => {
      contactIntakeMode = "discovered";
      routeResult = dmRoute(PHONE_B);
    },
    payload: {
      externalId: "m-d8",
      chatId: `${PHONE_B}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "contato descoberto" },
      rawPayload: { pushName: "Bruno", avatarUrl: "https://example.invalid/bruno.jpg" },
    },
  },
  {
    name: "group text, intake pending, participant phone resolved",
    setup: () => {
      contactIntakeMode = "pending";
    },
    payload: {
      externalId: "m-g6",
      chatId: GROUP,
      from: `${LID_A}@lid`,
      content: { type: "text", text: "grupo com intake" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        resolvedSenderPhone: `${PHONE_A}@s.whatsapp.net`,
      },
    },
  },
  {
    name: "dm echo of the linked number (fromMe), intake pending",
    setup: () => {
      contactIntakeMode = "pending";
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-s1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "eu mesmo" },
      rawPayload: { pushName: "Linked", key: { fromMe: true } },
    },
  },
  {
    name: "group echo of the linked number (message key fromMe)",
    payload: {
      externalId: "m-s2",
      chatId: GROUP,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "eco no grupo" },
      rawPayload: { pushName: "Linked", isGroup: true, message: { key: { isFromMe: true } } },
    },
  },
  {
    name: "group text from a sender with an agent identity",
    setup: agentIdentityBruno,
    payload: {
      externalId: "m-a1",
      chatId: GROUP,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "outro agente falando" },
      rawPayload: { pushName: "John", chatName: "Grupo Teste", isGroup: true },
    },
  },
  {
    name: "dm text from a sender with an agent identity",
    setup: () => {
      agentIdentityBruno();
      routeResult = dmRoute(PHONE_B);
    },
    payload: {
      externalId: "m-a2",
      chatId: `${PHONE_B}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "dm de agente" },
      rawPayload: { pushName: "John" },
    },
  },
  {
    name: "edit of a known group message inherits the original author",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e0", editedMessageMeta("m-e0", GROUP) as never);
    },
    payload: {
      externalId: "m-e1",
      chatId: GROUP,
      from: `${LID_B}@lid`,
      content: { type: "edit", text: "texto corrigido" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-e0", editedAt: 1 },
    },
  },
  {
    name: "edit flagged on the raw payload in a dm inherits the original author",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
      messageMetaById.set("m-e2", editedMessageMeta("m-e2", `${PHONE_A}@s.whatsapp.net`) as never);
    },
    payload: {
      externalId: "m-e3",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "dm corrigida" },
      rawPayload: { pushName: "Alice", isEdited: true, editedMessageId: "m-e2" },
    },
  },
  {
    name: "edit of an unknown message keeps the sender of the edit",
    setup: () => {
      knownContactAlice();
    },
    payload: {
      externalId: "m-e5",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: "sem original" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-gone" },
    },
  },
  {
    name: "quote reply to a grant request prompt is announced before the route",
    setup: () => {
      knownContactAlice();
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
    },
    payload: {
      externalId: "m-r1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-grant",
      content: { type: "text", text: "aprovo" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "quote reply to an unknown delivery with no route is not announced",
    setup: () => {
      knownContactAlice();
      routeResult = null;
    },
    payload: {
      externalId: "m-r2",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-other",
      content: { type: "text", text: "aprovo" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "quote reply to a grant request prompt from the linked number (echo) is not announced early",
    setup: () => {
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
    },
    payload: {
      externalId: "m-r3",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      replyToId: "m-grant",
      content: { type: "text", text: "aprovo" },
      rawPayload: { pushName: "Linked", fromMe: true },
    },
  },
  {
    name: "quote reply to a grant request prompt from an agent is not announced early",
    setup: () => {
      agentIdentityBruno();
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
    },
    payload: {
      externalId: "m-r4",
      chatId: `${PHONE_B}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      replyToId: "m-grant",
      content: { type: "text", text: "aprovo" },
      rawPayload: { pushName: "John" },
    },
  },
  {
    name: "quote reply to a grant request prompt without text is not announced",
    setup: () => {
      knownContactAlice();
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
    },
    payload: {
      externalId: "m-r5",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-grant",
      content: { type: "image", mediaUrl: "/media/m-r5.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "message that quotes nothing is not announced even when a prompt id exists",
    setup: () => {
      knownContactAlice();
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
      grantDeliveryMatchesAnyRef = true;
    },
    payload: {
      externalId: "m-r6",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "aprovo" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "echo of an edit by the linked number keeps the original author and does not announce the quote reply",
    setup: () => {
      knownContactAlice();
      routeResult = null;
      grantDeliveryMessageIds.add("m-grant");
      messageMetaById.set("m-e6", editedMessageMeta("m-e6", `${PHONE_A}@s.whatsapp.net`) as never);
    },
    payload: {
      externalId: "m-r7",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      replyToId: "m-grant",
      content: { type: "edit", text: "aprovo" },
      rawPayload: { pushName: "Linked", fromMe: true, editedMessageId: "m-e6" },
    },
  },
  {
    name: "dm audio (not a voice note) is saved and transcribed with the audio size cap",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio-mp3"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-m1.mp3");
      transcribeAudioMock.mockImplementation(async () => ({ text: "audio transcrito" }));
    },
    payload: {
      externalId: "m-m1",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "audio", mediaUrl: "/media/m-m1.mp3", mimeType: "audio/mpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm voice note with an http media url reads the omni cache first",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchCachedOmniMediaMock.mockImplementation(async () => Buffer.from("cached-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-m2.ogg");
      transcribeAudioMock.mockImplementation(async () => ({ text: "do cache" }));
    },
    payload: {
      externalId: "m-m2",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: {
        type: "voice",
        mediaUrl: "http://omni.local/media/m-m2.ogg",
        mimeType: "audio/ogg",
        isVoiceNote: true,
      },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm image with an http media url falls back to the omni fetch when the cache misses",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fetched-image"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-m3.png");
    },
    payload: {
      externalId: "m-m3",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "image", mediaUrl: "http://omni.local/media/m-m3.png", mimeType: "image/png" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm media that cannot be fetched is dropped",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-m4",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "image", text: "sem arquivo", mediaUrl: "/media/m-m4.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm audio whose attachment cannot be saved is still transcribed",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => {
        throw new Error("disk full");
      });
      transcribeAudioMock.mockImplementation(async () => ({ text: "so a transcricao" }));
    },
    payload: {
      externalId: "m-m5",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "voice", mediaUrl: "/media/m-m5.ogg", mimeType: "audio/ogg", isVoiceNote: true },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm audio whose transcription fails keeps the saved file",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-m6.ogg");
      transcribeAudioMock.mockImplementation(async () => {
        throw new Error("transcription down");
      });
    },
    payload: {
      externalId: "m-m6",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "voice", mediaUrl: "/media/m-m6.ogg", mimeType: "audio/ogg", isVoiceNote: true },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm audio with neither a saved file nor a transcript is dropped",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => {
        throw new Error("disk full");
      });
      transcribeAudioMock.mockImplementation(async () => {
        throw new Error("transcription down");
      });
    },
    payload: {
      externalId: "m-m7",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "voice", mediaUrl: "/media/m-m7.ogg", mimeType: "audio/ogg", isVoiceNote: true },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm image whose attachment cannot be saved is dropped",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-image"));
      saveToAgentAttachmentsMock.mockImplementation(async () => {
        throw new Error("disk full");
      });
    },
    payload: {
      externalId: "m-m8",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "image", text: "legenda", mediaUrl: "/media/m-m8.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm video, document and sticker are saved without transcription",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-bytes"));
      saveToAgentAttachmentsMock.mockImplementation(async (...args: unknown[]) => `/agent/attachments/${args[2]}.bin`);
    },
    run: async (consumer) => {
      const base = {
        chatId: `${PHONE_A}@s.whatsapp.net`,
        from: `${PHONE_A}@s.whatsapp.net`,
        rawPayload: { pushName: "Alice" },
      };
      await deliverMessage(consumer, {
        ...base,
        externalId: "m-m9a",
        content: { type: "video", text: "um video", mediaUrl: "/media/m-m9a.mp4", mimeType: "video/mp4" },
      });
      await deliverMessage(consumer, {
        ...base,
        externalId: "m-m9b",
        content: { type: "document", mediaUrl: "/media/m-m9b.pdf", mimeType: "application/pdf" },
      });
      await deliverMessage(consumer, {
        ...base,
        externalId: "m-m9c",
        content: { type: "sticker", mediaUrl: "/media/m-m9c.webp" },
      });
    },
  },
  {
    name: "dm text message that carries a media url does not fetch anything",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("must-not-be-read"));
    },
    payload: {
      externalId: "m-m10",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "so texto", mediaUrl: "/media/m-m10.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice" },
    },
  },
  {
    name: "dm reply to a transcribed voice note quotes the transcript and the saved file",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      fetchOmniMediaMock.mockImplementation(async () => Buffer.from("fake-audio"));
      saveToAgentAttachmentsMock.mockImplementation(async () => "/agent/attachments/m-q9.ogg");
      transcribeAudioMock.mockImplementation(async () => ({ text: "o que foi dito no audio" }));
    },
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-q9",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "voice", mediaUrl: "/media/m-q9.ogg", mimeType: "audio/ogg", isVoiceNote: true },
        rawPayload: { pushName: "Alice" },
      });
      await deliverMessage(consumer, {
        externalId: "m-q10",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        from: `${PHONE_A}@s.whatsapp.net`,
        replyToId: "m-q9",
        content: { type: "text", text: "sobre aquele audio" },
        rawPayload: quotedReplyPayload("m-q9", { audioMessage: {} }),
      });
    },
  },
  {
    name: "dm reply to an image takes the transcript and the file from the stored metadata",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      messageMetaById.set("m-q11", {
        messageId: "m-q11",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        mediaType: "image",
        transcription: "  texto lido na imagem  ",
        mediaPath: "/agent/attachments/m-q11.jpg",
        createdAt: FIXED_TS - 1000,
      } as never);
    },
    payload: {
      externalId: "m-q12",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-q11",
      content: { type: "text", text: "e essa imagem?" },
      rawPayload: quotedReplyPayload("m-q11", { imageMessage: { caption: "foto" } }),
    },
  },
  {
    name: "dm reply takes the media type from the stored metadata when the quote has none",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      messageMetaById.set("m-q13", {
        messageId: "m-q13",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        mediaType: "video",
        mediaPath: "/agent/attachments/m-q13.mp4",
        createdAt: FIXED_TS - 1000,
      } as never);
    },
    payload: {
      externalId: "m-q14",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-q13",
      content: { type: "text", text: "o video" },
      rawPayload: quotedReplyPayload("m-q13", { conversation: "veja" }),
    },
  },
  {
    name: "dm reply to a document finds the saved attachment by message id",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      mkdirSync(join(agentCwd, "attachments"), { recursive: true });
      writeFileSync(join(agentCwd, "attachments", "1790000000000-m-q15.pdf"), "pdf");
    },
    payload: {
      externalId: "m-q16",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-q15",
      content: { type: "text", text: "o documento" },
      rawPayload: quotedReplyPayload("m-q15", { documentMessage: { fileName: "contrato.pdf" } }),
    },
  },
  {
    name: "dm reply to a document whose id has unsafe characters finds the attachment by the sanitized id",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      mkdirSync(join(agentCwd, "attachments"), { recursive: true });
      writeFileSync(join(agentCwd, "attachments", "1790000000000-m_q19_x.pdf"), "pdf");
    },
    payload: {
      externalId: "m-q20",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m.q19:x",
      content: { type: "text", text: "o outro documento" },
      rawPayload: quotedReplyPayload("m.q19:x", { documentMessage: { fileName: "outro.pdf" } }),
    },
  },
  {
    name: "dm reply to media with no stored file leaves the file line out",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-q18",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-q17",
      content: { type: "text", text: "a figurinha" },
      rawPayload: quotedReplyPayload("m-q17", { stickerMessage: {} }),
    },
  },
  {
    name: "dm with default contact tags on the instance, intake pending",
    setup: () => {
      contactIntakeMode = "pending";
      defaultContactTags = ["lead"];
      routeResult = dmRoute(PHONE_B);
    },
    payload: {
      externalId: "m-t1",
      chatId: `${PHONE_B}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "contato novo com tag padrao" },
      rawPayload: { pushName: "Bruno" },
    },
  },
  {
    name: "dm with default contact tags on the instance, intake discovered",
    setup: () => {
      contactIntakeMode = "discovered";
      defaultContactTags = ["lead", "whatsapp"];
      routeResult = dmRoute(PHONE_B);
    },
    payload: {
      externalId: "m-t2",
      chatId: `${PHONE_B}@s.whatsapp.net`,
      from: `${PHONE_B}@s.whatsapp.net`,
      content: { type: "text", text: "descoberto com tags" },
      rawPayload: { pushName: "Bruno" },
    },
  },
  {
    name: "reaction from a known contact in a known chat is persisted and emitted",
    setup: knownContactAlice,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x1",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "reaja a isto" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      await deliverReaction(consumer, {
        messageId: "m-x1",
        chatId: GROUP,
        from: `${PHONE_A}:12@s.whatsapp.net`,
        emoji: "👍",
      });
    },
  },
  {
    name: "reaction in a chat the ledger never saw is emitted but not persisted",
    run: async (consumer) => {
      await deliverReaction(consumer, {
        messageId: "m-x2",
        chatId: "120363000000000099@g.us",
        from: `${PHONE_A}@s.whatsapp.net`,
        emoji: "❤️",
      });
    },
  },
  {
    name: "reaction from an agent identity and a duplicate delivery",
    setup: agentIdentityBruno,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x3",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "outra" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      const reaction = { messageId: "m-x3", chatId: GROUP, from: `${PHONE_B}@s.whatsapp.net`, emoji: "🔥" };
      await deliverReaction(consumer, reaction, { eventId: "evt-reaction-1" });
      await deliverReaction(consumer, reaction, { eventId: "evt-reaction-2" });
    },
  },
  {
    name: "reaction older than the daemon start and a reaction from an unknown instance",
    run: async (consumer) => {
      const reaction = { messageId: "m-x4", chatId: GROUP, from: `${PHONE_A}@s.whatsapp.net`, emoji: "😂" };
      await deliverReaction(consumer, reaction, { timestamp: FIXED_TS - 60_000, eventId: "evt-reaction-old" });
      await deliverReaction(
        consumer,
        { ...reaction, emoji: "🙏" },
        { subject: "reaction.received.whatsapp-baileys.instance-9" },
      );
    },
  },
  {
    name: "edit takes its target from the raw messageId key",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e10", editedMessageMeta("m-e10", GROUP) as never);
    },
    payload: {
      externalId: "m-e11",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: "alvo pelo messageId" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, messageId: "m-e10" },
    },
  },
  {
    name: "edit takes its target from the quoted reply id",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e12", editedMessageMeta("m-e12", GROUP) as never);
    },
    payload: {
      externalId: "m-e13",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      replyToId: "m-e12",
      content: { type: "edit", text: "alvo pelo replyToId" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
    },
  },
  {
    name: "edit without any text is a plain message of type edit",
    setup: () => {
      knownContactAlice();
    },
    payload: {
      externalId: "m-e14",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-e0" },
    },
  },
  {
    name: "edit reads the new text from the raw newText and the time from a numeric string",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e15", editedMessageMeta("m-e15", GROUP) as never);
    },
    payload: {
      externalId: "m-e16",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: "   " },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        editedMessageId: "m-e15",
        newText: "texto do rawPayload",
        editedAt: "1790000000123",
      },
    },
  },
  {
    name: "edit reads the new text from the raw editedText and the time from editDate",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e17", editedMessageMeta("m-e17", GROUP) as never);
    },
    payload: {
      externalId: "m-e18",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        targetMessageId: "m-e17",
        editedText: "texto do editedText",
        editDate: 1790000000456,
      },
    },
  },
  {
    name: "message flagged as edited with no target id edits its own message id",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-e19",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "reeditada" },
      rawPayload: { pushName: "Alice", isEdited: true },
    },
  },
  {
    name: "message flagged as edited without any text is not an edit",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-e20",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "image", mediaUrl: "/media/m-e20.jpg", mimeType: "image/jpeg" },
      rawPayload: { pushName: "Alice", isEdited: true },
    },
  },
  {
    name: "edit of a message whose stored author is unknown keeps the sender of the edit",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e21", {
        messageId: "m-e21",
        chatId: GROUP,
        actorType: "unknown",
        rawSenderId: "stranger",
        createdAt: FIXED_TS - 60_000,
      } as never);
    },
    payload: {
      externalId: "m-e22",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: "autor desconhecido" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-e21" },
    },
  },
  {
    name: "edit of a message written by an agent inherits the agent without a stored chat",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e23", {
        messageId: "m-e23",
        chatId: GROUP,
        actorType: "agent",
        agentId: "john",
        platformIdentityId: "pi_agent_john",
        rawSenderId: PHONE_B,
        normalizedSenderId: PHONE_B,
        createdAt: FIXED_TS - 60_000,
      } as never);
    },
    payload: {
      externalId: "m-e24",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: "editando algo de agente" },
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-e23" },
    },
  },
  {
    name: "group edit that mentions a participant normalizes the new text",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e25", editedMessageMeta("m-e25", GROUP) as never);
    },
    payload: {
      externalId: "m-e26",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "edit", text: `@${PHONE_B} veja de novo` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        editedMessageId: "m-e25",
        message: {
          extendedTextMessage: {
            text: `@${PHONE_B} veja de novo`,
            contextInfo: { mentionedJid: [`${PHONE_B}@s.whatsapp.net`] },
          },
        },
      },
    },
  },
  {
    name: "a message delivered twice is dropped the second time but a repeated edit is processed again",
    setup: () => {
      knownContactAlice();
      messageMetaById.set("m-e27", editedMessageMeta("m-e27", GROUP) as never);
    },
    run: async (consumer) => {
      const plain = {
        externalId: "m-e28",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "uma vez so" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      };
      await deliverMessage(consumer, plain);
      await deliverMessage(consumer, plain);
      const edit = {
        externalId: "m-e29",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "edit", text: "duas vezes" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, editedMessageId: "m-e27" },
      };
      await deliverMessage(consumer, edit);
      await deliverMessage(consumer, edit);
    },
  },
  {
    name: "reaction timestamp in seconds is converted to milliseconds",
    setup: knownContactAlice,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x10",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "base" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      await deliverReaction(
        consumer,
        { messageId: "m-x10", chatId: GROUP, from: `${PHONE_A}@s.whatsapp.net`, emoji: "👍" },
        { timestamp: FIXED_TS / 1000 },
      );
    },
  },
  {
    name: "reaction older than the daemon start in seconds is skipped",
    run: async (consumer) => {
      await deliverReaction(
        consumer,
        { messageId: "m-x11", chatId: GROUP, from: `${PHONE_A}@s.whatsapp.net`, emoji: "😮" },
        { timestamp: (FIXED_TS - 60_000) / 1000 },
      );
    },
  },
  {
    name: "reactions from different senders or with different emojis are not duplicates",
    setup: knownContactAlice,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x12",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "varias reacoes" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      const reaction = { messageId: "m-x12", chatId: GROUP, from: `${PHONE_A}@s.whatsapp.net`, emoji: "👍" };
      await deliverReaction(consumer, reaction, { eventId: "evt-r1" });
      await deliverReaction(consumer, { ...reaction, from: `${PHONE_B}@s.whatsapp.net` }, { eventId: "evt-r2" });
      await deliverReaction(consumer, { ...reaction, emoji: "❤️" }, { eventId: "evt-r3" });
      await deliverReaction(consumer, { ...reaction, from: `${PHONE_A}:12@s.whatsapp.net` }, { eventId: "evt-r4" });
    },
  },
  {
    name: "reaction from a LID participant and from a sender nobody knows",
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x13",
        chatId: GROUP,
        from: `${PHONE_B}@s.whatsapp.net`,
        content: { type: "text", text: "lid reage" },
        rawPayload: { pushName: "Bruno", chatName: "Grupo Teste", isGroup: true },
      });
      await deliverReaction(consumer, { messageId: "m-x13", chatId: GROUP, from: `${LID_A}@lid`, emoji: "🙏" });
      await deliverReaction(consumer, { messageId: "m-x13", chatId: GROUP, from: `${LID_B}@lid`, emoji: "🔥" });
    },
  },
  {
    name: "reaction in a dm chat is persisted for the known contact",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x14",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "dm para reagir" },
        rawPayload: { pushName: "Alice" },
      });
      await deliverReaction(consumer, {
        messageId: "m-x14",
        chatId: `${PHONE_A}@s.whatsapp.net`,
        from: `${PHONE_A}@s.whatsapp.net`,
        emoji: "😂",
      });
    },
  },
  {
    name: "reaction whose config read fails is still emitted",
    setup: knownContactAlice,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x16",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "config cai" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      failConfigRead = true;
      await deliverReaction(consumer, {
        messageId: "m-x16",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        emoji: "💥",
      });
    },
  },
  {
    name: "reaction whose ledger write fails is still emitted",
    setup: knownContactAlice,
    run: async (consumer) => {
      await deliverMessage(consumer, {
        externalId: "m-x15",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        content: { type: "text", text: "falha ao gravar" },
        rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
      });
      failReactionLedgerWrite = true;
      await deliverReaction(consumer, {
        messageId: "m-x15",
        chatId: GROUP,
        from: `${PHONE_A}@s.whatsapp.net`,
        emoji: "💥",
      });
    },
  },
  {
    name: "group mention of two participants takes their names from the mentioned contacts",
    payload: {
      externalId: "m-n1",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} e @5511999990003 vejam` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedContacts: [
          { jid: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" },
          { id: "5511999990003", displayName: "Carla" },
        ],
      },
    },
  },
  {
    name: "group mention takes the name from the contact book",
    payload: {
      externalId: "m-n2",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "@5511947879044 olha isto" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedJids: ["5511947879044@s.whatsapp.net"],
      },
    },
  },
  {
    name: "group mention of a contact the payload does not name takes the name from the contact book",
    payload: {
      externalId: "m-n15",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "@5511947879044 sem nome no payload" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedContacts: [{ jid: "5511947879044@s.whatsapp.net" }],
      },
    },
  },
  {
    name: "group mention of someone with no known name stays numeric",
    payload: {
      externalId: "m-n3",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} sem nome` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedJids: [`${PHONE_B}@s.whatsapp.net`],
      },
    },
  },
  {
    name: "group mention placeholder that is not in the mention list stays",
    payload: {
      externalId: "m-n4",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} e @5511999990077` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedContacts: [{ jid: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" }],
      },
    },
  },
  {
    name: "dm mention is renamed but gets no mentioned-contact context",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-n5",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `fala com @${PHONE_B}` },
      rawPayload: {
        pushName: "Alice",
        mentionedContacts: [{ jid: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" }],
      },
    },
  },
  {
    name: "group mention with a raw identifier as its name is not renamed",
    payload: {
      externalId: "m-n6",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} id cru` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedContacts: [{ jid: `${PHONE_B}@s.whatsapp.net`, name: "5511999990002" }],
      },
    },
  },
  {
    name: "group mention list with invalid records and a repeated target: the text takes the last name",
    payload: {
      externalId: "m-n7",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: `@${PHONE_B} repetido` },
      rawPayload: {
        pushName: "Alice",
        chatName: "Grupo Teste",
        isGroup: true,
        mentionedContacts: [
          123,
          {},
          { jid: `${PHONE_B}@s.whatsapp.net`, name: "-" },
          { jid: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" },
          { jid: `${PHONE_B}@s.whatsapp.net`, name: "Outro Nome" },
        ],
        message: {
          extendedTextMessage: { contextInfo: { mentionedJid: [`${PHONE_B}@s.whatsapp.net`, "  ", 7] } },
        },
      },
    },
  },
  {
    name: "group name comes from the contact book when the payload has none",
    payload: {
      externalId: "m-n8",
      chatId: "120363424772797713@g.us",
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "grupo conhecido" },
      rawPayload: { pushName: "Alice", isGroup: true },
    },
  },
  {
    name: "group with no known name falls back to its id",
    payload: {
      externalId: "m-n9",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "grupo sem nome" },
      rawPayload: { pushName: "Alice", isGroup: true },
    },
  },
  {
    name: "group name and members come from the transport metadata",
    groupMetadata: {
      accountId: "main",
      instanceId: "instance-1",
      chatId: GROUP,
      name: "Nome vindo do omni",
      participants: [
        { platformUserId: PHONE_A, displayName: "Alice", role: "admin" },
        { platformUserId: PHONE_B, displayName: "Bruno", role: "member" },
        { platformUserId: "5511999990009", displayName: "5511999990009", role: "superadmin" },
        { platformUserId: "5511999990004", displayName: "   " },
        { platformUserId: "5511999990005", displayName: "Carla", role: "-" },
      ],
      fetchedAt: FIXED_TS,
    },
    payload: {
      externalId: "m-n10",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "metadados do omni" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Nome do payload",
        isGroup: true,
        participants: [`${PHONE_A}@s.whatsapp.net`],
      },
    },
  },
  {
    name: "transport metadata without a name or members falls back to the payload",
    groupMetadata: {
      accountId: "main",
      instanceId: "instance-1",
      chatId: GROUP,
      name: null,
      participants: [],
      fetchedAt: FIXED_TS,
    },
    payload: {
      externalId: "m-n11",
      chatId: GROUP,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "cai no payload" },
      rawPayload: {
        pushName: "Alice",
        chatName: "Nome do payload",
        isGroup: true,
        participants: [{ id: `${PHONE_B}@s.whatsapp.net`, name: "Bruno" }, `${PHONE_A}@s.whatsapp.net`],
      },
    },
  },
  {
    name: "group members are read from groupParticipants, then members, without duplicates",
    run: async (consumer) => {
      const base = { chatId: GROUP, from: `${PHONE_A}@s.whatsapp.net`, content: { type: "text", text: "lista" } };
      await deliverMessage(consumer, {
        ...base,
        externalId: "m-n12",
        rawPayload: {
          pushName: "Alice",
          chatName: "Grupo Teste",
          isGroup: true,
          participants: "nao e lista",
          groupParticipants: [
            `${PHONE_A}@s.whatsapp.net`,
            `${PHONE_A}@s.whatsapp.net`,
            { jid: `${PHONE_B}:3@s.whatsapp.net` },
            7,
            null,
          ],
        },
      });
      await deliverMessage(consumer, {
        ...base,
        externalId: "m-n13",
        rawPayload: {
          pushName: "Alice",
          chatName: "Grupo Teste",
          isGroup: true,
          members: [{ phone: PHONE_B }, { notify: "Carla" }],
        },
      });
    },
  },
  {
    name: "dm ignores the transport group metadata",
    groupMetadata: {
      accountId: "main",
      instanceId: "instance-1",
      chatId: GROUP,
      name: "Nao deve aparecer",
      participants: [{ platformUserId: PHONE_B, displayName: "Bruno" }],
      fetchedAt: FIXED_TS,
    },
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: {
      externalId: "m-n14",
      chatId: `${PHONE_A}@s.whatsapp.net`,
      from: `${PHONE_A}@s.whatsapp.net`,
      content: { type: "text", text: "dm sem grupo" },
      rawPayload: { pushName: "Alice", chatName: "Nome na dm", participants: [`${PHONE_B}@s.whatsapp.net`] },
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
    defaultContactTags = null;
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
    chatUpsertCalls.length = 0;
    chatCanonicalizeCalls.length = 0;
    tagRuleCalls.length = 0;
    natsEmitCalls.length = 0;
    grantDeliveryMessageIds.clear();
    grantDeliveryMatchesAnyRef = false;
    failReactionLedgerWrite = false;
    failConfigRead = false;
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
    // A typing heartbeat left running would emit into the next scenario's snapshot when the run is slow.
    await consumerUnderTest?.stop();
    consumerUnderTest = null;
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
        resolveGroupMetadata: async () => (scenario.groupMetadata ?? null) as never,
      });
      consumerUnderTest = consumer;

      if (scenario.run) {
        await scenario.run(consumer);
      } else {
        await deliverMessage(consumer, scenario.payload ?? {}, {
          subject: scenario.subject,
          metadata: scenario.metadata,
        });
      }
      await settle();

      const actual = snapshot();
      // The heartbeat timers (20 s) outlive the scenario; left running they emit into the snapshot of a later one.
      await consumer["typingPresence"].stopAll();
      if (writeMode) {
        goldenStore[scenario.name] = actual;
        return;
      }
      expect(actual, scenario.name).toEqual(expectedGolden[scenario.name] as never);
    }, 30_000);
  }

  afterAll(() => {
    if (writeMode) writeFileSync(GOLDEN_URL, `${JSON.stringify(goldenStore, null, 2)}\n`);
  });
});
