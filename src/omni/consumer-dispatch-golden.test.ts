import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { MessageMetadata } from "../router/router-db.js";
import type { RouteConfig } from "../router/types.js";
import { OWNER_CONTACT_TAG } from "../knowledge/owner.js";

const actualRouterDbModule = await import("../router/router-db.js");
const actualRouterIndexModule = await import("../router/index.js");
const actualRouterSessionsModule = await import("../router/sessions.js");
const actualSessionStreamModule = await import("./session-stream.js");
const actualRuntimeTraceModule = { ...(await import("../session-trace/runtime-trace.js")) };
const actualChannelTraceModule = { ...(await import("../session-trace/channel-trace.js")) };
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
const actualListSessionSubscriptions = actualRouterIndexModule.listSessionSubscriptions;
const actualAttachChatToSession = actualRouterIndexModule.attachChatToSession;
const actualDetachChatFromSession = actualRouterIndexModule.detachChatFromSession;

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
let configuredGroupPolicy: "open" | "closed" | "allowlist" = "open";
let configuredDmPolicy: "open" | "closed" | "pairing" = "open";
let contactAllowedForAgent = true;
let ownerContactIds: string[] = [];
let groupContactName: string | null = null;
let pendingIsNew = false;
const pendingSaveCalls: unknown[][] = [];
const contactScopeCalls: Array<[string, string]> = [];
const routeRejectedTraceCalls: Array<Record<string, unknown>> = [];
const routeResolvedTraceCalls: Array<Record<string, unknown>> = [];
const runtimeTraceCalls: Array<Record<string, unknown>> = [];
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
    getConfig: () => ({
      instanceToAccount: { "instance-1": "main" },
      instances: {
        main: {
          name: "main",
          agent: "main",
          enabled: true,
          groupPolicy: configuredGroupPolicy,
          dmPolicy: configuredDmPolicy,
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
    }),
  },
}));

