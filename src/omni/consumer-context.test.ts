import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGrantRequest, recordGrantRequestDelivery } from "../permissions/grant-requests/store.js";
import { logger } from "../utils/logger.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeAbortProvenance } from "../runtime/session-dispatcher.js";
import type { MessageMetadata } from "../router/router-db.js";
import type { RouteConfig } from "../router/types.js";

const actualRouterDbModule = await import("../router/router-db.js");
const actualRouterIndexModule = await import("../router/index.js");
const actualRouterSessionsModule = await import("../router/sessions.js");
const actualChatDbModule = await import("../db.js");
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
const actualGetSession = actualRouterSessionsModule.getSession;
const actualUpdateProviderSession = actualRouterSessionsModule.updateProviderSession;

const promptCalls: Array<[string, Record<string, unknown>]> = [];
let publishSessionPromptError: Error | null = null;
/** Errors thrown by the next publishes, in order, before `publishSessionPromptError` applies. */
const publishSessionPromptErrorQueue: Error[] = [];
const publishSessionPromptOptions: Array<Record<string, unknown> | undefined> = [];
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
let dmPolicyForTest: "open" | "closed" | "pairing" = "open";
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
  publishSessionPrompt: mock(
    async (sessionName: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => {
      publishSessionPromptOptions.push(options);
      const queued = publishSessionPromptErrorQueue.shift();
      if (queued) throw queued;
      if (publishSessionPromptError) throw publishSessionPromptError;
      promptCalls.push([sessionName, payload]);
    },
  ),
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
          dmPolicy: dmPolicyForTest,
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

const actualRuntimeTraceModule = { ...(await import("../session-trace/runtime-trace.js")) };
mock.module("../session-trace/runtime-trace.js", () => ({
  ...actualRuntimeTraceModule,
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

const { OmniConsumer: BaseOmniConsumer, supportsOmniReadReceipts } = await import("./consumer.js");
const {
  INBOUND_FAILURE_NOTICE_COOLDOWN_MS,
  INBOUND_PROMPT_NOT_QUEUED_NOTICE,
  INBOUND_PROMPT_UNCONFIRMED_NOTICE,
  InboundFailureNoticeGate,
} = await import("./inbound-prompt-publish.js");
const { SessionPromptPublishTimeoutError } = actualSessionStreamModule;

/** Every consumer a test builds, so a typing heartbeat it left running cannot emit into a later test file. */
const consumersToStop: Array<InstanceType<typeof BaseOmniConsumer>> = [];
class OmniConsumer extends BaseOmniConsumer {
  constructor(...args: ConstructorParameters<typeof BaseOmniConsumer>) {
    super(...args);
    consumersToStop.push(this);
  }
}
const { nats: natsMock } = await import("../nats.js");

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

describe("supportsOmniReadReceipts", () => {
  it("only enables Omni read receipts for channels that expose real receipt semantics", () => {
    expect(supportsOmniReadReceipts("whatsapp")).toBe(true);
    expect(supportsOmniReadReceipts("whatsapp-baileys")).toBe(true);
    expect(supportsOmniReadReceipts("twilio-whatsapp")).toBe(true);
    expect(supportsOmniReadReceipts("gupshup")).toBe(true);
    expect(supportsOmniReadReceipts("slack")).toBe(false);
    expect(supportsOmniReadReceipts("discord")).toBe(false);
    expect(supportsOmniReadReceipts("telegram")).toBe(false);
  });
});

describe("OmniConsumer channel context", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-omni-consumer-context-");
    agentCwd = join(stateDir, "agent");
    configuredAgentMode = "active";
    routeResult = defaultRouteResult();
    contactIntakeMode = "off";
    dmPolicyForTest = "open";
    configuredRoutes = [];
    useAccountAgentFallback = true;
    commitMatchedRouteCalls.length = 0;
    actualGetOrCreateSession("agent:main:whatsapp:main:group:120363424772797713", "main", agentCwd);
    promptCalls.length = 0;
    publishSessionPromptError = null;
    publishSessionPromptErrorQueue.length = 0;
    publishSessionPromptOptions.length = 0;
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
    // Not awaited: stop() clears every heartbeat timer synchronously, and a presence call that never
    // answers (one test below) would hold the afterEach until its timeout.
    for (const consumer of consumersToStop.splice(0)) consumer.stop().catch(() => {});
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("publishes group and sender metadata from the omni message payload", async () => {
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => ({
        accountId: "main",
        instanceId: "instance-1",
        chatId: "120363424772797713@g.us",
        name: "ravi - dev",
        participants: [
          { platformUserId: "5511947879044", displayName: "Luis Filipe", role: "-" },
          { platformUserId: "63295117615153", displayName: "R M", role: "-" },
        ],
        fetchedAt: Date.now(),
      }),
      formatGroupMembers: (metadata) =>
        metadata?.participants?.map((participant) => participant.displayName ?? participant.platformUserId),
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-1",
      type: "message.received",
      payload: {
        externalId: "msg-1",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.context).toMatchObject({
      channelId: "whatsapp-baileys",
      channelName: "WhatsApp",
      accountId: "main",
      instanceId: "instance-1",
      chatId: "120363424772797713@g.us",
      messageId: "msg-1",
      senderId: "178035101794451",
      senderName: "Luis Filipe",
      senderPhone: "5511947879044",
      isGroup: true,
      groupName: "ravi - dev",
      groupId: "120363424772797713",
      groupMembers: ["Luis Filipe", "R M"],
    });
  });

  it("includes the required execution confirmation in sentinel reply guidance", async () => {
    configuredAgentMode = "sentinel";
    routeResult = defaultRouteResult();
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-sentinel-guidance",
      type: "message.received",
      payload: {
        externalId: "msg-sentinel-guidance",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "observe" },
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.[1].prompt).toContain("whatsapp dm send --execute to reply if instructed");
    expect(sender.sendTyping).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  describe("quote-reply announcement", () => {
    /** A grant request prompt the WhatsApp adapter sent: the reply quotes its message id. */
    function recordGrantPrompt(messageId: string) {
      const requestId = `pgr_${messageId}`;
      createGrantRequest({
        id: requestId,
        plan: {
          profile: "full-access",
          contactId: "c-grantee",
          chatId: "chat-1",
          executorAgentId: "xone",
          contactLabel: "Breno",
          chatLabel: "Group",
        },
        requester: { agentId: "main", channel: "whatsapp" },
        grantorContactIds: ["c-admin"],
        createdAt: 1,
        expiresAt: Date.now() + 600_000,
      });
      recordGrantRequestDelivery({
        requestId,
        contactId: "c-admin",
        channel: "whatsapp",
        ref: { messageId },
        createdAt: 1,
      });
    }

    function receiveReply(
      consumer: InstanceType<typeof OmniConsumer>,
      id: string,
      replyToId: string | null,
      rawPayload: Record<string, unknown> = {},
    ) {
      return consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-${id}`,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: "178035101794451@lid",
          from: "178035101794451@lid",
          content: { type: "text", text: "aprovo" },
          ...(replyToId ? { replyToId } : {}),
          rawPayload: { pushName: "Luis Filipe", isGroup: false, ...rawPayload },
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      });
    }

    const replyEmits = () =>
      (natsMock.emit as unknown as { mock: { calls: Array<[string, Record<string, unknown>]> } }).mock.calls.filter(
        ([topic]) => topic === "ravi.inbound.reply",
      );

    function newConsumer() {
      const sender = {
        send: mock(async () => {}),
        sendTyping: mock(async () => {}),
        markRead: mock(async () => {}),
      };
      return new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });
    }

    it("announces a quote-reply with the raw sender, instance and account", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = defaultRouteResult();
      recordGrantPrompt("bot-message-1");

      await receiveReply(newConsumer(), "reply-routed", "bot-message-1");

      expect(replyEmits()).toHaveLength(1);
      expect(replyEmits()[0]?.[1]).toMatchObject({
        targetMessageId: "bot-message-1",
        text: "aprovo",
        senderId: "178035101794451",
        senderJid: "178035101794451@lid",
        instanceId: "instance-1",
      });
      expect(typeof replyEmits()[0]?.[1].accountId).toBe("string");
    });

    it("announces a grant prompt reply even when the DM has no route or is a sentinel", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = null;
      recordGrantPrompt("bot-message-2");
      await receiveReply(newConsumer(), "reply-no-route", "bot-message-2");
      expect(replyEmits()).toHaveLength(1);

      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = defaultRouteResult();
      configuredAgentMode = "sentinel";
      recordGrantPrompt("bot-message-3");
      await receiveReply(newConsumer(), "reply-sentinel", "bot-message-3");
      expect(replyEmits()).toHaveLength(1);
      configuredAgentMode = "active";
    });

    it("does not announce early a quote-reply that quotes no grant prompt, or one with no route", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = null;
      await receiveReply(newConsumer(), "reply-unknown-target", "someone-elses-message");
      expect(replyEmits()).toHaveLength(0);
    });

    it("never announces a quote-reply sent by an agent, even when it quotes a grant prompt", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = defaultRouteResult();
      recordGrantPrompt("bot-message-5");
      agentPlatformIdentityByUser.set("lid:178035101794451", {
        id: "pi_agent_replier",
        ownerType: "agent",
        ownerId: "dev",
        channel: "whatsapp",
        instanceId: "instance-1",
        platformUserId: "178035101794451@lid",
        normalizedPlatformUserId: "lid:178035101794451",
        confidence: 1,
      });
      try {
        await receiveReply(newConsumer(), "reply-agent", "bot-message-5");
      } finally {
        agentPlatformIdentityByUser.delete("lid:178035101794451");
      }

      expect(replyEmits()).toHaveLength(0);
    });

    it("never announces the bot's own echo, even when it quotes a grant prompt", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = defaultRouteResult();
      recordGrantPrompt("bot-message-4");

      await receiveReply(newConsumer(), "reply-echo", "bot-message-4", { key: { fromMe: true } });

      expect(replyEmits()).toHaveLength(0);
    });

    it("announces nothing for a message that quotes nothing", async () => {
      (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
      routeResult = defaultRouteResult();

      await receiveReply(newConsumer(), "plain", null);

      expect(replyEmits()).toHaveLength(0);
    });

    describe("to a question Ravi asked that person", () => {
      /** A consumer whose open questions are the given message ids, and what it was asked about. */
      function consumerWithOpenQuestions(openQuestionIds: string[]) {
        const sender = {
          send: mock(async () => {}),
          sendTyping: mock(async () => {}),
          markRead: mock(async () => {}),
        };
        const asked: Array<{ reply: Record<string, unknown>; announcedBefore: number }> = [];
        const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
          resolveGroupMetadata: async () => null,
          answersPersonQuestion: (reply) => {
            asked.push({ reply: { ...reply }, announcedBefore: replyEmits().length });
            return openQuestionIds.includes(String(reply.targetMessageId));
          },
        });
        return { consumer, sender, asked };
      }

      it("announces the answer to an open question and records it without a turn, like a `!!` message", async () => {
        (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
        routeResult = defaultRouteResult();
        const { consumer, sender, asked } = consumerWithOpenQuestions(["question-1"]);

        await receiveReply(consumer, "answer", "question-1");

        const announced = {
          targetMessageId: "question-1",
          text: "aprovo",
          senderId: "178035101794451",
          senderJid: "178035101794451@lid",
          instanceId: "instance-1",
          accountId: "main",
        };
        // Asked with what is announced, and before it: the announcement is what closes the question.
        expect(asked).toEqual([{ reply: announced, announcedBefore: 0 }]);
        expect(replyEmits().map(([, data]) => data)).toEqual([announced]);
        expect(promptCalls).toHaveLength(1);
        const [sessionName, prompt] = promptCalls[0];
        expect(sessionName).toBe("dev");
        expect(prompt).toMatchObject({
          _skipTurn: true,
          source: { chatId: "178035101794451@lid", sourceMessageId: "msg-answer" },
          context: { messageId: "msg-answer" },
        });
        expect(prompt.prompt).toEndWith("aprovo");
        expect(prompt.deliveryBarrier).toBeUndefined();
        expect(sender.sendTyping).not.toHaveBeenCalled();
      });

      it("keeps a quote-reply to a question no longer open, or to anything else, an ordinary message", async () => {
        (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
        routeResult = defaultRouteResult();
        const closed = consumerWithOpenQuestions([]);

        await receiveReply(closed.consumer, "late-answer", "question-1");

        expect(closed.asked).toHaveLength(1);
        expect(replyEmits()).toHaveLength(1);
        expect(promptCalls).toHaveLength(1);
        expect(promptCalls[0]?.[1]._skipTurn).toBeUndefined();
        expect(closed.sender.sendTyping).toHaveBeenCalled();

        // With nothing injected the consumer reads the approval service's own open questions: none here.
        const sender = {
          send: mock(async () => {}),
          sendTyping: mock(async () => {}),
          markRead: mock(async () => {}),
        };
        const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
          resolveGroupMetadata: async () => null,
        });
        await receiveReply(consumer, "not-a-question", "someone-elses-message");

        expect(replyEmits()).toHaveLength(2);
        expect(promptCalls).toHaveLength(2);
        expect(promptCalls[1]?.[1]._skipTurn).toBeUndefined();
        expect(sender.sendTyping).toHaveBeenCalled();
      });

      it("marks a quote-reply written in a group, which is never the answer to a direct-chat question", async () => {
        (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
        routeResult = defaultRouteResult();
        const { consumer, asked } = consumerWithOpenQuestions([]);

        await receiveReply(consumer, "group-reply", "question-1", { isGroup: true });

        expect(asked).toHaveLength(1);
        expect(asked[0]?.reply).toMatchObject({ targetMessageId: "question-1", isGroup: true });
        expect(replyEmits().map(([, data]) => data.isGroup)).toEqual([true]);
        expect(promptCalls[0]?.[1]._skipTurn).toBeUndefined();
      });

      it("does not ask about a message that quotes nothing, nor about a grant prompt's reply", async () => {
        (natsMock.emit as unknown as { mockClear: () => void }).mockClear();
        routeResult = defaultRouteResult();
        recordGrantPrompt("bot-message-6");
        const { consumer, asked } = consumerWithOpenQuestions(["bot-message-6"]);

        await receiveReply(consumer, "plain-while-open", null);
        await receiveReply(consumer, "grant-reply", "bot-message-6");

        expect(asked).toHaveLength(0);
        expect(replyEmits()).toHaveLength(1);
        expect(promptCalls).toHaveLength(2);
        expect(promptCalls.map(([, prompt]) => prompt._skipTurn)).toEqual([undefined, undefined]);
      });
    });
  });

  describe("leading message prefixes", () => {
    function createConsumer() {
      const sender = {
        send: mock(async () => {}),
        sendTyping: mock(async () => {}),
        markRead: mock(async () => {}),
      };
      const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });
      return { consumer, sender };
    }

    async function receiveText(consumer: InstanceType<typeof OmniConsumer>, text: string, id = "prefix") {
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-${id}`,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: "120363424772797713@g.us",
          from: "5511947879044@s.whatsapp.net",
          content: { type: "text", text },
          rawPayload: {
            pushName: "Luis Filipe",
            resolvedSenderPhone: "5511947879044",
            isGroup: true,
          },
        },
        metadata: {
          instanceId: "instance-1",
          channelType: "whatsapp-baileys",
          ingestMode: "realtime",
        },
        timestamp: Date.now(),
      });
    }

    it("publishes >> messages for the end of the current turn with the prefix stripped", async () => {
      const { consumer, sender } = createConsumer();

      await receiveText(consumer, ">> check the deploy");

      expect(promptCalls).toHaveLength(1);
      const [sessionName, prompt] = promptCalls[0];
      expect(sessionName).toBe("dev");
      expect(prompt.prompt).toEndWith("Luis Filipe: check the deploy");
      expect(prompt.prompt).not.toContain(">>");
      expect(prompt).toMatchObject({
        deliveryBarrier: "after_response",
        deliveryBarrierSource: "explicit",
        _humanUrgent: false,
        source: { channel: "whatsapp-baileys", chatId: "120363424772797713@g.us", sourceMessageId: "msg-prefix" },
      });
      expect(prompt._skipTurn).toBeUndefined();
      expect(sender.sendTyping).toHaveBeenCalled();
    });

    it("dispatches the prompt even when the typing presence call never answers", async () => {
      const { consumer, sender } = createConsumer();
      // A stalled Omni presence request must not freeze the inbound handler.
      sender.sendTyping.mockImplementation(() => new Promise<void>(() => {}));

      await receiveText(consumer, "oi", "hung-typing");

      expect(sender.sendTyping).toHaveBeenCalled();
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0][1].prompt).toEndWith("Luis Filipe: oi");
    });

    it("publishes !! messages as normal user messages that skip the turn and typing", async () => {
      const { consumer, sender } = createConsumer();

      await receiveText(consumer, "!!budget is 10k");

      expect(promptCalls).toHaveLength(1);
      const [sessionName, prompt] = promptCalls[0];
      expect(sessionName).toBe("dev");
      expect(prompt.prompt).toEndWith("Luis Filipe: budget is 10k");
      expect(prompt.prompt).not.toContain("!!");
      expect(prompt).toMatchObject({
        _skipTurn: true,
        _humanUrgent: false,
        source: { channel: "whatsapp-baileys", chatId: "120363424772797713@g.us", sourceMessageId: "msg-prefix" },
        context: { messageId: "msg-prefix", senderName: "Luis Filipe" },
      });
      expect(prompt.deliveryBarrier).toBeUndefined();
      expect(sender.sendTyping).not.toHaveBeenCalled();
    });

    it("expands Ravi commands from the text after the prefix", async () => {
      const commandsDir = join(agentCwd, ".ravi", "commands");
      mkdirSync(commandsDir, { recursive: true });
      writeFileSync(
        join(commandsDir, "restart.md"),
        [
          "---",
          "description: Restart with a reason.",
          "arguments:",
          "  - reason",
          "---",
          'Use `ravi daemon restart -m "$reason"`.',
          "",
        ].join("\n"),
      );
      const { consumer } = createConsumer();

      await receiveText(consumer, '>> #restart "depois do turno"');

      expect(promptCalls).toHaveLength(1);
      const [, prompt] = promptCalls[0];
      expect(prompt.prompt).toContain("## Ravi Command: #restart");
      expect(prompt.prompt).toContain('Use `ravi daemon restart -m "depois do turno"`.');
      expect(prompt.commands).toMatchObject([{ id: "restart", originalText: '#restart "depois do turno"' }]);
      expect(prompt.deliveryBarrier).toBe("after_response");
    });

    it("passes a bare prefix or a prefix followed only by whitespace to the agent literally", async () => {
      const { consumer } = createConsumer();
      const texts = [">>", "!!", ">>   ", "!!  \n"];

      for (const [index, text] of texts.entries()) {
        await receiveText(consumer, text, `bare-${index}`);
      }

      expect(promptCalls).toHaveLength(texts.length);
      for (const [index, text] of texts.entries()) {
        const prompt = promptCalls[index]?.[1];
        expect(prompt?.prompt).toEndWith(`Luis Filipe: ${text}`);
        expect(prompt?.deliveryBarrier).toBeUndefined();
        expect(prompt?._skipTurn).toBeUndefined();
        expect(prompt?._humanUrgent).toBe(false);
      }
    });

    it("ignores prefixes that are not at the start and keeps urgent words urgent", async () => {
      const { consumer } = createConsumer();

      await receiveText(consumer, "hello >> world", "mid-end");
      await receiveText(consumer, "hello !! world", "mid-skip");
      await receiveText(consumer, "urgente: para tudo", "urgent");

      expect(promptCalls).toHaveLength(3);
      expect(promptCalls[0]?.[1].prompt).toEndWith("Luis Filipe: hello >> world");
      expect(promptCalls[1]?.[1].prompt).toEndWith("Luis Filipe: hello !! world");
      for (const [, prompt] of promptCalls.slice(0, 2)) {
        expect(prompt.deliveryBarrier).toBeUndefined();
        expect(prompt._skipTurn).toBeUndefined();
        expect(prompt._humanUrgent).toBe(false);
      }
      expect(promptCalls[2]?.[1]._humanUrgent).toBe(true);
    });
  });

  it("passes the provider message identifier to intercepted slash commands", async () => {
    handleSlashCommandMock.mockImplementation(async () => true);
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-native-action",
      type: "message.received",
      payload: {
        externalId: "msg-native-action",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "/connect",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(handleSlashCommandMock).toHaveBeenCalledTimes(1);
    expect(handleSlashCommandMock.mock.calls[0]?.[0]).toMatchObject({
      text: "/connect",
      messageId: "msg-native-action",
      senderId: "178035101794451",
      chatId: "120363424772797713@g.us",
      channelType: "whatsapp-baileys",
      accountId: "main",
    });
    expect(promptCalls).toHaveLength(0);
  });

  it("resolves new WhatsApp LID group senders through contact intake without canonicalizing the group as a DM", async () => {
    contactIntakeMode = "discovered";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-group-lid-intake",
      type: "message.received",
      payload: {
        externalId: "msg-group-lid-intake",
        chatId: "120363424772797713@g.us",
        from: "35082198892544@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Tars",
          chatName: "Rbbt <> Nubank",
          isGroup: true,
          key: {
            participantAlt: "551148637337@s.whatsapp.net",
          },
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(ensureContactFromInboundCalls).toHaveLength(1);
    expect(ensureContactFromInboundCalls[0]).toMatchObject({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformSenderId: "35082198892544@lid",
      contactIdentity: "551148637337",
      displayName: "Tars",
      chatType: "group",
      providerMessageId: "msg-group-lid-intake",
      intakeMode: "discovered",
    });
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-group-lid-intake",
      rawChatId: "120363424772797713@g.us",
      rawSenderId: "35082198892544",
      normalizedSenderId: "551148637337",
      actorType: "contact",
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
      messageType: "text",
    });
    expect(chatParticipantCalls[0]).toMatchObject({
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
      rawPlatformUserId: "35082198892544",
      normalizedPlatformUserId: "551148637337",
      source: "inbound_message",
    });
    expect(sessionParticipantCalls[0]).toMatchObject({
      ownerType: "contact",
      ownerId: "contact_auto",
      platformIdentityId: "pi_auto",
      role: "human",
    });
    const groupChat = actualRouterDbModule.dbFindChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
    });
    expect(groupChat).toMatchObject({
      chatType: "group",
      normalizedChatId: "group:120363424772797713",
    });
  });

  it("links a group WhatsApp LID through contact intake when intake mode is off and a phone is resolved", async () => {
    contactIntakeMode = "off";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-group-lid-intake-off",
      type: "message.received",
      payload: {
        externalId: "msg-group-lid-intake-off",
        chatId: "120363424772797713@g.us",
        from: "35082198892544@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Tars",
          chatName: "Rbbt <> Nubank",
          isGroup: true,
          key: {
            participantAlt: "551148637337@s.whatsapp.net",
          },
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(ensureContactFromInboundCalls).toHaveLength(1);
    expect(ensureContactFromInboundCalls[0]).toMatchObject({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformSenderId: "35082198892544@lid",
      contactIdentity: "551148637337",
      displayName: "Tars",
      chatType: "group",
      providerMessageId: "msg-group-lid-intake-off",
      intakeMode: "off",
    });
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-group-lid-intake-off",
      rawSenderId: "35082198892544",
      normalizedSenderId: "551148637337",
      actorType: "contact",
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
    });
  });

  it("does not run contact intake for a group WhatsApp LID without a resolved phone when intake is off", async () => {
    contactIntakeMode = "off";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-group-lid-unresolved",
      type: "message.received",
      payload: {
        externalId: "msg-group-lid-unresolved",
        chatId: "120363424772797713@g.us",
        from: "35082198892544@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Tars",
          chatName: "Rbbt <> Nubank",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(ensureContactFromInboundCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-group-lid-unresolved",
      rawSenderId: "35082198892544",
      normalizedSenderId: "35082198892544",
      contactId: null,
      platformIdentityId: null,
    });
  });

  it("does not run contact intake for an agent-owned WhatsApp LID", async () => {
    contactIntakeMode = "off";
    agentPlatformIdentityByUser.set("lid:35082198892544", {
      id: "pi_agent_lid",
      ownerType: "agent",
      ownerId: "dev",
      channel: "whatsapp",
      instanceId: "agent-instance",
      platformUserId: "35082198892544@lid",
      normalizedPlatformUserId: "lid:35082198892544",
      confidence: 1,
    });
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-group-lid-agent",
      type: "message.received",
      payload: {
        externalId: "msg-group-lid-agent",
        chatId: "120363424772797713@g.us",
        from: "35082198892544@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Ravi",
          chatName: "Rbbt <> Nubank",
          isGroup: true,
          resolvedSenderPhone: "551148637337",
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(ensureContactFromInboundCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-group-lid-agent",
      actorType: "agent",
      contactId: null,
      agentId: "dev",
      platformIdentityId: "pi_agent_lid",
    });
    expect(promptCalls).toHaveLength(0);
  });

  it("treats its own device-suffixed WhatsApp message as the agent, without a turn", async () => {
    agentPlatformIdentityByUser.set("5511999999999", {
      id: "pi_agent_self_phone",
      ownerType: "agent",
      ownerId: "dev",
      channel: "whatsapp",
      instanceId: "agent-instance",
      platformUserId: "5511999999999",
      normalizedPlatformUserId: "5511999999999",
      confidence: 1,
    });
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-self-device",
      type: "message.received",
      payload: {
        externalId: "msg-self-device",
        chatId: "120363424772797713@g.us",
        from: "5511999999999:12@s.whatsapp.net",
        content: { type: "text", text: "resposta do proprio bot" },
        rawPayload: { pushName: "Ravi", chatName: "ravi - dev", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-self-device",
      rawSenderId: "5511999999999",
      normalizedSenderId: "5511999999999",
      actorType: "agent",
      agentId: "dev",
      contactId: null,
      platformIdentityId: "pi_agent_self_phone",
    });
  });

  it("suppresses a provider-flagged own message even when the agent identity is not resolvable", async () => {
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-self-fromme",
      type: "message.received",
      payload: {
        externalId: "msg-self-fromme",
        chatId: "120363424772797713@g.us",
        from: "5511888888888@s.whatsapp.net",
        content: { type: "text", text: "eco sem identidade" },
        rawPayload: { pushName: "Ravi", chatName: "ravi - dev", isGroup: true, key: { fromMe: true } },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(ensureContactFromInboundCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({ actorType: "agent", contactId: null });
    const key = "instance-1:120363424772797713@g.us:msg-self-fromme";
    expect(consumer["processedInboundMessages"].has(key)).toBe(true);
    expect(consumer["inboundMessagesInFlight"].has(key)).toBe(false);
  });

  it("suppresses a provider-flagged own LID message without a turn", async () => {
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-self-lid",
      type: "message.received",
      payload: {
        externalId: "msg-self-lid",
        chatId: "120363424772797713@g.us",
        from: "35082198892544@lid",
        content: { type: "text", text: "eco lid" },
        rawPayload: { pushName: "Ravi", chatName: "ravi - dev", isGroup: true, key: { fromMe: true } },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({ actorType: "agent", contactId: null });
  });

  it("still dispatches a legitimate inbound exactly once", async () => {
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-human",
      type: "message.received",
      payload: {
        externalId: "msg-human",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    expect(chatMessageCalls[0]).toMatchObject({ actorType: "contact", contactId: "contact_luis" });
  });

  it("does not open a turn for a deletion notice", async () => {
    // 23/11: "[Delete] Message deleted by sender" reached the xone-setup agent
    // as a prompt and retired the turn that was still working.
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-delete",
      type: "message.received",
      payload: {
        externalId: "msg-deleted-delete-1",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "delete", text: "Message deleted by sender" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
  });

  it("does not open a turn for a WhatsApp album envelope, and numbers the album items", async () => {
    // 01/12 (health): an album arrived as "[Unknown] Unknown message type: albumMessage" and the agent answered
    // that nothing had arrived; the two photos came 12 s and 39 s later as their own messages.
    platformIdentityByUser.set("5500000000101", {
      id: "pi_album_human",
      ownerType: "contact",
      ownerId: "contact_album",
      channel: "whatsapp",
      platformUserId: "5500000000101",
      confidence: 1,
    });
    contactByRef.set("contact_album", { id: "contact_album", status: "allowed", name: "Album Sender" });
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );
    const chatId = "120363424772797713@g.us";
    const sender = { pushName: "Album Sender", resolvedSenderPhone: "5500000000101", isGroup: true };
    const subject = "message.received.whatsapp-baileys.instance-1";
    const metadata = { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" as const };
    const item = (externalId: string) => ({
      id: `evt-${externalId}`,
      type: "message.received" as const,
      payload: {
        externalId,
        chatId,
        from: "5500000000101@s.whatsapp.net",
        content: { type: "image" },
        rawPayload: {
          ...sender,
          message: {
            imageMessage: { mimetype: "image/jpeg" },
            messageContextInfo: {
              messageAssociation: { associationType: "MEDIA_ALBUM", parentMessageKey: { id: "ALBUM-ENVELOPE-1" } },
            },
          },
        },
      },
      metadata,
      timestamp: Date.now(),
    });

    await consumer["handleMessageEvent"](subject, {
      id: "evt-album-envelope",
      type: "message.received",
      payload: {
        externalId: "ALBUM-ENVELOPE-1",
        chatId,
        from: "5500000000101@s.whatsapp.net",
        content: { type: "unknown", text: "Unknown message type: albumMessage" },
        rawPayload: {
          ...sender,
          message: { albumMessage: { expectedImageCount: 2, expectedVideoCount: 0 }, messageContextInfo: {} },
        },
      },
      metadata,
      timestamp: Date.now(),
    });
    expect(promptCalls).toHaveLength(0);

    await consumer["handleMessageEvent"](subject, item("ALBUM-ITEM-1"));
    await consumer["handleMessageEvent"](subject, item("ALBUM-ITEM-2"));

    expect(promptCalls).toHaveLength(2);
    expect(String(promptCalls[0][1].prompt)).toContain("[Album item 1 of 2]\n[Image]");
    expect(String(promptCalls[1][1].prompt)).toContain("[Album item 2 of 2]\n[Image]");
    expect(String(promptCalls[0][1].prompt)).not.toContain("Unknown message type");
  });

  it("does not open a second turn when the same inbound is redelivered", async () => {
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      { resolveGroupMetadata: async () => null },
    );
    const event = {
      id: "evt-redelivery",
      type: "message.received" as const,
      payload: {
        externalId: "msg-redelivery",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi de novo" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" as const },
      timestamp: Date.now(),
    };

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);

    expect(promptCalls).toHaveLength(1);
  });

  it("releases the inbound dedup key and tells the chat when prompt publication fails", async () => {
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const failingSender = {
      send: mock(async (_instanceId: string, _chatId: string, _text: string, _threadId?: string) => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(failingSender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });
    const event = {
      id: "evt-publish-fail",
      type: "message.received" as const,
      payload: {
        externalId: "msg-publish-fail",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" as const },
      timestamp: Date.now(),
    };
    const key = "instance-1:120363424772797713@g.us:msg-publish-fail";

    consumer["inboundRetryDelay"] = async () => {};
    const refusedBeforeWrite = () =>
      new SessionPromptPublishTimeoutError({
        phase: "infrastructure",
        attempts: 0,
        messageId: undefined,
        waitedMs: 10_000,
        cause: new Error("TIMEOUT"),
      });
    publishSessionPromptErrorQueue.push(
      refusedBeforeWrite(),
      refusedBeforeWrite(),
      refusedBeforeWrite(),
      refusedBeforeWrite(),
    );
    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);

    // Proven not queued: the key is released so a redelivery can dispatch, and the chat may resend.
    expect(promptCalls).toHaveLength(0);
    expect(consumer["inboundMessagesInFlight"].has(key)).toBe(false);
    expect(consumer["processedInboundMessages"].has(key)).toBe(false);
    expect(publishSessionPromptOptions).toHaveLength(4);
    expect(failingSender.send).toHaveBeenCalledTimes(1);
    expect(failingSender.send.mock.calls[0]).toEqual([
      "instance-1",
      "120363424772797713@g.us",
      INBOUND_PROMPT_NOT_QUEUED_NOTICE,
      undefined,
    ]);

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);

    expect(promptCalls).toHaveLength(1);
    expect(consumer["processedInboundMessages"].has(key)).toBe(true);
    // The same envelope does not get a second notice.
    expect(failingSender.send).toHaveBeenCalledTimes(1);
  });

  it("an unconfirmed failure is not repeated, keeps a redelivery from reopening it, and asks for no resend", async () => {
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const unconfirmedSender = {
      send: mock(async (_instanceId: string, _chatId: string, _text: string, _threadId?: string) => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(unconfirmedSender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });
    consumer["inboundRetryDelay"] = async () => {};
    const event = {
      id: "evt-unconfirmed",
      type: "message.received" as const,
      payload: {
        externalId: "msg-unconfirmed-main",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" as const },
      timestamp: Date.now(),
    };
    const key = "instance-1:120363424772797713@g.us:msg-unconfirmed-main";

    publishSessionPromptError = new Error("CONNECTION_CLOSED");
    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
    publishSessionPromptError = null;

    expect(publishSessionPromptOptions).toHaveLength(1);
    expect(consumer["processedInboundMessages"].has(key)).toBe(true);
    expect(unconfirmedSender.send.mock.calls).toEqual([
      ["instance-1", "120363424772797713@g.us", INBOUND_PROMPT_UNCONFIRMED_NOTICE, undefined],
    ]);

    // A redelivery of the same envelope does not open the prompt again nor notice again.
    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
    expect(promptCalls).toHaveLength(0);
    expect(publishSessionPromptOptions).toHaveLength(1);
    expect(unconfirmedSender.send).toHaveBeenCalledTimes(1);
  });

  it("retries a prompt-stream timeout that sent nothing and queues the prompt once, without a notice", async () => {
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis_human",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      platformUserId: "5511947879044",
      confidence: 1,
    });
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    const retrySender = {
      send: mock(async (_instanceId: string, _chatId: string, _text: string) => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(retrySender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });
    const waits: number[] = [];
    consumer["inboundRetryDelay"] = async (ms: number) => {
      waits.push(ms);
    };
    const setupTimeout = () =>
      new SessionPromptPublishTimeoutError({
        phase: "infrastructure",
        attempts: 0,
        messageId: undefined,
        waitedMs: 10_000,
        cause: new Error("TIMEOUT"),
      });
    publishSessionPromptErrorQueue.push(setupTimeout(), setupTimeout());

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-publish-retry",
      type: "message.received",
      payload: {
        externalId: "msg-publish-retry",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    expect(waits).toEqual([2_000, 8_000]);
    expect(publishSessionPromptOptions).toHaveLength(3);
    // No message id: a write is never repeated on this path.
    expect(publishSessionPromptOptions[0]?.messageId).toBeUndefined();
    expect(retrySender.send).not.toHaveBeenCalled();
    expect(consumer["processedInboundMessages"].has("instance-1:120363424772797713@g.us:msg-publish-retry")).toBe(true);
  });

  describe("failure notices", () => {
    const allowLuis = () => {
      platformIdentityByUser.set("5511947879044", {
        id: "pi_luis_human",
        ownerType: "contact",
        ownerId: "contact_luis",
        channel: "whatsapp",
        platformUserId: "5511947879044",
        confidence: 1,
      });
      contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    };
    const noticeConsumer = (sendImpl?: () => Promise<unknown>) => {
      const noticeSender = {
        send: mock(async (_instanceId: string, _chatId: string, _text: string, _threadId?: string) => {
          if (sendImpl) await sendImpl();
        }),
        sendTyping: mock(async () => {}),
        markRead: mock(async () => {}),
      };
      const consumer = new OmniConsumer(noticeSender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });
      consumer["inboundRetryDelay"] = async () => {};
      return { consumer, noticeSender };
    };
    const groupEvent = (externalId: string, rawPayload: Record<string, unknown> = {}) => ({
      id: `evt-${externalId}`,
      type: "message.received" as const,
      payload: {
        externalId,
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: true, ...rawPayload },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" as const },
      timestamp: Date.now(),
    });

    it("sends the notice to the thread the message came from", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer();
      publishSessionPromptError = new Error("nats down");
      await consumer["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        groupEvent("msg-thread-fail", { threadId: "topic-7" }),
      );
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
      expect(noticeSender.send.mock.calls[0]).toEqual([
        "instance-1",
        "120363424772797713@g.us",
        INBOUND_PROMPT_UNCONFIRMED_NOTICE,
        "topic-7",
      ]);
    });

    const refusedBeforeWrite = () =>
      new SessionPromptPublishTimeoutError({
        phase: "connect",
        attempts: 0,
        messageId: undefined,
        waitedMs: 10_000,
        cause: new Error("TIMEOUT"),
      });

    it("notices a redelivered envelope only once", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer();
      // Proven not queued: the key is released, so each redelivery dispatches again and only the gate stops notices.
      publishSessionPromptError = refusedBeforeWrite();
      const event = groupEvent("msg-redelivered");
      for (let i = 0; i < 3; i++) {
        await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
      }
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
    });

    it("a redelivered event without a provider id stays silent after the conversation cooldown", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer();
      let clock = 1_000_000;
      consumer["inboundFailureNotices"] = new InboundFailureNoticeGate(() => clock);
      publishSessionPromptError = refusedBeforeWrite();
      const event = groupEvent("");
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
      clock += INBOUND_FAILURE_NOTICE_COOLDOWN_MS + 1;
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", event);
      expect(publishSessionPromptOptions.length).toBeGreaterThan(4);
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
    });

    it("sends one notice for several failed messages in the same conversation", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer();
      publishSessionPromptError = new Error("nats down");
      for (const id of ["msg-burst-1", "msg-burst-2", "msg-burst-3"]) {
        await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", groupEvent(id));
      }
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a resend when the prompt may already be queued", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer();
      const lostAck = () =>
        new SessionPromptPublishTimeoutError({
          phase: "publish",
          attempts: 3,
          messageId: "omni-inbound:x",
          repeatable: true,
          waitedMs: 21_000,
          cause: new Error("TIMEOUT"),
        });
      publishSessionPromptErrorQueue.push(lostAck(), lostAck(), lostAck(), lostAck());
      await consumer["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        groupEvent("msg-unconfirmed"),
      );
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
      expect(noticeSender.send.mock.calls[0]?.[2]).toBe(INBOUND_PROMPT_UNCONFIRMED_NOTICE);
    });

    it("a notice that cannot be sent does not break the handler", async () => {
      allowLuis();
      const { consumer, noticeSender } = noticeConsumer(async () => {
        throw new Error("omni send failed");
      });
      publishSessionPromptError = new Error("nats down");
      await expect(
        consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", groupEvent("msg-notice-fails")),
      ).resolves.toBeUndefined();
      expect(noticeSender.send).toHaveBeenCalledTimes(1);
    });
  });

  it("routes WhatsApp LID DMs through the resolved sender phone", async () => {
    const route: RouteConfig = {
      pattern: "5511947879044",
      accountId: "main",
      agent: "main",
      dmScope: "main",
      channel: "whatsapp",
    };
    configuredRoutes = [route];
    useAccountAgentFallback = false;
    routeResult = {
      sessionKey: "agent:main:main",
      sessionName: "main",
      dmScope: "main",
      route,
      agent: {
        id: "main",
        cwd: agentCwd,
        mode: "active",
      },
    };
    actualGetOrCreateSession("agent:main:main", "main", agentCwd);

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-dm-lid-route",
      type: "message.received",
      payload: {
        externalId: "msg-dm-lid-route",
        chatId: "178035101794451@lid",
        from: "178035101794451@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.[1].context).toMatchObject({
      senderId: "178035101794451",
      senderPhone: "5511947879044",
      isGroup: false,
    });
    expect(commitMatchedRouteCalls).toHaveLength(1);
    expect(commitMatchedRouteCalls[0]?.params.phone).toBe("5511947879044");
    expect(commitMatchedRouteCalls[0]?.matched.agentId).toBe("main");
  });

  describe("owner DM guard", () => {
    function seedOwner(): string {
      const owner = actualContactsModule.createContact({ phone: "5511900000001", name: "Owner", status: "allowed" });
      actualContactsModule.addContactTag(owner.phone, "permission-owner");
      return owner.id;
    }

    function dmEvent(id: string, from: string) {
      return {
        id,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: `${from}@s.whatsapp.net`,
          from: `${from}@s.whatsapp.net`,
          content: { type: "text", text: "oi" },
          rawPayload: { pushName: "Someone", isGroup: false },
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      };
    }

    function consumer() {
      const sender = { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) };
      return new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });
    }

    beforeEach(() => {
      routeResult = {
        sessionKey: "agent:main:main",
        sessionName: "main",
        dmScope: "main",
        agent: { id: "main", cwd: agentCwd, mode: "active" },
      };
      actualGetOrCreateSession("agent:main:main", "main", agentCwd);
    });

    it("holds a non-owner DM that would land in the owner's shared session", async () => {
      seedOwner();

      await consumer()["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-colleague", "5511988887777") as never,
      );

      expect(promptCalls).toHaveLength(0);
      expect(commitMatchedRouteCalls).toHaveLength(0);
    }, 20_000);

    it("delivers the owner's DM to the shared session", async () => {
      const ownerId = seedOwner();
      platformIdentityByUser.set("5511900000001", {
        id: "pi_owner",
        ownerType: "contact",
        ownerId,
        channel: "whatsapp",
        instanceId: "instance-1",
        platformUserId: "5511900000001@s.whatsapp.net",
        normalizedPlatformUserId: "5511900000001",
        confidence: 1,
      });
      contactByRef.set(ownerId, { id: ownerId, status: "allowed", name: "Owner" });

      await consumer()["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-owner", "5511900000001") as never,
      );

      expect(promptCalls).toHaveLength(1);
      expect(commitMatchedRouteCalls).toHaveLength(1);
    }, 20_000);

    it("holds a non-owner that a wildcard route forces into the owner's shared session", async () => {
      seedOwner();
      actualRouterSessionsModule.updateSessionName("agent:main:main", "main");
      configuredRoutes = [{ pattern: "*", accountId: "main", agent: "main", dmScope: "per-peer", session: "main" }];

      await consumer()["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-forced-session", "5511988887777") as never,
      );

      expect(promptCalls).toHaveLength(0);
      expect(commitMatchedRouteCalls).toHaveLength(0);
    }, 20_000);

    it("holds a non-owner even when a literal route names them and forces the shared session", async () => {
      seedOwner();
      actualRouterSessionsModule.updateSessionName("agent:main:main", "main");
      configuredRoutes = [{ pattern: "5511988887777", accountId: "main", agent: "main", session: "main" }];

      await consumer()["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-literal-forced", "5511988887777") as never,
      );

      expect(promptCalls).toHaveLength(0);
      expect(commitMatchedRouteCalls).toHaveLength(0);
    }, 20_000);

    it("holds a non-owner whose chat a person or an agent attached to the shared session", async () => {
      const omni = consumer();
      // Before the owner is tagged, the colleague's DM lands and its chat is attached.
      await omni["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-before-attach", "5511988887777") as never,
      );
      expect(commitMatchedRouteCalls).toHaveLength(1);
      const chatId = actualRouterSessionsModule
        .listSessionSubscriptions("agent:main:main")
        .find((subscription) => subscription.attachedByType === "system")?.chatId;
      expect(chatId).toBeDefined();
      actualRouterSessionsModule.detachChatFromSession("agent:main:main", chatId!);
      actualRouterSessionsModule.attachChatToSession({
        sessionKey: "agent:main:main",
        chatId: chatId!,
        role: "input",
        attachedByType: "agent",
        attachedReason: "test-explicit-attach",
      });
      expect(
        actualRouterSessionsModule
          .listSessionSubscriptions("agent:main:main")
          .find((subscription) => subscription.chatId === chatId)?.attachedByType,
      ).toBe("agent");

      seedOwner();
      await omni["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-after-attach", "5511988887777") as never,
      );

      expect(commitMatchedRouteCalls).toHaveLength(1);
      expect(promptCalls).toHaveLength(1);
    }, 20_000);

    it("does not let a literal route vouch for a DM that routing's earlier attach sends to the shared session", async () => {
      const omni = consumer();
      // Before the owner is tagged, routing attaches the colleague's chat to the shared session.
      await omni["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-before-owner", "5511988887777") as never,
      );
      expect(commitMatchedRouteCalls).toHaveLength(1);

      seedOwner();
      configuredRoutes = [{ pattern: "5511988887777", accountId: "main", agent: "john" }];
      await omni["handleMessageEvent"](
        "message.received.whatsapp-baileys.instance-1",
        dmEvent("evt-dm-after-owner", "5511988887777") as never,
      );

      expect(commitMatchedRouteCalls).toHaveLength(1);
      expect(promptCalls).toHaveLength(1);
    }, 20_000);
  });

  it("lets the link flow answer a private message of a person who must link, before any route or agent turn", async () => {
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      instanceId: "instance-1",
      platformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      confidence: 1,
    });
    const linkingMessages: Array<Record<string, unknown>> = [];
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
      answerLinkingDm: async (message) => {
        linkingMessages.push({ ...message });
        return true;
      },
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-dm-linking",
      type: "message.received",
      payload: {
        externalId: "msg-dm-linking",
        chatId: "5511947879044@s.whatsapp.net",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis Filipe", isGroup: false },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(linkingMessages).toEqual([
      {
        contactId: "contact_luis",
        channel: "whatsapp",
        accountId: "main",
        chatId: "5511947879044@s.whatsapp.net",
        routePattern: "5511947879044",
        platformUserId: "5511947879044",
        platformIdentityId: "pi_luis",
        displayName: "Luis Filipe",
      },
    ]);
    expect(promptCalls).toHaveLength(0);
    expect(commitMatchedRouteCalls).toHaveLength(0);
  });

  it("reads the owner claim before the link flow, the cloud chat, the route and any agent turn, answering in the chat", async () => {
    const order: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
      consumeOwnerClaim: (input) => {
        order.push("claim");
        seen.push(input as unknown as Record<string, unknown>);
        return {
          handled: true,
          reply: "Pronto: você agora é a dona ou o dono desta instalação.",
          result: { kind: "claimed", contactId: "contact_x", codeId: "occ_1" },
        };
      },
      answerLinkingDm: async () => {
        order.push("link");
        return false;
      },
      interceptCloudChat: async () => {
        order.push("cloud");
        return false;
      },
    });
    const send = (id: string, rawPayload: Record<string, unknown> = { pushName: "Luis Filipe", isGroup: false }) =>
      consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-${id}`,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: "5511947879044@s.whatsapp.net",
          from: "5511947879044@s.whatsapp.net",
          content: { type: "text", text: "7KQ2-9XHM-4RTV" },
          rawPayload,
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      });

    await send("claim-dm");
    expect(order).toEqual(["claim"]);
    expect(seen[0]).toMatchObject({
      text: "7KQ2-9XHM-4RTV",
      isDirectMessage: true,
      verifiedHumanSender: true,
      sender: { channel: "whatsapp", senderId: "5511947879044", instanceId: "instance-1" },
    });
    expect(sender.send).toHaveBeenCalledWith(
      "instance-1",
      "5511947879044@s.whatsapp.net",
      "Pronto: você agora é a dona ou o dono desta instalação.",
    );
    expect(promptCalls).toHaveLength(0);
    expect(commitMatchedRouteCalls).toHaveLength(0);

    // An echo of this account's own send is never a verified human sender.
    await send("claim-echo", { pushName: "Luis Filipe", isGroup: false, isFromMe: true });
    expect(seen.at(-1)).toMatchObject({ verifiedHumanSender: false });
  });

  // One cell per way a DM can be held or dropped before the dispatcher: the code is still read at the channel first.
  for (const cell of [
    { name: "dmPolicy open", policy: "open" as const, noRoute: false },
    { name: "dmPolicy closed", policy: "closed" as const, noRoute: false },
    { name: "dmPolicy pairing", policy: "pairing" as const, noRoute: false },
    { name: "no route", policy: "open" as const, noRoute: true },
  ]) {
    it(`reads the owner claim at the channel in the cell "${cell.name}", before the policy, the route and any agent turn`, async () => {
      dmPolicyForTest = cell.policy;
      if (cell.noRoute) routeResult = null;
      const seen: Array<Record<string, unknown>> = [];
      const sender = {
        send: mock(async () => {}),
        sendTyping: mock(async () => {}),
        markRead: mock(async () => {}),
      };
      const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
        consumeOwnerClaim: (input) => {
          seen.push(input as unknown as Record<string, unknown>);
          return {
            handled: true,
            reply: "Pronto: você agora é a dona ou o dono desta instalação.",
            result: { kind: "claimed", contactId: "contact_x", codeId: "occ_1" },
          };
        },
        answerLinkingDm: async () => false,
        interceptCloudChat: async () => false,
      });
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-cell-${cell.name}`,
        type: "message.received",
        payload: {
          externalId: `msg-cell-${cell.name}`,
          chatId: "5511947879044@s.whatsapp.net",
          from: "5511947879044@s.whatsapp.net",
          content: { type: "text", text: "7KQ2-9XHM-4RTV" },
          rawPayload: { pushName: "Luis Filipe", isGroup: false },
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      });
      expect(seen).toHaveLength(1);
      expect(sender.send).toHaveBeenCalledTimes(1);
      expect(promptCalls).toHaveLength(0);
      expect(commitMatchedRouteCalls).toHaveLength(0);
    });
  }

  it("does not read a media caption as an owner claim: only a text message is offered as one (parity with WhatsApp native)", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const consumer = new OmniConsumer(
      { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) } as never,
      "http://omni.local",
      "test-key",
      {
        resolveGroupMetadata: async () => null,
        consumeOwnerClaim: (input) => {
          seen.push(input as unknown as Record<string, unknown>);
          return { handled: false };
        },
        answerLinkingDm: async () => false,
        interceptCloudChat: async () => false,
      },
    );
    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-media-caption",
      type: "message.received",
      payload: {
        externalId: "msg-media-caption",
        chatId: "5511947879044@s.whatsapp.net",
        from: "5511947879044@s.whatsapp.net",
        content: { type: "image", text: "7KQ2-9XHM-4RTV" },
        rawPayload: { pushName: "Luis Filipe", isGroup: false },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });
    for (const input of seen) expect(input).toMatchObject({ verifiedHumanSender: false });
  });

  it("hands a cloud run's person's reply to the run, before any route or agent turn", async () => {
    contactByRef.set("contact_luis", { id: "contact_luis", status: "allowed", name: "Luis" });
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      instanceId: "instance-1",
      platformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      confidence: 1,
    });
    const intercepted: Array<Record<string, unknown>> = [];
    let takes = true;
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
      answerLinkingDm: async () => false,
      interceptCloudChat: async (message, reply) => {
        intercepted.push({ ...message });
        if (takes) await reply("Aprovado: create_issue na run run_1.");
        return takes;
      },
    });
    const send = (id: string, text: string) =>
      consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-${id}`,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: "5511947879044@s.whatsapp.net",
          from: "5511947879044@s.whatsapp.net",
          content: { type: "text", text },
          rawPayload: { pushName: "Luis Filipe", isGroup: false },
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      });

    await send("cloud-approve", "aprovar ab12cd");
    expect(intercepted).toEqual([
      {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "instance-1",
        chatId: "5511947879044@s.whatsapp.net",
        isGroup: false,
        contactId: "contact_luis",
        text: "aprovar ab12cd",
        replyToId: null,
      },
    ]);
    expect(sender.send).toHaveBeenCalledWith(
      "instance-1",
      "5511947879044@s.whatsapp.net",
      "Aprovado: create_issue na run run_1.",
    );
    expect(promptCalls).toHaveLength(0);
    expect(commitMatchedRouteCalls).toHaveLength(0);
    // Taken by the run is a terminal outcome: a redelivery after the in-flight window never reaches the run again.
    const inFlight = consumer["inboundMessagesInFlight"] as Map<string, number>;
    expect(inFlight.size).toBe(0);
    expect((consumer["processedInboundMessages"] as { size: number }).size).toBe(1);

    // A message the run does not take follows the normal route.
    takes = false;
    await send("cloud-other", "oi");
    expect(intercepted).toHaveLength(2);
    expect(commitMatchedRouteCalls).toHaveLength(1);
  });

  it("routes unresolved WhatsApp LID DMs by lid: identity instead of falling through to main", async () => {
    const lidRoute: RouteConfig = {
      pattern: "lid:224420715061374",
      accountId: "main",
      agent: "john",
      priority: 10,
      channel: "whatsapp",
    };
    const fallbackRoute: RouteConfig = {
      pattern: "*",
      accountId: "main",
      agent: "main",
      priority: 0,
    };
    configuredRoutes = [lidRoute, fallbackRoute];
    useAccountAgentFallback = true;
    routeResult = {
      sessionKey: "agent:john:dm:lid:224420715061374",
      sessionName: "john-dm-061374",
      dmScope: "per-peer",
      route: lidRoute,
      agent: {
        id: "john",
        cwd: agentCwd,
        mode: "active",
      },
    };
    actualGetOrCreateSession("agent:john:dm:lid:224420715061374", "john", agentCwd);

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-dm-lid-unresolved",
      type: "message.received",
      payload: {
        externalId: "msg-dm-lid-unresolved",
        chatId: "224420715061374@lid",
        from: "224420715061374@lid",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Dudu",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(commitMatchedRouteCalls).toHaveLength(1);
    expect(commitMatchedRouteCalls[0]?.params.phone).toBe("lid:224420715061374");
    expect(commitMatchedRouteCalls[0]?.matched.agentId).toBe("john");
    expect(commitMatchedRouteCalls[0]?.matched.route?.pattern).toBe("lid:224420715061374");
    expect(promptCalls).toHaveLength(1);
  });

  it("keeps a lid: route matching a LID DM whose sender resolved to a phone", async () => {
    const lidRoute: RouteConfig = {
      pattern: "lid:178035101794451",
      accountId: "main",
      agent: "john",
      priority: 10,
    };
    const fallbackRoute: RouteConfig = { pattern: "*", accountId: "main", agent: "main", priority: 0 };
    configuredRoutes = [lidRoute, fallbackRoute];
    useAccountAgentFallback = true;
    routeResult = {
      sessionKey: "agent:john:dm:5511947879044",
      sessionName: "john-dm-879044",
      dmScope: "per-peer",
      route: lidRoute,
      agent: { id: "john", cwd: agentCwd, mode: "active" },
    };
    actualGetOrCreateSession("agent:john:dm:5511947879044", "john", agentCwd);

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-dm-lid-resolved-route",
      type: "message.received",
      payload: {
        externalId: "msg-dm-lid-resolved-route",
        chatId: "178035101794451@lid",
        from: "178035101794451@lid",
        content: { type: "text", text: "oi" },
        rawPayload: { pushName: "Luis", resolvedSenderPhone: "5511947879044", isGroup: false },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    expect(commitMatchedRouteCalls).toHaveLength(1);
    expect(commitMatchedRouteCalls[0]?.params.phone).toBe("5511947879044");
    expect(commitMatchedRouteCalls[0]?.matched.agentId).toBe("john");
    expect(commitMatchedRouteCalls[0]?.matched.route?.pattern).toBe("lid:178035101794451");
  });

  it("does not canonicalize Slack U-ids when routing DMs", async () => {
    const slackRoute: RouteConfig = {
      pattern: "U012ABCDEF",
      accountId: "main",
      agent: "john",
      priority: 10,
      channel: "slack",
    };
    configuredRoutes = [slackRoute];
    useAccountAgentFallback = false;
    routeResult = {
      sessionKey: "agent:john:slack:dm:U012ABCDEF",
      sessionName: "john-dm-abcdef",
      dmScope: "per-peer",
      route: slackRoute,
      agent: {
        id: "john",
        cwd: agentCwd,
        mode: "active",
      },
    };
    actualGetOrCreateSession("agent:john:slack:dm:U012ABCDEF", "john", agentCwd);

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.slack.instance-1", {
      id: "evt-slack-uid",
      type: "message.received",
      payload: {
        externalId: "msg-slack-uid",
        chatId: "D012ABCDEF",
        from: "U012ABCDEF",
        content: {
          type: "text",
          text: "hello",
        },
        rawPayload: {
          isDm: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "slack",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(commitMatchedRouteCalls).toHaveLength(1);
    expect(commitMatchedRouteCalls[0]?.params.phone).toBe("U012ABCDEF");
    expect(commitMatchedRouteCalls[0]?.matched.agentId).toBe("john");
  });

  it("keeps an existing primary output subscription on repeated inbound from the same chat", async () => {
    const sessionKey = "agent:main:whatsapp:main:group:120363424772797713";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    for (const externalId of ["msg-primary-first", "msg-primary-second"]) {
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
        id: `evt-${externalId}`,
        type: "message.received",
        payload: {
          externalId,
          chatId: "120363424772797713@g.us",
          from: "178035101794451",
          content: {
            type: "text",
            text: "oi",
          },
          rawPayload: {
            pushName: "Luis Filipe",
            chatName: "ravi - dev",
            resolvedSenderPhone: "5511947879044",
            isGroup: true,
          },
        },
        metadata: {
          instanceId: "instance-1",
          channelType: "whatsapp-baileys",
          ingestMode: "realtime",
        },
        timestamp: Date.now(),
      });
    }

    const subscriptions = actualRouterSessionsModule.listSessionSubscriptions(sessionKey);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      role: "primary",
    });
    expect(subscriptions[0].outputAttachedAt).toBeDefined();
    expect(actualRouterDbModule.dbLegacySessionChatBindingsTableExists()).toBe(false);
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1][1].prompt).not.toContain("[session surface");
  });

  it("records consumer lag from plugin received timestamps in channel traces", async () => {
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });
    const pluginReceivedAt = Date.now() - 2_000;

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-consumer-lag",
      type: "message.received",
      payload: {
        externalId: "msg-consumer-lag",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "lag trace",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          pluginReceivedAt,
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(channelMessageTraceCalls).toHaveLength(1);
    expect(channelMessageTraceCalls[0].payloadJson).toMatchObject({
      pluginReceivedAtMs: pluginReceivedAt,
    });
    expect(
      (channelMessageTraceCalls[0].payloadJson as { consumerLagMs?: number }).consumerLagMs,
    ).toBeGreaterThanOrEqual(0);
  });

  it("renders inbound WhatsApp numeric mention placeholders as mentioned contact names", async () => {
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-mention",
      type: "message.received",
      payload: {
        externalId: "msg-mention",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "@91015272759397 viu quem marquei aqui?",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
          mentionedJids: ["91015272759397@lid"],
          mentionedContacts: [{ jid: "91015272759397@lid", name: "ravi" }],
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("@ravi viu quem marquei aqui?");
    expect(prompt.prompt).not.toContain("@91015272759397 viu quem marquei aqui?");
    expect(prompt.prompt).not.toContain("Contexto CRM de teste");
    expect(prompt.prompt).not.toContain("[Nota privada do Ravi");
    expect(prompt.prompt).not.toContain("Nota privada de identidade");
    expect(prompt.prompt).not.toContain("## Pessoas Mencionadas");
    expect(prompt.prompt).not.toContain("foi mencionado nesta mensagem");
    expect(prompt.context).toMatchObject({
      mentionedContactsContext: [
        {
          displayName: "ravi",
          summaryLines: ["Contexto CRM de teste para a pessoa mencionada."],
        },
      ],
    });
    expect(chatMessageCalls[0].content).toMatchObject({
      type: "text",
      text: "@ravi viu quem marquei aqui?",
    });
    expect(chatMessageCalls[0].rawProvenance).toMatchObject({
      rawPayload: {
        mentionedJids: ["91015272759397@lid"],
        mentionedContacts: [{ jid: "91015272759397@lid", name: "ravi" }],
      },
    });
  });

  it("leaves session-surface instructions to the central dispatcher", async () => {
    const sessionKey = "agent:main:whatsapp:main:group:120363424772797713";
    const primaryChat = actualDbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
      title: "ravi - dev",
    });
    actualRouterSessionsModule.attachChatToSession({
      sessionKey,
      chatId: primaryChat.id,
      role: "primary",
      attachedByType: "system",
      attachedReason: "test-primary",
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-attached-input",
      type: "message.received",
      payload: {
        externalId: "msg-attached-input",
        chatId: "120363424704882209@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "boa",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev - test",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    const inputChat = actualRouterDbModule.dbFindChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424704882209@g.us",
      chatType: "group",
    });
    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).not.toContain("[session surface");
    expect(prompt.prompt).not.toContain("ravi sessions unmute");
    expect(actualRouterSessionsModule.findSessionByAttachedChat(inputChat!.id)?.sessionKey).toBe(sessionKey);
  });

  it("stores inbound DM messages and runs contact intake before no-route return", async () => {
    routeResult = null;
    contactIntakeMode = "pending";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-intake-dm",
      type: "message.received",
      payload: {
        externalId: "msg-intake-dm",
        chatId: "5511999901234@s.whatsapp.net",
        from: "5511999901234@s.whatsapp.net",
        content: {
          type: "text",
          text: "olá, quero orçamento",
        },
        rawPayload: {
          pushName: "Lead Novo",
          resolvedSenderPhone: "5511999901234",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(ensureContactFromInboundCalls).toHaveLength(1);
    expect(ensureContactFromInboundCalls[0]).toMatchObject({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformSenderId: "5511999901234@s.whatsapp.net",
      contactIdentity: "5511999901234",
      displayName: "Lead Novo",
      chatType: "dm",
      providerMessageId: "msg-intake-dm",
      intakeMode: "pending",
    });
    expect(chatMessageCalls).toHaveLength(1);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-intake-dm",
      rawChatId: "5511999901234@s.whatsapp.net",
      rawSenderId: "5511999901234",
      normalizedSenderId: "5511999901234",
      actorType: "contact",
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
      messageType: "text",
    });
  });

  it("captures history-sync messages without replaying them to runtime", async () => {
    contactIntakeMode = "pending";
    const originalMessageTimestamp = 1_761_059_699;
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-history-sync-dm",
      type: "message.received",
      payload: {
        externalId: "msg-history-sync-dm",
        chatId: "5511999904321@s.whatsapp.net",
        from: "5511999904321@s.whatsapp.net",
        content: {
          type: "text",
          text: "mensagem antiga importada",
        },
        rawPayload: {
          pushName: "Lead Importado",
          resolvedSenderPhone: "5511999904321",
          isGroup: false,
          messageTimestamp: originalMessageTimestamp,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "history-sync",
      },
      timestamp: 1_777_777_777_000,
    });

    expect(ensureContactFromInboundCalls).toHaveLength(1);
    expect(chatMessageCalls).toHaveLength(1);
    expect(chatParticipantCalls).toHaveLength(1);
    expect(promptCalls).toHaveLength(0);
    expect(sessionParticipantCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-history-sync-dm",
      actorType: "contact",
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
      providerTimestamp: originalMessageTimestamp * 1000,
      rawProvenance: {
        ingestMode: "history-sync",
        rawPayload: {
          messageTimestamp: originalMessageTimestamp,
        },
      },
    });
  });

  it("ignores WhatsApp Status before chat or contact persistence", async () => {
    contactIntakeMode = "pending";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-status-broadcast",
      type: "message.received",
      payload: {
        externalId: "msg-status-broadcast",
        chatId: "status@broadcast",
        from: "5511999904321@s.whatsapp.net",
        content: {
          type: "image",
          text: "status must not become a private chat",
        },
        rawPayload: {
          pushName: "Status Author",
          resolvedSenderPhone: "5511999904321",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "history-sync",
      },
      timestamp: 1_777_777_777_000,
    });

    expect(ensureContactFromInboundCalls).toHaveLength(0);
    expect(chatMessageCalls).toHaveLength(0);
    expect(chatParticipantCalls).toHaveLength(0);
    expect(messageMetaSaveCalls).toHaveLength(0);
    expect(promptCalls).toHaveLength(0);
    expect(sessionParticipantCalls).toHaveLength(0);
  });

  it("captures old timestamp messages without replaying them to runtime", async () => {
    contactIntakeMode = "pending";
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-old-timestamp-dm",
      type: "message.received",
      payload: {
        externalId: "msg-old-timestamp-dm",
        chatId: "5511999909876@s.whatsapp.net",
        from: "5511999909876@s.whatsapp.net",
        content: {
          type: "text",
          text: "mensagem antiga sem flag",
        },
        rawPayload: {
          pushName: "Lead Antigo",
          resolvedSenderPhone: "5511999909876",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now() - 60_000,
    });

    expect(ensureContactFromInboundCalls).toHaveLength(1);
    expect(chatMessageCalls).toHaveLength(1);
    expect(chatParticipantCalls).toHaveLength(1);
    expect(promptCalls).toHaveLength(0);
    expect(sessionParticipantCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      providerMessageId: "msg-old-timestamp-dm",
      actorType: "contact",
      contactId: "contact_auto",
      platformIdentityId: "pi_auto",
      rawProvenance: {
        ingestMode: "realtime",
      },
    });
  });

  it("expands registered Ravi commands before building the channel envelope", async () => {
    const commandsDir = join(agentCwd, ".ravi", "commands");
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(
      join(commandsDir, "restart.md"),
      [
        "---",
        "description: Restart with a reason.",
        "arguments:",
        "  - reason",
        "---",
        'Use `ravi daemon restart -m "$reason"`.',
        "",
      ].join("\n"),
    );

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-command",
      type: "message.received",
      payload: {
        externalId: "msg-command",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: '#restart "ativar commands"',
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("Luis Filipe:");
    expect(prompt.prompt).toContain("## Ravi Command: #restart");
    expect(prompt.prompt).toContain('Use `ravi daemon restart -m "ativar commands"`.');
    expect(prompt.commands).toMatchObject([
      {
        id: "restart",
        scope: "agent",
        originalText: '#restart "ativar commands"',
        arguments: '"ativar commands"',
      },
    ]);
  });

  it("publishes hash-space messages as normal chat instead of command failures", async () => {
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-hash-space",
      type: "message.received",
      payload: {
        externalId: "msg-hash-space",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "# nota comum",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          chatName: "ravi - dev",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("Luis Filipe:");
    expect(prompt.prompt).toContain("# nota comum");
    expect(prompt.prompt).not.toContain("## Ravi Command:");
    expect(prompt.commands).toBeUndefined();
  });

  it("resets the runtime session and republishes an Omni message edit as a rebase replay", async () => {
    const sessionKey = "agent:main:whatsapp:main:group:120363424772797713";
    actualUpdateProviderSession(sessionKey, "codex", "provider-before-edit");
    actualChatDbModule.saveMessage("dev", "user", "[WhatsApp Ravi - Dev mid:msg-original] Luis: texto antigo", null, {
      agentId: "main",
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "120363424772797713@g.us",
      sourceMessageId: "msg-original",
    });
    actualChatDbModule.saveMessage("dev", "user", "[WhatsApp Ravi - Dev mid:msg-secret] Luis: senha: 132", null, {
      agentId: "main",
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "120363424772797713@g.us",
      sourceMessageId: "msg-secret",
    });
    messageMetaById.set("msg-original", {
      messageId: "msg-original",
      chatId: "120363424772797713@g.us",
      canonicalChatId: "chat_ravi_dev",
      actorType: "contact",
      contactId: "contact_luis",
      rawSenderId: "178035101794451",
      normalizedSenderId: "5511947879044",
      createdAt: Date.now(),
    });
    const abortRuntimeSession = mock((_sessionName: string, _provenance: RuntimeAbortProvenance) => true);
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
      abortRuntimeSession,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-edit",
      type: "message.received",
      payload: {
        externalId: "msg-original-edit-1",
        chatId: "120363424772797713@g.us",
        from: "120363424772797713@g.us",
        content: {
          type: "edit",
          text: "texto editado",
        },
        rawPayload: {
          editedMessageId: "msg-original",
          newText: "texto editado",
          editedAt: 1778000000000,
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(abortRuntimeSession.mock.calls[0]?.[0]).toBe("dev");
    expect(abortRuntimeSession.mock.calls[0]?.[1]).toMatchObject({
      source: "omni",
      action: "message.edited",
      reason: "message_edited_restart",
      correlationId: "msg-original-edit-1",
      request: {
        messageId: "msg-original",
        editEventId: "msg-original-edit-1",
      },
    });
    expect(actualGetSession(sessionKey)?.sdkSessionId).toBeUndefined();
    expect(actualGetSession(sessionKey)?.runtimeProvider).toBeUndefined();
    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("## Mensagem editada detectada pelo Omni");
    expect(prompt.prompt).toContain("## Runtime session rebase");
    expect(prompt.prompt).toContain("Mensagem original: msg-original");
    expect(prompt.prompt).toContain("[Message edited]\ntexto editado");
    expect(prompt.prompt).toContain("senha: 132");
    expect(prompt.prompt).not.toContain("texto antigo\n</message>");
    expect(prompt._humanUrgent).toBe(true);
    expect(prompt.context).toMatchObject({
      isEditedMessage: true,
      editedMessageId: "msg-original",
      editEventId: "msg-original-edit-1",
      editedAt: 1778000000000,
      actorType: "contact",
      contactId: "contact_luis",
      rawSenderId: "178035101794451",
      normalizedSenderId: "5511947879044",
    });
  });

  it("keeps the edit of a quote-reply on the edit path even while the quoted question is open", async () => {
    const sessionKey = "agent:main:whatsapp:main:group:120363424772797713";
    actualUpdateProviderSession(sessionKey, "codex", "provider-before-edit");
    actualChatDbModule.saveMessage("dev", "user", "[WhatsApp Ravi - Dev mid:msg-answered] Luis: Atlas", null, {
      agentId: "main",
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "120363424772797713@g.us",
      sourceMessageId: "msg-answered",
    });
    messageMetaById.set("msg-answered", {
      messageId: "msg-answered",
      chatId: "120363424772797713@g.us",
      canonicalChatId: "chat_ravi_dev",
      actorType: "contact",
      contactId: "contact_luis",
      rawSenderId: "178035101794451",
      normalizedSenderId: "5511947879044",
      createdAt: Date.now(),
    });
    const answersPersonQuestion = mock((_reply: Record<string, unknown>) => true);
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
      abortRuntimeSession: () => true,
      answersPersonQuestion,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-edit-answer",
      type: "message.received",
      payload: {
        externalId: "msg-answered-edit-1",
        chatId: "120363424772797713@g.us",
        from: "120363424772797713@g.us",
        replyToId: "question-1",
        content: { type: "edit", text: "Atlas 2" },
        rawPayload: {
          editedMessageId: "msg-answered",
          newText: "Atlas 2",
          editedAt: 1778000000000,
          isGroup: true,
        },
      },
      metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
      timestamp: Date.now(),
    });

    // The edit already restarted the session by the time the reply is announced: it must run its turn.
    expect(answersPersonQuestion).not.toHaveBeenCalled();
    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("## Mensagem editada detectada pelo Omni");
    expect(prompt._skipTurn).toBeUndefined();
    expect(prompt._humanUrgent).toBe(true);
  });

  it("observes same-instance agent messages without publishing a prompt", async () => {
    platformIdentityByUser.set("5511000000000", {
      id: "pi_agent_sender",
      ownerType: "agent",
      ownerId: "dev",
      channel: "whatsapp",
      instanceId: "instance-1",
      platformUserId: "5511000000000@s.whatsapp.net",
      normalizedPlatformUserId: "5511000000000",
      confidence: 1,
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-agent",
      type: "message.received",
      payload: {
        externalId: "msg-agent",
        chatId: "5511999999999@s.whatsapp.net",
        from: "5511000000000@s.whatsapp.net",
        content: {
          type: "text",
          text: "status",
        },
        rawPayload: {
          pushName: "Ravi Dev",
          isGroup: false,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(sessionParticipantCalls).toHaveLength(0);
    expect(chatParticipantCalls[0]).toMatchObject({
      agentId: "dev",
      contactId: null,
      platformIdentityId: "pi_agent_sender",
      role: "agent",
    });
    expect(chatMessageCalls[0]).toMatchObject({
      actorType: "agent",
      agentId: "dev",
      platformIdentityId: "pi_agent_sender",
      rawSenderId: "5511000000000",
      normalizedSenderId: "5511000000000",
    });
    expect(messageMetaSaveCalls[0][2]).toMatchObject({
      actorType: "agent",
      agentId: "dev",
      platformIdentityId: "pi_agent_sender",
      rawSenderId: "5511000000000",
      normalizedSenderId: "5511000000000",
    });
  });

  it("observes cross-instance agent messages without publishing a prompt", async () => {
    platformIdentityByLookup.set(
      platformIdentityLookupKey({ channel: "phone", instanceId: "", platformUserId: "551153045142" }),
      {
        id: "pi_legacy_hana_contact",
        ownerType: "contact",
        ownerId: "contact_hana_legacy",
        channel: "phone",
        instanceId: "",
        platformUserId: "551153045142",
        normalizedPlatformUserId: "551153045142",
        confidence: 0.9,
      },
    );
    agentPlatformIdentityByUser.set("551153045142", {
      id: "pi_hana_agent",
      ownerType: "agent",
      ownerId: "dev",
      channel: "whatsapp",
      instanceId: "instance-hana",
      platformUserId: "551153045142@s.whatsapp.net",
      normalizedPlatformUserId: "551153045142",
      confidence: 1,
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-agent-cross-instance",
      type: "message.received",
      payload: {
        externalId: "msg-agent-cross-instance",
        chatId: "120363424772797713@g.us",
        from: "551153045142@s.whatsapp.net",
        content: {
          type: "text",
          text: "resposta da outra conta-agent",
        },
        rawPayload: {
          pushName: "Hana",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(0);
    expect(sessionParticipantCalls).toHaveLength(0);
    expect(chatMessageCalls[0]).toMatchObject({
      actorType: "agent",
      agentId: "dev",
      platformIdentityId: "pi_hana_agent",
      rawSenderId: "551153045142",
      normalizedSenderId: "551153045142",
    });
    expect(chatParticipantCalls[0]).toMatchObject({
      agentId: "dev",
      contactId: null,
      platformIdentityId: "pi_hana_agent",
      role: "agent",
    });
    expect(messageMetaSaveCalls[0][2]).toMatchObject({
      actorType: "agent",
      agentId: "dev",
      platformIdentityId: "pi_hana_agent",
      rawSenderId: "551153045142",
      normalizedSenderId: "551153045142",
    });
  });

  it("updates inbound contact interaction when a group sender resolves to a contact", async () => {
    contactByRef.set("contact_luis", {
      id: "contact_luis",
      status: "allowed",
      name: "Luis",
    });
    platformIdentityByUser.set("5511947879044", {
      id: "pi_luis",
      ownerType: "contact",
      ownerId: "contact_luis",
      channel: "whatsapp",
      instanceId: "instance-1",
      platformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      confidence: 1,
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-contact-inbound",
      type: "message.received",
      payload: {
        externalId: "msg-contact-inbound",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "oi",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(recordInboundCalls).toEqual(["contact_luis"]);
    expect(messageMetaSaveCalls[0][2]).toMatchObject({
      actorType: "contact",
      contactId: "contact_luis",
      platformIdentityId: "pi_luis",
    });
    expect(sessionParticipantCalls[0]).toMatchObject({
      ownerType: "contact",
      ownerId: "contact_luis",
      platformIdentityId: "pi_luis",
      role: "human",
    });
  });

  it("registers a connected channel account as an agent platform identity", async () => {
    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key");

    await consumer["handleInstanceEvent"]("instance.connected.whatsapp-baileys.instance-1", {
      id: "evt-connected",
      type: "instance.connected",
      payload: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        profileName: "Ravi Dev",
        ownerIdentifier: "5511000000000@s.whatsapp.net",
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
      },
      timestamp: Date.now(),
    });

    expect(agentPlatformIdentityCalls[0]).toMatchObject({
      agentId: "main",
      channel: "whatsapp-baileys",
      instanceId: "instance-1",
      platformUserId: "5511000000000@s.whatsapp.net",
      platformDisplayName: "Ravi Dev",
      linkedBy: "auto",
      linkReason: "omni_instance_connected",
    });
  });

  it("saves transcribed inbound audio and exposes the attachment path in the prompt", async () => {
    const audioBuffer = Buffer.from("audio-bytes");
    const audioPath = join(agentCwd, "attachments", "msg-audio.ogg");
    fetchCachedOmniMediaMock.mockImplementation(async () => audioBuffer);
    saveToAgentAttachmentsMock.mockImplementation(async () => audioPath);
    transcribeAudioMock.mockImplementation(async () => ({ text: "fala transcrita" }));

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-audio",
      type: "message.received",
      payload: {
        externalId: "msg-audio",
        chatId: "120363424772797713@g.us",
        from: "5511947879044@s.whatsapp.net",
        content: {
          type: "audio",
          mediaUrl: "https://omni.local/media/msg-audio",
          mimeType: "audio/ogg; codecs=opus",
        },
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(fetchCachedOmniMediaMock).toHaveBeenCalledWith(
      { instanceId: "instance-1", chatExternalId: "120363424772797713@g.us", externalId: "msg-audio" },
      "http://omni.local",
      "test-key",
      16 * 1024 * 1024,
      "audio/ogg; codecs=opus",
    );
    expect(saveToAgentAttachmentsMock).toHaveBeenCalledWith(
      audioBuffer,
      agentCwd,
      "msg-audio",
      "audio/ogg; codecs=opus",
    );
    expect(transcribeAudioMock).toHaveBeenCalledWith(audioBuffer, "audio/ogg; codecs=opus");
    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("[Audio]\nTranscript:\nfala transcrita");
    expect(prompt.prompt).toContain(`file: ${audioPath}`);
    expect(messageMetaSaveCalls.at(-1)).toMatchObject([
      "msg-audio",
      "120363424772797713@g.us",
      {
        transcription: "fala transcrita",
        mediaPath: audioPath,
        mediaType: "audio",
      },
    ]);
  });

  it("includes stored audio transcription when replying to a quoted WhatsApp audio", async () => {
    messageMetaById.set("quoted-audio-1", {
      messageId: "quoted-audio-1",
      chatId: "120363424772797713@g.us",
      transcription: "transcrição completa do áudio citado",
      mediaType: "audio",
      createdAt: Date.now(),
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-quoted-audio",
      type: "message.received",
      payload: {
        externalId: "reply-1",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "ouviu?",
        },
        replyToId: "quoted-audio-1",
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
          message: {
            extendedTextMessage: {
              text: "ouviu?",
              contextInfo: {
                stanzaId: "quoted-audio-1",
                participant: "5511947879044@s.whatsapp.net",
                quotedMessage: {
                  audioMessage: {
                    mimetype: "audio/ogg; codecs=opus",
                  },
                },
              },
            },
          },
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("[Replying to Luis mid:quoted-audio-1]");
    expect(prompt.prompt).toContain("[Audio]\nTranscript:\ntranscrição completa do áudio citado");
    expect(prompt.prompt).not.toContain("\n[audio]\n");
  });

  it("uses stored transcription when only normalized replyToId is available", async () => {
    messageMetaById.set("quoted-audio-2", {
      messageId: "quoted-audio-2",
      chatId: "120363424772797713@g.us",
      transcription: "histórico recuperado pelo metadata db",
      mediaType: "audio",
      createdAt: Date.now(),
    });

    const sender = {
      send: mock(async () => {}),
      sendTyping: mock(async () => {}),
      markRead: mock(async () => {}),
    };
    const consumer = new OmniConsumer(sender as never, "http://omni.local", "test-key", {
      resolveGroupMetadata: async () => null,
    });

    await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", {
      id: "evt-reply-id-only",
      type: "message.received",
      payload: {
        externalId: "reply-2",
        chatId: "120363424772797713@g.us",
        from: "178035101794451",
        content: {
          type: "text",
          text: "sim",
        },
        replyToId: "quoted-audio-2",
        rawPayload: {
          pushName: "Luis Filipe",
          resolvedSenderPhone: "5511947879044",
          isGroup: true,
        },
      },
      metadata: {
        instanceId: "instance-1",
        channelType: "whatsapp-baileys",
        ingestMode: "realtime",
      },
      timestamp: Date.now(),
    });

    expect(promptCalls).toHaveLength(1);
    const [, prompt] = promptCalls[0];
    expect(prompt.prompt).toContain("[Replying to unknown mid:quoted-audio-2]");
    expect(prompt.prompt).toContain("[Audio]\nTranscript:\nhistórico recuperado pelo metadata db");
  });

  describe("chat subscription x route's forced session", () => {
    // Spec sessions/attach: an automatic subscription loses to a route that
    // forces a session; an explicit attach keeps the chat on its session and
    // the route's forced session is dropped for that chat. Before the fix the
    // consumer handed the commit a match that still forced the route's session,
    // and the commit renamed the attached session to the route's name.
    const PEER = "5511988887777";
    const FORCED = "colleague-room";

    function peerDm(id: string) {
      return {
        id,
        type: "message.received",
        payload: {
          externalId: `msg-${id}`,
          chatId: `${PEER}@s.whatsapp.net`,
          from: `${PEER}@s.whatsapp.net`,
          content: { type: "text", text: "oi" },
          rawPayload: { pushName: "Peer", isGroup: false },
        },
        metadata: { instanceId: "instance-1", channelType: "whatsapp-baileys", ingestMode: "realtime" },
        timestamp: Date.now(),
      };
    }

    function consumer() {
      const sender = { send: mock(async () => {}), sendTyping: mock(async () => {}), markRead: mock(async () => {}) };
      return new OmniConsumer(sender as never, "http://omni.local", "test-key", {
        resolveGroupMetadata: async () => null,
      });
    }

    // Routing's own first inbound attaches the peer's chat (automatically) to
    // the session the commit returned; this finds that chat.
    async function firstInboundChatId(omni: InstanceType<typeof OmniConsumer>): Promise<string> {
      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-first") as never);
      const key = String(routeResult?.sessionKey);
      const subscription = actualRouterSessionsModule.listSessionSubscriptions(key)[0];
      if (!subscription) throw new Error("the first inbound did not attach the chat");
      return subscription.chatId;
    }

    function reattach(chatId: string, fromKey: string, toKey: string, attachedByType: "user" | "system") {
      actualGetOrCreateSession(toKey, "main", agentCwd);
      actualRouterSessionsModule.detachChatFromSession(fromKey, chatId);
      actualRouterSessionsModule.attachChatToSession({
        sessionKey: toKey,
        chatId,
        role: "primary",
        attachedByType,
        attachedReason: "test",
        setOutputTarget: true,
      });
    }

    function forceSession(session: string) {
      configuredRoutes = [{ pattern: PEER, accountId: "main", agent: "main", session }];
    }

    it("keeps an explicit attach on its session and hands the commit a route that no longer forces another", async () => {
      const omni = consumer();
      const chatId = await firstInboundChatId(omni);
      reattach(chatId, String(routeResult?.sessionKey), "agent:main:attached", "user");
      forceSession(FORCED);

      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-second") as never);

      expect(commitMatchedRouteCalls).toHaveLength(2);
      const matched = commitMatchedRouteCalls[1]!.matched;
      expect(matched.sessionKey).toBe("agent:main:attached");
      expect(matched.route?.pattern).toBe(PEER);
      expect(matched.route?.session).toBeUndefined();
    }, 20_000);

    it("keeps an explicit attach that already is the session the route computes", async () => {
      const omni = consumer();
      const chatId = await firstInboundChatId(omni);
      // The wildcard-free route for this peer computes agent:main:main (dmScope main).
      reattach(chatId, String(routeResult?.sessionKey), "agent:main:main", "user");
      forceSession(FORCED);

      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-second") as never);

      const matched = commitMatchedRouteCalls[1]!.matched;
      expect(matched.sessionKey).toBe("agent:main:main");
      expect(matched.route?.session).toBeUndefined();
    }, 20_000);

    it("lets the route's forced session beat an automatic subscription and rebinds the chat", async () => {
      const omni = consumer();
      const chatId = await firstInboundChatId(omni);
      const staleKey = String(routeResult?.sessionKey);
      forceSession(FORCED);
      const forcedKey = "agent:main:colleague-room";
      actualGetOrCreateSession(forcedKey, "main", agentCwd, { name: FORCED });
      routeResult = { ...routeResult, sessionKey: forcedKey, sessionName: FORCED };

      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-second") as never);

      const matched = commitMatchedRouteCalls[1]!.matched;
      // The route is committed as matched, not rerouted to the old session...
      expect(matched.sessionKey).not.toBe(staleKey);
      expect(matched.route?.session).toBe(FORCED);
      // ...and the stale automatic subscription is released, the chat rebound.
      expect(actualRouterSessionsModule.listSessionSubscriptions(staleKey)).toEqual([]);
      expect(actualRouterSessionsModule.findSessionByAttachedChat(chatId)?.sessionKey).toBe(forcedKey);
    }, 20_000);

    it("keeps an automatic subscription when the route's forced session lives on another instance", async () => {
      const omni = consumer();
      const chatId = await firstInboundChatId(omni);
      const staleKey = String(routeResult?.sessionKey);
      forceSession(FORCED);
      // attachChatToSession refuses a session on another instance and the commit
      // only checks the agent, so a route that won here would release the
      // subscription and then fail to rebind the chat.
      const forcedKey = "agent:main:colleague-room";
      actualGetOrCreateSession(forcedKey, "main", agentCwd, {
        name: FORCED,
        channel: "whatsapp",
        accountId: "other-account",
      });

      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-second") as never);

      // The subscription keeps the chat: the commit is handed its session, with
      // no forced session left on the route, and nothing is released.
      const matched = commitMatchedRouteCalls[1]!.matched;
      expect(matched.sessionKey).toBe(staleKey);
      expect(matched.route?.session).toBeUndefined();
      expect(actualRouterSessionsModule.findSessionByAttachedChat(chatId)?.sessionKey).toBe(staleKey);
      expect(actualRouterSessionsModule.listSessionSubscriptions(forcedKey)).toEqual([]);
    }, 20_000);

    it("keeps the route's forced session when the subscription already is that session", async () => {
      const omni = consumer();
      const chatId = await firstInboundChatId(omni);
      const forcedKey = "agent:main:colleague-room";
      actualGetOrCreateSession(forcedKey, "main", agentCwd, { name: FORCED });
      reattach(chatId, String(routeResult?.sessionKey), forcedKey, "system");
      forceSession(FORCED);

      await omni["handleMessageEvent"]("message.received.whatsapp-baileys.instance-1", peerDm("evt-second") as never);

      const matched = commitMatchedRouteCalls[1]!.matched;
      expect(matched.sessionKey).toBe(forcedKey);
      expect(matched.route?.session).toBe(FORCED);
      expect(actualRouterSessionsModule.findSessionByAttachedChat(chatId)?.sessionKey).toBe(forcedKey);
    }, 20_000);
  });
});

describe("OmniSender knowledge egress (last hop)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("guards text sent to a guarded chat, given the Omni UUID and a normalized JID", async () => {
    const { OmniSender } = await import("./sender.js");
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = mock(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { messageId: "msg-1", status: "sent" } });
    }) as unknown as typeof fetch;
    const lookups: Array<[string, string]> = [];
    const sender = new OmniSender("http://omni.local", "test-key", {
      knowledgeGuard: (instanceId, to) => {
        lookups.push([instanceId, to]);
        return to === "5511999990000@s.whatsapp.net"
          ? {
              sessionName: "kagent-dm-1",
              agentId: "kagent",
              instanceId: "wa-main",
              channel: "whatsapp",
              chatId: "5511999990000@s.whatsapp.net",
              normalizedChatId: "5511999990000@s.whatsapp.net",
              contactId: "contact-1",
              guardedUntil: Date.now() + 60_000,
            }
          : null;
      },
    });

    await sender.send(
      "11111111-2222-4333-8444-555555555555",
      "5511999990000@s.whatsapp.net",
      "veja console.ravi.bot/x",
    );
    await sender.send("11111111-2222-4333-8444-555555555555", "120363@g.us", "veja console.ravi.bot/x");

    expect(lookups[0]).toEqual(["11111111-2222-4333-8444-555555555555", "5511999990000@s.whatsapp.net"]);
    expect(bodies[0]?.text).toBe("veja [link removido]");
    expect(bodies[1]?.text).toBe("veja console.ravi.bot/x");
  });
});