mock.module("../contacts.js", () => ({
  ...actualContactsModule,
  isContactAllowedForAgent: (checkId: string, agentId: string) => {
    contactScopeCalls.push([checkId, agentId]);
    return contactAllowedForAgent;
  },
  findContactsByTag: (tag: string) =>
    tag === OWNER_CONTACT_TAG ? ownerContactIds.map((id) => ({ id })) : actualContactsModule.findContactsByTag(tag),
  saveAccountPending: (...args: unknown[]) => {
    pendingSaveCalls.push(args);
    return pendingIsNew;
  },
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
  getContact: (identity: string) =>
    contactByRef.has(identity) ? (contactByRef.get(identity) ?? null) : { status: "allowed" },
  getContactName: (identity: string) => {
    if (identity === "120363000000000001@g.us" && groupContactName) return groupContactName;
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
  recordRouteRejectedTrace: mock((input: Record<string, unknown>) => {
    routeRejectedTraceCalls.push(input);
    return {};
  }),
  recordRouteResolvedTrace: mock((input: Record<string, unknown>) => {
    routeResolvedTraceCalls.push(input);
    return {};
  }),
}));

mock.module("../session-trace/runtime-trace.js", () => ({
  ...actualRuntimeTraceModule,
  recordRuntimeTraceEvent: mock((input: Record<string, unknown>) => {
    runtimeTraceCalls.push(input);
    return {};
  }),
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
  mock.module("../session-trace/runtime-trace.js", () => actualRuntimeTraceModule);
  mock.module("../session-trace/channel-trace.js", () => actualChannelTraceModule);
  mock.module("../tag-rules/index.js", () => actualTagRulesModule);
  mock.module("../permissions/grant-requests/store.js", () => actualGrantRequestStoreModule);
});

/**
 * Dispatch golden for the inbound path of the Omni consumer: everything that
 * happens after the message has an identity, a chat and a ledger row, up to the
 * prompt that is published (route, pending review, subscription precedence,
 * policy and scope gates, session commit, slash and `#` commands, edit restart,
 * sentinel mode, publication and its failure).
 *
 * `consumer-golden.json` pins what the consumer writes; this file pins the
 * decisions that choose between publishing, holding for review, ignoring and
 * failing, plus the side effects around them (pending saves, route traces,
 * typing, read receipts, abort of an edited turn). The snapshot was captured
 * from the consumer before the dispatch moved into `src/channels/whatsapp/
 * semantics/inbound-dispatch*.ts` (commit 5e7999f3); any later extraction must
 * reproduce it byte for byte. Regenerate on purpose with `RAVI_GOLDEN_WRITE=1`,
 * from a checkout whose consumer is the behavior to keep, and format the JSON
 * with the project formatter.
 */

const GOLDEN_URL = new URL("./consumer-dispatch-golden.json", import.meta.url);
const FIXED_TS = 1_790_000_000_000;
let nowSpy: ReturnType<typeof spyOn> | null = null;

const goldenStore: Record<string, unknown> = {};
const writeMode = process.env.RAVI_GOLDEN_WRITE === "1";
const expectedGolden: Record<string, unknown> = writeMode ? {} : JSON.parse(readFileSync(GOLDEN_URL, "utf8"));

function scrub(value: unknown): unknown {
  const text = JSON.stringify(value, (key, v) => {
    if (typeof v === "number" && /(At|Ts|Timestamp|Time|Ms)$/.test(key)) return "<time>";
    // The rendered command prompt embeds the state dir path; the emit id and pid change per run.
    if (key === "renderedPromptSha256" || key === "_emitId") return "<volatile>";
    if (key === "_pid") return "<pid>";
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

const PHONE_A = "5511999990001";
const PHONE_B = "5511999990002";
const GROUP = "120363000000000001@g.us";
const DM_A = `${PHONE_A}@s.whatsapp.net`;
const DM_SESSION_A = `agent:main:whatsapp:main:dm:${PHONE_A}`;
const GROUP_SESSION = "agent:main:whatsapp:main:group:120363000000000001";
const OTHER_SESSION = "agent:main:whatsapp:main:group:120363000000000099";
const SUBSCRIPTION_SESSION_KEYS = [
  DM_SESSION_A,
  "agent:main:main",
  GROUP_SESSION,
  OTHER_SESSION,
  "agent:ghost:main",
  "agent:main:whatsapp:main:dm:forced",
];

type Sender = {
  send: ReturnType<typeof mock>;
  sendTyping: ReturnType<typeof mock>;
  markRead: ReturnType<typeof mock>;
};
let sender: Sender | null = null;
let consumerUnderTest: InstanceType<typeof OmniConsumer> | null = null;
const abortCalls: unknown[][] = [];
let abortReturns = false;
const clearedTargets: string[] = [];
const typingStarts: unknown[][] = [];

function snapshot() {
  const subscriptions: Record<string, unknown> = {};
  for (const key of SUBSCRIPTION_SESSION_KEYS) {
    const list = actualListSessionSubscriptions(key);
    if (list.length === 0) continue;
    subscriptions[key] = list.map((s) => ({
      chatId: s.chatId,
      role: s.role,
      attachedByType: s.attachedByType,
      attachedReason: s.attachedReason ?? null,
      outputTarget: s.outputAttachedAt !== undefined,
    }));
  }
  const activeTargets = consumerUnderTest
    ? [...(consumerUnderTest["activeTargets"] as Map<string, unknown>).entries()]
    : [];
  return scrub({
    prompts: promptCalls,
    commitRoute: commitMatchedRouteCalls,
    pendingSaves: pendingSaveCalls,
    contactScope: contactScopeCalls,
    routeRejected: routeRejectedTraceCalls,
    routeResolved: routeResolvedTraceCalls,
    runtimeTrace: runtimeTraceCalls,
    channelTrace: channelMessageTraceCalls,
    // Typing heartbeats of consumers from other test files keep emitting; the start calls below pin ours.
    natsEmits: natsEmitCalls.filter(([topic]) => topic !== "ravi.presence.typing"),
    typingStarts,
    sessionParticipants: sessionParticipantCalls,
    messageMeta: messageMetaSaveCalls,
    subscriptions,
    activeTargets,
    clearedTargets,
    slash: handleSlashCommandMock.mock.calls.map(([input]) => ({
      ...input,
      routerConfig: undefined,
      send: undefined,
    })),
    sender: {
      send: sender?.send.mock.calls ?? [],
      sendTyping: sender?.sendTyping.mock.calls ?? [],
      markRead: sender?.markRead.mock.calls ?? [],
    },
    abort: abortCalls,
  });
}

type OmniConsumerInstance = InstanceType<typeof OmniConsumer>;

type Scenario = {
  name: string;
  subject?: string;
  payload?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  setup?: () => void;
  run?: (consumer: OmniConsumerInstance) => Promise<void>;
};

const MESSAGE_SUBJECT = "message.received.whatsapp-baileys.instance-1";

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

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

const dmRouteResult = (peer: string) => ({
  sessionKey: `agent:main:whatsapp:main:dm:${peer}`,
  sessionName: `dm-${peer}`,
  dmScope: "per-peer",
  route: { pattern: peer, priority: 0, session: `dm-${peer}` },
  agent: { id: "main", cwd: agentCwd, mode: configuredAgentMode },
});

const dmRoute = (peer: string) => {
  actualGetOrCreateSession(`agent:main:whatsapp:main:dm:${peer}`, "main", agentCwd);
  return dmRouteResult(peer);
};

const groupRouteResult = () => ({
  sessionKey: GROUP_SESSION,
  sessionName: "grupo-teste",
  dmScope: "main",
  route: { pattern: "group:120363000000000001", priority: 0, session: "grupo-teste" },
  agent: { id: "main", cwd: agentCwd, mode: configuredAgentMode },
});

const dmPayload = (externalId: string, text: string, extra: Record<string, unknown> = {}) => ({
  externalId,
  chatId: DM_A,
  from: DM_A,
  content: { type: "text", text },
  rawPayload: { pushName: "Alice" },
  ...extra,
});

const groupPayload = (externalId: string, text: string, extra: Record<string, unknown> = {}) => ({
  externalId,
  chatId: GROUP,
  from: `${PHONE_A}@s.whatsapp.net`,
  content: { type: "text", text },
  rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true },
  ...extra,
});

const writeAgentCommand = (name: string, body: string) => {
  const dir = join(agentCwd, ".ravi", "commands");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), body);
};

/** Chat id the first delivery bound to the session; the second delivery needs it to set up a subscription. */
const subscribedChatId = (sessionKey: string) => actualListSessionSubscriptions(sessionKey)[0]?.chatId ?? "<none>";

const scenarios: Scenario[] = [
  // --- no route and pending review ---
  {
    name: "no route: a dm is saved as pending and announced the first time",
    setup: () => {
      routeResult = null;
      pendingIsNew = true;
    },
    payload: dmPayload("d-n1", "oi"),
  },
  {
    name: "no route: a dm already pending is not announced again",
    setup: () => {
      routeResult = null;
      pendingIsNew = false;
    },
    payload: dmPayload("d-n2", "oi de novo"),
  },
  {
    name: "no route: a group is saved as pending under the sender",
    setup: () => {
      routeResult = null;
      pendingIsNew = true;
    },
    payload: groupPayload("d-n3", "oi grupo"),
  },
  {
    name: "no route: a redelivery of the same message is dropped the second time",
    setup: () => {
      routeResult = null;
      pendingIsNew = true;
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-n4", "oi"));
      await deliverMessage(consumer, dmPayload("d-n4", "oi"));
    },
  },
  // --- group policy ---
  {
    name: "group policy closed rejects a group without an explicit route",
    setup: () => {
      configuredGroupPolicy = "closed";
    },
    payload: groupPayload("d-g1", "oi"),
  },
  {
    name: "group policy allowlist holds a group that is not allowed",
    setup: () => {
      configuredGroupPolicy = "allowlist";
      contactByRef.set(GROUP, { id: "group_1", status: "pending" });
      pendingIsNew = true;
    },
    payload: groupPayload("d-g2", "oi"),
  },
  {
    name: "group policy allowlist holds a group nobody registered, without announcing it twice",
    setup: () => {
      configuredGroupPolicy = "allowlist";
      contactByRef.set(GROUP, null as never);
      pendingIsNew = false;
    },
    payload: groupPayload("d-g3", "oi"),
  },
  {
    name: "group policy allowlist saves a held group under the name the contacts know it by",
    setup: () => {
      configuredGroupPolicy = "allowlist";
      contactByRef.set(GROUP, { id: "group_1", status: "pending" });
      groupContactName = "Grupo Conhecido";
      pendingIsNew = true;
    },
    payload: groupPayload("d-g7", "oi"),
  },
  {
    name: "group policy allowlist lets an allowed group through",
    setup: () => {
      configuredGroupPolicy = "allowlist";
      contactByRef.set(GROUP, { id: "group_1", status: "allowed" });
    },
    payload: groupPayload("d-g4", "oi"),
  },
  {
    name: "group policy closed on the route is overridden by an explicit group route",
    setup: () => {
      configuredGroupPolicy = "closed";
      configuredRoutes = [{ pattern: "group:120363000000000001", accountId: "main", agent: "main" }];
      routeResult = groupRouteResult();
    },
    payload: groupPayload("d-g5", "oi"),
  },
  {
    name: "group policy on the route beats the instance policy",
    setup: () => {
      configuredGroupPolicy = "open";
      configuredRoutes = [{ pattern: "*", accountId: "main", agent: "main", policy: "closed" }];
    },
    payload: groupPayload("d-g6", "oi"),
  },
  // --- dm policy ---
  {
    name: "dm policy closed rejects the message",
    setup: () => {
      configuredDmPolicy = "closed";
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-d1", "oi"),
  },
  {
    name: "dm policy pairing holds a sender who is not an allowed contact",
    setup: () => {
      configuredDmPolicy = "pairing";
      contactByRef.set(PHONE_A, { id: "contact_a", status: "pending" });
      pendingIsNew = true;
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-d2", "oi"),
  },
  {
    name: "dm policy pairing lets an allowed contact through",
    setup: () => {
      configuredDmPolicy = "pairing";
      contactByRef.set(PHONE_A, { id: "contact_a", status: "allowed" });
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-d3", "oi"),
  },
  {
    name: "dm policy on the route beats the instance policy",
    setup: () => {
      configuredDmPolicy = "open";
      configuredRoutes = [{ pattern: PHONE_A, accountId: "main", agent: "main", policy: "closed" }];
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-d4", "oi"),
  },
  // --- owner session guard ---
  {
    name: "owner guard holds a dm from a stranger when it would land in the owner's shared session",
    setup: () => {
      ownerContactIds = ["contact_owner"];
      pendingIsNew = true;
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-o1", "oi"),
  },
  {
    name: "owner guard judges the session a forced route session lands in, not the one the route matched",
    setup: () => {
      ownerContactIds = ["contact_owner"];
      pendingIsNew = true;
      actualGetOrCreateSession("agent:main:main", "main", agentCwd, { name: "boss" });
      configuredRoutes = [{ pattern: PHONE_A, accountId: "main", agent: "main", session: "boss", dmScope: "per-peer" }];
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-o5", "oi"),
  },
  {
    name: "owner guard lets the owner through",
    setup: () => {
      ownerContactIds = ["contact_alice"];
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-o2", "oi"),
  },
  {
    name: "owner guard does not apply to a dm routed to a per-peer session",
    setup: () => {
      ownerContactIds = ["contact_owner"];
      configuredRoutes = [{ pattern: PHONE_A, accountId: "main", agent: "main", dmScope: "per-peer" }];
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-o3", "oi"),
  },
  {
    name: "owner guard does not apply to a group",
    setup: () => {
      ownerContactIds = ["contact_owner"];
    },
    payload: groupPayload("d-o4", "oi"),
  },
  // --- per-agent contact scope ---
  {
    name: "contact scope denies a sender the agent may not talk to",
    setup: () => {
      contactAllowedForAgent = false;
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-c1", "oi"),
  },
  {
    name: "contact scope checks the group id for a group message",
    setup: () => {
      contactAllowedForAgent = false;
    },
    payload: groupPayload("d-c2", "oi"),
  },
  {
    name: "sentinel mode skips the contact scope and publishes silently",
    setup: () => {
      contactAllowedForAgent = false;
      configuredAgentMode = "sentinel";
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-c3", "oi"),
  },
  // --- agent-origin and echo messages ---
  {
    name: "message from an agent identity is observed and not dispatched",
    setup: () => {
      agentIdentityBruno();
    },
    payload: groupPayload("d-a1", "sou eu", { from: `${PHONE_B}@s.whatsapp.net` }),
  },
  {
    name: "provider self echo is observed and not dispatched",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-a2", "eco", { rawPayload: { pushName: "Alice", fromMe: true } }),
  },
  // --- subscription precedence ---
  {
    name: "an automatic subscription keeps the next message of the chat in the session it was routed to",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-s1", "primeira"));
      await deliverMessage(consumer, dmPayload("d-s2", "segunda"));
    },
  },
  {
    name: "an explicit attach to another session redirects the next message there",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-s3", "primeira"));
      const chatId = subscribedChatId(DM_SESSION_A);
      actualDetachChatFromSession(DM_SESSION_A, chatId);
      actualGetOrCreateSession(OTHER_SESSION, "main", agentCwd);
      actualAttachChatToSession({
        sessionKey: OTHER_SESSION,
        chatId,
        role: "primary",
        attachedByType: "user",
        attachedReason: "test-attach",
        setOutputTarget: true,
      });
      routeResult = {
        sessionKey: OTHER_SESSION,
        sessionName: "grupo-99",
        dmScope: "main",
        route: { pattern: "group:120363000000000099", priority: 0, session: "grupo-99" },
        agent: { id: "main", cwd: agentCwd, mode: configuredAgentMode },
      };
      await deliverMessage(consumer, dmPayload("d-s4", "segunda"));
    },
  },
  {
    name: "a route that forces another session replaces an automatic subscription and releases it",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-s5", "primeira"));
      actualGetOrCreateSession("agent:main:whatsapp:main:dm:forced", "main", agentCwd);
      configuredRoutes = [{ pattern: PHONE_A, accountId: "main", agent: "main", session: "dm-forced" }];
      routeResult = {
        sessionKey: "agent:main:whatsapp:main:dm:forced",
        sessionName: "dm-forced",
        dmScope: "per-peer",
        route: { pattern: PHONE_A, priority: 0, session: "dm-forced" },
        agent: { id: "main", cwd: agentCwd, mode: configuredAgentMode },
      };
      await deliverMessage(consumer, dmPayload("d-s6", "segunda"));
    },
  },
  {
    name: "a subscription whose owner agent no longer exists falls back to the route",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-s7", "primeira"));
      const chatId = subscribedChatId(DM_SESSION_A);
      actualDetachChatFromSession(DM_SESSION_A, chatId);
      actualGetOrCreateSession("agent:ghost:main", "ghost", agentCwd);
      actualAttachChatToSession({
        sessionKey: "agent:ghost:main",
        chatId,
        role: "primary",
        attachedByType: "user",
        attachedReason: "test-attach",
        setOutputTarget: true,
      });
      await deliverMessage(consumer, dmPayload("d-s8", "segunda"));
    },
  },
  // --- sentinel, slash, prefixes, commands ---
  {
    name: "sentinel mode publishes an observation prompt without typing or read receipt",
    setup: () => {
      configuredAgentMode = "sentinel";
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-x1", "algo aconteceu"),
  },
  {
    name: "sentinel mode ignores a slash command and publishes it",
    setup: () => {
      configuredAgentMode = "sentinel";
      routeResult = dmRoute(PHONE_A);
      handleSlashCommandMock.mockImplementation(async () => true);
    },
    payload: dmPayload("d-x2", "/status"),
  },
  {
    name: "sentinel publication failure frees the message for a retry",
    setup: () => {
      configuredAgentMode = "sentinel";
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      publishSessionPromptError = new Error("nats down");
      await deliverMessage(consumer, dmPayload("d-x3", "oi"));
      publishSessionPromptError = null;
      await deliverMessage(consumer, dmPayload("d-x3", "oi"));
    },
  },
  {
    name: "a slash command handled by the router stops the turn",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      handleSlashCommandMock.mockImplementation(async () => true);
    },
    payload: dmPayload("d-x4", "/reset agora"),
  },
  {
    name: "a slash command nobody handles continues as a normal prompt",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-x5", "/talvez isso"),
  },
  {
    name: "a slash command in a group carries the group flag",
    setup: () => {
      handleSlashCommandMock.mockImplementation(async () => true);
    },
    payload: groupPayload("d-x6", "/status"),
  },
  {
    name: "the >> prefix queues the prompt behind the running response",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-x7", ">> depois disso, resuma"),
  },
  {
    name: "the !! prefix publishes without opening a turn: no typing and no active target",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-x8", "!! só registrando isso"),
  },
  {
    name: "an urgent message is published flagged as urgent",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-x9", "URGENTE: servidor caiu"),
  },
  {
    name: "a #command found in the agent workspace is expanded in the prompt",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
      writeAgentCommand("resumo", "---\ndescription: Resumo\n---\nResuma em tres linhas: $ARGUMENTS");
    },
    payload: dmPayload("d-k1", "#resumo a reuniao de ontem"),
  },
  {
    name: "a #command nobody defines is published as plain text",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-k2", "#naoexiste foo"),
  },
  {
    name: "an invalid #command name fails the turn, answers the sender and frees the message",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      await deliverMessage(consumer, dmPayload("d-k3", "#nome_ruim foo"));
      await deliverMessage(consumer, dmPayload("d-k3", "#nome_ruim foo"));
    },
  },
  // --- edits ---
  {
    name: "an edit aborts the running turn, resets the provider state and publishes a rebase prompt",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
      abortReturns = true;
      messageMetaById.set("d-e0", {
        messageId: "d-e0",
        chatId: DM_A,
        canonicalChatId: "chat_original_author",
        actorType: "contact",
        contactId: "contact_alice",
        platformIdentityId: "pi_alice",
        rawSenderId: PHONE_A,
        normalizedSenderId: PHONE_A,
        identityConfidence: 1,
        identityProvenance: { source: "omni.message.received", eventId: "evt-original" },
        createdAt: FIXED_TS - 60_000,
      } as never);
    },
    payload: dmPayload("d-e1", "texto novo", {
      content: { type: "edit", text: "texto novo" },
      rawPayload: { pushName: "Alice", editedMessageId: "d-e0", editedAt: 1 },
    }),
  },
  {
    name: "an edit with no running turn reports that nothing was aborted",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
      abortReturns = false;
    },
    payload: dmPayload("d-e2", "texto novo", {
      content: { type: "edit", text: "texto novo" },
      rawPayload: { pushName: "Alice", editedMessageId: "d-e3", editedAt: 1 },
    }),
  },
  {
    name: "an edit repeated by the provider is processed again",
    setup: () => {
      knownContactAlice();
      routeResult = dmRoute(PHONE_A);
      abortReturns = true;
    },
    run: async (consumer) => {
      const edit = dmPayload("d-e4", "texto novo", {
        content: { type: "edit", text: "texto novo" },
        rawPayload: { pushName: "Alice", editedMessageId: "d-e5", editedAt: 1 },
      });
      await deliverMessage(consumer, edit);
      await deliverMessage(consumer, edit);
    },
  },
  // --- publication ---
  {
    name: "a publication failure clears the active target and frees the message for a retry",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      // Refused before writing (typed): the prompt is proven not queued, so a redelivery may dispatch it.
      consumer["inboundRetryDelay"] = async () => {};
      publishSessionPromptError = new actualSessionStreamModule.SessionPromptPublishTimeoutError({
        phase: "connect",
        attempts: 0,
        messageId: undefined,
        waitedMs: 10_000,
        cause: new Error("TIMEOUT"),
      });
      await deliverMessage(consumer, dmPayload("d-p1", "oi"));
      publishSessionPromptError = null;
      await deliverMessage(consumer, dmPayload("d-p1", "oi"));
    },
  },
  {
    name: "an unconfirmed publication failure is not reopened by a redelivery",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      publishSessionPromptError = new Error("nats down");
      await deliverMessage(consumer, dmPayload("d-p6", "oi"));
      publishSessionPromptError = null;
      await deliverMessage(consumer, dmPayload("d-p6", "oi"));
    },
  },
  {
    name: "a publication failure in a thread sends nothing to the chat",
    setup: () => {
      routeResult = groupRouteResult();
    },
    run: async (consumer) => {
      publishSessionPromptError = new Error("nats down");
      await deliverMessage(
        consumer,
        groupPayload("d-p5", "no topico", {
          rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, threadId: "topic-7" },
        }),
      );
      publishSessionPromptError = null;
    },
  },
  {
    name: "a publication failure on a no-turn message leaves the active target alone",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    run: async (consumer) => {
      publishSessionPromptError = new Error("nats down");
      await deliverMessage(consumer, dmPayload("d-p2", "!! so registro"));
    },
  },
  {
    name: "a quote reply is announced to the approval flow and still dispatched",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-p3", "sim", { replyToId: "d-original" }),
  },
  {
    name: "a group message delivered with a thread id keeps the thread on the source",
    setup: () => {
      routeResult = groupRouteResult();
    },
    payload: groupPayload("d-p4", "no topico", {
      rawPayload: { pushName: "Alice", chatName: "Grupo Teste", isGroup: true, threadId: "topic-7" },
    }),
  },
  {
    name: "history sync and old messages feed the ledger but never reach the route",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-p5", "antigo"),
    metadata: { ingestMode: "history-sync" },
  },
  {
    name: "an instance ravi does not know is ignored before any routing",
    setup: () => {
      routeResult = dmRoute(PHONE_A);
    },
    payload: dmPayload("d-p6", "oi"),
    metadata: { instanceId: "unknown-instance" },
    subject: "message.received.whatsapp-baileys.unknown-instance",
  },
];

describe("OmniConsumer inbound dispatch golden", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-omni-dispatch-golden-");
    nowSpy = spyOn(Date, "now").mockReturnValue(FIXED_TS + 500);
    agentCwd = join(stateDir, "agent");
    mkdirSync(agentCwd, { recursive: true });
    configuredAgentMode = "active";
    routeResult = defaultRouteResult();
    contactIntakeMode = "off";
    defaultContactTags = null;
    configuredRoutes = [];
    useAccountAgentFallback = true;
    configuredGroupPolicy = "open";
    configuredDmPolicy = "open";
    contactAllowedForAgent = true;
    ownerContactIds = [];
    groupContactName = null;
    pendingIsNew = false;
    pendingSaveCalls.length = 0;
    contactScopeCalls.length = 0;
    routeRejectedTraceCalls.length = 0;
    routeResolvedTraceCalls.length = 0;
    runtimeTraceCalls.length = 0;
    abortCalls.length = 0;
    abortReturns = false;
    clearedTargets.length = 0;
    typingStarts.length = 0;
    commitMatchedRouteCalls.length = 0;
    actualGetOrCreateSession(GROUP_SESSION, "main", agentCwd);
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
    // A typing heartbeat left running would emit into the next scenario's snapshot.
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
      sender = { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) };
      const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
        abortRuntimeSession: (...args: unknown[]) => {
          abortCalls.push(args);
          return abortReturns;
        },
      } as never);
      consumerUnderTest = consumer;
      const typingPresence = consumer["typingPresence"] as { start: (...args: unknown[]) => Promise<void> };
      const startTyping = typingPresence.start.bind(typingPresence);
      typingPresence.start = async (...args: unknown[]) => {
        typingStarts.push(args);
        await startTyping(...args);
      };
      const clearActiveTarget = consumer.clearActiveTarget.bind(consumer);
      consumer.clearActiveTarget = async (sessionName: string) => {
        clearedTargets.push(sessionName);
        await clearActiveTarget(sessionName);
      };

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
