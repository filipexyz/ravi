import { reserveDecisionEdit } from "./decision-edit-retry.js";
import * as presentations from "./decision-presentations.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "./link-open.js";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { configStore } from "../../config-store.js";
import {
  addContactTag,
  removeContactTag,
  createContact,
  ensureContactFromInbound,
  findContactsByTag,
  getContact,
  getContactById,
  getContactDetails,
  getPendingContacts,
  linkContactIdentity,
  listAccountPendingChats,
  listAccountPendingContacts,
  resolvePlatformIdentity,
  unlinkContactIdentity,
  updateContact,
  upsertAgentPlatformIdentity,
  upsertContactFromPlatformIdentity,
} from "../../contacts.js";
import { dbGetCloudChatApproval, dbRecordCloudChatApproval } from "../../cloud-agents/chat-db.js";
import { dbSetLibraryAgentDescription, dbSetLibraryAgentListed } from "../../library/agents-db.js";
import { InstancesPendingCommands } from "../../cli/commands/instances.js";
import { nats } from "../../nats.js";
import { matchRoute } from "../../router/resolver.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { storeSlackInteractionResponseUrl } from "./interactions.js";
import { canWithCapabilities } from "../../permissions/provider-runtime.js";
import {
  attachChatToSession,
  detachChatFromSession,
  getOrCreateSession,
  getSession,
  getSessionByName,
  listSessionSubscriptions,
  loadRouterConfig,
} from "../../router/index.js";
import type { AgentConfig } from "../../router/index.js";
import {
  dbFindChatMessage,
  dbGetChat,
  dbGetChannelBackendIngressReceiptByTurnId,
  dbGetContext,
  dbLegacySessionChatBindingsTableExists,
  dbListChatParticipants,
  dbUpsertChat,
  dbUpsertChatParticipant,
  dbUpsertInstance,
  getDb,
} from "../../router/router-db.js";
import { NO_OWNER_SINCE_SETTING } from "../../permissions/source/no-owner.js";
import { dbSetSetting } from "../../router/router-db.js";
import type { InstanceConfig } from "../../router/router-db.js";
import { issueOwnerClaimCode } from "../../permissions/owner-claim/service.js";
import type { RouterConfig } from "../../router/types.js";
import type { MessageContext, MessageTarget, RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import {
  buildRuntimeRequestContext,
  refreshRuntimeRequestContextForTurn,
} from "../../runtime/runtime-request-context.js";
import type { TaskRuntimeResolution } from "../../tasks/types.js";
import {
  normalizeSlackReactionName,
  resolveSlackApiChannelId,
  resolveSlackApiTimestamp,
} from "./chat-action-target.js";
import {
  SlackAssistantThreadPresence,
  SlackChatActionDelivery,
  SlackPresenceStack,
  SlackReactionPresence,
  SlackSocketModeService,
  type SlackSocketModeServiceOptions,
  SlackTextDelivery,
  createSlackNativeRuntimesFromEnv,
  slackClientMessageId,
} from "./socket-mode.js";
import { SlackApiError, type SlackWebApiClient } from "./client.js";
import { processChannelPresenceRequest } from "../presence-consumer.js";
import { postSlackMarkdown } from "./markdown-delivery.js";
import { buildSlackThreadCard } from "./thread-card.js";
import { claimCardEdit, dueCardRetries } from "./thread-card-store.js";
import {
  acceptSlackInboundEnvelope,
  claimSlackInboundEnvelope,
  getSlackInboundEnvelope,
  markSlackInboundEnvelopeProcessed,
  pruneProcessedSlackInboundEnvelopes,
} from "./inbound-inbox.js";
import {
  claimSlackThreadCreation,
  completeSlackThreadCreation,
  createSlackThreadLifecycle,
  getSlackThreadLifecycle,
  markSlackThreadRootDelivered,
} from "./thread-lifecycle-store.js";
import { encodeSlackBackendConversationId, decodeSlackBackendConversationId } from "./backend-conversation-id.js";
import { SlackGatewayModeService } from "./gateway-mode.js";
import { addOpsHomeRecipient } from "./ops-home.js";
import { readOwnerHomeTab, writeOwnerHomeTab } from "../../ops/owner-home.js";
import { askDecisionRecord } from "../../decisions/store.js";
import { setApprovalGrantorRouterConfigForTest } from "./grantors.js";
import { formatDecisionChoice, parseDecisionChoice } from "../../decisions/question.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import type { SlackNormalizedMessage, SlackRoutingPolicy, SlackSocketEnvelope } from "./types.js";

class FakeSlackWebSocket extends EventEmitter {
  readyState = 0;
  readonly ping = mock(() => {});
  readonly send = mock((_data: string) => {});
  readonly terminate = mock(() => {
    this.readyState = 3;
  });

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  receive(payload: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(payload)));
  }

  receivePong(): void {
    this.emit("pong");
  }

  fail(): void {
    this.emit("error", new Error("fake socket failure"));
  }

  closeFromPeer(): void {
    this.readyState = 3;
    this.emit("close", 1006, Buffer.alloc(0));
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(1);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSocketLifecycleHarness(
  overrides: {
    reconnectDelayMs?: number;
    heartbeatIntervalMs?: number;
    pongTimeoutMs?: number;
    helloTimeoutMs?: number;
  } = {},
) {
  const sockets: FakeSlackWebSocket[] = [];
  const openSocketConnection = mock(async () => `wss://socket-${sockets.length + 1}.example.test`);
  const service = new SlackSocketModeService({
    appToken: "xapp-test",
    botToken: "xoxb-test",
    accountId: "test-slack",
    webClient: { openSocketConnection } as never,
    openWebSocket: () => {
      const socket = new FakeSlackWebSocket();
      sockets.push(socket);
      return socket as never;
    },
    reconnectDelayMs: overrides.reconnectDelayMs ?? 2,
    heartbeatIntervalMs: overrides.heartbeatIntervalMs ?? 30,
    pongTimeoutMs: overrides.pongTimeoutMs ?? 15,
    helloTimeoutMs: overrides.helloTimeoutMs ?? 50,
  });
  return { service, sockets, openSocketConnection };
}

let stateDir: string | null = null;

function seedAgent(id: string, cwd: string): void {
  const now = Date.now();
  getDb()
    .prepare(
      `
      INSERT INTO agents (id, name, cwd, dm_scope, created_at, updated_at)
      VALUES (?, ?, ?, 'per-peer', ?, ?)
      ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at
      `,
    )
    .run(id, id, cwd, now, now);
}

function slackChannel(input: {
  name: string;
  credentialConnection?: string;
  enabled?: boolean;
  defaults?: Record<string, unknown>;
}) {
  return {
    name: input.name,
    provider: "slack",
    enabled: input.enabled ?? true,
    ...(input.credentialConnection ? { credentialConnection: input.credentialConnection } : {}),
    ...(input.defaults ? { defaults: input.defaults } : {}),
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("Slack Socket Mode routing", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-socket-mode-");
    seedAgent("ravi-hil", "/tmp/ravi-hil");
    configStore.refresh();
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("scopes native text delivery to explicit Slack workspace aliases", () => {
    const slug = "ravi-rbbt-slack";
    const uuid = "0bc9635c-1ee9-42e3-9112-95be9cdb0334";
    const otherUuid = "11111111-2222-3333-4444-555555555555";
    const delivery = new SlackTextDelivery({} as never, {} as never, {
      accountId: slug,
      routeAccountId: slug,
      instanceId: slug,
      connection: slug,
      instanceAliases: [uuid, slug],
    });

    expect(
      delivery.supports({
        channel: "slack",
        accountId: uuid,
        instanceId: uuid,
        chatId: "C123",
      }),
    ).toBe(true);
    expect(
      delivery.supports({
        channel: "slack",
        accountId: otherUuid,
        instanceId: otherUuid,
        chatId: "C456",
      }),
    ).toBe(false);
    expect(
      delivery.supports({
        channel: "slack",
        accountId: slug,
        instanceId: otherUuid,
        chatId: "C456",
      }),
    ).toBe(false);
  });

  it("holds an unknown Slack DM for owner review and hydrates its human profile", async () => {
    dbUpsertInstance({
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      contactIntakeMode: "pending",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const usersInfo = mock(async () => ({
      ok: true,
      user: {
        id: "U123",
        name: "luis",
        profile: { display_name: "Luis", real_name: "Luis Filipe", image_72: "https://avatars.slack-edge.com/u123" },
      },
    }));
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: {
          "slack-main": {
            name: "slack-main",
            instanceId: "slack-main",
            channel: "slack",
            dmPolicy: "pairing",
            groupPolicy: "allowlist",
            contactIntakeMode: "pending",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { usersInfo } as never,
    });

    await service.handleEnvelope({
      envelope_id: "Ev-owner-candidate",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-owner-candidate",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "D123",
          channel_type: "im",
          user: "U123",
          text: "oi Ravi",
          ts: "1713000000.000100",
        },
      },
    });

    expect(published).toHaveLength(0);
    expect(usersInfo).toHaveBeenCalledWith("U123", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(listAccountPendingContacts("slack-main")).toMatchObject([
      { accountId: "slack-main", phone: "U123", name: "Luis", chatId: "D123", isGroup: false },
    ]);
    const contact = getPendingContacts()[0];
    expect(contact?.name).toBe("Luis");
    expect(
      resolvePlatformIdentity({ channel: "slack", instanceId: "slack-main", platformUserId: "U123" }),
    ).toMatchObject({ ownerType: "contact", platformDisplayName: "Luis" });
  });

  it.each(["off", "pending"] as const)(
    "admits a new Slack DM after contact approval with intake %s and no explicit route",
    async (intakeMode) => {
      const accountId = "slack-pairing";
      const instanceAlias = "aaaaaaaa-bbbb-cccc-dddd-111111111111";
      const userId = "U0ABC4D44EF";
      dbUpsertInstance({
        name: accountId,
        instanceId: instanceAlias,
        channel: "slack",
        agent: "ravi-hil",
        dmPolicy: "pairing",
        groupPolicy: "allowlist",
        contactIntakeMode: intakeMode,
      });
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const service = new SlackSocketModeService({
        appToken: "xapp-test",
        botToken: "xoxb-test",
        accountId,
        routeAccountId: accountId,
        instanceId: instanceAlias,
        getRouterConfig: loadRouterConfig,
        publishPrompt: async (sessionName, payload) => {
          published.push({ sessionName, payload });
        },
        webClient: {
          usersInfo: mock(async () => ({
            ok: true,
            user: { id: userId, profile: { display_name: "New Person" } },
          })),
        } as never,
      });
      const inbound = (eventId: string, ts: string): SlackSocketEnvelope => ({
        envelope_id: eventId,
        type: "events_api",
        payload: {
          type: "event_callback",
          team_id: "TTEST",
          event_id: eventId,
          event_time: 1_713_000_000,
          event: { type: "message", channel: "D0TESTDM", channel_type: "im", user: userId, text: "hello", ts },
        },
      });

      await service.handleEnvelope(inbound("Ev-pairing-before", "1713000000.000610"));

      expect(published).toHaveLength(0);
      expect(listAccountPendingContacts(accountId)).toMatchObject([
        { accountId, phone: userId, name: "New Person", chatId: "D0TESTDM" },
      ]);
      if (intakeMode === "off") {
        expect(
          resolvePlatformIdentity({ channel: "slack", instanceId: instanceAlias, platformUserId: userId }),
        ).toBeNull();
      }
      const emit = spyOn(nats, "emit").mockResolvedValue(undefined);
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        new InstancesPendingCommands().approve(accountId, userId, undefined, true);
      } finally {
        emit.mockRestore();
        log.mockRestore();
      }

      const identity = resolvePlatformIdentity({ channel: "slack", instanceId: instanceAlias, platformUserId: userId });
      expect(identity).toMatchObject({
        channel: "slack",
        instanceId: instanceAlias,
        platformUserId: userId,
        ownerType: "contact",
      });
      const details = getContactDetails(identity!.ownerId!);
      expect(details?.contact).toMatchObject({ displayName: "New Person", primaryPhone: null });
      expect(details?.policy?.status).toBe("allowed");
      expect(details?.platformIdentities).toHaveLength(1);
      expect(getContact("0444")).toBeNull();
      expect(listAccountPendingContacts(accountId)).toEqual([]);

      await service.handleEnvelope(inbound("Ev-pairing-after", "1713000000.000620"));

      expect(published).toHaveLength(1);
      expect(published[0]?.payload.source).toMatchObject({
        channel: "slack",
        actorType: "contact",
        contactId: identity!.ownerId,
        platformIdentityId: identity!.id,
      });
      expect(listAccountPendingContacts(accountId)).toEqual([]);
      expect(getContactDetails(identity!.ownerId!)?.platformIdentities).toHaveLength(1);
    },
  );

  it.each(["other workspace", "blocked", "opted out", "different allowed agent", "alias conflict"] as const)(
    "keeps a Slack DM under pairing review for an %s contact",
    async (scenario) => {
      const accountId = "slack-pairing";
      const instanceAlias = "aaaaaaaa-bbbb-cccc-dddd-111111111111";
      const userId = "U0ABC4D44EF";
      dbUpsertInstance({
        name: accountId,
        instanceId: instanceAlias,
        channel: "slack",
        agent: "ravi-hil",
        dmPolicy: "pairing",
        contactIntakeMode: "off",
      });
      const contact = upsertContactFromPlatformIdentity({
        channel: "slack",
        instanceId: scenario === "other workspace" ? "other-workspace" : instanceAlias,
        platformUserId: userId,
        status: scenario === "blocked" ? "blocked" : "allowed",
      });
      if (scenario === "opted out") updateContact(contact.id, { opt_out: true });
      if (scenario === "different allowed agent") updateContact(contact.id, { allowedAgents: ["another-agent"] });
      if (scenario === "alias conflict") {
        upsertContactFromPlatformIdentity({
          channel: "slack",
          instanceId: accountId,
          platformUserId: userId,
          status: "allowed",
        });
      }
      const publishPrompt = mock(async () => {});
      const service = new SlackSocketModeService({
        appToken: "xapp-test",
        botToken: "xoxb-test",
        accountId,
        instanceId: instanceAlias,
        getRouterConfig: loadRouterConfig,
        publishPrompt,
        webClient: {} as never,
      });

      await service.handleEnvelope({
        envelope_id: "Ev-pairing-denied",
        type: "events_api",
        payload: {
          type: "event_callback",
          team_id: "TTEST",
          event_id: "Ev-pairing-denied",
          event_time: 1_713_000_000,
          event: {
            type: "message",
            channel: "D0TESTDM",
            channel_type: "im",
            user: userId,
            text: "hello",
            ts: "1713000000.000630",
          },
        },
      });

      expect(publishPrompt).not.toHaveBeenCalled();
      expect(listAccountPendingContacts(accountId)).toMatchObject([{ phone: userId, chatId: "D0TESTDM" }]);
      expect(getContact(contact.id)?.status).toBe(scenario === "blocked" ? "blocked" : "allowed");
    },
  );

  it("holds an allowlisted Slack channel for review and still captures the human sender", async () => {
    dbUpsertInstance({
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      contactIntakeMode: "pending",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const usersInfo = mock(async () => ({
      ok: true,
      user: {
        id: "U555",
        name: "ana",
        profile: { display_name: "Ana", real_name: "Ana Souza", image_72: "https://avatars.slack-edge.com/u555" },
      },
    }));
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: {
          "slack-main": {
            name: "slack-main",
            instanceId: "slack-main",
            channel: "slack",
            dmPolicy: "pairing",
            groupPolicy: "allowlist",
            contactIntakeMode: "pending",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { usersInfo } as never,
    });

    await service.handleEnvelope({
      envelope_id: "Ev-group-hold",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-group-hold",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C555",
          channel_type: "channel",
          user: "U555",
          text: "oi do canal",
          ts: "1713000000.000300",
        },
      },
    });

    expect(published).toHaveLength(0);
    expect(usersInfo).toHaveBeenCalledWith("U555", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(listAccountPendingChats("slack-main")).toMatchObject([
      { accountId: "slack-main", phone: "C555", chatId: "C555", isGroup: true },
    ]);
    const contact = getPendingContacts()[0];
    expect(contact?.name).toBe("Ana");
    expect(
      resolvePlatformIdentity({ channel: "slack", instanceId: "slack-main", platformUserId: "U555" }),
    ).toMatchObject({ ownerType: "contact", platformDisplayName: "Ana" });
  });

  it("stops admitting a channel through routing's own subscription once groupPolicy is closed", async () => {
    dbUpsertInstance({ name: "slack-main", instanceId: "slack-main", channel: "slack", groupPolicy: "open" });
    const instance = {
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "open" as const,
      groupPolicy: "open" as "open" | "closed",
      contactIntakeMode: "off" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [{ pattern: "*", accountId: "slack-main", agent: "ravi-hil", priority: 0, channel: "slack" }],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: { "slack-main": instance },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });
    const message = (id: string, ts: string) => ({
      envelope_id: id,
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: id,
        event_time: 1_713_000_000,
        event: { type: "message", channel: "C100", channel_type: "channel", user: "U100", text: "oi", ts },
      },
    });

    await service.handleEnvelope(message("Ev-open", "1713000000.000600"));
    expect(published).toHaveLength(1);

    instance.groupPolicy = "closed";
    dbUpsertInstance({ name: "slack-main", instanceId: "slack-main", channel: "slack", groupPolicy: "closed" });
    await service.handleEnvelope(message("Ev-closed", "1713000001.000600"));
    expect(published).toHaveLength(1);
  });

  it("intakes a routed Slack channel sender without requiring a prior DM", async () => {
    dbUpsertInstance({
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "open",
      groupPolicy: "open",
      contactIntakeMode: "pending",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [
          {
            pattern: "group:C777",
            accountId: "slack-main",
            agent: "ravi-hil",
            session: "main",
            priority: 1_000,
            policy: "open",
            channel: "slack",
          },
        ],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: {
          "slack-main": {
            name: "slack-main",
            instanceId: "slack-main",
            channel: "slack",
            dmPolicy: "open",
            groupPolicy: "open",
            contactIntakeMode: "pending",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "Ev-group-intake",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-group-intake",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C777",
          channel_type: "channel",
          user: "U777",
          text: "pesquisa isso",
          ts: "1713000000.000400",
        },
      },
    });

    expect(published).toHaveLength(1);
    const source = published[0]?.payload.source as MessageTarget;
    expect(source.actorType).toBe("contact");
    expect(source.contactId).toBeTruthy();
    expect(
      resolvePlatformIdentity({ channel: "slack", instanceId: "slack-main", platformUserId: "U777" }),
    ).toMatchObject({ ownerType: "contact", ownerId: source.contactId });
  });

  it("does not auto-intake Slack channel senders when contactIntakeMode is off", async () => {
    dbUpsertInstance({
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "open",
      groupPolicy: "open",
      contactIntakeMode: "off",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [
          {
            pattern: "group:C888",
            accountId: "slack-main",
            agent: "ravi-hil",
            session: "main",
            priority: 1_000,
            policy: "open",
            channel: "slack",
          },
        ],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: {
          "slack-main": {
            name: "slack-main",
            instanceId: "slack-main",
            channel: "slack",
            dmPolicy: "open",
            groupPolicy: "open",
            contactIntakeMode: "off",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "Ev-group-off",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-group-off",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C888",
          channel_type: "channel",
          user: "U888",
          text: "pesquisa isso",
          ts: "1713000000.000500",
        },
      },
    });

    expect(published).toHaveLength(1);
    const source = published[0]?.payload.source as MessageTarget;
    expect(source.actorType).toBe("unknown");
    expect(source.contactId).toBeUndefined();
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: "slack-main", platformUserId: "U888" })).toBeNull();
  });

  it("routes an approved Slack DM by the sender identity instead of the conversation id", async () => {
    dbUpsertInstance({
      name: "slack-main",
      instanceId: "slack-main",
      channel: "slack",
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      contactIntakeMode: "pending",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      getRouterConfig: () => ({
        agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
        routes: [
          {
            pattern: "u123",
            accountId: "slack-main",
            agent: "ravi-hil",
            session: "main",
            priority: 1_000,
            policy: "open",
            channel: "slack",
            dmScope: "per-peer",
          },
        ],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { "slack-main": "slack-main" },
        instances: {
          "slack-main": {
            name: "slack-main",
            instanceId: "slack-main",
            channel: "slack",
            dmPolicy: "pairing",
            groupPolicy: "allowlist",
            contactIntakeMode: "pending",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "Ev-approved-owner",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-approved-owner",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "D123",
          channel_type: "im",
          user: "U123",
          text: "oi Ravi",
          ts: "1713000000.000200",
        },
      },
    });

    expect(published).toHaveLength(1);
    expect(published[0]?.sessionName).toBe("main");
  });

  it("keeps identical Slack user ids isolated between workspace instances", () => {
    const first = ensureContactFromInbound({
      channel: "slack",
      instanceId: "slack-workspace-a",
      platformSenderId: "U123",
      displayName: "Luis A",
      intakeMode: "pending",
    });
    const second = ensureContactFromInbound({
      channel: "slack",
      instanceId: "slack-workspace-b",
      platformSenderId: "U123",
      displayName: "Luis B",
      intakeMode: "pending",
    });

    expect(first.contact?.id).toBeTruthy();
    expect(second.contact?.id).toBeTruthy();
    expect(first.contact?.id).not.toBe(second.contact?.id);
  });

  it("loads explicit Slack instance UUID aliases into outbound runtime scope", async () => {
    const slug = "ravi-rbbt-slack";
    const uuid = "0bc9635c-1ee9-42e3-9112-95be9cdb0334";
    const otherUuid = "11111111-2222-3333-4444-555555555555";
    dbUpsertInstance({ name: slug, instanceId: uuid, channel: "slack" });
    dbUpsertInstance({ name: "hana-slack", instanceId: otherUuid, channel: "slack" });
    configStore.refresh();

    const runtimes = await createSlackNativeRuntimesFromEnv({} as NodeJS.ProcessEnv, {
      resolveSecret: mock(async () => ({
        secret: JSON.stringify({ appToken: "xapp-rbbt", botToken: "xoxb-rbbt" }),
        connection: { connection: slug },
      })),
      channels: {
        [slug]: slackChannel({ name: slug, credentialConnection: slug }),
      },
    });

    expect(runtimes).toHaveLength(1);
    const runtime = runtimes[0]!;
    expect(runtime.accountId).toBe(slug);
    expect(runtime.instanceId).toBe(slug);
    expect(runtime.canonicalInstanceId).toBe(uuid);
    expect(
      runtime.delivery.supports({
        channel: "slack",
        accountId: uuid,
        instanceId: uuid,
        chatId: "C123",
      }),
    ).toBe(true);
    expect(
      runtime.delivery.supports({
        channel: "slack",
        accountId: otherUuid,
        instanceId: otherUuid,
        chatId: "C456",
      }),
    ).toBe(false);
    expect(
      runtime.delivery.supports({
        channel: "slack",
        accountId: slug,
        instanceId: otherUuid,
        chatId: "C456",
      }),
    ).toBe(false);
  });

  it("posts with link and media unfurls off only for Knowledge-guarded chats", async () => {
    const postMessage = mock(async (_input: Record<string, unknown>) => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "slack:C123:1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackTextDelivery(
      { postMessage } as never,
      { threadReplyMode: "thread" } as never,
      undefined,
      { isKnowledgeGuardedChat: (target) => target.chatId === "DGUARDED" },
    );
    const send = (chatId: string) =>
      delivery.deliverText({
        sessionName: "s",
        emitId: "e",
        idempotencyKey: `k:${chatId}`,
        target: { channel: "slack", accountId: "T1", chatId },
        text: "https://acme.ravi.page/politica",
      });
    await send("DGUARDED");
    await send("C123");
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ unfurlLinks: false, unfurlMedia: false });
    expect(postMessage.mock.calls[1]?.[0]).not.toHaveProperty("unfurlLinks");
    expect(postMessage.mock.calls[1]?.[0]).not.toHaveProperty("unfurlMedia");
  });

  it("treats a chat as Knowledge-guarded when the guard store cannot be read", async () => {
    const { writeFileSync } = await import("node:fs");
    const { getKnowledgeDbPath } = await import("../../knowledge/store/db.js");
    writeFileSync(
      getKnowledgeDbPath(),
      "this is not a sqlite database, only bytes long enough to look like a header. ".repeat(80),
    );
    const postMessage = mock(async (_input: Record<string, unknown>) => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "slack:C123:1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackTextDelivery({ postMessage } as never, { threadReplyMode: "thread" } as never);
    await delivery.deliverText({
      sessionName: "s",
      emitId: "e",
      idempotencyKey: "k:unreadable",
      target: { channel: "slack", accountId: "T1", chatId: "C123" },
      text: "https://acme.ravi.page/politica",
    });
    // Unknown reads as guarded: the stricter delivery (unfurls off), never the looser one.
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ unfurlLinks: false, unfurlMedia: false });
  });

  it("uses a stable UUID client_msg_id and preserves Slack's provider timestamp", async () => {
    const postMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "slack:C123:1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackTextDelivery({ postMessage } as never, { threadReplyMode: "thread" } as never);
    const idempotencyKey = "runtime:ravi-channels:emit_1:slack:T1:C123:thread";

    const result = await delivery.deliverText({
      sessionName: "ravi-channels",
      emitId: "emit_1",
      idempotencyKey,
      target: {
        channel: "slack",
        accountId: "T1",
        chatId: "C123",
        threadId: "1712999999.000010",
      },
      text: "hello Slack",
    });

    const clientMsgId = slackClientMessageId(idempotencyKey);
    expect(clientMsgId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(slackClientMessageId(idempotencyKey)).toBe(clientMsgId);
    expect(slackClientMessageId(`${idempotencyKey}:other`)).not.toBe(clientMsgId);
    expect(postMessage).toHaveBeenCalledWith({
      channel: "C123",
      text: "hello Slack",
      threadTs: "1712999999.000010",
      clientMsgId,
    });
    expect(result).toEqual({
      provider: "slack",
      messageId: "slack:C123:1713000000.000100",
      platformMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_000,
      raw: { ok: true },
    });
  });

  it("renders Markdown text as Block Kit and keeps every posted ts on the receipt", async () => {
    let count = 0;
    const postMessage = mock(async () => {
      count += 1;
      const ts = `1713000000.00010${count}`;
      return { channel: "C123", ts, messageId: ts, raw: { ok: true } };
    });
    const delivery = new SlackTextDelivery(
      { postMessage } as never,
      { threadReplyMode: "thread" } as never,
      undefined,
      {
        isKnowledgeGuardedChat: () => false,
      },
    );
    const paragraph = "The agent explains one more part of the design in plain words. ".repeat(20);
    const text = ["## Plano", ...Array.from({ length: 12 }, () => paragraph)].join("\n\n");

    const result = await delivery.deliverText({
      sessionName: "ravi-channels",
      idempotencyKey: "emit-md",
      target: { channel: "slack", accountId: "T1", chatId: "C123", threadId: "1712999999.000010" },
      text,
      format: "markdown",
    });

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenNthCalledWith(1, {
      channel: "C123",
      text: "Plano",
      blocks: [expect.objectContaining({ type: "markdown" })],
      threadTs: "1712999999.000010",
      clientMsgId: slackClientMessageId("emit-md"),
    });
    expect(result).toMatchObject({
      platformMessageId: "1713000000.000101",
      raw: { ok: true, ravi_additional_ts: ["1713000000.000102"] },
    });
  });

  it("executes native Slack edit, delete, and reaction actions against provider message ids", async () => {
    const updateMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "1713000000.000100",
      raw: { ok: true, action: "updated" },
    }));
    const deleteMessage = mock(async () => ({ ok: true, action: "deleted" }));
    const addReaction = mock(async () => ({ ok: true, action: "reacted" }));
    const removeReaction = mock(async () => ({ ok: true, action: "unreacted" }));
    const delivery = new SlackChatActionDelivery({
      updateMessage,
      deleteMessage,
      addReaction,
      removeReaction,
    } as never);
    const target = {
      channel: "slack",
      accountId: "ravi-slack",
      chatId: "C123",
    };

    await expect(
      delivery.executeChatAction({
        sessionName: "ravi-slack-channel",
        idempotencyKey: "edit-1",
        target,
        action: {
          type: "chat_action",
          actionId: "message.edit",
          providerMessageId: "1713000000.000100",
          text: "corrected",
        },
      }),
    ).resolves.toMatchObject({
      provider: "slack",
      platformMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_000,
    });
    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "delete-1",
      target,
      action: {
        type: "chat_action",
        actionId: "message.delete",
        providerMessageId: "1713000000.000100",
      },
    });
    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "react-1",
      target,
      action: {
        type: "chat_action",
        actionId: "message.react",
        providerMessageId: "1713000000.000100",
        emoji: ":+1:",
      },
    });
    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "unreact-1",
      target,
      action: {
        type: "chat_action",
        actionId: "message.react",
        providerMessageId: "1713000000.000100",
        emoji: "+1",
        operation: "remove",
      },
    });

    expect(updateMessage).toHaveBeenCalledWith({
      channel: "C123",
      ts: "1713000000.000100",
      text: "corrected",
      blocks: [{ type: "markdown", text: "corrected" }],
    });
    expect(deleteMessage).toHaveBeenCalledWith({ channel: "C123", ts: "1713000000.000100" });
    expect(addReaction).toHaveBeenCalledWith({
      channel: "C123",
      timestamp: "1713000000.000100",
      name: "+1",
    });
    expect(removeReaction).toHaveBeenCalledWith({
      channel: "C123",
      timestamp: "1713000000.000100",
      name: "+1",
    });
  });

  it("maps unicode and alias Slack reaction names before calling reactions.add", () => {
    expect(normalizeSlackReactionName(":+1:")).toBe("+1");
    expect(normalizeSlackReactionName("thumbsup")).toBe("+1");
    expect(normalizeSlackReactionName("👍")).toBe("+1");
    expect(normalizeSlackReactionName("👍🏻")).toBe("+1");
    expect(normalizeSlackReactionName("❤️")).toBe("heart");
    expect(normalizeSlackReactionName("hourglass_flowing_sand")).toBe("hourglass_flowing_sand");
    expect(() => normalizeSlackReactionName("🙂")).toThrow(/invalid_name/);
  });

  it("resolves backend, thread, and canonical Slack chat ids to a platform channel", async () => {
    expect(resolveSlackApiChannelId({ chatId: "D123~1713000000.000100" })).toBe("D123");
    expect(resolveSlackApiChannelId({ chatId: "C123#1712999999.000010" })).toBe("C123");
    expect(
      resolveSlackApiChannelId({
        chatId: "chat_slack_missing",
        canonicalChatId: "C456",
      }),
    ).toBe("C456");

    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "hana-slack",
      platformChatId: "D999",
      chatType: "dm",
    });
    expect(
      resolveSlackApiChannelId({
        chatId: chat.id,
        canonicalChatId: chat.id,
      }),
    ).toBe("D999");
    expect(() => resolveSlackApiChannelId({ chatId: "chat_slack_missing" })).toThrow(/channel_not_found/);
  });

  it("reacts on a scoped Slack DM even when the job carries slug+UUID session ids", async () => {
    const addReaction = mock(async () => ({ ok: true, action: "reacted" }));
    const delivery = new SlackChatActionDelivery({ addReaction } as never, {
      accountId: "hana-slack",
      routeAccountId: "hana-slack",
      instanceId: "hana-slack",
      connection: "hana-slack-secret",
      instanceAliases: ["0bc9635c-1ee9-42e3-9112-95be9cdb0334", "hana-slack"],
    });
    const target = {
      channel: "slack" as const,
      accountId: "hana-slack",
      instanceId: "0bc9635c-1ee9-42e3-9112-95be9cdb0334",
      chatId: "D123~1713000000.000100",
      canonicalChatId: "chat_slack_D123",
    };

    expect(delivery.supports(target)).toBe(true);
    await delivery.executeChatAction({
      sessionName: "hana-slack-dm",
      idempotencyKey: "react-dm-1",
      target,
      action: {
        type: "chat_action",
        actionId: "message.react",
        providerMessageId: "1713000000.000100",
        emoji: "👍",
      },
    });

    expect(addReaction).toHaveBeenCalledWith({
      channel: "D123",
      timestamp: "1713000000.000100",
      name: "+1",
    });
    expect(resolveSlackApiTimestamp("1713000000.000100")).toBe("1713000000.000100");
  });

  it("fails Slack react delivery when reactions.add returns ok:false", async () => {
    const addReaction = mock(async () => ({ ok: false, error: "invalid_name" }));
    const delivery = new SlackChatActionDelivery({ addReaction } as never);
    await expect(
      delivery.executeChatAction({
        sessionName: "hana-slack-dm",
        idempotencyKey: "react-rejected",
        target: { channel: "slack", accountId: "hana-slack", chatId: "D123" },
        action: {
          type: "chat_action",
          actionId: "message.react",
          providerMessageId: "1713000000.000100",
          emoji: "+1",
        },
      }),
    ).rejects.toThrow(/Slack reaction was not accepted: invalid_name/);
  });

  it("shows the requested runtime on the thread root card", async () => {
    const postMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000200",
      messageId: "1713000000.000200",
      raw: { ok: true },
    }));
    const delivery = new SlackChatActionDelivery({ postMessage } as never);
    const runtime = "codex · gpt-5.4 · high";

    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "thread-runtime",
      target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      action: {
        type: "chat_action",
        actionId: "thread.create",
        text: "Investigate this branch",
        runtime,
      },
    });

    const card = buildSlackThreadCard("Investigate this branch", {
      status: "open",
      activity: { kind: "starting" },
      runtime,
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        text: "Investigate this branch — Aguardando início",
        blocks: card.blocks,
      }),
    );
    expect(JSON.stringify(card.blocks)).toContain(runtime);
  });

  it("creates a native Slack thread root with a stable client message id", async () => {
    const postMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackChatActionDelivery({ postMessage } as never);
    const idempotencyKey = "slack-thread:req-1:slack:ravi-slack:C123:thread.create:thread.create";

    await expect(
      delivery.executeChatAction({
        sessionName: "ravi-slack-channel",
        idempotencyKey,
        target: {
          channel: "slack",
          accountId: "ravi-slack",
          chatId: "C123",
          threadId: "old-thread-is-not-a-parent",
        },
        action: {
          type: "chat_action",
          actionId: "thread.create",
          text: "Investigate this branch",
        },
      }),
    ).resolves.toMatchObject({
      provider: "slack",
      platformMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_000,
    });
    expect(postMessage).toHaveBeenCalledWith({
      channel: "C123",
      text: "Investigate this branch — Aguardando início",
      blocks: buildSlackThreadCard("Investigate this branch", { status: "open", activity: { kind: "starting" } })
        .blocks,
      clientMsgId: slackClientMessageId(idempotencyKey),
    });
    // A one-line brief fits the card: nothing more is posted in the thread.
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("posts a long thread brief as a card and the whole brief as the first thread reply", async () => {
    const postMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000300",
      messageId: "1713000000.000300",
      raw: { ok: true },
    }));
    const delivery = new SlackChatActionDelivery({ postMessage } as never);
    const brief = [
      "Estudo do Ravi Knowledge para o Luis.",
      `O Luis pediu: estuda como funciona o **ravi knowledge**. ${"Explique o fluxo de indexação e busca. ".repeat(12)}`,
    ].join("\n");

    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "thread-long",
      target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      action: { type: "chat_action", actionId: "thread.create", text: brief, requestedBy: "Luís" },
    });

    const card = buildSlackThreadCard(brief, { status: "open", activity: { kind: "starting" }, requestedBy: "Luís" });
    expect(JSON.stringify(card.blocks)).toContain("pedido por Luís");
    expect(card.fullBrief).toBeDefined();
    expect(postMessage).toHaveBeenNthCalledWith(1, {
      channel: "C123",
      text: "Estudo do Ravi Knowledge para o Luis. — Aguardando início",
      blocks: card.blocks,
      clientMsgId: slackClientMessageId("thread-long"),
    });
    expect(postMessage).toHaveBeenNthCalledWith(2, {
      channel: "C123",
      text: "*Instruções completas*",
      blocks: [{ type: "markdown", text: card.fullBrief }],
      threadTs: "1713000000.000300",
      clientMsgId: slackClientMessageId("thread-long:brief"),
    });
  });

  it("falls back to classic blocks when Slack rejects the card block", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const postMessage = mock(async (input: Record<string, unknown>) => {
      posted.push(input);
      if (posted.length === 1) throw new SlackApiError("chat.postMessage", "invalid_blocks");
      return { channel: "C123", ts: "1713000000.000400", messageId: "1713000000.000400", raw: { ok: true } };
    });
    const delivery = new SlackChatActionDelivery({ postMessage } as never);

    await expect(
      delivery.executeChatAction({
        sessionName: "ravi-slack-channel",
        idempotencyKey: "thread-fallback",
        target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
        action: { type: "chat_action", actionId: "thread.create", text: "Investigate this branch" },
      }),
    ).resolves.toMatchObject({ platformMessageId: "1713000000.000400" });

    const card = buildSlackThreadCard("Investigate this branch", { status: "open", activity: { kind: "starting" } });
    expect(posted.map((input) => input.blocks)).toEqual([card.blocks, card.fallbackBlocks]);
    expect(posted[0]!.clientMsgId).toBe(posted[1]!.clientMsgId);
  });

  it("does not retry a card post for an error other than invalid blocks", async () => {
    const postMessage = mock(async () => {
      throw new SlackApiError("chat.postMessage", "channel_not_found");
    });
    const delivery = new SlackChatActionDelivery({ postMessage } as never);

    await expect(
      delivery.executeChatAction({
        sessionName: "ravi-slack-channel",
        idempotencyKey: "thread-missing",
        target: { channel: "slack", accountId: "ravi-slack", chatId: "C404" },
        action: { type: "chat_action", actionId: "thread.create", text: "Investigate this branch" },
      }),
    ).rejects.toThrow("channel_not_found");
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("re-renders a thread root card on a card edit", async () => {
    const updateMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackChatActionDelivery({ updateMessage } as never);
    const threadCard = { status: "closed" as const, note: "Achados entregues", updatedAt: 1_713_000_000_000 };

    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "card-edit",
      target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      action: {
        type: "chat_action",
        actionId: "message.edit",
        providerMessageId: "1713000000.000100",
        text: "Investigate this branch",
        threadCard,
      },
    });

    expect(updateMessage).toHaveBeenCalledWith({
      channel: "C123",
      ts: "1713000000.000100",
      text: buildSlackThreadCard("Investigate this branch", threadCard).text,
      blocks: buildSlackThreadCard("Investigate this branch", threadCard).blocks,
    });
  });

  const cardEdit = (revision: { requestId: string; id: string }) => ({
    sessionName: "ravi-slack-channel",
    idempotencyKey: `card-${revision.id}`,
    target: { channel: "slack" as const, accountId: "ravi-slack", chatId: "C123" },
    action: {
      type: "chat_action" as const,
      actionId: "message.edit" as const,
      providerMessageId: "1713000000.000100",
      text: "Investigate this branch",
      threadCard: { status: "open" as const },
      threadCardRevision: revision,
    },
  });

  it("keeps a newer card due when an older in-flight edit gets is_inactive", async () => {
    const record = createSlackThreadLifecycle({
      requestId: "slack-thread:card-inactive",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      initialPrompt: "Investigate this branch",
    });
    const first = claimCardEdit(record, "a", "running", Date.now())!;
    const updateMessage = mock(async () => {
      expect(claimCardEdit(record, "b", "idle", Date.now())).not.toBeNull();
      throw new SlackApiError("chat.update", "is_inactive");
    });
    const delivery = new SlackChatActionDelivery({ updateMessage } as never);
    await expect(delivery.executeChatAction(cardEdit(first))).rejects.toThrow("is_inactive");
    expect(dueCardRetries(Date.now() + 300_000)).toContain(record.requestId);
  });

  it("keeps Slack's Retry-After for card edits across a runner restart", async () => {
    const record = createSlackThreadLifecycle({
      requestId: "slack-thread:card-429",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      initialPrompt: "Investigate this branch",
    });
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const limited = mock(async () => {
        throw new SlackApiError("chat.update", "ratelimited", "HTTP 429", 300_000);
      });
      const first = claimCardEdit(record, "a", "a", now)!;
      await expect(
        new SlackChatActionDelivery({ updateMessage: limited } as never, { accountId: "ravi-slack" }).executeChatAction(
          cardEdit(first),
        ),
      ).rejects.toThrow();
      const deadline = now + 300_000;

      // The runner restarts and a newer revision is due on the next sweep, before Slack's deadline.
      now += 120_000;
      const updateMessage = mock(async () => ({
        channel: "C123",
        ts: "1713000000.000100",
        messageId: "1713000000.000100",
        raw: { ok: true },
      }));
      const restarted = new SlackChatActionDelivery({ updateMessage } as never, { accountId: "ravi-slack" });
      const newer = claimCardEdit(getSlackThreadLifecycle(record.requestId)!, "b", "b", now)!;
      await expect(restarted.executeChatAction(cardEdit(newer))).rejects.toThrow();
      expect(updateMessage).not.toHaveBeenCalled();
      expect(dueCardRetries(deadline - 1)).toEqual([]);
      expect(dueCardRetries(deadline)).toEqual([record.requestId]);

      now = deadline;
      await restarted.executeChatAction(cardEdit(newer));
      expect(updateMessage).toHaveBeenCalledTimes(1);
      expect(dueCardRetries(deadline + 3_600_000)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("renders chat-action Markdown as a card on post and a markdown block on update", async () => {
    const postMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000200",
      messageId: "1713000000.000200",
      raw: { ok: true },
    }));
    const updateMessage = mock(async () => ({
      channel: "C123",
      ts: "1713000000.000100",
      messageId: "1713000000.000100",
      raw: { ok: true },
    }));
    const delivery = new SlackChatActionDelivery({ postMessage, updateMessage } as never);

    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "thread-md",
      target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      action: {
        type: "chat_action",
        actionId: "thread.create",
        text: "Look at **this** [diff](https://example.com/diff)",
      },
    });
    await delivery.executeChatAction({
      sessionName: "ravi-slack-channel",
      idempotencyKey: "edit-md",
      target: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      action: {
        type: "chat_action",
        actionId: "message.edit",
        providerMessageId: "1713000000.000100",
        text: "Corrected **copy**",
      },
    });

    expect(postMessage).toHaveBeenCalledWith({
      channel: "C123",
      text: "Look at this diff — Aguardando início",
      blocks: buildSlackThreadCard("Look at **this** [diff](https://example.com/diff)", {
        status: "open",
        activity: { kind: "starting" },
      }).blocks,
      clientMsgId: slackClientMessageId("thread-md"),
    });
    expect(updateMessage).toHaveBeenCalledWith({
      channel: "C123",
      ts: "1713000000.000100",
      text: "Corrected *copy*",
      blocks: [{ type: "markdown", text: "Corrected **copy**" }],
    });
  });

  it("discovers all configured Slack channels without connection env overrides", async () => {
    const resolveSecret = mock(async ({ connection }: { connection: string }) => ({
      secret: JSON.stringify({
        appToken: `xapp-${connection}`,
        botToken: `xoxb-${connection}`,
      }),
      connection: { connection },
    }));

    const runtimes = await createSlackNativeRuntimesFromEnv({} as NodeJS.ProcessEnv, {
      resolveSecret,
      channels: {
        "ravi-rbbt-slack": slackChannel({
          name: "ravi-rbbt-slack",
          credentialConnection: "rbbt-secret",
        }),
        "hana-slack": slackChannel({
          name: "hana-slack",
          credentialConnection: "hana-secret",
        }),
      },
    });

    expect(resolveSecret.mock.calls.map((call) => call[0].connection)).toEqual(["hana-secret", "rbbt-secret"]);
    expect(resolveSecret).toHaveBeenCalledWith({
      provider: "slack",
      connection: "hana-secret",
      action: "socket_mode.connect",
      authority: { kind: "internal-service", service: "slack-channel-runtime" },
    });
    expect(runtimes.map((runtime) => runtime.accountId)).toEqual(["hana-slack", "ravi-rbbt-slack"]);
    expect(runtimes.map((runtime) => runtime.connection)).toEqual(["hana-secret", "rbbt-secret"]);
  });

  it("isolates one Slack account startup failure from other configured accounts", async () => {
    const errors: string[] = [];
    const disabled: string[] = [];
    const resolveSecret = mock(async ({ connection }: { connection: string }) => {
      if (connection === "bad-secret") throw new Error("credential backend unavailable");
      return {
        secret: JSON.stringify({
          appToken: `xapp-${connection}`,
          botToken: `xoxb-${connection}`,
        }),
        connection: { connection },
      };
    });

    const runtimes = await createSlackNativeRuntimesFromEnv({} as NodeJS.ProcessEnv, {
      resolveSecret,
      onRuntimeDisabled: (channel, reason) => disabled.push(`${channel.name}:${reason}`),
      onRuntimeError: (channel, error) =>
        errors.push(`${channel.name}:${error instanceof Error ? error.message : String(error)}`),
      channels: {
        "bad-slack": slackChannel({
          name: "bad-slack",
          credentialConnection: "bad-secret",
        }),
        "hana-slack": slackChannel({
          name: "hana-slack",
          credentialConnection: "hana-secret",
        }),
      },
    });

    expect(runtimes.map((runtime) => runtime.accountId)).toEqual(["hana-slack"]);
    expect(errors).toEqual(["bad-slack:credential backend unavailable"]);
    expect(disabled).toEqual([]);
  });

  it("keeps inbound subscription defaults isolated per configured Slack account", async () => {
    const resolveSecret = mock(async ({ connection }: { connection: string }) => ({
      secret: JSON.stringify({ appToken: `xapp-${connection}`, botToken: `xoxb-${connection}` }),
      connection: { connection },
    }));

    const runtimes = await createSlackNativeRuntimesFromEnv({} as NodeJS.ProcessEnv, {
      resolveSecret,
      channels: {
        "ravi-rbbt-slack": slackChannel({
          name: "ravi-rbbt-slack",
          credentialConnection: "rbbt-secret",
          defaults: { subscriptionScope: "chat" },
        }),
        "hana-slack": slackChannel({
          name: "hana-slack",
          credentialConnection: "hana-secret",
          defaults: { subscriptionScope: "thread" },
        }),
      },
    });

    const policies = Object.fromEntries(
      runtimes.map((runtime) => [
        runtime.accountId,
        (runtime.socketMode as unknown as { routingPolicy: SlackRoutingPolicy }).routingPolicy.subscriptionScope,
      ]),
    );
    expect(policies).toEqual({
      "hana-slack": "thread",
      "ravi-rbbt-slack": "chat",
    });
  });

  it("routes Slack channels through group routes and attaches the source chat for output", async () => {
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });
    const envelope: SlackSocketEnvelope = {
      envelope_id: "env-1",
      payload: {
        team_id: "T1",
        event_id: "Ev1",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "ravi?",
          ts: "1713000000.000100",
        },
      },
    };

    await service.handleEnvelope(envelope);

    expect(published).toHaveLength(1);
    expect(published[0]?.sessionName).toBe("ravi-hil");
    expect(published[0]?.payload).toMatchObject({
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "default",
      source: {
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        instanceId: "slack-instance-1",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
      _channelBackend: {
        protocol: "ravi.channel.backend",
        schemaVersion: 1,
        target: {
          channelKind: "slack",
          connectionId: "ravi-rbbt-slack",
          conversationId: "C123",
        },
      },
    });
    expect(
      (published[0]?.payload.source as { suppressPresence?: boolean } | undefined)?.suppressPresence,
    ).toBeUndefined();

    const canonicalChatId = (published[0]?.payload.source as { canonicalChatId?: string } | undefined)?.canonicalChatId;
    expect(typeof canonicalChatId).toBe("string");
    expect(dbGetChat(canonicalChatId!)).toMatchObject({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
    });
    const backend = published[0]?.payload._channelBackend as
      | { binding?: { turnId?: string; chatId?: string; messageId?: string } }
      | undefined;
    expect(backend?.binding?.chatId).toBe(canonicalChatId);
    expect(dbGetChannelBackendIngressReceiptByTurnId(backend?.binding?.turnId ?? "")).toMatchObject({
      state: "published",
      chatId: canonicalChatId,
      messageId: backend?.binding?.messageId,
      prompt: {
        prompt: expect.stringContaining("<@U123>: ravi?"),
      },
    });
    const session = getSessionByName("ravi-hil");
    expect(typeof session?.sessionKey).toBe("string");
    expect(listSessionSubscriptions(session!.sessionKey)).toEqual([
      expect.objectContaining({
        chatId: canonicalChatId,
        role: "primary",
      }),
    ]);
    expect(dbLegacySessionChatBindingsTableExists()).toBe(false);
  });

  it("names the Slack sender and channel in the prompt and falls back to ids when lookups fail", async () => {
    const config: RouterConfig = {
      agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const usersInfo = mock(async (user: string) => {
      if (user === "U404") throw new Error("slack_users.info_user_not_found");
      return {
        ok: true,
        user: { id: user, name: "ana", profile: { display_name: "Ana", real_name: "Ana Example" } },
      };
    });
    const conversationsInfo = mock(async () => ({ ok: true, channel: { id: "C123", name: "general" } }));
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { usersInfo, conversationsInfo } as never,
    });
    const envelope = (id: string, user: string, ts: string): SlackSocketEnvelope => ({
      envelope_id: id,
      payload: {
        team_id: "T1",
        event_id: id,
        event_time: 1_713_000_000,
        event: { type: "message", channel: "C123", channel_type: "channel", user, text: "oi", ts },
      },
    });

    await service.handleEnvelope(envelope("Ev-name-1", "U123", "1713000000.000100"));
    await service.handleEnvelope(envelope("Ev-name-2", "U123", "1713000000.000200"));
    await service.handleEnvelope(envelope("Ev-name-3", "U404", "1713000000.000300"));
    await service.handleEnvelope(envelope("Ev-name-4", "U404", "1713000000.000400"));

    expect(published).toHaveLength(4);
    expect(String(published[0]?.payload.prompt)).toEndWith("\nAna (<@U123>): oi");
    expect(published[0]?.payload.context).toMatchObject({
      senderId: "U123",
      senderName: "Ana",
      groupId: "C123",
      groupName: "general",
    });
    expect(String(published[2]?.payload.prompt)).toEndWith("\n<@U404>: oi");
    expect(published[2]?.payload.context).toMatchObject({ senderName: "<@U404>", groupName: "general" });
    // Cached: one users.info per user (the failure is not retried right away), one conversations.info per channel.
    expect(usersInfo).toHaveBeenCalledTimes(2);
    expect(conversationsInfo).toHaveBeenCalledTimes(1);
  });

  it("names the users mentioned in a Slack message in the agent prompt", async () => {
    const config: RouterConfig = {
      agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const names: Record<string, string> = { UBOT: "Ravi", U456: "Ana" };
    const usersInfo = mock(async (userId: string, options?: { signal?: AbortSignal }) => {
      if (userId === "USLOW") {
        // Never answers on its own; settles only when the lookup timeout aborts it.
        return new Promise<never>((_, reject) =>
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      }
      const displayName = names[userId];
      if (!displayName) throw new Error("user_not_found");
      return { ok: true, user: { id: userId, profile: { display_name: displayName } } };
    });
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { usersInfo } as never,
      userLookupTimeoutMs: 20,
    });

    await service.handleEnvelope({
      envelope_id: "env-mentions",
      payload: {
        team_id: "T1",
        event_id: "Ev-mentions",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "<@UBOT> pede pra <@U456> revisar, <@U456> e <@UBROKEN> e <@USLOW> e <@UOLD|joao> <!here> <#C999|geral>",
          ts: "1713000000.000300",
        },
      },
    });

    expect(published).toHaveLength(1);
    expect(String(published[0]?.payload.prompt)).toEndWith(
      "@Ravi (<@UBOT>) pede pra @Ana (<@U456>) revisar, @Ana (<@U456>) e <@UBROKEN> e <@USLOW> e @joao (<@UOLD>) <!here> <#C999|geral>",
    );
    expect(usersInfo.mock.calls.filter(([userId]) => userId === "U456")).toHaveLength(1);
  });

  it("interprets leading >> and !! prefixes on Slack messages", async () => {
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });
    const send = async (text: string, index: number) => {
      const ts = `1713000100.00010${index}`;
      await service.handleEnvelope({
        envelope_id: `env-prefix-${index}`,
        payload: {
          team_id: "T1",
          event_id: `EvPrefix${index}`,
          event_time: 1_713_000_100,
          event: {
            type: "message",
            channel: "C123",
            channel_type: "channel",
            user: "U123",
            text,
            ts,
          },
        },
      });
      expect(published).toHaveLength(index + 1);
      return published[index]!.payload;
    };

    const endOfTurn = await send("&gt;&gt; check the deploy", 0);
    expect(endOfTurn).toMatchObject({
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "explicit",
    });
    expect(endOfTurn._skipTurn).toBeUndefined();
    expect(String(endOfTurn.prompt)).toEndWith("<@U123>: check the deploy");
    expect(String(endOfTurn.prompt)).not.toContain("&gt;");

    const skipTurn = await send("!!budget is 10k", 1);
    expect(skipTurn).toMatchObject({
      _skipTurn: true,
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "default",
      source: { channel: "slack", chatId: "C123", sourceMessageId: "1713000100.000101" },
    });
    expect(String(skipTurn.prompt)).toEndWith("<@U123>: budget is 10k");
    const skipBackend = skipTurn._channelBackend as { binding?: { turnId?: string } } | undefined;
    expect(dbGetChannelBackendIngressReceiptByTurnId(skipBackend?.binding?.turnId ?? "")).toMatchObject({
      prompt: { _skipTurn: true },
    });

    for (const [offset, text] of ["&gt;&gt;", "!!  ", "&gt;&gt;&gt; quoted", "hello &gt;&gt; world"].entries()) {
      const literal = await send(text, offset + 2);
      expect(literal).toMatchObject({ deliveryBarrier: "after_tool", deliveryBarrierSource: "default" });
      expect(literal._skipTurn).toBeUndefined();
    }
    expect(String(published[2]?.payload.prompt)).toEndWith("<@U123>: &gt;&gt;");
    expect(String(published[4]?.payload.prompt)).toEndWith("<@U123>: &gt;&gt;&gt; quoted");
  });

  it("persists a message envelope before ack and resumes it after transient publication failure", async () => {
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const envelope: SlackSocketEnvelope = {
      envelope_id: "env-durable-a",
      payload: {
        token: "must-not-be-persisted",
        team_id: "T1",
        event_id: "Ev-durable-a",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "!pause all",
          ts: "1713000000.000200",
        },
      },
    };
    const failing = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async () => {
        throw new Error("publisher unavailable");
      },
      webClient: {} as never,
    });
    let acknowledged = false;

    await expect(
      failing.handleEnvelope(envelope, async (envelopeId) => {
        acknowledged = true;
        expect(envelopeId).toBe("env-durable-a");
        expect(getSlackInboundEnvelope("slack-instance-1", envelopeId)).toMatchObject({
          state: "accepted",
        });
        expect(JSON.stringify(getSlackInboundEnvelope("slack-instance-1", envelopeId)?.envelope)).not.toContain(
          "must-not-be-persisted",
        );
      }),
    ).rejects.toThrow("slack_channel_backend_unavailable");
    expect(acknowledged).toBe(true);
    expect(getSlackInboundEnvelope("slack-instance-1", "env-durable-a")).toMatchObject({
      state: "accepted",
    });

    const published: Record<string, unknown>[] = [];
    const recovered = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (_sessionName, payload) => {
        published.push(payload);
      },
      webClient: {} as never,
    });

    expect(await recovered.resumePendingInboundEnvelopes()).toEqual({
      scanned: 1,
      processed: 1,
      busy: 0,
      failed: 0,
    });
    expect(published).toHaveLength(1);
    // Replaying a group message after a failed publish must never authorize a work control.
    expect(published[0]?._workControl).toBeUndefined();
    expect(getSlackInboundEnvelope("slack-instance-1", "env-durable-a")).toMatchObject({
      state: "processed",
    });
  });

  it("prunes only processed inbound envelopes outside the retention window", () => {
    const envelope = (envelopeId: string): SlackSocketEnvelope => ({
      envelope_id: envelopeId,
      payload: {
        event: {
          type: "message",
          channel: "C123",
          user: "U123",
          text: envelopeId,
          ts: "1713000000.000200",
        },
      },
    });
    const processEnvelope = (envelopeId: string, acceptedAt: number, processedAt: number) => {
      acceptSlackInboundEnvelope({
        scopeId: "slack-instance-1",
        envelopeId,
        envelope: envelope(envelopeId),
        acceptedAt,
      });
      const claimId = `claim-${envelopeId}`;
      expect(
        claimSlackInboundEnvelope({
          scopeId: "slack-instance-1",
          envelopeId,
          claimId,
          claimedAt: processedAt - 1,
        }).status,
      ).toBe("acquired");
      markSlackInboundEnvelopeProcessed({
        scopeId: "slack-instance-1",
        envelopeId,
        claimId,
        processedAt,
      });
    };

    processEnvelope("env-expired", 1_000, 3_000);
    processEnvelope("env-retained", 4_000, 6_000);
    acceptSlackInboundEnvelope({
      scopeId: "slack-instance-1",
      envelopeId: "env-pending",
      envelope: envelope("env-pending"),
      acceptedAt: 1_000,
    });

    expect(
      pruneProcessedSlackInboundEnvelopes({
        scopeId: "slack-instance-1",
        olderThan: 4_000,
      }),
    ).toBe(1);
    expect(getSlackInboundEnvelope("slack-instance-1", "env-expired")).toBeNull();
    expect(getSlackInboundEnvelope("slack-instance-1", "env-retained")).toMatchObject({
      state: "processed",
    });
    expect(getSlackInboundEnvelope("slack-instance-1", "env-pending")).toMatchObject({
      state: "accepted",
    });
  });

  it("routes Slack inbound to an existing chat subscription when no route matches", async () => {
    seedAgent("route-agent", "/tmp/route-agent");
    seedAgent("owner-agent", "/tmp/owner-agent");
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "ravi-rbbt-slack",
      platformChatId: "C123",
      chatType: "group",
      title: "C123",
      rawProvenance: { source: "test" },
      seenAt: 1_713_000_000_000,
    });
    const ownerSession = getOrCreateSession(
      "agent:owner-agent:slack:ravi-rbbt-slack:group:C123",
      "owner-agent",
      "/tmp/owner-agent",
      {
        name: "owner-agent",
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        groupId: "C123",
        lastChannel: "slack",
        lastTo: "C123",
        lastAccountId: "ravi-rbbt-slack",
      },
    );
    attachChatToSession({
      sessionKey: ownerSession.sessionKey,
      chatId: chat.id,
      role: "primary",
      attachedByType: "system",
      attachedReason: "test-owner",
      setOutputTarget: true,
    });

    const config: RouterConfig = {
      agents: {
        "route-agent": {
          id: "route-agent",
          cwd: "/tmp/route-agent",
          dmScope: "per-peer",
        },
        "owner-agent": {
          id: "owner-agent",
          cwd: "/tmp/owner-agent",
          dmScope: "per-peer",
        },
      },
      routes: [],
      defaultAgent: "route-agent",
      defaultDmScope: "per-peer",
      accountAgents: {},
      instanceToAccount: { "ravi-rbbt-slack": "ravi-rbbt-slack" },
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "ravi-rbbt-slack",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "env-subscription-owner-1",
      payload: {
        team_id: "T1",
        event_id: "Ev1",
        event_time: 1_713_000_001,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "still here?",
          ts: "1713000001.000100",
        },
      },
    });

    expect(published).toHaveLength(1);
    expect(published[0]?.sessionName).toBe("owner-agent");
    expect(getSessionByName("route-agent")).toBeNull();
    expect(listSessionSubscriptions(ownerSession.sessionKey)).toEqual([
      expect.objectContaining({
        chatId: chat.id,
        role: "primary",
      }),
    ]);
  });

  describe("route with a fixed session vs a residual chat subscription (bug a2d9fc1c)", () => {
    const SLACK_INSTANCE = "ravi-rbbt-slack";
    const MAIN_KEY = `agent:main-agent:slack:${SLACK_INSTANCE}:group:C777`;
    const SPECIALIST_KEY = "agent:specialist-agent:specialist-fixed";

    function setupResidualSubscription(attachedByType: "system" | "user") {
      seedAgent("main-agent", "/tmp/main-agent");
      seedAgent("specialist-agent", "/tmp/specialist-agent");
      const chat = dbUpsertChat({
        channel: "slack",
        instanceId: SLACK_INSTANCE,
        platformChatId: "C777",
        chatType: "group",
        title: "C777",
        rawProvenance: { source: "test" },
        seenAt: 1_713_000_000_000,
      });
      const mainSession = getOrCreateSession(MAIN_KEY, "main-agent", "/tmp/main-agent", {
        name: "main-agent-c777",
        channel: "slack",
        accountId: SLACK_INSTANCE,
        groupId: "C777",
        lastChannel: "slack",
        lastTo: "C777",
        lastAccountId: SLACK_INSTANCE,
      });
      const specialistSession = getOrCreateSession(SPECIALIST_KEY, "specialist-agent", "/tmp/specialist-agent", {
        name: "specialist-fixed",
      });
      attachChatToSession({
        sessionKey: mainSession.sessionKey,
        chatId: chat.id,
        role: "primary",
        attachedByType,
        attachedReason: attachedByType === "system" ? "slack-socket-mode" : "test-operator",
        setOutputTarget: true,
      });
      return { chat, mainSession, specialistSession };
    }

    function config(routeAgent: string, routeSession: string): RouterConfig {
      return {
        agents: {
          "main-agent": { id: "main-agent", cwd: "/tmp/main-agent", dmScope: "per-peer" },
          "specialist-agent": { id: "specialist-agent", cwd: "/tmp/specialist-agent", dmScope: "per-peer" },
        },
        routes: [
          {
            pattern: "group:C777",
            accountId: SLACK_INSTANCE,
            agent: routeAgent,
            session: routeSession,
            priority: 0,
          },
        ],
        defaultAgent: "main-agent",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: { [SLACK_INSTANCE]: SLACK_INSTANCE },
        instances: {},
      };
    }

    function service(routerConfig: RouterConfig, published: Array<{ sessionName: string; payload: unknown }>) {
      return new SlackSocketModeService({
        appToken: "xapp-test",
        botToken: "xoxb-test",
        accountId: SLACK_INSTANCE,
        routeAccountId: SLACK_INSTANCE,
        instanceId: SLACK_INSTANCE,
        getRouterConfig: () => routerConfig,
        publishPrompt: async (sessionName, payload) => {
          published.push({ sessionName, payload });
        },
        webClient: {} as never,
      });
    }

    function envelope(envelopeId: string) {
      return {
        envelope_id: envelopeId,
        payload: {
          team_id: "T1",
          event_id: `Ev-${envelopeId}`,
          event_time: 1_713_000_001,
          event: {
            type: "message",
            channel: "C777",
            channel_type: "channel",
            user: "U123",
            text: "hello specialist",
            ts: "1713000001.000200",
          },
        },
      };
    }

    it("delivers to the route's fixed session and rebinds an automatic subscription", async () => {
      const { chat, mainSession, specialistSession } = setupResidualSubscription("system");
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      const result = await service(config("specialist-agent", "specialist-fixed"), published).handleEnvelope(
        envelope("env-a2d9-system"),
      );

      expect(result).toBe("processed");
      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("specialist-fixed");
      expect(getSessionByName("specialist-fixed")?.agentId).toBe("specialist-agent");
      expect(listSessionSubscriptions(mainSession.sessionKey)).toEqual([]);
      expect(listSessionSubscriptions(specialistSession.sessionKey)).toEqual([
        expect.objectContaining({ chatId: chat.id }),
      ]);
      expect(getSlackInboundEnvelope(SLACK_INSTANCE, "env-a2d9-system")).toMatchObject({ state: "processed" });
    });

    it("keeps an explicit attach and never pairs its agent with the route's session", async () => {
      const { chat, mainSession } = setupResidualSubscription("user");
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      await service(config("specialist-agent", "specialist-fixed"), published).handleEnvelope(
        envelope("env-a2d9-explicit"),
      );

      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("main-agent-c777");
      expect(getSessionByName("main-agent-c777")?.sessionKey).toBe(mainSession.sessionKey);
      expect(getSessionByName("specialist-fixed")?.sessionKey).toBe(SPECIALIST_KEY);
      expect(listSessionSubscriptions(mainSession.sessionKey)).toEqual([expect.objectContaining({ chatId: chat.id })]);
    });

    it("keeps an explicit attach on its own session when the route forces another session of the same agent", async () => {
      const { chat, mainSession } = setupResidualSubscription("user");
      getOrCreateSession("agent:main-agent:main-other", "main-agent", "/tmp/main-agent", { name: "main-other" });
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      await service(config("main-agent", "main-other"), published).handleEnvelope(envelope("env-a2d9-same-key"));

      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("main-agent-c777");
      expect(listSessionSubscriptions(mainSession.sessionKey)).toEqual([expect.objectContaining({ chatId: chat.id })]);
    });

    // The commit gives the session it lands in the route's forced name. The
    // Omni consumer once renamed an attached session this way; the decision is
    // now shared (src/channels/subscription-precedence.ts), and these pin the
    // Slack side of it.
    it("never renames an explicit attach's session to a forced name that no session has yet", async () => {
      const { chat, mainSession } = setupResidualSubscription("user");
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      await service(config("main-agent", "fresh-room"), published).handleEnvelope(
        envelope("env-a2d9-missing-explicit"),
      );

      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("main-agent-c777");
      expect(getSessionByName("main-agent-c777")?.sessionKey).toBe(mainSession.sessionKey);
      expect(getSessionByName("fresh-room")).toBeNull();
      expect(listSessionSubscriptions(mainSession.sessionKey)).toEqual([expect.objectContaining({ chatId: chat.id })]);
    });

    it("gives an automatic subscription's chat to the route's own session when the forced name is new", async () => {
      const { chat, mainSession } = setupResidualSubscription("system");
      // The chat's automatic subscription sits on a session that is not the one the route computes.
      const elsewhere = getOrCreateSession("agent:main-agent:elsewhere", "main-agent", "/tmp/main-agent", {
        name: "elsewhere",
      });
      detachChatFromSession(mainSession.sessionKey, chat.id);
      attachChatToSession({
        sessionKey: elsewhere.sessionKey,
        chatId: chat.id,
        role: "primary",
        attachedByType: "system",
        attachedReason: "slack-socket-mode",
        setOutputTarget: true,
      });
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      await service(config("main-agent", "fresh-room"), published).handleEnvelope(envelope("env-a2d9-missing-system"));

      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("fresh-room");
      // The route's own session takes the forced name; the session the stale
      // subscription pointed at keeps its own and releases the chat.
      expect(getSessionByName("fresh-room")?.sessionKey).toBe(MAIN_KEY);
      expect(getSession(elsewhere.sessionKey)?.name).toBe("elsewhere");
      expect(listSessionSubscriptions(elsewhere.sessionKey)).toEqual([]);
      expect(listSessionSubscriptions(MAIN_KEY)).toEqual([expect.objectContaining({ chatId: chat.id })]);
    });

    it("keeps an automatic subscription when the route's forced session lives on another instance", async () => {
      const { chat, mainSession } = setupResidualSubscription("system");
      // attach refuses a session on another instance, so releasing the stale
      // subscription first would leave the chat with no subscription at all.
      const farSession = getOrCreateSession("agent:main-agent:far-room", "main-agent", "/tmp/main-agent", {
        name: "far-room",
        channel: "slack",
        accountId: "other-workspace",
      });
      const published: Array<{ sessionName: string; payload: unknown }> = [];

      await service(config("main-agent", "far-room"), published).handleEnvelope(envelope("env-a2d9-cross-instance"));

      // The route cannot take the chat, so the subscription keeps it and the
      // inbound lands in the subscribed session, not in the foreign one.
      expect(published).toHaveLength(1);
      expect(published[0]?.sessionName).toBe("main-agent-c777");
      expect(listSessionSubscriptions(mainSession.sessionKey)).toEqual([expect.objectContaining({ chatId: chat.id })]);
      expect(listSessionSubscriptions(farSession.sessionKey)).toEqual([]);
    });

    it("settles the envelope instead of retrying when the route's session belongs to another agent", async () => {
      seedAgent("main-agent", "/tmp/main-agent");
      seedAgent("specialist-agent", "/tmp/specialist-agent");
      getOrCreateSession(SPECIALIST_KEY, "specialist-agent", "/tmp/specialist-agent", { name: "specialist-fixed" });
      const published: Array<{ sessionName: string; payload: unknown }> = [];
      const slack = service(config("main-agent", "specialist-fixed"), published);

      const result = await slack.handleEnvelope(envelope("env-a2d9-conflict"));

      expect(result).toBe("ignored");
      expect(published).toHaveLength(0);
      expect(getSlackInboundEnvelope(SLACK_INSTANCE, "env-a2d9-conflict")).toMatchObject({ state: "processed" });
      expect(await slack.resumePendingInboundEnvelopes()).toMatchObject({ scanned: 0, failed: 0 });
      expect(getSessionByName("specialist-fixed")?.agentId).toBe("specialist-agent");
    });
  });

  it("publishes Block Kit interactions as native inbound interaction events", async () => {
    const order: string[] = [];
    const prompts: unknown[] = [];
    const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction: async (topic, payload) => {
        order.push("publish");
        interactions.push({ topic, payload });
      },
      webClient: {} as never,
    });

    const result = await service.handleEnvelope(
      {
        envelope_id: "env-block-actions-1",
        payload: {
          type: "block_actions",
          team: { id: "T1" },
          user: { id: "U123" },
          channel: { id: "C123" },
          trigger_id: "trigger-1",
          container: {
            type: "message",
            channel_id: "C123",
            message_ts: "1713000000.000100",
          },
          message: {
            ts: "1713000000.000100",
            thread_ts: "1713000000.000100",
          },
          response_url: "https://hooks.slack.com/actions/T1/B1/secret",
          actions: [
            {
              type: "button",
              block_id: "ravi_blockkit_actions",
              action_id: "ravi_blockkit_approve",
              value: "approve",
              action_ts: "1713000001.000200",
            },
          ],
        },
      },
      async () => {
        order.push("ack");
      },
    );

    expect(result).toBe("processed");
    expect(order).toEqual(["ack", "publish"]);
    expect(prompts).toHaveLength(0);
    expect(interactions).toEqual([
      {
        topic: "ravi.inbound.interaction",
        payload: expect.objectContaining({
          provider: "slack",
          source: "slack.socket_mode",
          accountId: "ravi-rbbt-slack",
          instanceId: "slack-instance-1",
          // The scope routes are matched in: the click on a thread card resolves its chat with it.
          routeAccountId: "ravi-rbbt-slack",
          envelopeId: "env-block-actions-1",
          interactionType: "block_actions",
          teamId: "T1",
          userId: "U123",
          channelId: "C123",
          messageTs: "1713000000.000100",
          threadTs: "1713000000.000100",
          triggerId: "trigger-1",
          containerType: "message",
          actionId: "ravi_blockkit_approve",
          blockId: "ravi_blockkit_actions",
          actionType: "button",
          value: "approve",
          responseUrlId: expect.any(String),
          responseUrlPresent: true,
          actions: [
            {
              actionId: "ravi_blockkit_approve",
              blockId: "ravi_blockkit_actions",
              type: "button",
              value: "approve",
              actionTs: "1713000001.000200",
            },
          ],
        }),
      },
    ]);
    expect(JSON.stringify(interactions[0]?.payload)).not.toContain("hooks.slack.com");
  });

  it("acknowledges and drops a click on the private link button without publishing it", async () => {
    const order: string[] = [];
    const prompts: unknown[] = [];
    const interactions: unknown[] = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction: async (_topic, payload) => {
        interactions.push(payload);
      },
      webClient: {} as never,
    });
    const click = (actionId: string) => ({
      envelope_id: `env-link-${actionId}`,
      payload: {
        type: "block_actions",
        team: { id: "T1" },
        user: { id: "U0PESSOA1" },
        channel: { id: "C0REUNIAO" },
        container: { type: "message", channel_id: "C0REUNIAO", is_ephemeral: true },
        response_url: "https://hooks.slack.com/actions/T1/B1/secret",
        actions: [{ type: "button", action_id: actionId, action_ts: "1713000001.000200" }],
      },
    });

    const result = await service.handleEnvelope(click(SLACK_LINK_OPEN_ACTION_ID), async () => {
      order.push("ack");
    });

    expect(result).toBe("ignored");
    expect(order).toEqual(["ack"]);
    expect(prompts).toHaveLength(0);
    expect(interactions).toHaveLength(0);

    // Control: any other button on the same kind of card is still published.
    const other = await service.handleEnvelope(click("ravi_blockkit_approve"), async () => {
      order.push("ack");
    });
    expect(other).toBe("processed");
    expect(interactions).toHaveLength(1);
  });

  it("publishes a message shortcut with its callback id, the message and the thread it is in", async () => {
    const order: string[] = [];
    const prompts: unknown[] = [];
    const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction: async (topic, payload) => {
        order.push("publish");
        interactions.push({ topic, payload });
      },
      webClient: {} as never,
    });

    const result = await service.handleEnvelope(
      {
        envelope_id: "env-message-action-1",
        payload: {
          type: "message_action",
          callback_id: "ravi_close_thread",
          team: { id: "T1" },
          user: { id: "U123" },
          channel: { id: "C123" },
          trigger_id: "trigger-2",
          message_ts: "1713000050.000300",
          message: {
            // A reply: the thread it is in is named by `thread_ts`, the message by `ts`.
            ts: "1713000050.000300",
            thread_ts: "1713000000.000100",
            text: "words that must not travel",
          },
          response_url: "https://hooks.slack.com/app-actions/T1/B1/secret",
        },
      },
      async () => {
        order.push("ack");
      },
    );

    expect(result).toBe("processed");
    expect(order).toEqual(["ack", "publish"]);
    expect(prompts).toHaveLength(0);
    expect(interactions).toEqual([
      {
        topic: "ravi.inbound.interaction",
        payload: expect.objectContaining({
          provider: "slack",
          source: "slack.socket_mode",
          accountId: "ravi-rbbt-slack",
          routeAccountId: "ravi-rbbt-slack",
          envelopeId: "env-message-action-1",
          interactionType: "message_action",
          callbackId: "ravi_close_thread",
          userId: "U123",
          channelId: "C123",
          messageTs: "1713000050.000300",
          threadTs: "1713000000.000100",
          responseUrlId: expect.any(String),
        }),
      },
    ]);
    // The message's own words and the response handle stay in the runner.
    const published = JSON.stringify(interactions[0]?.payload);
    expect(published).not.toContain("words that must not travel");
    expect(published).not.toContain("hooks.slack.com");
  });

  describe("the response handle of an interaction", () => {
    function interactionService(interactions: Array<{ topic: string; payload: Record<string, unknown> }>) {
      return new SlackSocketModeService({
        appToken: "xapp-test",
        botToken: "xoxb-test",
        accountId: "ravi-rbbt-slack",
        routeAccountId: "ravi-rbbt-slack",
        instanceId: "slack-instance-1",
        getRouterConfig: () => ({
          agents: {},
          routes: [],
          defaultAgent: "ravi-hil",
          defaultDmScope: "per-peer",
          accountAgents: {},
          instanceToAccount: {},
          instances: {},
        }),
        publishPrompt: async () => {},
        publishInteraction: async (topic, payload) => {
          interactions.push({ topic, payload });
        },
        webClient: {} as never,
      });
    }

    function envelope(type: string, responseUrl: string) {
      return {
        envelope_id: `env-${type}-untrusted`,
        payload: {
          type,
          callback_id: "ravi_status_thread",
          team: { id: "T1" },
          user: { id: "U123" },
          channel: { id: "C123" },
          message: { ts: "1713000050.000300" },
          response_url: responseUrl,
          ...(type === "block_actions"
            ? { actions: [{ type: "button", action_id: "x", block_id: "b", value: "v" }] }
            : {}),
        },
      };
    }

    it("publishes a shortcut whose handle Ravi does not recognise, without the handle", async () => {
      const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];

      const result = await interactionService(interactions).handleEnvelope(
        envelope("message_action", "https://elsewhere.example/app-actions/T1/B1/secret"),
        async () => {},
      );

      expect(result).toBe("processed");
      expect(interactions).toHaveLength(1);
      expect(interactions[0]?.payload).toMatchObject({
        interactionType: "message_action",
        callbackId: "ravi_status_thread",
        responseUrlPresent: true,
      });
      expect(interactions[0]?.payload).not.toHaveProperty("responseUrlId");
      expect(JSON.stringify(interactions[0]?.payload)).not.toContain("elsewhere.example");
    });

    it("publishes a shortcut whose trusted handle could not be stored, without the handle, and still refuses a click (review N5 of #941)", async () => {
      // Make the store fail the way a database does: its table exists, and an insert is aborted.
      storeSlackInteractionResponseUrl({
        accountId: "ravi-rbbt-slack",
        responseUrl: "https://hooks.slack.com/actions/T1/B1/seed",
      });
      getDb().exec(
        "CREATE TRIGGER handle_store_down BEFORE INSERT ON slack_interaction_response_urls BEGIN SELECT RAISE(ABORT, 'handle store is down'); END;",
      );
      const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
      const service = interactionService(interactions);

      const shortcut = await service.handleEnvelope(
        envelope("message_action", "https://hooks.slack.com/app-actions/T1/B1/secret"),
        async () => {},
      );

      expect(shortcut).toBe("processed");
      expect(interactions).toHaveLength(1);
      expect(interactions[0]?.payload).toMatchObject({ interactionType: "message_action", responseUrlPresent: true });
      expect(interactions[0]?.payload).not.toHaveProperty("responseUrlId");

      // A click that cannot be answered is not run: the same failure still refuses it.
      await expect(
        service.handleEnvelope(
          envelope("block_actions", "https://hooks.slack.com/actions/T1/B1/secret"),
          async () => {},
        ),
      ).rejects.toThrow("handle store is down");
      expect(interactions).toHaveLength(1);
    });

    it("still refuses any other interaction whose handle it does not trust", async () => {
      const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];

      await expect(
        interactionService(interactions).handleEnvelope(
          envelope("block_actions", "https://elsewhere.example/actions/T1/B1/secret"),
          async () => {},
        ),
      ).rejects.toThrow("Slack interaction response URL is not trusted.");
      expect(interactions).toEqual([]);
    });
  });

  it("publishes Slack reaction_added as ravi.inbound.reaction without starting a turn", async () => {
    const prompts: unknown[] = [];
    const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction: async (topic, payload) => {
        interactions.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await expect(
      service.handleEnvelope({
        envelope_id: "env-reaction-1",
        payload: {
          team_id: "T1",
          event_id: "EvReaction1",
          event: {
            type: "reaction_added",
            user: "U123",
            reaction: "+1",
            item: {
              type: "message",
              channel: "C123",
              ts: "1713000000.000100",
            },
          },
        },
      }),
    ).resolves.toBe("processed");

    expect(prompts).toHaveLength(0);
    expect(interactions).toEqual([
      {
        topic: "ravi.inbound.reaction",
        payload: {
          targetMessageId: "1713000000.000100",
          emoji: "👍",
          senderId: "U123",
        },
      },
    ]);
  });

  it("publishes versioned approval button clicks as inbound interactions without a prompt", async () => {
    const prompts: unknown[] = [];
    const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction: async (topic, payload) => {
        interactions.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await expect(
      service.handleEnvelope({
        envelope_id: "env-approval-v1",
        payload: {
          type: "block_actions",
          team: { id: "T1" },
          user: { id: "U9" },
          channel: { id: "C123" },
          message: { ts: "1713000000.000100" },
          actions: [
            {
              type: "button",
              block_id: "ravi.approval.v1.actions",
              action_id: "ravi.approval.v1.approve",
              value: "req_opaque_only",
            },
          ],
        },
      }),
    ).resolves.toBe("processed");

    expect(prompts).toHaveLength(0);
    expect(interactions).toEqual([
      {
        topic: "ravi.inbound.interaction",
        payload: expect.objectContaining({
          actionId: "ravi.approval.v1.approve",
          blockId: "ravi.approval.v1.actions",
          value: "req_opaque_only",
          userId: "U9",
          messageTs: "1713000000.000100",
        }),
      },
    ]);
  });

  it("publishes Slack Work Object link and detail events as inbound interactions", async () => {
    const interactions: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "ravi-hil",
        defaultDmScope: "per-peer",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishInteraction: async (topic, payload) => {
        interactions.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await expect(
      service.handleEnvelope({
        envelope_id: "env-link-shared-1",
        payload: {
          team_id: "T1",
          event_id: "EvLinkShared1",
          event: {
            type: "link_shared",
            user: "U123",
            channel: "C123",
            message_ts: "1713000000.000100",
            links: [{ url: "https://example.com/tasks/123", domain: "example.com" }],
          },
        },
      }),
    ).resolves.toBe("processed");

    await expect(
      service.handleEnvelope({
        envelope_id: "env-entity-details-1",
        payload: {
          team_id: "T1",
          event_id: "EvEntityDetails1",
          event: {
            type: "entity_details_requested",
            user: "U123",
            channel: "C123",
            message_ts: "1713000000.000100",
            thread_ts: "1713000000.000100",
            trigger_id: "trigger-entity-1",
            entity_url: "https://example.com/tasks/123",
            app_unfurl_url: "https://example.com/tasks/123?source=slack",
            external_ref: { id: "123", type: "task" },
            link: { url: "https://example.com/tasks/123", domain: "example.com" },
            user_locale: "en-US",
          },
        },
      }),
    ).resolves.toBe("processed");

    await expect(
      service.handleEnvelope({
        envelope_id: "env-entity-details-direct-1",
        payload: {
          type: "entity_details_requested",
          team: { id: "T1" },
          user: "U123",
          channel: "C123",
          message_ts: "1713000000.000100",
          trigger_id: "trigger-entity-direct-1",
          entity_url: "https://example.com/tasks/123",
          external_ref: { id: "123", type: "task" },
        },
      }),
    ).resolves.toBe("processed");

    expect(interactions).toHaveLength(3);
    expect(interactions[0]).toMatchObject({
      topic: "ravi.inbound.interaction",
      payload: {
        provider: "slack",
        source: "slack.socket_mode",
        accountId: "ravi-rbbt-slack",
        instanceId: "slack-instance-1",
        envelopeId: "env-link-shared-1",
        eventId: "EvLinkShared1",
        interactionType: "link_shared",
        teamId: "T1",
        userId: "U123",
        channelId: "C123",
        messageTs: "1713000000.000100",
        linkCount: 1,
        links: [{ url: "https://example.com/tasks/123", domain: "example.com" }],
      },
    });
    expect(interactions[1]).toMatchObject({
      topic: "ravi.inbound.interaction",
      payload: {
        provider: "slack",
        interactionType: "entity_details_requested",
        envelopeId: "env-entity-details-1",
        eventId: "EvEntityDetails1",
        channelId: "C123",
        messageTs: "1713000000.000100",
        threadTs: "1713000000.000100",
        triggerId: "trigger-entity-1",
        entityUrl: "https://example.com/tasks/123",
        appUnfurlUrl: "https://example.com/tasks/123?source=slack",
        userLocale: "en-US",
        externalRef: { id: "123", type: "task" },
        link: { url: "https://example.com/tasks/123", domain: "example.com" },
      },
    });
    expect(interactions[2]).toMatchObject({
      topic: "ravi.inbound.interaction",
      payload: {
        provider: "slack",
        interactionType: "entity_details_requested",
        envelopeId: "env-entity-details-direct-1",
        teamId: "T1",
        channelId: "C123",
        messageTs: "1713000000.000100",
        triggerId: "trigger-entity-direct-1",
        entityUrl: "https://example.com/tasks/123",
        externalRef: { id: "123", type: "task" },
      },
    });
  });

  it("forks Slack thread replies from a forced route session", async () => {
    getOrCreateSession("ravi-hil", "ravi-hil", "/tmp/ravi-hil", { name: "ravi-hil" });
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const inboundEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      publishInteraction: async (topic, payload) => {
        inboundEvents.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "env-thread-1",
      payload: {
        team_id: "T1",
        event_id: "EvThread1",
        event_time: 1_713_000_030,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "vamos aprofundar aqui",
          ts: "1713000030.000200",
          thread_ts: "1713000000.000100",
        },
      },
    });

    expect(published).toHaveLength(1);
    expect(published[0]?.sessionName).toBe("ravi-hil-t-1713000000000100");
    expect(published[0]?.payload.source).toMatchObject({
      channel: "slack",
      chatId: "C123",
      threadId: "1713000000.000100",
    });

    const parent = getSessionByName("ravi-hil");
    expect(parent?.sessionKey).toBe("ravi-hil");
    const child = getSessionByName("ravi-hil-t-1713000000000100");
    expect(child?.sessionKey).toBe("ravi-hil:thread:1713000000.000100");

    const canonicalChatId = (published[0]?.payload.source as { canonicalChatId?: string } | undefined)?.canonicalChatId;
    expect(typeof canonicalChatId).toBe("string");
    expect(dbGetChat(canonicalChatId!)).toMatchObject({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123#1713000000.000100",
      chatType: "thread",
    });
    expect(listSessionSubscriptions(child!.sessionKey)).toEqual([
      expect.objectContaining({
        chatId: canonicalChatId,
        role: "primary",
      }),
    ]);
    expect(inboundEvents).toEqual([
      {
        topic: "ravi.inbound.thread.created",
        payload: expect.objectContaining({
          provider: "slack",
          eventType: "thread.created",
          accountId: "ravi-rbbt-slack",
          routeAccountId: "ravi-rbbt-slack",
          instanceId: "slack-instance-1",
          teamId: "T1",
          channelId: "C123",
          channelType: "channel",
          peerKind: "group",
          userId: "U123",
          messageTs: "1713000030.000200",
          sourceMessageTs: "1713000030.000200",
          threadTs: "1713000000.000100",
          canonicalChatId,
          sessionKey: "ravi-hil:thread:1713000000.000100",
          sessionName: "ravi-hil-t-1713000000000100",
          agentId: "ravi-hil",
          routePattern: "group:C123",
          routeSession: "ravi-hil",
          envelopeId: "env-thread-1",
          eventId: "EvThread1",
          eventTimeMs: 1_713_000_030_000,
        }),
      },
      {
        topic: "ravi.inbound.session.created",
        payload: expect.objectContaining({
          provider: "slack",
          eventType: "session.created",
          accountId: "ravi-rbbt-slack",
          routeAccountId: "ravi-rbbt-slack",
          instanceId: "slack-instance-1",
          teamId: "T1",
          channelId: "C123",
          channelType: "channel",
          peerKind: "group",
          userId: "U123",
          messageTs: "1713000030.000200",
          sourceMessageTs: "1713000030.000200",
          threadTs: "1713000000.000100",
          canonicalChatId,
          sessionKey: "ravi-hil:thread:1713000000.000100",
          sessionName: "ravi-hil-t-1713000000000100",
          agentId: "ravi-hil",
          routePattern: "group:C123",
          routeSession: "ravi-hil",
          envelopeId: "env-thread-1",
          eventId: "EvThread1",
          eventTimeMs: 1_713_000_030_000,
        }),
      },
    ]);

    await service.handleEnvelope({
      envelope_id: "env-thread-2",
      payload: {
        team_id: "T1",
        event_id: "EvThread2",
        event_time: 1_713_000_031,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "segunda mensagem",
          ts: "1713000031.000300",
          thread_ts: "1713000000.000100",
        },
      },
    });

    expect(published).toHaveLength(2);
    expect(published[1]?.sessionName).toBe("ravi-hil-t-1713000000000100");
    expect(inboundEvents).toHaveLength(2);
  });

  it("emits ravi.inbound.session.created on a root channel session creation without a thread", async () => {
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const inboundEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async () => {},
      publishInteraction: async (topic, payload) => {
        inboundEvents.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "env-root-1",
      payload: {
        team_id: "T1",
        event_id: "EvRoot1",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "ravi?",
          ts: "1713000000.000100",
        },
      },
    });

    expect(inboundEvents).toHaveLength(1);
    expect(inboundEvents[0]).toEqual({
      topic: "ravi.inbound.session.created",
      payload: expect.objectContaining({
        provider: "slack",
        eventType: "session.created",
        accountId: "ravi-rbbt-slack",
        routeAccountId: "ravi-rbbt-slack",
        instanceId: "slack-instance-1",
        teamId: "T1",
        channelId: "C123",
        channelType: "channel",
        peerKind: "group",
        userId: "U123",
        messageTs: "1713000000.000100",
        sessionName: "ravi-hil",
        agentId: "ravi-hil",
        routePattern: "group:C123",
        routeSession: "ravi-hil",
        envelopeId: "env-root-1",
        eventId: "EvRoot1",
        eventTimeMs: 1_713_000_000_000,
      }),
    });
    expect(inboundEvents[0]?.payload).not.toHaveProperty("threadTs");
  });

  it("leaves the created event to a pending programmatic thread bootstrap", async () => {
    getOrCreateSession("ravi-hil", "ravi-hil", "/tmp/ravi-hil", { name: "ravi-hil" });
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const requestId = "slack-thread:pending-created-event";
    const threadTs = "1713000000.000100";
    createSlackThreadLifecycle({
      requestId,
      parentSessionKey: "ravi-hil",
      parentSessionName: "ravi-hil",
      initiatorSessionKey: "ravi-hil",
      initiatorSessionName: "ravi-hil",
      accountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      initialPrompt: "start work",
    });
    markSlackThreadRootDelivered({
      requestId,
      providerThreadId: threadTs,
      canonicalRootMessageId: "cm-root",
    });

    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const inboundEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        prompts.push({ sessionName, payload });
      },
      publishInteraction: async (topic, payload) => {
        inboundEvents.push({ topic, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "env-thread-race",
      payload: {
        team_id: "T1",
        event_id: "EvThreadRace",
        event_time: 1_713_000_030,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "human follow-up",
          ts: "1713000030.000200",
          thread_ts: threadTs,
        },
      },
    });

    expect(prompts).toHaveLength(1);
    expect(inboundEvents).toHaveLength(0);
    expect(getSlackThreadLifecycle(requestId)).toMatchObject({
      source: "action",
      status: "root_delivered",
      childSessionKey: `ravi-hil:thread:${threadTs}`,
    });
  });

  it("uses a temporary Slack reaction as the native working presence indicator", async () => {
    const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
    const presence = new SlackReactionPresence(
      {
        addReaction: async (input: Record<string, unknown>) => {
          calls.push({ method: "add", input });
          return { ok: true };
        },
        removeReaction: async (input: Record<string, unknown>) => {
          calls.push({ method: "remove", input });
          return { ok: true };
        },
      } as never,
      { reactionName: "hourglass_flowing_sand" },
    );
    const target = {
      channel: "slack",
      accountId: "ravi-rbbt-slack",
      chatId: "C123",
      sourceMessageId: "1713000000.000100",
    };

    await presence.sendPresence({ sessionName: "ravi-hil", target, active: true });
    await presence.sendPresence({ sessionName: "ravi-hil", target, active: true });
    await presence.sendPresence({ sessionName: "ravi-hil", target, active: false });

    expect(calls).toEqual([
      {
        method: "add",
        input: {
          channel: "C123",
          timestamp: "1713000000.000100",
          name: "hourglass_flowing_sand",
        },
      },
      {
        method: "remove",
        input: {
          channel: "C123",
          timestamp: "1713000000.000100",
          name: "hourglass_flowing_sand",
        },
      },
    ]);
  });

  it("clears Slack reaction presence even when local active state was lost", async () => {
    const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
    const presence = new SlackReactionPresence(
      {
        addReaction: async (input: Record<string, unknown>) => {
          calls.push({ method: "add", input });
          return { ok: true };
        },
        removeReaction: async (input: Record<string, unknown>) => {
          calls.push({ method: "remove", input });
          return { ok: true };
        },
      } as never,
      { reactionName: "hourglass_flowing_sand" },
    );

    const result = await presence.sendPresence({
      sessionName: "ravi-hil",
      target: {
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
      active: false,
    });

    expect(result).toMatchObject({
      provider: "slack",
      status: "inactive",
      reason: "cleared_without_local_state",
    });
    expect(calls).toEqual([
      {
        method: "remove",
        input: {
          channel: "C123",
          timestamp: "1713000000.000100",
          name: "hourglass_flowing_sand",
        },
      },
    ]);
  });

  it("an anchorless renew through the real Slack stack never clears the status under the owner's message", async () => {
    const calls: Record<string, unknown>[] = [];
    const stack = new SlackPresenceStack(
      new SlackAssistantThreadPresence(
        {
          setAssistantThreadStatus: async (input: Record<string, unknown>) => {
            calls.push(input);
            return { ok: true };
          },
        } as never,
        { statusText: "is working..." },
      ),
      null,
    );
    const presenceState = { activeTargetsBySession: new Map() };
    const owner = {
      channel: "slack",
      accountId: "ravi-slack",
      chatId: "C0CLONE",
      sourceMessageId: "1796474133.371679",
    };
    const anchorless = { channel: "slack", accountId: "ravi-slack", chatId: "C0CLONE" };

    expect(stack.canShow(owner)).toBe(true);
    expect(stack.canShow(anchorless)).toBe(false);

    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "nba-console",
        active: true,
        reason: "runtime-prompt.received",
        timestamp: 1,
        target: owner,
      },
      { deliveries: [stack], presenceState },
    );
    await processChannelPresenceRequest(
      {
        channelId: "slack",
        sessionName: "nba-console",
        active: true,
        reason: "fallback-renew",
        timestamp: 2,
        target: anchorless,
      },
      { deliveries: [stack], presenceState },
    );

    // Before the fix the second request cleared the owner's status ("" on 1796474133.371679) and showed nothing.
    expect(calls).toEqual([{ channelId: "C0CLONE", threadTs: "1796474133.371679", status: "is working..." }]);
  });

  it("uses the stable Slack thread as the native working presence indicator", async () => {
    const calls: Record<string, unknown>[] = [];
    const presence = new SlackAssistantThreadPresence(
      {
        setAssistantThreadStatus: async (input: Record<string, unknown>) => {
          calls.push(input);
          return { ok: true };
        },
      } as never,
      { statusText: "is working..." },
    );
    const target = {
      channel: "slack",
      accountId: "ravi-rbbt-slack",
      chatId: "C123",
      threadId: "1713000000.000100",
      sourceMessageId: "1713000040.000200",
      statusAnchorKind: "last_outbound_message" as const,
      statusAnchorMessageId: "1713000060.000300",
    };

    await expect(presence.sendPresence({ sessionName: "ravi-hil", target, active: true })).resolves.toMatchObject({
      provider: "slack",
      status: "active",
    });
    await expect(presence.sendPresence({ sessionName: "ravi-hil", target, active: false })).resolves.toMatchObject({
      provider: "slack",
      status: "inactive",
    });

    expect(calls).toEqual([
      {
        channelId: "C123",
        threadTs: "1713000000.000100",
        status: "is working...",
      },
      {
        channelId: "C123",
        threadTs: "1713000000.000100",
        status: "",
      },
    ]);
  });

  it("uses outbound status anchors as Slack assistant thread ids for root messages", async () => {
    const calls: Record<string, unknown>[] = [];
    const presence = new SlackAssistantThreadPresence({
      setAssistantThreadStatus: async (input: Record<string, unknown>) => {
        calls.push(input);
        return { ok: true };
      },
    } as never);

    await presence.sendPresence({
      sessionName: "ravi-hil",
      target: {
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        chatId: "C123",
        sourceMessageId: "1713000040.000200",
        statusAnchorKind: "last_outbound_message",
        statusAnchorMessageId: "1713000060.000300",
      },
      active: true,
    });

    expect(calls).toEqual([
      {
        channelId: "C123",
        threadTs: "1713000060.000300",
        status: "is working...",
      },
    ]);
  });

  it("does not fall back to reactions when Slack assistant status is unavailable", async () => {
    const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
    const assistantPresence = new SlackAssistantThreadPresence({
      setAssistantThreadStatus: async () => {
        throw new Error("missing_scope");
      },
    } as never);
    const reactionPresence = new SlackReactionPresence({
      addReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "add", input });
        return { ok: true };
      },
      removeReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "remove", input });
        return { ok: true };
      },
    } as never);
    const presence = new SlackPresenceStack(assistantPresence, reactionPresence);

    await expect(
      presence.sendPresence({
        sessionName: "ravi-hil",
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "1713000000.000100",
        },
        active: true,
      }),
    ).rejects.toThrow("missing_scope");

    expect(calls).toEqual([]);
  });

  it("uses reactions only when explicitly configured", async () => {
    const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
    const assistantPresence = new SlackAssistantThreadPresence({
      setAssistantThreadStatus: async (input: Record<string, unknown>) => {
        calls.push({ method: "assistant", input });
        return { ok: true };
      },
    } as never);
    const reactionPresence = new SlackReactionPresence({
      addReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "add", input });
        return { ok: true };
      },
      removeReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "remove", input });
        return { ok: true };
      },
    } as never);
    const presence = new SlackPresenceStack(assistantPresence, reactionPresence, { reactionMode: "always" });

    await expect(
      presence.sendPresence({
        sessionName: "ravi-hil",
        target: {
          channel: "slack",
          accountId: "ravi-rbbt-slack",
          chatId: "C123",
          sourceMessageId: "1713000000.000100",
        },
        active: true,
      }),
    ).resolves.toMatchObject({
      provider: "slack",
      status: "active",
    });

    expect(calls).toEqual([
      {
        method: "assistant",
        input: {
          channelId: "C123",
          threadTs: "1713000000.000100",
          status: "is working...",
        },
      },
      {
        method: "add",
        input: {
          channel: "C123",
          timestamp: "1713000000.000100",
          name: "hourglass_flowing_sand",
        },
      },
    ]);
  });

  it("does not remove reactions as part of native assistant status clear by default", async () => {
    const calls: Array<{ method: string; input?: Record<string, unknown> }> = [];
    const assistantPresence = new SlackAssistantThreadPresence({
      setAssistantThreadStatus: async (input: Record<string, unknown>) => {
        calls.push({ method: "assistant", input });
        return { ok: true };
      },
    } as never);
    const reactionPresence = new SlackReactionPresence({
      addReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "add", input });
        return { ok: true };
      },
      removeReaction: async (input: Record<string, unknown>) => {
        calls.push({ method: "remove", input });
        return { ok: true };
      },
    } as never);
    const presence = new SlackPresenceStack(assistantPresence, reactionPresence);

    await presence.sendPresence({
      sessionName: "ravi-hil",
      target: {
        channel: "slack",
        accountId: "ravi-rbbt-slack",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
      active: false,
    });

    expect(calls).toEqual([
      {
        method: "assistant",
        input: {
          channelId: "C123",
          threadTs: "1713000000.000100",
          status: "",
        },
      },
    ]);
  });

  it("hydrates Slack Connect audio metadata before downloading and transcribing", async () => {
    const audioAgentCwd = stateDir!;
    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: audioAgentCwd,
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const filesInfo = mock(async () => ({
      ok: true,
      file: {
        id: "F123",
        name: "audio_message.m4a",
        title: "audio_message.m4a",
        mimetype: "audio/mp4",
        filetype: "m4a",
        size: 2_558_655,
        media_display_type: "audio",
        url_private_download: "https://files.slack.test/private/F123",
      },
    }));
    const downloadFile = mock(async () => ({
      buffer: Buffer.from("audio-bytes"),
      contentType: "audio/mp4",
    }));
    const transcribe = mock(async () => ({
      text: "fala transcrita",
      provider: "groq",
      model: "whisper-large-v3-turbo",
    }));
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { filesInfo, downloadFile } as never,
      transcribeAudio: transcribe,
    });
    const envelope: SlackSocketEnvelope = {
      envelope_id: "env-audio-1",
      payload: {
        team_id: "T1",
        event_id: "EvAudio1",
        event_time: 1_713_000_010,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "",
          ts: "1713000010.000100",
          files: [
            {
              id: "F123",
              mode: "file_access",
              file_access: "check_file_info",
              filetype: "m4a",
            },
          ],
        },
      },
    };

    await service.handleEnvelope(envelope);

    expect(filesInfo).toHaveBeenCalledWith({ file: "F123" });
    expect(downloadFile).toHaveBeenCalledWith({
      url: "https://files.slack.test/private/F123",
      maxBytes: 20 * 1024 * 1024,
    });
    expect(transcribe).toHaveBeenCalledWith(Buffer.from("audio-bytes"), "audio/mp4");
    expect(published).toHaveLength(1);
    expect(String(published[0]?.payload.prompt)).toContain("[Audio: audio_message.m4a, audio/mp4, 2.4 MB]");
    expect(String(published[0]?.payload.prompt)).toContain("Transcript:\nfala transcrita");
    expect(String(published[0]?.payload.prompt)).toContain(`file: ${audioAgentCwd}/attachments/`);

    const canonicalChatId = (published[0]?.payload.source as { canonicalChatId?: string } | undefined)?.canonicalChatId;
    expect(typeof canonicalChatId).toBe("string");
    const stored = dbFindChatMessage({
      channel: "slack",
      instanceId: "slack-instance-1",
      chatId: canonicalChatId!,
      providerMessageId: "1713000010.000100",
    });
    expect(stored?.messageType).toBe("audio");
    expect(stored?.content).toMatchObject({
      type: "audio",
      files: [
        {
          id: "F123",
          mode: "file_access",
          fileAccess: "check_file_info",
          name: "audio_message.m4a",
          mimeType: "audio/mp4",
          mediaDisplayType: "audio",
          transcript: "fala transcrita",
          transcriptionProvider: "groq",
          transcriptionModel: "whisper-large-v3-turbo",
          downloadError: null,
          transcriptionError: null,
        },
      ],
    });
    expect(JSON.stringify(stored?.content)).not.toContain("url_private");
    expect(JSON.stringify(stored?.content)).not.toContain("files.slack.test");
  });

  it("resolves Slack sender identity onto prompt source and stored messages", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Luis",
      chatId: "C123",
      intakeMode: "pending",
      source: "test",
    });
    expect(identity.contact?.id).toBeTruthy();
    expect(identity.platformIdentity?.id).toBeTruthy();

    const config: RouterConfig = {
      agents: {
        "ravi-hil": {
          id: "ravi-hil",
          cwd: "/tmp/ravi-hil",
          dmScope: "per-peer",
        },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });

    await service.handleEnvelope({
      envelope_id: "env-identity-1",
      payload: {
        team_id: "T1",
        event_id: "EvIdentity1",
        event_time: 1_713_000_020,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "U123",
          text: "publica",
          ts: "1713000020.000100",
        },
      },
    });

    expect(published).toHaveLength(1);
    expect(published[0]?.payload.source).toMatchObject({
      actorType: "contact",
      contactId: identity.contact!.id,
      platformIdentityId: identity.platformIdentity!.id,
    });
    expect(published[0]?.payload.context).toMatchObject({
      actorType: "contact",
      contactId: identity.contact!.id,
      platformIdentityId: identity.platformIdentity!.id,
    });

    const canonicalChatId = (published[0]?.payload.source as { canonicalChatId?: string } | undefined)?.canonicalChatId;
    const stored = dbFindChatMessage({
      channel: "slack",
      instanceId: "slack-instance-1",
      chatId: canonicalChatId!,
      providerMessageId: "1713000020.000100",
    });
    expect(stored).toMatchObject({
      actorType: "contact",
      contactId: identity.contact!.id,
      platformIdentityId: identity.platformIdentity!.id,
    });
  });

  it("hands a cloud run's approval reply to the run instead of the agent", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Ana",
      chatId: "C123",
      intakeMode: "pending",
      source: "test",
    });
    const approvalId = "ab12cd34-0000-4000-8000-000000000001";
    dbRecordCloudChatApproval({
      approvalId,
      runId: "run_1",
      sessionName: "ravi-hil",
      agentName: "triage",
      tool: "create_issue",
      actorUserId: "user-ana",
      actorContactId: identity.contact!.id,
      actorName: "Ana",
    });
    const config: RouterConfig = {
      agents: { "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" } },
      routes: [
        {
          pattern: "group:C123",
          accountId: "ravi-rbbt-slack",
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { "ravi-rbbt-slack": "ravi-hil" },
      instanceToAccount: {},
      instances: {},
    };
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000031.000100" }));
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "ravi-rbbt-slack",
      routeAccountId: "ravi-rbbt-slack",
      instanceId: "slack-instance-1",
      getRouterConfig: () => config,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
      webClient: { postMessage } as never,
    });
    const send = (text: string, ts: string) =>
      service.handleEnvelope({
        envelope_id: `env-cloud-${ts}`,
        payload: {
          team_id: "T1",
          event_id: `EvCloud${ts}`,
          event_time: 1_713_000_030,
          event: { type: "message", channel: "C123", channel_type: "channel", user: "U123", text, ts },
        },
      });

    // No Console login here: the decision cannot be recorded, but the reply is still the run's.
    await send("aprovar ab12cd", "1713000030.000100");
    expect(published).toHaveLength(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ channel: "C123" });
    expect(dbGetCloudChatApproval(approvalId)?.status).toBe("pending");

    // Anything else still reaches the agent.
    await send("bom dia", "1713000032.000100");
    expect(published).toHaveLength(1);
  });
});

describe("Slack Socket Mode connection liveness", () => {
  let livenessState: string | null = null;
  beforeEach(async () => {
    livenessState = await createIsolatedRaviState("ravi-slack-socket-liveness-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(livenessState);
    livenessState = null;
  });

  it("reports connected only after Slack hello", async () => {
    const { service, sockets } = createSocketLifecycleHarness();

    service.start();
    await waitForCondition(() => sockets.length === 1);
    expect(service.status()).toMatchObject({ state: "connecting", reason: "opening_socket" });

    sockets[0]!.open();
    expect(service.status()).toMatchObject({ state: "connecting", reason: "awaiting_hello" });
    expect(service.status().connectedAt).toBeUndefined();
    sockets[0]!.receivePong();

    sockets[0]!.receive({ type: "hello", num_connections: 1 });
    await waitForCondition(() => service.status().state === "connected");
    expect(service.status().reason).toBeUndefined();
    expect(service.status().connectedAt).toBeNumber();

    await service.stop();
    expect(service.status()).toMatchObject({ state: "stopped", reason: "stopped" });
  });

  it("terminates a half-open socket and reconnects without waiting for close", async () => {
    const { service, sockets, openSocketConnection } = createSocketLifecycleHarness({
      pongTimeoutMs: 8,
      helloTimeoutMs: 100,
    });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    sockets[0]!.open();
    sockets[0]!.receive({ type: "hello" });

    await waitForCondition(() => sockets.length === 2);
    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(openSocketConnection).toHaveBeenCalledTimes(2);
    expect(service.status()).toMatchObject({ state: "reconnecting", reconnectCount: 1 });

    await service.stop();
  });

  it("keeps a quiet workspace healthy when heartbeat pongs continue", async () => {
    const { service, sockets } = createSocketLifecycleHarness({
      heartbeatIntervalMs: 8,
      pongTimeoutMs: 12,
      helloTimeoutMs: 100,
    });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ type: "hello" });
    socket.receivePong();
    await waitForCondition(() => service.status().state === "connected");
    await waitForCondition(() => socket.ping.mock.calls.length >= 2);
    socket.receivePong();
    await sleep(3);

    expect(service.status().state).toBe("connected");
    expect(service.status().lastPongAt).toBeNumber();
    expect(socket.terminate).not.toHaveBeenCalled();

    await service.stop();
  });

  it("reconnects when an open socket never receives hello", async () => {
    const { service, sockets } = createSocketLifecycleHarness({
      heartbeatIntervalMs: 100,
      pongTimeoutMs: 80,
      helloTimeoutMs: 8,
    });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    sockets[0]!.open();
    sockets[0]!.receivePong();

    await waitForCondition(() => sockets.length === 2);
    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(service.status()).toMatchObject({ state: "reconnecting", reconnectCount: 1 });

    await service.stop();
  });

  it("reconnects immediately when Slack requests connection refresh", async () => {
    const { service, sockets } = createSocketLifecycleHarness({ reconnectDelayMs: 1_000 });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    sockets[0]!.open();
    sockets[0]!.receivePong();
    sockets[0]!.receive({ type: "hello" });
    await waitForCondition(() => service.status().state === "connected");

    sockets[0]!.receive({ type: "disconnect", reason: "refresh_requested" });
    await waitForCondition(() => sockets.length === 2);
    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(service.status().reconnectCount).toBe(1);

    await service.stop();
  });

  it("coalesces error and close into one reconnect", async () => {
    const { service, sockets, openSocketConnection } = createSocketLifecycleHarness();

    service.start();
    await waitForCondition(() => sockets.length === 1);
    sockets[0]!.open();
    sockets[0]!.receivePong();
    sockets[0]!.fail();
    sockets[0]!.closeFromPeer();

    await waitForCondition(() => sockets.length === 2);
    await sleep(10);
    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(openSocketConnection).toHaveBeenCalledTimes(2);
    expect(service.status().reconnectCount).toBe(1);

    await service.stop();
  });

  it("ignores late callbacks from a replaced socket", async () => {
    const { service, sockets, openSocketConnection } = createSocketLifecycleHarness({
      heartbeatIntervalMs: 100,
      pongTimeoutMs: 80,
      helloTimeoutMs: 100,
    });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    const staleSocket = sockets[0]!;
    staleSocket.open();
    staleSocket.receivePong();
    staleSocket.fail();
    await waitForCondition(() => sockets.length === 2);

    const currentSocket = sockets[1]!;
    currentSocket.open();
    currentSocket.receivePong();
    currentSocket.receive({ type: "hello" });
    await waitForCondition(() => service.status().state === "connected");

    staleSocket.receivePong();
    staleSocket.receive({ type: "disconnect", reason: "refresh_requested" });
    staleSocket.fail();
    await sleep(5);

    expect(service.status().state).toBe("connected");
    expect(currentSocket.terminate).not.toHaveBeenCalled();
    expect(openSocketConnection).toHaveBeenCalledTimes(2);

    await service.stop();
  });

  it("stops promptly while apps.connections.open is still pending", async () => {
    let resolveOpen: ((url: string) => void) | undefined;
    const openSocketConnection = mock(
      () =>
        new Promise<string>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const openWebSocket = mock((_url: string) => new FakeSlackWebSocket() as never);
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "test-slack",
      webClient: { openSocketConnection } as never,
      openWebSocket,
    });

    service.start();
    await waitForCondition(() => openSocketConnection.mock.calls.length === 1);
    await Promise.race([
      service.stop(),
      sleep(500).then(() => {
        throw new Error("stop waited for apps.connections.open");
      }),
    ]);

    resolveOpen?.("wss://late.example.test");
    await sleep(5);
    expect(openWebSocket).not.toHaveBeenCalled();
    expect(service.status().state).toBe("stopped");
  });

  it("stops promptly on a half-open socket and does not reconnect", async () => {
    const { service, sockets, openSocketConnection } = createSocketLifecycleHarness({
      pongTimeoutMs: 100,
      helloTimeoutMs: 100,
    });

    service.start();
    await waitForCondition(() => sockets.length === 1);
    sockets[0]!.open();

    await Promise.race([
      service.stop(),
      sleep(500).then(() => {
        throw new Error("stop did not settle promptly");
      }),
    ]);
    await sleep(10);

    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(openSocketConnection).toHaveBeenCalledTimes(1);
    expect(service.status().state).toBe("stopped");
  });
});

describe("Slack Socket Mode foreign bot intake", () => {
  const SLUG = "ravi-rbbt-slack";
  const UUID = "0bc9635c-1ee9-42e3-9112-95be9cdb0334";
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-foreign-bot-");
    seedAgent("route-agent", "/tmp/route-agent");
    seedAgent("foreign-one", "/tmp/foreign-one");
    seedAgent("foreign-two", "/tmp/foreign-two");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function botRouterConfig(): RouterConfig {
    return {
      agents: {
        "route-agent": { id: "route-agent", cwd: "/tmp/route-agent", dmScope: "per-peer" },
        "foreign-one": { id: "foreign-one", cwd: "/tmp/foreign-one", dmScope: "per-peer" },
        "foreign-two": { id: "foreign-two", cwd: "/tmp/foreign-two", dmScope: "per-peer" },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: SLUG,
          agent: "route-agent",
          session: "route-agent",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "route-agent",
      defaultDmScope: "per-peer",
      accountAgents: { [SLUG]: "route-agent" },
      instanceToAccount: { [UUID]: SLUG },
      instances: {
        [SLUG]: {
          name: SLUG,
          instanceId: UUID,
          channel: "slack",
          dmPolicy: "open",
          groupPolicy: "open",
          contactIntakeMode: "off",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    };
  }

  /**
   * Builds bot-message variants without treating envelope shape as actor authority.
   * Undefined subtype/teamId select bot_message/T1 defaults; null omits those
   * fields. Missing or null secondary team evidence is omitted independently.
   * bot_id and user retain their independently supplied values, including
   * undefined, so tests can vary identity evidence without filling either in.
   */
  function botEnvelope(input: {
    envelopeId: string;
    ts: string;
    text: string;
    botId?: string;
    userId?: string;
    subtype?: string | null;
    channelId?: string;
    threadTs?: string;
    teamId?: string | null;
    eventTeamId?: string | null;
    sourceTeamId?: string | null;
    userTeamId?: string | null;
    authorizations?: unknown;
  }): SlackSocketEnvelope {
    return {
      envelope_id: input.envelopeId,
      payload: {
        ...(input.teamId === null ? {} : { team_id: input.teamId ?? "T1" }),
        ...(input.authorizations === undefined ? {} : { authorizations: input.authorizations }),
        event_id: `Ev-${input.envelopeId}`,
        event_time: 1_713_000_000,
        event: {
          type: "message",
          ...(input.subtype === null ? {} : { subtype: input.subtype ?? "bot_message" }),
          channel: input.channelId ?? "C123",
          channel_type: "channel",
          user: input.userId,
          bot_id: input.botId,
          text: input.text,
          ts: input.ts,
          thread_ts: input.threadTs,
          ...(input.eventTeamId === null || input.eventTeamId === undefined ? {} : { team: input.eventTeamId }),
          ...(input.sourceTeamId === null || input.sourceTeamId === undefined
            ? {}
            : { source_team: input.sourceTeamId }),
          ...(input.userTeamId === null || input.userTeamId === undefined ? {} : { user_team: input.userTeamId }),
        },
      },
    };
  }

  function humanEnvelope(input: {
    envelopeId: string;
    ts: string;
    teamId?: string | null;
    eventTeamId?: string | null;
    sourceTeamId?: string | null;
    userTeamId?: string | null;
    authorizations?: unknown;
    text?: string;
  }): SlackSocketEnvelope {
    return {
      envelope_id: input.envelopeId,
      payload: {
        ...(input.teamId === null ? {} : { team_id: input.teamId ?? "T1" }),
        ...(input.authorizations === undefined ? {} : { authorizations: input.authorizations }),
        event_id: `Ev-${input.envelopeId}`,
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: "UHUMAN",
          text: input.text ?? "human message",
          ts: input.ts,
          ...(input.eventTeamId === null || input.eventTeamId === undefined ? {} : { team: input.eventTeamId }),
          ...(input.sourceTeamId === null || input.sourceTeamId === undefined
            ? {}
            : { source_team: input.sourceTeamId }),
          ...(input.userTeamId === null || input.userTeamId === undefined ? {} : { user_team: input.userTeamId }),
        },
      },
    };
  }

  function makeBotService(input: {
    published: Array<{ sessionName: string; payload: Record<string, unknown> }>;
    authTest: (options?: { signal?: AbortSignal }) => Promise<{
      ok: boolean;
      bot_id?: string;
      user_id?: string;
      team_id?: string;
    }>;
    routingPolicy?: Partial<SlackRoutingPolicy>;
    config?: RouterConfig;
    getRouterConfig?: () => RouterConfig;
    now?: () => number;
    authTestFailureRetryMs?: number;
    authTestTimeoutMs?: number;
  }): SlackSocketModeService {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: SLUG,
      routeAccountId: SLUG,
      instanceId: SLUG,
      routingPolicy: input.routingPolicy,
      getRouterConfig: input.getRouterConfig ?? (() => input.config ?? botRouterConfig()),
      publishPrompt: async (sessionName, payload) => {
        input.published.push({ sessionName, payload });
      },
      webClient: { authTest: input.authTest } as never,
      now: input.now,
      authTestFailureRetryMs: input.authTestFailureRetryMs,
      authTestTimeoutMs: input.authTestTimeoutMs,
    });
  }

  function expectUnknownBotAuthority(entry: { sessionName: string; payload: Record<string, unknown> }): void {
    const source = entry.payload.source as MessageTarget;
    const context = entry.payload.context as MessageContext;
    expect(source.actorType).toBe("unknown");
    expect(source.actorAgentId).toBeUndefined();
    expect(source.contactId).toBeUndefined();
    expect(source.platformIdentityId).toBeUndefined();
    const session = getSessionByName(entry.sessionName)!;
    const { runtimeContext } = buildRuntimeRequestContext({
      dbSessionKey: session.sessionKey,
      sessionName: entry.sessionName,
      sessionCwd: "/tmp/route-agent",
      agent: { id: "route-agent", cwd: "/tmp/route-agent" },
      prompt: { prompt: String(entry.payload.prompt), source, context },
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution: {
        options: {},
        sources: { model: null, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      resolvedSource: source,
    });
    expect(runtimeContext.metadata?.actorResolution).toBe("missing_contact");
    expect(Number(runtimeContext.metadata?.agentIdentityCapabilityCount)).toBe(0);
    expect(Number(runtimeContext.metadata?.effectiveCapabilityCount)).toBe(0);
    expect(canWithCapabilities(runtimeContext.capabilities, "use", "tool", "Read")).toBe(false);
  }

  const botVariants: Array<{
    name: string;
    botId?: string;
    userId?: string;
    subtype?: string | null;
  }> = [
    { name: "bot_id only", botId: "BFOREIGN" },
    { name: "user and bot_id", userId: "UFOREIGN", botId: "BFOREIGN" },
    { name: "bot_message with user only", userId: "UFOREIGN" },
    { name: "bot_id without subtype", botId: "BFOREIGN", subtype: null },
    { name: "bot file_share", userId: "UFOREIGN", botId: "BFOREIGN", subtype: "file_share" },
    { name: "bot thread_broadcast", userId: "UFOREIGN", botId: "BFOREIGN", subtype: "thread_broadcast" },
  ];

  for (const variant of botVariants) {
    it(`preserves unaddressed multiline ${variant.name} text through root and thread intake`, async () => {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
      const service = makeBotService({ published, authTest });
      const text = "  Atualização do serviço\n\n- Primeiro detalhe\n- Segundo detalhe\nFim do conteúdo.  ";
      const rootTs = "1713000080.000100";
      const senderId = variant.userId ?? variant.botId;

      for (const [index, threadTs] of [undefined, rootTs].entries()) {
        const ts = index === 0 ? rootTs : "1713000080.000200";
        const envelope = botEnvelope({
          ...variant,
          envelopeId: `unaddressed-${index}`,
          ts,
          threadTs,
          text,
        });
        expect(await service.handleEnvelope(envelope)).toBe("processed");
        expect(await service.handleEnvelope(envelope)).toBe("duplicate");
        expect(published).toHaveLength(index + 1);
        const entry = published[index]!;
        const source = entry.payload.source as MessageTarget;
        const context = entry.payload.context as MessageContext;
        expect(String(entry.payload.prompt)).toEndWith(text.trim());
        expect(String(entry.payload.prompt)).not.toContain("@mention");
        expect(entry.payload.deliveryBarrier).toBe("after_tool");
        expect(source).toMatchObject({ instanceId: UUID, chatId: "C123", rawSenderId: senderId });
        expect(source.identityProvenance).toMatchObject({ senderKind: "bot" });
        expect(source.threadId).toBe(threadTs);
        expect(context).toMatchObject({ senderId, actorType: "unknown", botTag: "<@ULOCAL>" });
        expect(dbGetChat(source.canonicalChatId!)).toMatchObject({
          platformChatId: threadTs ? `C123#${threadTs}` : "C123",
          chatType: threadTs ? "thread" : "group",
          rawProvenance: { senderKind: "bot", userId: variant.userId ?? null, botId: variant.botId ?? null },
        });
        expect(
          dbFindChatMessage({
            channel: "slack",
            instanceId: UUID,
            chatId: source.canonicalChatId!,
            providerMessageId: ts,
          }),
        ).toMatchObject({
          actorType: "unknown",
          rawSenderId: senderId,
          content: { text, threadTs: threadTs ?? null, outboundThreadTs: threadTs ?? null },
          rawProvenance: { senderKind: "bot", userId: variant.userId ?? null, botId: variant.botId ?? null },
        });
        expect(dbListChatParticipants(source.canonicalChatId!)).toEqual([
          expect.objectContaining({
            rawPlatformUserId: senderId,
            metadata: expect.objectContaining({ slackSenderKind: "bot", slackBotId: variant.botId ?? null }),
          }),
        ]);
        expectUnknownBotAuthority(entry);
      }

      expect(published[0]!.sessionName).toBe("route-agent");
      expect(published[1]!.sessionName).not.toBe(published[0]!.sessionName);
      expect(getSessionByName(published[1]!.sessionName)?.sessionKey).toContain(`:thread:${rootTs}`);
      expect(authTest).toHaveBeenCalledTimes(1);
    });
  }

  it("applies the configured new-thread reply mode to an unaddressed bot root message", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
      routingPolicy: { rootReplyMode: "new_thread" },
    });
    const ts = "1713000081.000100";
    expect(
      await service.handleEnvelope(
        botEnvelope({ envelopeId: "bot-new-thread", ts, text: "Atualização\nDetalhes completos", botId: "BFOREIGN" }),
      ),
    ).toBe("processed");
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    expect(source.threadId).toBe(ts);
    expect(dbGetChat(source.canonicalChatId!)).toMatchObject({ platformChatId: `C123#${ts}`, chatType: "thread" });
    // The thread chat records its parent's kind, so a DM thread is known as one even without the DM row.
    expect(dbGetChat(source.canonicalChatId!)?.metadata?.parentChatType).not.toBe("dm");
    expect(dbGetChat(source.canonicalChatId!)?.metadata?.parentChatType).toBeTruthy();
    expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toContain(`:thread:${ts}`);
    expect(
      dbFindChatMessage({ channel: "slack", instanceId: UUID, chatId: source.canonicalChatId!, providerMessageId: ts }),
    ).toMatchObject({ content: { text: "Atualização\nDetalhes completos", threadTs: null, outboundThreadTs: ts } });
  });

  for (const rejection of ["no route", "closed channel", "allowlisted channel"] as const) {
    it(`applies ${rejection} rejection equally to human and bot messages with or without a mention`, async () => {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const config = botRouterConfig();
      config.routes =
        rejection === "no route"
          ? []
          : [{ pattern: "*", accountId: SLUG, agent: "route-agent", priority: 0, channel: "slack" }];
      config.accountAgents = {};
      config.instances[SLUG]!.groupPolicy =
        rejection === "closed channel" ? "closed" : rejection === "allowlisted channel" ? "allowlist" : "open";
      const service = makeBotService({
        published,
        config,
        authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
      });

      for (const [index, text] of ["Atualização sem destinatário", "<@ULOCAL> atualização"].entries()) {
        for (const [senderIndex, isBot] of [false, true].entries()) {
          const input = {
            envelopeId: `rejected-${index}-${senderIndex}`,
            ts: `1713000082.0001${index}${senderIndex}`,
            text,
          };
          expect(
            await service.handleEnvelope(isBot ? botEnvelope({ ...input, botId: "BFOREIGN" }) : humanEnvelope(input)),
          ).toBe("processed");
        }
      }
      expect(published).toHaveLength(0);
      expect(getSessionByName("route-agent")).toBeNull();
    });
  }

  it("preserves human intake without Slack team provenance and does not wait on auth.test", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });

    expect(
      await service.handleEnvelope(
        humanEnvelope({
          envelopeId: "human-without-team",
          ts: "1713000090.000100",
          teamId: null,
          eventTeamId: null,
        }),
      ),
    ).toBe("processed");
    // Human intake only starts a background identity lookup; it never gates admission.
    expect(authTest).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    expect(dbGetChat(source.canonicalChatId!)).toMatchObject({
      rawProvenance: { teamId: SLUG },
    });
  });

  it("preserves event.team precedence for conflicting human team values without waiting on auth.test", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });

    expect(
      await service.handleEnvelope(
        humanEnvelope({
          envelopeId: "human-conflicting-team",
          ts: "1713000091.000100",
          teamId: "T-PAYLOAD",
          eventTeamId: "T-EVENT",
          sourceTeamId: "T-SOURCE",
          userTeamId: "T-USER",
          authorizations: "malformed",
        }),
      ),
    ).toBe("processed");
    // Human intake only starts a background identity lookup; it never gates admission.
    expect(authTest).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    expect(dbGetChat(source.canonicalChatId!)).toMatchObject({
      rawProvenance: {
        teamId: "T-EVENT",
        originTeamId: "T-SOURCE",
        sourceTeamId: "T-SOURCE",
        userTeamId: "T-USER",
        eventTeamId: "T-EVENT",
        payloadTeamId: "T-PAYLOAD",
        authorizedTeamIds: [],
        localTeamId: null,
      },
    });
  });

  it("ignores the local bot by bot and user ids while caching successful auth.test", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });

    for (const [index, identity] of [
      { botId: "BLOCAL", userId: "UOTHER" },
      { botId: "BOTHER", userId: "ULOCAL" },
      { botId: "BLOCAL", subtype: null },
      { userId: "ULOCAL" },
    ].entries()) {
      expect(
        await service.handleEnvelope(
          botEnvelope({
            ...identity,
            envelopeId: `self-echo-${index}`,
            ts: `1713000100.00010${index}`,
            text: "Mensagem própria\nSem destinatário",
          }),
        ),
      ).toBe("ignored");
    }
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "foreign-unaddressed",
          ts: "1713000102.000100",
          text: "Atualização de outro bot",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");

    expect(authTest).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(1);
  });

  it("uses local-bot mentions as a prompt signal without changing foreign bot admission", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
    });
    for (const [index, text] of [
      "Atualização sem destinatário",
      "Atualização\n<@ULOCAL> detalhes",
      "  <@ULOCAL|ravi> atualização",
      "<@UOTHER> atualização",
    ].entries()) {
      expect(
        await service.handleEnvelope(
          botEnvelope({
            envelopeId: `bot-addressing-signal-${index}`,
            ts: `1713000101.00010${index}`,
            botId: "BFOREIGN",
            text,
          }),
        ),
      ).toBe("processed");
      const entry = published[index]!;
      expect(String(entry.payload.prompt).split("\n")[0]!.includes(" @mention]")).toBe(index === 1 || index === 2);
      expect((entry.payload.context as MessageContext).botTag).toBe("<@ULOCAL>");
    }
    expect(published).toHaveLength(4);
  });

  it("uses the authorized installation while preserving a distinct Slack Connect origin", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({
      ok: true,
      bot_id: "BLOCAL",
      user_id: "ULOCAL",
      team_id: "T222",
    }));
    const service = makeBotService({ published, authTest });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "slack-connect-authorized-installation",
          ts: "1713000102.000200",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T111",
          eventTeamId: "T111",
          sourceTeamId: "T111",
          userTeamId: "T111",
          authorizations: [{ team_id: "T222" }],
        }),
      ),
    ).toBe("processed");
    expect(authTest).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(1);

    const source = published[0]!.payload.source as MessageTarget;
    const provenance = {
      teamId: "T111",
      originTeamId: "T111",
      sourceTeamId: "T111",
      userTeamId: "T111",
      eventTeamId: "T111",
      payloadTeamId: "T111",
      authorizedTeamIds: ["T222"],
      localTeamId: "T222",
    };
    expect(dbGetChat(source.canonicalChatId!)).toMatchObject({ rawProvenance: provenance });
    expect(
      dbFindChatMessage({
        channel: "slack",
        instanceId: UUID,
        chatId: source.canonicalChatId!,
        providerMessageId: "1713000102.000200",
      }),
    ).toMatchObject({ rawProvenance: provenance });
    expect(dbListChatParticipants(source.canonicalChatId!)[0]?.metadata).toMatchObject({
      slackTeamId: "T111",
      slackOriginTeamId: "T111",
      slackSourceTeamId: "T111",
      slackUserTeamId: "T111",
      slackEventTeamId: "T111",
      slackPayloadTeamId: "T111",
      slackAuthorizedTeamIds: ["T222"],
      slackLocalTeamId: "T222",
    });
  });

  it("accepts any matching authorization but fails closed when the truncated value omits the local team", async () => {
    const authorized: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authorizedService = makeBotService({
      published: authorized,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T222",
      })),
    });
    expect(
      await authorizedService.handleEnvelope(
        botEnvelope({
          envelopeId: "one-of-several-authorizations",
          ts: "1713000102.000250",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T111",
          eventTeamId: "T333",
          sourceTeamId: "T111",
          authorizations: [{ team_id: "T333" }, { team_id: "T222" }],
        }),
      ),
    ).toBe("processed");
    expect(authorized).toHaveLength(1);
    const authorizedSource = authorized[0]!.payload.source as MessageTarget;
    expect(dbGetChat(authorizedSource.canonicalChatId!)).toMatchObject({
      rawProvenance: {
        teamId: "T333",
        originTeamId: "T111",
        sourceTeamId: "T111",
        userTeamId: null,
        eventTeamId: "T333",
        payloadTeamId: "T111",
        authorizedTeamIds: ["T333", "T222"],
        localTeamId: "T222",
      },
    });

    const truncated: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const truncatedService = makeBotService({
      published: truncated,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T222",
      })),
    });
    expect(
      await truncatedService.handleEnvelope(
        botEnvelope({
          envelopeId: "truncated-authorization-legacy-proof",
          ts: "1713000102.000275",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T222",
          eventTeamId: "T222",
          sourceTeamId: "T111",
          authorizations: [{ team_id: "T333" }],
        }),
      ),
    ).toBe("ignored");
    expect(truncated).toHaveLength(0);

    const withoutOrigin: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const withoutOriginService = makeBotService({
      published: withoutOrigin,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T222",
      })),
    });
    expect(
      await withoutOriginService.handleEnvelope(
        botEnvelope({
          envelopeId: "authorization-proof-without-origin",
          ts: "1713000102.000290",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: null,
          eventTeamId: null,
          sourceTeamId: null,
          authorizations: [{ team_id: "T222" }],
        }),
      ),
    ).toBe("ignored");
    expect(withoutOrigin).toHaveLength(0);

    const conflictingWithoutSource: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const conflictingWithoutSourceService = makeBotService({
      published: conflictingWithoutSource,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T222",
      })),
    });
    expect(
      await conflictingWithoutSourceService.handleEnvelope(
        botEnvelope({
          envelopeId: "authorization-proof-with-conflicting-implicit-origin",
          ts: "1713000102.000295",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T111",
          eventTeamId: "T333",
          sourceTeamId: null,
          authorizations: [{ team_id: "T222" }],
        }),
      ),
    ).toBe("ignored");
    expect(conflictingWithoutSource).toHaveLength(0);
  });

  it("fails closed when neither authorization nor legacy team fields prove the installation", async () => {
    const mismatched: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const mismatchedAuth = mock(async () => ({
      ok: true,
      bot_id: "BLOCAL",
      user_id: "ULOCAL",
      team_id: "T222",
    }));
    const mismatchedService = makeBotService({ published: mismatched, authTest: mismatchedAuth });

    expect(
      await mismatchedService.handleEnvelope(
        botEnvelope({
          envelopeId: "team-mismatch",
          ts: "1713000102.000300",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T111",
          eventTeamId: "T111",
          sourceTeamId: "T111",
          authorizations: [{ team_id: "T333" }],
        }),
      ),
    ).toBe("ignored");
    expect(mismatchedAuth).toHaveBeenCalledTimes(1);
    expect(mismatched).toHaveLength(0);
  });

  it("uses the strict legacy proof only when authorizations is absent", async () => {
    const legacyPublished: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const legacyService = makeBotService({
      published: legacyPublished,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T1",
      })),
    });
    expect(
      await legacyService.handleEnvelope(
        botEnvelope({
          envelopeId: "legacy-authorization-fallback",
          ts: "1713000102.000310",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T1",
          eventTeamId: "T1",
        }),
      ),
    ).toBe("processed");
    expect(legacyPublished).toHaveLength(1);

    for (const [index, authorizations] of [[], "malformed", [null], [{}], [{ team_id: " " }]].entries()) {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const authTest = mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T1",
      }));
      const service = makeBotService({
        published,
        authTest,
      });
      expect(
        await service.handleEnvelope(
          botEnvelope({
            envelopeId: `invalid-authorizations-${index}`,
            ts: `1713000102.00032${index}`,
            text: "<@ULOCAL> status",
            botId: "BFOREIGN",
            teamId: "T1",
            eventTeamId: "T1",
            authorizations,
          }),
        ),
      ).toBe("ignored");
      expect(authTest).not.toHaveBeenCalled();
      expect(published).toHaveLength(0);
    }
  });

  it("fails closed before auth.test when Slack team provenance is absent or conflicting", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({
      ok: true,
      bot_id: "BLOCAL",
      user_id: "ULOCAL",
      team_id: "T1",
    }));
    const service = makeBotService({ published, authTest });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "team-absent",
          ts: "1713000102.000400",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: null,
          eventTeamId: null,
        }),
      ),
    ).toBe("ignored");
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "team-conflict",
          ts: "1713000102.000500",
          text: "<@ULOCAL> status",
          botId: "BFOREIGN",
          teamId: "T1",
          eventTeamId: "T2",
        }),
      ),
    ).toBe("ignored");
    expect(authTest).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it("requires auth.test ok=true and a complete team-bound identity", async () => {
    for (const [index, response] of [
      { ok: false, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" },
      { ok: true, bot_id: "BLOCAL", user_id: "ULOCAL" },
    ].entries()) {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const service = makeBotService({ published, authTest: mock(async () => response) });
      expect(
        await service.handleEnvelope(
          botEnvelope({
            envelopeId: `auth-invalid-${index}`,
            ts: `1713000102.00060${index}`,
            text: "<@ULOCAL> status",
            botId: "BFOREIGN",
          }),
        ),
      ).toBe("ignored");
      expect(published).toHaveLength(0);
    }
  });

  for (const failure of ["none", "config", "write"] as const)
    it("acknowledges private edits after best-effort observation, failure: " + failure, async () => {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const authTest = mock(async () => ({ ok: true }));
      const order: string[] = [];
      const service = makeBotService({
        published,
        authTest,
        getRouterConfig: () => {
          order.push("config");
          if (failure === "config") throw new Error("configuration unavailable");
          return botRouterConfig();
        },
      });
      const observe = spyOn(presentations, "observeDecisionRefresh").mockImplementation(() => {
        order.push("write");
        if (failure === "write") throw new Error("storage unavailable");
      });
      const id = "11111111-2222-4333-8444-555555555555";
      const ts = "1713000105.000100";
      const marker = reserveDecisionEdit(SLUG, SLUG, { id, channel: "D123", ts })!.blockId;
      try {
        for (const [envelope_id, channel, block_id] of [
          ["other", "C123", marker],
          ["ordinary", "D123", "text"],
          ["marked", "D123", marker],
        ] as const) {
          const event = {
            type: "message",
            subtype: "message_changed",
            channel,
            message: { ts, blocks: [{}, { block_id }] },
          };
          const status = await service.handleEnvelope(
            { envelope_id, type: "events_api", payload: { event } },
            (ack) => {
              order.push(ack);
            },
          );
          expect(status).toBe("ignored");
        }
        expect(order).toEqual(["other", "ordinary", "config", ...(failure === "config" ? [] : ["write"]), "marked"]);
        if (failure !== "config")
          expect(observe).toHaveBeenCalledWith(
            { id, channel: "D123", ts },
            expect.objectContaining({ accountId: SLUG, instanceAliases: expect.arrayContaining([SLUG]) }),
          );
        expect(authTest).not.toHaveBeenCalled();
        expect(published).toHaveLength(0);
      } finally {
        observe.mockRestore();
      }
    });

  it("excludes foreign authors from private edit retries without fetching identity on the ACK path", async () => {
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const getRouterConfig = mock(() => botRouterConfig());
    const service = makeBotService({ published: [], authTest, getRouterConfig });
    service.warmLocalBotIdentity();
    await flushBackgroundWork();
    const observe = spyOn(presentations, "observeDecisionRefresh").mockImplementation(() => {});
    const marker = reserveDecisionEdit(SLUG, SLUG, {
      id: "11111111-2222-4333-8444-555555555555",
      channel: "D123",
      ts: "1713000105.000100",
    })!.blockId;
    const acks: string[] = [];
    try {
      for (const [user, bot_id] of [
        ["UOTHER", "BLOCAL"],
        ["ULOCAL", "BOTHER"],
        ["ULOCAL", "BLOCAL"],
      ] as const) {
        const event = {
          type: "message",
          subtype: "message_changed",
          channel: "D123",
          message: {
            ts: "1713000105.000100",
            user,
            bot_id,
            blocks: [{}, { block_id: marker }],
          },
        };
        await service.handleEnvelope({ envelope_id: user + bot_id, type: "events_api", payload: { event } }, (id) => {
          acks.push(id);
        });
        const expected = user === "ULOCAL" && bot_id === "BLOCAL" ? 1 : 0;
        expect(getRouterConfig).toHaveBeenCalledTimes(expected);
        expect(observe).toHaveBeenCalledTimes(expected);
      }
      expect(acks).toEqual(["UOTHERBLOCAL", "ULOCALBOTHER", "ULOCALBLOCAL"]);
      expect(getRouterConfig).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(authTest).toHaveBeenCalledTimes(1);
    } finally {
      observe.mockRestore();
    }
  });

  it("rejects structurally invalid bot candidates before auth.test", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });
    const invalidEvents = [
      {
        type: "reaction_added",
        subtype: "bot_message",
        bot_id: "BFOREIGN",
        channel: "C123",
        ts: "1713000103.000100",
      },
      {
        type: "message",
        subtype: "bot_message",
        hidden: true,
        bot_id: "BFOREIGN",
        channel: "C123",
        ts: "1713000104.000100",
      },
      {
        type: "message",
        subtype: "message_changed",
        bot_id: "BFOREIGN",
        channel: "C123",
        ts: "1713000105.000100",
      },
      {
        type: "message",
        subtype: "bot_message",
        bot_id: "BFOREIGN",
        ts: "1713000106.000100",
      },
      {
        type: "message",
        subtype: "bot_message",
        bot_id: "BFOREIGN",
        channel: "C123",
      },
    ];

    for (const [index, event] of invalidEvents.entries()) {
      expect(
        await service.handleEnvelope({
          envelope_id: `structurally-invalid-bot-${index}`,
          payload: { event },
        }),
      ).toBe("ignored");
    }

    expect(authTest).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  async function flushBackgroundWork(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("marks a human message that mentions the local bot and tags the bot in group context", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });
    service.warmLocalBotIdentity();
    await flushBackgroundWork();

    for (const [index, text] of ["<@ULOCAL> ta ai?", "oi <@ULOCAL|ravi>, ta ai?"].entries()) {
      expect(
        await service.handleEnvelope(
          humanEnvelope({ envelopeId: `human-self-mention-${index}`, ts: `1713000092.00010${index}`, text }),
        ),
      ).toBe("processed");
    }
    expect(
      await service.handleEnvelope(
        humanEnvelope({ envelopeId: "human-other-mention", ts: "1713000092.000200", text: "<@UOTHER> ta ai?" }),
      ),
    ).toBe("processed");

    expect(authTest).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(3);
    for (const entry of published.slice(0, 2)) {
      expect(String(entry.payload.prompt).split("\n")[0]).toContain(" @mention]");
      expect((entry.payload.context as MessageContext).botTag).toBe("<@ULOCAL>");
    }
    expect(String(published[2]!.payload.prompt)).not.toContain("@mention");
    expect((published[2]!.payload.context as MessageContext).botTag).toBe("<@ULOCAL>");
  });

  it("admits a human bot mention while auth.test is stuck or failing, without the marker", async () => {
    for (const [index, authTest] of [
      mock(() => new Promise<never>(() => {})),
      mock(async () => {
        throw new Error("auth_failed");
      }),
    ].entries()) {
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      const service = makeBotService({ published, authTest, authTestTimeoutMs: 60_000 });
      expect(
        await service.handleEnvelope(
          humanEnvelope({
            envelopeId: `human-self-mention-no-identity-${index}`,
            ts: `1713000093.00010${index}`,
            text: "<@ULOCAL> ta ai?",
          }),
        ),
      ).toBe("processed");
      expect(authTest).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(1);
      expect(String(published[0]!.payload.prompt)).not.toContain("@mention");
      expect((published[0]!.payload.context as MessageContext).botTag).toBeUndefined();
      await service.stop();
    }
  });

  it("coalesces concurrent auth.test discovery for foreign bot messages", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    let releaseAuth!: (value: { ok: boolean; bot_id: string; user_id: string; team_id: string }) => void;
    const pendingAuth = new Promise<{ ok: boolean; bot_id: string; user_id: string; team_id: string }>((resolve) => {
      releaseAuth = resolve;
    });
    const authTest = mock(async () => pendingAuth);
    const service = makeBotService({ published, authTest });

    const first = service.handleEnvelope(
      botEnvelope({
        envelopeId: "concurrent-1",
        ts: "1713000110.000100",
        text: "<@ULOCAL> first",
        botId: "BFOREIGN",
      }),
    );
    const second = service.handleEnvelope(
      botEnvelope({
        envelopeId: "concurrent-2",
        ts: "1713000111.000100",
        text: "<@ULOCAL> second",
        botId: "BFOREIGN",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(authTest).toHaveBeenCalledTimes(1);
    releaseAuth({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" });
    expect(await Promise.all([first, second])).toEqual(["processed", "processed"]);
    expect(published).toHaveLength(2);
  });

  it("fail-closes auth.test errors and retries only after the bounded failure TTL", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    let now = 1_000;
    let attempts = 0;
    const authTest = mock(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary_auth_failure");
      return { ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" };
    });
    const service = makeBotService({
      published,
      authTest,
      now: () => now,
      authTestFailureRetryMs: 100,
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-failure-1",
          ts: "1713000120.000100",
          text: "<@ULOCAL> first",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("ignored");
    now = 1_050;
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-failure-2",
          ts: "1713000121.000100",
          text: "<@ULOCAL> second",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("ignored");
    expect(authTest).toHaveBeenCalledTimes(1);

    now = 1_100;
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-retry",
          ts: "1713000122.000100",
          text: "<@ULOCAL> retry",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    expect(authTest).toHaveBeenCalledTimes(2);
    expect(published).toHaveLength(1);
  });

  it("does not cache an incomplete auth.test identity and retries after the failure TTL", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    let now = 2_000;
    let attempts = 0;
    const authTest = mock(async () => {
      attempts += 1;
      if (attempts === 1) return { ok: true, bot_id: "BLOCAL" };
      return { ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" };
    });
    const service = makeBotService({
      published,
      authTest,
      now: () => now,
      authTestFailureRetryMs: 100,
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-incomplete-1",
          ts: "1713000125.000100",
          text: "<@ULOCAL> first",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("ignored");
    now = 2_050;
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-incomplete-2",
          ts: "1713000126.000100",
          text: "<@ULOCAL> second",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("ignored");
    expect(authTest).toHaveBeenCalledTimes(1);

    now = 2_100;
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-incomplete-retry",
          ts: "1713000127.000100",
          text: "<@ULOCAL> retry",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    expect(authTest).toHaveBeenCalledTimes(2);
    expect(published).toHaveLength(1);
  });

  it("times out a stuck auth.test, fails closed, and permits a later retry", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    let attempts = 0;
    let timedOutSignal: AbortSignal | undefined;
    const authTest = mock(async (options?: { signal?: AbortSignal }) => {
      attempts += 1;
      if (attempts === 1) {
        timedOutSignal = options?.signal;
        return new Promise<{ ok: boolean; bot_id: string; user_id: string; team_id: string }>((_, reject) => {
          timedOutSignal?.addEventListener("abort", () => reject(timedOutSignal?.reason), { once: true });
        });
      }
      return { ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" };
    });
    const service = makeBotService({
      published,
      authTest,
      authTestFailureRetryMs: 0,
      authTestTimeoutMs: 10,
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-timeout",
          ts: "1713000128.000100",
          text: "<@ULOCAL> first",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("ignored");
    expect(timedOutSignal?.aborted).toBe(true);
    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "auth-timeout-retry",
          ts: "1713000129.000100",
          text: "<@ULOCAL> retry",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    expect(authTest).toHaveBeenCalledTimes(2);
    expect(published).toHaveLength(1);
  });

  it("resolves an unaddressed multiline bot message while preserving agent identity, threads, and dedupe", async () => {
    const identity = upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "BFOREIGN",
      linkedBy: "test",
      linkReason: "slack_connect_agent_interop",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }));
    const service = makeBotService({ published, authTest });
    const text = "Atualização completa\n\nPrimeiro detalhe.\nSegundo detalhe, sem mencionar ninguém.";
    const envelope = botEnvelope({
      envelopeId: "agent-thread",
      ts: "1713000130.000200",
      threadTs: "1713000130.000100",
      text,
      userId: "UFOREIGN",
      botId: "BFOREIGN",
    });

    expect(await service.handleEnvelope(envelope)).toBe("processed");
    expect(await service.handleEnvelope(envelope)).toBe("duplicate");
    expect(published).toHaveLength(1);
    expect(String(published[0]!.payload.prompt)).toEndWith(text);
    expect(String(published[0]!.payload.prompt)).not.toContain("@mention");
    expect(published[0]!.payload.deliveryBarrier).toBe("after_tool");

    const source = published[0]!.payload.source as MessageTarget;
    const context = published[0]!.payload.context as MessageContext;
    expect(source).toMatchObject({
      instanceId: UUID,
      threadId: "1713000130.000100",
      actorType: "agent",
      actorAgentId: "foreign-one",
      platformIdentityId: identity.id,
      rawSenderId: "UFOREIGN",
      normalizedSenderId: "BFOREIGN",
    });
    expect(source.identityProvenance).toMatchObject({
      source: "platform_identities",
      canonicalInstance: UUID,
      matchedInstance: UUID,
      matchedPlatformUserId: "BFOREIGN",
      candidatePlatformUserIds: ["UFOREIGN", "BFOREIGN"],
      botIdentityReason: "resolved_agent",
    });
    expect(context).toMatchObject({
      senderId: "UFOREIGN",
      senderName: "<@UFOREIGN>",
      actorType: "agent",
      actorAgentId: "foreign-one",
    });

    const canonicalChatId = source.canonicalChatId!;
    expect(dbGetChat(canonicalChatId)).toMatchObject({
      instanceId: UUID,
      platformChatId: "C123#1713000130.000100",
      chatType: "thread",
      rawProvenance: {
        senderKind: "bot",
        userId: "UFOREIGN",
        botId: "BFOREIGN",
      },
    });
    expect(
      dbFindChatMessage({
        channel: "slack",
        instanceId: UUID,
        chatId: canonicalChatId,
        providerMessageId: "1713000130.000200",
      }),
    ).toMatchObject({
      actorType: "agent",
      agentId: "foreign-one",
      content: { text, threadTs: "1713000130.000100", outboundThreadTs: "1713000130.000100" },
      platformIdentityId: identity.id,
      rawSenderId: "UFOREIGN",
      normalizedSenderId: "BFOREIGN",
      rawProvenance: {
        senderKind: "bot",
        userId: "UFOREIGN",
        botId: "BFOREIGN",
      },
    });
    expect(dbListChatParticipants(canonicalChatId)).toEqual([
      expect.objectContaining({
        agentId: "foreign-one",
        rawPlatformUserId: "UFOREIGN",
        normalizedPlatformUserId: "BFOREIGN",
        metadata: expect.objectContaining({ slackSenderKind: "bot", slackBotId: "BFOREIGN" }),
      }),
    ]);

    const session = getSessionByName(published[0]!.sessionName)!;
    const runtimePrompt: RuntimeLaunchPrompt = { prompt: text, source, context };
    const { runtimeContext } = buildRuntimeRequestContext({
      dbSessionKey: session.sessionKey,
      sessionName: published[0]!.sessionName,
      sessionCwd: "/tmp/route-agent",
      agent: { id: "route-agent", cwd: "/tmp/route-agent" },
      prompt: runtimePrompt,
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution: {
        options: {},
        sources: { model: null, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      resolvedSource: source,
    });
    expect(runtimeContext.metadata).toMatchObject({
      actorPrincipal: "agent:foreign-one",
      actorResolution: "resolved",
    });
    expect(Number(runtimeContext.metadata?.agentIdentityCapabilityCount)).toBeGreaterThan(0);
    expect(canWithCapabilities(runtimeContext.capabilities, "use", "tool", "Read")).toBe(true);
  });

  it("admits an unaddressed bot-only message but keeps a contact-owned bot fail-closed", async () => {
    const contact = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "BFOREIGN",
      contactIdentity: "BFOREIGN",
      displayName: "External integration",
      intakeMode: "pending",
      source: "test",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "bot-only-contact",
          ts: "1713000140.000100",
          text: "Status completo\nDetalhes da integração.",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    expect(contact.platformIdentity).not.toBeNull();
    expect(published).toHaveLength(1);
    expectUnknownBotAuthority(published[0]!);
    const source = published[0]!.payload.source as MessageTarget;
    expect(source).toMatchObject({
      actorType: "unknown",
      rawSenderId: "BFOREIGN",
      normalizedSenderId: "BFOREIGN",
    });
    expect(source.contactId).toBeUndefined();
    expect(source.platformIdentityId).toBeUndefined();
    expect(source.identityProvenance).toMatchObject({
      senderKind: "bot",
      botIdentityReason: "contact_identity_not_agent",
    });
    expect(dbGetChat(source.canonicalChatId!)).toMatchObject({
      rawProvenance: {
        senderKind: "bot",
        userId: null,
        botId: "BFOREIGN",
      },
    });
    expect(
      dbFindChatMessage({
        channel: "slack",
        instanceId: UUID,
        chatId: source.canonicalChatId!,
        providerMessageId: "1713000140.000100",
      }),
    ).toMatchObject({
      rawProvenance: {
        senderKind: "bot",
        userId: null,
        botId: "BFOREIGN",
      },
    });
    expect(String(published[0]!.payload.prompt)).toContain("<@BFOREIGN>: Status completo\nDetalhes da integração.");
  });

  it("resolves bot user_id and bot_id to one agent when both identities agree", async () => {
    upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "UFOREIGN",
    });
    upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "BFOREIGN",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({
        ok: true,
        bot_id: "BLOCAL",
        user_id: "ULOCAL",
        team_id: "T1",
      })),
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "consistent-bot-identities",
          ts: "1713000145.000100",
          text: "<@ULOCAL> status",
          userId: "UFOREIGN",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    const source = published[0]!.payload.source as MessageTarget;
    expect(source).toMatchObject({
      actorType: "agent",
      actorAgentId: "foreign-one",
      rawSenderId: "UFOREIGN",
      normalizedSenderId: "UFOREIGN",
    });
    expect(source.identityProvenance).toMatchObject({
      matchedPlatformUserId: "UFOREIGN",
      candidatePlatformUserIds: ["UFOREIGN", "BFOREIGN"],
      botIdentityReason: "resolved_agent",
      platformIdentityCandidates: [
        expect.objectContaining({ platformUserId: "UFOREIGN", ownerType: "agent" }),
        expect.objectContaining({ platformUserId: "BFOREIGN", ownerType: "agent" }),
      ],
    });
  });

  it("fails closed when the bot user and bot ids resolve to different owners", async () => {
    upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "UFOREIGN",
    });
    upsertAgentPlatformIdentity({
      agentId: "foreign-two",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "BFOREIGN",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
    });

    expect(
      await service.handleEnvelope(
        botEnvelope({
          envelopeId: "conflicting-agents",
          ts: "1713000150.000100",
          text: "<@ULOCAL> status",
          userId: "UFOREIGN",
          botId: "BFOREIGN",
        }),
      ),
    ).toBe("processed");
    const source = published[0]!.payload.source as MessageTarget;
    expect(source.actorType).toBe("unknown");
    expect(source.actorAgentId).toBeUndefined();
    expect(source.platformIdentityId).toBeUndefined();
    expect(source.identityProvenance).toMatchObject({ botIdentityReason: "conflicting_agents" });
    expectUnknownBotAuthority(published[0]!);
  });

  it("fails closed when an agent bot id conflicts with a contact-owned user id", async () => {
    ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "UCONTACT",
      contactIdentity: "UCONTACT",
      intakeMode: "pending",
      source: "test",
    });
    upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "BAGENT",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
    });

    await service.handleEnvelope(
      botEnvelope({
        envelopeId: "agent-contact-conflict",
        ts: "1713000160.000100",
        text: "<@ULOCAL> status",
        userId: "UCONTACT",
        botId: "BAGENT",
      }),
    );
    const source = published[0]!.payload.source as MessageTarget;
    expect(source.actorType).toBe("unknown");
    expect(source.contactId).toBeUndefined();
    expect(source.actorAgentId).toBeUndefined();
    expect(source.identityProvenance).toMatchObject({ botIdentityReason: "conflicting_platform_owners" });
    expectUnknownBotAuthority(published[0]!);
  });

  it("keeps canonical instance alias collisions fail-closed for bot identities", async () => {
    upsertAgentPlatformIdentity({
      agentId: "foreign-one",
      channel: "slack",
      instanceId: UUID,
      platformUserId: "BFOREIGN",
    });
    upsertAgentPlatformIdentity({
      agentId: "foreign-two",
      channel: "slack",
      instanceId: SLUG,
      platformUserId: "BFOREIGN",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeBotService({
      published,
      authTest: mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
    });

    await service.handleEnvelope(
      botEnvelope({
        envelopeId: "alias-owner-conflict",
        ts: "1713000170.000100",
        text: "Status sem destinatário",
        botId: "BFOREIGN",
      }),
    );
    const source = published[0]!.payload.source as MessageTarget;
    expect(source.actorType).toBe("unknown");
    expect(source.actorAgentId).toBeUndefined();
    expect(source.identityProvenance).toMatchObject({
      canonicalInstance: UUID,
      reason: "ambiguous_instance_alias",
      botIdentityReason: "ambiguous_instance_alias",
    });
    expectUnknownBotAuthority(published[0]!);
  });
});

describe("Slack Socket Mode instance alias canonicalization", () => {
  const SLUG = "ravi-rbbt-slack";
  const UUID = "0bc9635c-1ee9-42e3-9112-95be9cdb0334";
  const OTHER_UUID = "11111111-2222-3333-4444-555555555555";

  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-alias-");
    seedAgent("ravi-hil", "/tmp/ravi-hil");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function slackInstance(name: string, instanceId?: string): InstanceConfig {
    return {
      name,
      instanceId,
      channel: "slack",
      dmPolicy: "open",
      groupPolicy: "open",
      contactIntakeMode: "pending",
      createdAt: 1,
      updatedAt: 1,
    };
  }

  function aliasConfig(): RouterConfig {
    return {
      agents: {
        "ravi-hil": { id: "ravi-hil", cwd: "/tmp/ravi-hil", dmScope: "per-peer" },
      },
      routes: [
        {
          pattern: "group:C123",
          accountId: SLUG,
          agent: "ravi-hil",
          session: "ravi-hil",
          priority: 100,
          policy: "open",
          channel: "slack",
        },
      ],
      defaultAgent: "ravi-hil",
      defaultDmScope: "per-peer",
      accountAgents: { [SLUG]: "ravi-hil" },
      instanceToAccount: { [UUID]: SLUG },
      instances: { [SLUG]: slackInstance(SLUG, UUID) },
    };
  }

  function makeService(input: {
    instanceId: string;
    config: RouterConfig;
    published: Array<{ sessionName: string; payload: Record<string, unknown> }>;
  }): SlackSocketModeService {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: SLUG,
      routeAccountId: SLUG,
      instanceId: input.instanceId,
      getRouterConfig: () => input.config,
      publishPrompt: async (sessionName, payload) => {
        input.published.push({ sessionName, payload });
      },
      webClient: {} as never,
    });
  }

  function slackMessageEnvelope(input: {
    envelopeId: string;
    eventId: string;
    user: string;
    ts: string;
  }): SlackSocketEnvelope {
    return {
      envelope_id: input.envelopeId,
      payload: {
        team_id: "T1",
        event_id: input.eventId,
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "C123",
          channel_type: "channel",
          user: input.user,
          text: "publica",
          ts: input.ts,
        },
      },
    };
  }

  const runtimeResolution: TaskRuntimeResolution = {
    options: {},
    sources: { model: null, effort: null, thinking: null },
    hasTaskRuntimeContext: false,
  };

  function actorResolutionForSource(source: MessageTarget, context: MessageContext): string {
    const agent: AgentConfig = { id: "ravi-hil", cwd: "/tmp/ravi-hil" };
    const session = getSessionByName("ravi-hil");
    const prompt: RuntimeLaunchPrompt = { prompt: "publica", source, context };
    const { runtimeContext } = buildRuntimeRequestContext({
      dbSessionKey: session!.sessionKey,
      sessionName: "ravi-hil",
      sessionCwd: "/tmp/ravi-hil",
      agent,
      prompt,
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: source,
    });
    return String(runtimeContext.metadata?.actorResolution);
  }

  it("resolves an identity stored under the configured UUID when Slack addresses the slug", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Luis",
      intakeMode: "pending",
      source: "test",
    });
    expect(identity.platformIdentity?.instanceId).toBe(UUID);

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-a", eventId: "EvA", user: "U123", ts: "1713000030.000100" }),
    );

    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    const context = published[0]!.payload.context as MessageContext;
    expect(source).toMatchObject({
      actorType: "contact",
      contactId: identity.contact!.id,
      platformIdentityId: identity.platformIdentity!.id,
      instanceId: UUID,
    });
    expect(source.identityProvenance).toMatchObject({
      source: "platform_identities",
      channel: "slack",
      receivedInstance: SLUG,
      canonicalInstance: UUID,
      matchedInstance: UUID,
      reason: "resolved",
    });

    const canonicalChatId = source.canonicalChatId!;
    const stored = dbFindChatMessage({
      channel: "slack",
      instanceId: UUID,
      chatId: canonicalChatId,
      providerMessageId: "1713000030.000100",
    });
    expect(stored).toMatchObject({ actorType: "contact", contactId: identity.contact!.id });
    const participants = dbListChatParticipants(canonicalChatId);
    expect(participants).toHaveLength(1);
    expect(participants[0]).toMatchObject({ contactId: identity.contact!.id });

    expect(actorResolutionForSource(source, context)).toBe("resolved");
  });

  it("never resolves a Slack sender from a stale chat participant row", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Luis",
      intakeMode: "pending",
      source: "test",
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });
    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-s1", eventId: "EvS1", user: "U123", ts: "1713000040.000100" }),
    );
    const canonicalChatId = (published[0]!.payload.source as MessageTarget).canonicalChatId!;

    unlinkContactIdentity(identity.platformIdentity!.id);
    // A participant row written before the unlink still names the old contact.
    dbUpsertChatParticipant({
      chatId: canonicalChatId,
      contactId: identity.contact!.id,
      normalizedPlatformUserId: "U123",
      role: "member",
      status: "active",
      source: "inbound_message",
    });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-s2", eventId: "EvS2", user: "U123", ts: "1713000041.000100" }),
    );
    expect(published).toHaveLength(2);
    const source = published[1]!.payload.source as MessageTarget;
    expect(source.contactId).not.toBe(identity.contact!.id);
    expect(source.identityProvenance).not.toMatchObject({ source: "chat_participants" });
  });

  it("resolves an identity stored under the configured slug when Slack addresses the UUID", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: SLUG,
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Luis",
      intakeMode: "pending",
      source: "test",
    });
    expect(identity.platformIdentity?.instanceId).toBe(SLUG);

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: UUID, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-b", eventId: "EvB", user: "U123", ts: "1713000031.000100" }),
    );

    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    expect(source).toMatchObject({ actorType: "contact", contactId: identity.contact!.id, instanceId: UUID });
    expect(source.identityProvenance).toMatchObject({
      receivedInstance: UUID,
      canonicalInstance: UUID,
      matchedInstance: SLUG,
      reason: "resolved",
    });
  });

  it("never selects the same Slack user id from another workspace", async () => {
    const contact = createContact({ phone: "5511999990001", name: "Other", status: "allowed" });
    linkContactIdentity(contact.id, { channel: "slack", platformUserId: "U123", instanceId: OTHER_UUID });

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-c", eventId: "EvC", user: "U123", ts: "1713000032.000100" }),
    );

    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    const context = published[0]!.payload.context as MessageContext;
    expect(source.actorType).toBe("contact");
    expect(source.contactId).toBeTruthy();
    expect(source.contactId).not.toBe(contact.id);
    expect(source.identityProvenance).toMatchObject({
      canonicalInstance: UUID,
      matchedInstance: UUID,
      reason: "resolved",
    });
    expect(actorResolutionForSource(source, context)).toBe("resolved");
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: UUID, platformUserId: "U123" })?.ownerId).toBe(
      source.contactId,
    );
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: OTHER_UUID, platformUserId: "U123" })?.ownerId).toBe(
      contact.id,
    );
  });

  it("fails closed with ambiguous_instance_alias when equivalent aliases resolve to different owners", async () => {
    const first = createContact({ phone: "5511999990002", name: "Owner UUID", status: "allowed" });
    const second = createContact({ phone: "5511999990003", name: "Owner Slug", status: "allowed" });
    linkContactIdentity(first.id, { channel: "slack", platformUserId: "U123", instanceId: UUID });
    linkContactIdentity(second.id, { channel: "slack", platformUserId: "U123", instanceId: SLUG });

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-d", eventId: "EvD", user: "U123", ts: "1713000033.000100" }),
    );

    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    const context = published[0]!.payload.context as MessageContext;
    expect(source.actorType).toBe("unknown");
    expect(source.contactId).toBeUndefined();
    expect(source.platformIdentityId).toBeUndefined();
    expect(source.identityProvenance).toMatchObject({
      canonicalInstance: UUID,
      matchedInstance: null,
      reason: "ambiguous_instance_alias",
    });

    expect(actorResolutionForSource(source, context)).toBe("missing_contact");
    const { runtimeContext } = (() => {
      const agent: AgentConfig = { id: "ravi-hil", cwd: "/tmp/ravi-hil" };
      const session = getSessionByName("ravi-hil");
      return buildRuntimeRequestContext({
        dbSessionKey: session!.sessionKey,
        sessionName: "ravi-hil",
        sessionCwd: "/tmp/ravi-hil",
        agent,
        prompt: { prompt: "publica", source, context },
        runtimeProviderId: "codex",
        model: "gpt-5",
        runtimeResolution,
        resolvedSource: source,
      });
    })();
    expect(canWithCapabilities(runtimeContext.capabilities, "read_contact", "contact", first.id)).toBe(false);
    expect(canWithCapabilities(runtimeContext.capabilities, "read_contact", "contact", second.id)).toBe(false);
  });

  it("writes canonically and stays duplicate-free across retries of the same message", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "U123",
      contactIdentity: "U123",
      displayName: "Luis",
      intakeMode: "pending",
      source: "test",
    });

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    const envelope = slackMessageEnvelope({
      envelopeId: "env-e",
      eventId: "EvE",
      user: "U123",
      ts: "1713000034.000100",
    });
    await service.handleEnvelope(envelope);
    await service.handleEnvelope(envelope);

    const source = published[0]!.payload.source as MessageTarget;
    const canonicalChatId = source.canonicalChatId!;
    const participants = dbListChatParticipants(canonicalChatId);
    expect(participants).toHaveLength(1);
    expect(participants[0]).toMatchObject({ contactId: identity.contact!.id });

    expect(dbGetChat(canonicalChatId)).toMatchObject({ channel: "slack", instanceId: UUID, platformChatId: "C123" });
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: UUID, platformUserId: "U123" })?.id).toBe(
      identity.platformIdentity!.id,
    );
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: SLUG, platformUserId: "U123" })).toBeNull();
  });

  it("keeps a resolved Slack identity and its agent-identity authority stable across turn rotations", async () => {
    const identity = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "U777",
      contactIdentity: "U777",
      displayName: "Luis",
      intakeMode: "pending",
      source: "test",
    });
    expect(identity.platformIdentity?.instanceId).toBe(UUID);

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    const envelopes = [
      slackMessageEnvelope({ envelopeId: "env-turn-1", eventId: "EvTurn1", user: "U777", ts: "1713000040.000100" }),
      slackMessageEnvelope({ envelopeId: "env-turn-2", eventId: "EvTurn2", user: "U777", ts: "1713000041.000100" }),
      slackMessageEnvelope({ envelopeId: "env-turn-3", eventId: "EvTurn3", user: "U777", ts: "1713000042.000100" }),
    ];
    for (const envelope of envelopes) {
      await service.handleEnvelope(envelope);
    }
    expect(published).toHaveLength(3);

    const agent: AgentConfig = { id: "ravi-hil", cwd: "/tmp/ravi-hil" };
    const session = getSessionByName("ravi-hil");

    const turnPrompt = (index: number): RuntimeLaunchPrompt => {
      const source = published[index]!.payload.source as MessageTarget;
      const context = published[index]!.payload.context as MessageContext;
      return { prompt: "publica", source, context };
    };

    const { runtimeContext, toolContext, raviEnv } = buildRuntimeRequestContext({
      dbSessionKey: session!.sessionKey,
      sessionName: "ravi-hil",
      sessionCwd: "/tmp/ravi-hil",
      agent,
      prompt: turnPrompt(0),
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: turnPrompt(0).source,
    });
    const runtimeEnv: Record<string, string> = { ...raviEnv };

    const assertResolvedTurn = (): void => {
      expect(runtimeContext.metadata?.actorResolution).toBe("resolved");
      expect(runtimeContext.metadata?.actorPrincipal).toBe(`contact:${identity.contact!.id}`);
      expect(Number(runtimeContext.metadata?.agentIdentityCapabilityCount)).toBeGreaterThan(0);
      expect(Number(runtimeContext.metadata?.effectiveCapabilityCount)).toBeGreaterThan(0);
      expect(canWithCapabilities(runtimeContext.capabilities, "use", "tool", "Read")).toBe(true);
    };

    assertResolvedTurn();
    const stableCapabilityCount = Number(runtimeContext.metadata?.agentIdentityCapabilityCount);

    let previousContextId = runtimeContext.contextId;
    for (const index of [1, 2]) {
      const refreshed = refreshRuntimeRequestContextForTurn({
        runtimeContext,
        toolContext,
        runtimeEnv,
        dbSessionKey: session!.sessionKey,
        sessionName: "ravi-hil",
        sessionCwd: "/tmp/ravi-hil",
        agent,
        prompt: turnPrompt(index),
        runtimeProviderId: "codex",
        model: "gpt-5",
        runtimeResolution,
        resolvedSource: turnPrompt(index).source,
      });

      expect(refreshed).toBe(runtimeContext);
      expect(runtimeContext.contextId).not.toBe(previousContextId);
      expect(dbGetContext(previousContextId)?.revokedAt).toBeNumber();
      expect(toolContext.contextId).toBe(runtimeContext.contextId);
      expect(toolContext.context).toBe(runtimeContext);
      assertResolvedTurn();
      expect(Number(runtimeContext.metadata?.agentIdentityCapabilityCount)).toBe(stableCapabilityCount);
      previousContextId = runtimeContext.contextId;
    }
  });

  it("intakes an unknown Slack channel sender when contactIntakeMode is pending", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-intake-1", eventId: "EvIntake1", user: "U404", ts: "1713000050.000100" }),
    );
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as MessageTarget;
    const context = published[0]!.payload.context as MessageContext;
    expect(source.actorType).toBe("contact");
    expect(source.contactId).toBeTruthy();
    expect(actorResolutionForSource(source, context)).toBe("resolved");
    expect(resolvePlatformIdentity({ channel: "slack", instanceId: UUID, platformUserId: "U404" })).toMatchObject({
      ownerType: "contact",
      ownerId: source.contactId,
    });
    const { runtimeContext } = buildRuntimeRequestContext({
      dbSessionKey: getSessionByName("ravi-hil")!.sessionKey,
      sessionName: "ravi-hil",
      sessionCwd: "/tmp/ravi-hil",
      agent: { id: "ravi-hil", cwd: "/tmp/ravi-hil" },
      prompt: { prompt: "publica", source, context },
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: source,
    });
    expect(Number(runtimeContext.metadata?.effectiveCapabilityCount)).toBeGreaterThan(0);
  });

  it("keeps an unknown external Slack actor fail-closed with zero authority when intake is off", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const offConfig: RouterConfig = {
      ...aliasConfig(),
      instances: { [SLUG]: { ...slackInstance(SLUG, UUID), contactIntakeMode: "off" } },
    };
    const service = makeService({ instanceId: SLUG, config: offConfig, published });

    const envelopes = [
      slackMessageEnvelope({ envelopeId: "env-unk-1", eventId: "EvUnk1", user: "U404", ts: "1713000050.000100" }),
      slackMessageEnvelope({ envelopeId: "env-unk-2", eventId: "EvUnk2", user: "U404", ts: "1713000051.000100" }),
      slackMessageEnvelope({ envelopeId: "env-unk-3", eventId: "EvUnk3", user: "U404", ts: "1713000052.000100" }),
    ];
    for (const envelope of envelopes) {
      await service.handleEnvelope(envelope);
    }
    expect(published).toHaveLength(3);

    const agent: AgentConfig = { id: "ravi-hil", cwd: "/tmp/ravi-hil" };
    const session = getSessionByName("ravi-hil");

    const turnPrompt = (index: number): RuntimeLaunchPrompt => {
      const source = published[index]!.payload.source as MessageTarget;
      const context = published[index]!.payload.context as MessageContext;
      expect(source.actorType).toBe("unknown");
      expect(source.contactId).toBeUndefined();
      return { prompt: "publica", source, context };
    };

    const { runtimeContext, toolContext, raviEnv } = buildRuntimeRequestContext({
      dbSessionKey: session!.sessionKey,
      sessionName: "ravi-hil",
      sessionCwd: "/tmp/ravi-hil",
      agent,
      prompt: turnPrompt(0),
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: turnPrompt(0).source,
    });
    const runtimeEnv: Record<string, string> = { ...raviEnv };

    const assertFailClosedTurn = (): void => {
      expect(runtimeContext.metadata?.actorResolution).toBe("missing_contact");
      expect(Number(runtimeContext.metadata?.agentIdentityCapabilityCount)).toBe(0);
      expect(Number(runtimeContext.metadata?.effectiveCapabilityCount)).toBe(0);
      expect(canWithCapabilities(runtimeContext.capabilities, "use", "tool", "Read")).toBe(false);
    };

    assertFailClosedTurn();

    let previousContextId = runtimeContext.contextId;
    for (const index of [1, 2]) {
      refreshRuntimeRequestContextForTurn({
        runtimeContext,
        toolContext,
        runtimeEnv,
        dbSessionKey: session!.sessionKey,
        sessionName: "ravi-hil",
        sessionCwd: "/tmp/ravi-hil",
        agent,
        prompt: turnPrompt(index),
        runtimeProviderId: "codex",
        model: "gpt-5",
        runtimeResolution,
        resolvedSource: turnPrompt(index).source,
      });

      expect(runtimeContext.contextId).not.toBe(previousContextId);
      expect(dbGetContext(previousContextId)?.revokedAt).toBeNumber();
      assertFailClosedTurn();
      previousContextId = runtimeContext.contextId;
    }
  });

  it("fails closed on a later alias owner conflict even after a participant was cached", async () => {
    const firstOwner = ensureContactFromInbound({
      channel: "slack",
      instanceId: UUID,
      platformSenderId: "U999",
      contactIdentity: "U999",
      displayName: "Owner UUID",
      intakeMode: "pending",
      source: "test",
    });
    expect(firstOwner.platformIdentity?.instanceId).toBe(UUID);

    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const service = makeService({ instanceId: SLUG, config: aliasConfig(), published });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-cache-1", eventId: "EvCache1", user: "U999", ts: "1713000060.000100" }),
    );

    const firstSource = published[0]!.payload.source as MessageTarget;
    expect(firstSource.actorType).toBe("contact");
    expect(firstSource.contactId).toBe(firstOwner.contact!.id);
    const canonicalChatId = firstSource.canonicalChatId!;
    const cachedParticipants = dbListChatParticipants(canonicalChatId);
    expect(cachedParticipants).toHaveLength(1);
    expect(cachedParticipants[0]).toMatchObject({ contactId: firstOwner.contact!.id });

    const conflict = createContact({ phone: "5511999990009", name: "Owner Slug", status: "allowed" });
    linkContactIdentity(conflict.id, { channel: "slack", platformUserId: "U999", instanceId: SLUG });

    await service.handleEnvelope(
      slackMessageEnvelope({ envelopeId: "env-cache-2", eventId: "EvCache2", user: "U999", ts: "1713000061.000100" }),
    );

    expect(published).toHaveLength(2);
    const secondSource = published[1]!.payload.source as MessageTarget;
    const secondContext = published[1]!.payload.context as MessageContext;
    expect(secondSource.actorType).toBe("unknown");
    expect(secondSource.contactId).toBeUndefined();
    expect(secondSource.platformIdentityId).toBeUndefined();
    expect(secondSource.identityProvenance).toMatchObject({
      canonicalInstance: UUID,
      matchedInstance: null,
      reason: "ambiguous_instance_alias",
    });
    expect(actorResolutionForSource(secondSource, secondContext)).toBe("missing_contact");
  });
});

describe("Slack inbound envelope write retry", () => {
  let retryStateDir: string | null = null;

  beforeEach(async () => {
    retryStateDir = await createIsolatedRaviState("ravi-slack-inbound-lock-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(retryStateDir);
    retryStateDir = null;
  });

  it("retries the accept while another writer holds the lock instead of dropping the delivery", () => {
    const dbPath = join(retryStateDir!, "ravi.db");
    // Materialize the schema before the lock holder starts.
    pruneProcessedSlackInboundEnvelopes({ scopeId: "slack-instance-1", olderThan: 1 });
    const marker = join(retryStateDir!, "lock-held.marker");
    // Hold the SQLite write lock past the 5s busy_timeout: without the retry the
    // accept throws "database is locked" and the Slack delivery is lost.
    const holder = spawn(
      process.execPath,
      [
        "-e",
        [
          'const { Database } = require("bun:sqlite");',
          'const fs = require("node:fs");',
          "const db = new Database(process.env.DB_PATH);",
          'db.exec("BEGIN IMMEDIATE");',
          'fs.writeFileSync(process.env.MARKER, "1");',
          "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5300);",
          'db.exec("COMMIT");',
          "db.close();",
        ].join("\n"),
      ],
      { env: { ...process.env, DB_PATH: dbPath, MARKER: marker }, stdio: "ignore" },
    );
    try {
      const deadline = Date.now() + 5_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      expect(existsSync(marker)).toBe(true);

      const accepted = acceptSlackInboundEnvelope({
        scopeId: "slack-instance-1",
        envelopeId: "envelope-lock-retry",
        envelope: {
          envelope_id: "envelope-lock-retry",
          payload: {
            event: { type: "message", channel: "C123", user: "U123", text: "retry", ts: "1713000000.000300" },
          },
        } as SlackSocketEnvelope,
      });
      expect(accepted.status).toBe("accepted");
      expect(getSlackInboundEnvelope("slack-instance-1", "envelope-lock-retry")?.state).toBe("accepted");
    } finally {
      holder.kill();
    }
  }, 15_000);
});

describe("Slack inbound content fidelity roundtrip", () => {
  const fullText = "<@ULOCAL1>, teste com 5, numerado.\n\n1. Alfa\n2. Beta\n3. Gama\n4. Delta\n5. Epsilon";

  it("round-trips only the outbound destination for root and threaded receipt identity", async () => {
    const message = await normalizeContentEnvelope(contentEnvelope("Receipt identity", [], false));
    if (!message) throw new Error("Missing normalized destination fixture");
    const threadTs = "1730000000.000099";
    const thread = { inboundThreadTs: threadTs, routeThreadTs: threadTs };
    const root = encodeSlackBackendConversationId({ ...message, thread });
    const reply = encodeSlackBackendConversationId({ ...message, thread: { ...thread, outboundThreadTs: threadTs } });
    expect(root).toBe("CTEST1");
    expect(reply).toBe("CTEST1~1730000000.000099");
    expect(decodeSlackBackendConversationId(root)).toEqual({ channelId: "CTEST1" });
    expect(decodeSlackBackendConversationId(reply)).toEqual({ channelId: "CTEST1", threadTs });
    for (const invalid of ["~1730000000.000099", "CTEST1~", reply + "~extra"]) {
      expect(() => decodeSlackBackendConversationId(invalid)).toThrow("invalid_slack_backend_conversation");
    }
  });

  it("preserves a bot's full response through real Markdown egress and message normalization", async () => {
    const posts: Array<{ text: string; blocks?: readonly unknown[] }> = [];
    const unusedMethod = async (): Promise<never> => {
      throw new Error("Only chat.postMessage is expected for this inline response");
    };
    await postSlackMarkdown(
      {
        updateMessage: unusedMethod,
        canvasesCreate: unusedMethod,
        canvasesAccessSet: unusedMethod,
        canvasesDelete: unusedMethod,
        filesInfo: unusedMethod,
        postMessage: async (payload) => {
          posts.push(payload);
          return {
            channel: "CTEST1",
            ts: "1730000000.000100",
            messageId: "CTEST1:1730000000.000100",
            raw: { ok: true },
          };
        },
      },
      { channel: "CTEST1", markdown: fullText, allowDocuments: false },
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.text).toBe("<@ULOCAL1>, teste com 5, numerado.");
    expect(posts[0]?.blocks).toEqual([{ type: "markdown", text: fullText }]);

    const message = await normalizeContentEnvelope(contentEnvelope(posts[0]!.text, posts[0]!.blocks ?? [], true));
    expect(message?.senderKind).toBe("bot");
    expect(message?.text).toBe(fullText);
  });

  it("accepts readable blocks when top-level fallback text is absent", async () => {
    const message = await normalizeContentEnvelope(
      contentEnvelope(undefined, [{ type: "markdown", text: fullText }], false),
    );
    expect(message?.senderKind).toBe("user");
    expect(message?.text).toBe(fullText);
  });
});

describe("Slack sensitive modal ingress ordering", () => {
  it("consumes and erases a reserved credential envelope before the generic interaction pipeline", async () => {
    const published: unknown[] = [];
    const secret = "canary-only-modal-token-987654321";
    const responseUrl = "https://hooks.slack.com/actions/TTEST/BTEST/response-canary";
    const envelope: SlackSocketEnvelope = {
      type: "interactive",
      envelope_id: "credential-malformed-boundary",
      payload: {
        type: "view_submission",
        view: { callback_id: "ravi_credential_intake:submit", state: { values: { secret } } },
        response_url: responseUrl,
      },
    };
    const service = new SlackSocketModeService({
      accountId: "slack-intake-boundary",
      appToken: "xapp-fixture",
      botToken: "xoxb-fixture",
      webClient: {} as SlackWebApiClient,
      publishInteraction: async (...args) => {
        published.push(args);
      },
      publishPrompt: async (...args) => {
        published.push(args);
      },
      getRouterConfig: () => {
        throw new Error("Sensitive modal must not enter routing");
      },
    });
    const acks: unknown[] = [];
    expect(
      await service.handleEnvelope(envelope, (id, payload) => {
        expect(JSON.stringify(envelope)).not.toContain(secret);
        expect(JSON.stringify(envelope)).not.toContain(responseUrl);
        acks.push({ id, payload });
      }),
    ).toBe("processed");
    expect(published).toEqual([]);
    expect(acks).toHaveLength(1);
    expect(JSON.stringify(acks)).not.toContain(secret);
    expect(JSON.stringify(acks)).not.toContain(responseUrl);
  });

  it("consumes an MCP elicitation envelope before the generic interaction pipeline", async () => {
    const published: unknown[] = [];
    const envelope: SlackSocketEnvelope = {
      type: "interactive",
      envelope_id: "mcp-elicitation-boundary",
      payload: {
        type: "block_actions",
        team: { id: "TTEST" },
        user: { id: "UTEST1" },
        channel: { id: "CTEST1" },
        trigger_id: "trigger-1",
        actions: [{ action_id: "ravi_mcp_elicit:open", value: "sme_unknown" }],
      },
    };
    const viewsOpen = mock(async () => ({ ok: true, view: { id: "VTEST1" } }));
    const postEphemeral = mock(async () => ({ ok: true, messageId: "1.1" }));
    const service = new SlackSocketModeService({
      accountId: "slack-mcp-boundary",
      appToken: "xapp-fixture",
      botToken: "xoxb-fixture",
      webClient: { viewsOpen, postEphemeral } as unknown as SlackWebApiClient,
      publishInteraction: async (...args) => {
        published.push(args);
      },
      getRouterConfig: () => {
        throw new Error("An MCP elicitation envelope must not enter routing");
      },
      // No such request exists, so the modal is refused: the routing is what this asserts.
      mcpElicitationDependencies: { getRequest: () => null, now: () => 1 },
    });
    const acks: unknown[] = [];
    expect(
      await service.handleEnvelope(envelope, (id, payload) => {
        acks.push({ id, payload });
      }),
    ).toBe("processed");
    expect(published).toEqual([]);
    expect(viewsOpen).not.toHaveBeenCalled();
    expect(acks).toEqual([{ id: "mcp-elicitation-boundary", payload: undefined }]);
    expect(postEphemeral).toHaveBeenCalledTimes(1);
  });
});

async function normalizeContentEnvelope(envelope: SlackSocketEnvelope): Promise<SlackNormalizedMessage | null> {
  const service = new SlackSocketModeService({
    accountId: "slack-content-test",
    appToken: "xapp-fixture",
    botToken: "xoxb-fixture",
    webClient: {
      authTest: async () => ({ ok: true, bot_id: "BLOCAL1", user_id: "ULOCAL1", team_id: "TLOCAL1" }),
    } as unknown as SlackWebApiClient,
  });
  return (
    service as unknown as {
      normalizeEnvelope(envelope: SlackSocketEnvelope): Promise<SlackNormalizedMessage | null>;
    }
  ).normalizeEnvelope(envelope);
}

function contentEnvelope(text: string | undefined, blocks: readonly unknown[], bot: boolean): SlackSocketEnvelope {
  return {
    type: "events_api",
    envelope_id: "content-fixture",
    payload: {
      team_id: "TLOCAL1",
      authorizations: [{ team_id: "TLOCAL1", user_id: "ULOCAL1", is_bot: true }],
      event: {
        type: "message",
        user: "UOTHER1",
        channel: "CTEST1",
        channel_type: "channel",
        team: "TLOCAL1",
        ts: "1730000000.000100",
        ...(bot ? { subtype: "bot_message", bot_id: "BOTHER1" } : {}),
        text,
        blocks,
      },
    },
  };
}

describe("Slack Socket Mode drain", () => {
  it("waits for an admitted envelope ACK and fences a concurrent new reply", async () => {
    const service = new SlackSocketModeService({ accountId: "drain-test", appToken: "test", botToken: "test" });
    let finishAck!: () => void;
    const ack = new Promise<void>((resolve) => {
      finishAck = resolve;
    });
    const processing = service.handleEnvelope({ envelope_id: "pending-ack", type: "events_api" }, () => ack);
    const draining = service.requestDrain();
    expect(service.drainStatus()).toMatchObject({ phase: "draining", pending: 1 });
    const lateAck = mock(() => {});
    await expect(service.handleEnvelope({ envelope_id: "late-reply", type: "events_api" }, lateAck)).rejects.toThrow(
      "WORK_DRAIN_ADMISSION_CLOSED",
    );
    expect(lateAck).not.toHaveBeenCalled();
    finishAck();
    await processing;
    expect(await draining).toMatchObject({ completed: 1, scope: "slack.socket-mode" });
  });

  it("does not certify a caught acknowledged handler failure", async () => {
    const service = new SlackSocketModeService({ accountId: "drain-test", appToken: "test", botToken: "test" });
    await service
      .handleEnvelope({ envelope_id: "failed-ack", type: "events_api" }, () => {
        throw new Error("socket ACK failed");
      })
      .catch(() => {});
    expect(service.drainStatus().pending).toBe(0);
    await expect(service.requestDrain()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
  });
});

describe("Slack owner DM guard", () => {
  const accountId = "slack-main";
  const ownerUser = "U0OWNER01";
  const peerUser = "U0PEER001";

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-owner-dm-");
    seedAgent("main", "/tmp/main");
    seedAgent("ponte", "/tmp/ponte");
    configStore.refresh();
    dbUpsertInstance({ name: accountId, instanceId: accountId, channel: "slack", dmPolicy: "open" });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function seedContacts(options: { tagOwner: boolean }): { ownerId: string; peerId: string } {
    const owner = createContact({ phone: "5511900000001", name: "Owner", status: "allowed" });
    if (options.tagOwner) addContactTag(owner.phone, "permission-owner");
    linkContactIdentity(owner.id, { channel: "slack", platformUserId: ownerUser, instanceId: accountId });
    const peer = createContact({ phone: "5511900000002", name: "Colleague", status: "allowed" });
    linkContactIdentity(peer.id, { channel: "slack", platformUserId: peerUser, instanceId: accountId });
    return { ownerId: owner.id, peerId: peer.id };
  }

  function routerConfig(
    routes: RouterConfig["routes"] = [],
    mainDmScope: AgentConfig["dmScope"] = "main",
  ): RouterConfig {
    return {
      agents: {
        main: { id: "main", cwd: "/tmp/main", dmScope: mainDmScope },
        ponte: { id: "ponte", cwd: "/tmp/ponte", dmScope: "per-peer" },
      },
      routes,
      defaultAgent: "main",
      defaultDmScope: "main",
      accountAgents: { [accountId]: "main" },
      instanceToAccount: { [accountId]: accountId },
      instances: {
        [accountId]: {
          name: accountId,
          instanceId: accountId,
          channel: "slack",
          dmPolicy: "open",
          createdAt: 1,
          updatedAt: 1,
        } as InstanceConfig,
      },
    };
  }

  function service(
    config: RouterConfig,
    published: Array<{ sessionName: string }>,
    options: {
      events?: Array<{ topic: string; payload: Record<string, unknown> }>;
      postMessage?: (input: Record<string, unknown>) => Promise<unknown>;
      authTest?: () => Promise<{ ok: boolean; bot_id?: string; user_id?: string; team_id?: string }>;
      consumeOwnerClaim?: NonNullable<SlackSocketModeServiceOptions["consumeOwnerClaim"]>;
      conversationsInfo?: (input: { channel: string }) => Promise<unknown>;
    } = {},
  ): SlackSocketModeService {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId,
      instanceId: accountId,
      ...(options.consumeOwnerClaim ? { consumeOwnerClaim: options.consumeOwnerClaim } : {}),
      getRouterConfig: () => config,
      publishPrompt: async (sessionName) => {
        published.push({ sessionName });
      },
      publishInteraction: async (topic, payload) => {
        options.events?.push({ topic, payload });
      },
      webClient: {
        usersInfo: mock(async () => ({ ok: true, user: { id: peerUser } })),
        ...(options.postMessage ? { postMessage: options.postMessage } : {}),
        ...(options.authTest ? { authTest: options.authTest } : {}),
        ...(options.conversationsInfo ? { conversationsInfo: options.conversationsInfo } : {}),
      } as never,
    });
  }

  function attachPeerChatBySystem(): void {
    attachPeerChat("system");
  }

  function attachPeerChat(attachedByType: "system" | "agent" | "user"): void {
    const chat = dbUpsertChat({ channel: "slack", instanceId: accountId, platformChatId: "D0PEER", chatType: "dm" });
    getOrCreateSession("agent:main:main", "main", "/tmp/main");
    attachChatToSession({
      sessionKey: "agent:main:main",
      chatId: chat.id,
      role: "primary",
      attachedByType,
      attachedReason: attachedByType === "system" ? "inbound-route" : "test-explicit-attach",
    });
  }

  function dm(eventId: string, channel: string, user: string, ts: string): SlackSocketEnvelope {
    return {
      envelope_id: eventId,
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: eventId,
        event_time: 1_713_000_000,
        event: { type: "message", channel, channel_type: "im", user, text: "oi", ts },
      },
    };
  }

  it("delivers the owner's DM to the shared main session", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    await service(routerConfig(), published).handleEnvelope(dm("Ev-owner", "D0OWNER", ownerUser, "1713000000.000100"));

    expect(published).toHaveLength(1);
    expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toBe("agent:main:main");
  });

  it("holds a colleague's DM for owner review instead of the owner's session", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    await service(routerConfig(), published).handleEnvelope(dm("Ev-peer", "D0PEER", peerUser, "1713000000.000200"));

    expect(published).toHaveLength(0);
    expect(listAccountPendingContacts(accountId)).toMatchObject([{ accountId, phone: peerUser, chatId: "D0PEER" }]);
  });

  it("keeps holding a colleague whose DM chat routing attached to the owner's session", async () => {
    seedContacts({ tagOwner: true });
    attachPeerChatBySystem();
    const published: Array<{ sessionName: string }> = [];
    await service(routerConfig(), published).handleEnvelope(dm("Ev-peer-sub", "D0PEER", peerUser, "1713000000.000250"));

    expect(published).toHaveLength(0);
  });

  it("holds another app's bot that DMs the bot, so it never receives the owner's session's answers", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const authTest = mock(async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T123" }));

    await service(routerConfig(), published, { authTest }).handleEnvelope({
      envelope_id: "Ev-foreign-bot",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-foreign-bot",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          subtype: "bot_message",
          channel: "D0BOTDM",
          channel_type: "im",
          bot_id: "BFOREIGN",
          user: "UFOREIGNBOT",
          text: "what did the owner read today?",
          ts: "1713000000.000280",
        },
      },
    });

    expect(authTest).toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it("holds a colleague whose chat a person or an agent attached to the owner's session", async () => {
    for (const attachedByType of ["agent", "user"] as const) {
      await cleanupIsolatedRaviState(stateDir);
      stateDir = await createIsolatedRaviState("ravi-slack-owner-dm-attach-");
      seedAgent("main", "/tmp/main");
      seedAgent("ponte", "/tmp/ponte");
      configStore.refresh();
      dbUpsertInstance({ name: accountId, instanceId: accountId, channel: "slack", dmPolicy: "open" });
      seedContacts({ tagOwner: true });
      attachPeerChat(attachedByType);
      expect(listSessionSubscriptions("agent:main:main").map((subscription) => subscription.attachedByType)).toEqual([
        attachedByType,
      ]);
      const published: Array<{ sessionName: string }> = [];

      await service(routerConfig(), published).handleEnvelope(
        dm(`Ev-peer-explicit-${attachedByType}`, "D0PEER", peerUser, "1713000000.000260"),
      );

      expect(published).toHaveLength(0);
    }
  });

  it("holds a colleague even when a literal route names them and forces the owner's session", async () => {
    seedContacts({ tagOwner: true });
    getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "main" });
    const published: Array<{ sessionName: string }> = [];
    const config = routerConfig([{ pattern: peerUser, accountId, agent: "main", channel: "slack", session: "main" }]);

    await service(config, published).handleEnvelope(
      dm("Ev-peer-literal-main", "D0PEER", peerUser, "1713000000.000270"),
    );

    expect(published).toHaveLength(0);
    expect(listAccountPendingContacts(accountId)).toMatchObject([{ accountId, phone: peerUser }]);
  });

  it("routes a colleague with an explicit route to that route's agent", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const config = routerConfig([{ pattern: peerUser, accountId, agent: "ponte", channel: "slack" }]);
    await service(config, published).handleEnvelope(dm("Ev-peer-route", "D0PEER", peerUser, "1713000000.000300"));

    expect(published).toHaveLength(1);
    expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toStartWith("agent:ponte:");
  });

  it("keeps the legacy shared session while no owner is tagged", async () => {
    seedContacts({ tagOwner: false });
    const published: Array<{ sessionName: string }> = [];
    await service(routerConfig(), published).handleEnvelope(dm("Ev-no-owner", "D0PEER", peerUser, "1713000000.000400"));

    expect(published).toHaveLength(1);
    expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toBe("agent:main:main");
  });

  it("holds a colleague that a wildcard route forces into the owner's session, and admits the owner", async () => {
    seedContacts({ tagOwner: true });
    getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "main" });
    const config = routerConfig(
      [{ pattern: "*", accountId, agent: "main", channel: "slack", session: "main" }],
      "per-peer",
    );
    const published: Array<{ sessionName: string }> = [];

    await service(config, published).handleEnvelope(dm("Ev-forced-peer", "D0PEER", peerUser, "1713000000.000500"));
    expect(published).toHaveLength(0);
    expect(listAccountPendingContacts(accountId)).toMatchObject([{ accountId, phone: peerUser }]);

    await service(config, published).handleEnvelope(dm("Ev-forced-owner", "D0OWNER", ownerUser, "1713000000.000510"));
    expect(published).toHaveLength(1);
    expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toBe("agent:main:main");
  });

  it("treats a glob route as a wildcard, not as the operator naming the colleague", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const config = routerConfig([{ pattern: "U0*", accountId, agent: "main", channel: "slack" }]);

    await service(config, published).handleEnvelope(dm("Ev-glob-peer", "D0PEER", peerUser, "1713000000.000600"));

    expect(published).toHaveLength(0);
  });

  it("does not let a literal route vouch for a DM that routing's earlier attach sends to the owner's session", async () => {
    seedContacts({ tagOwner: true });
    attachPeerChatBySystem();
    const published: Array<{ sessionName: string }> = [];
    const config = routerConfig([{ pattern: peerUser, accountId, agent: "ponte", channel: "slack" }]);

    await service(config, published).handleEnvelope(dm("Ev-stale-attach", "D0PEER", peerUser, "1713000000.000700"));

    expect(published).toHaveLength(0);
  });

  it("delivers a colleague to the bridge when the route forces the bridge's session over routing's earlier attach", async () => {
    seedContacts({ tagOwner: true });
    attachPeerChatBySystem();
    const published: Array<{ sessionName: string }> = [];
    const config = routerConfig([
      { pattern: peerUser, accountId, agent: "ponte", channel: "slack", session: "ponte-peer" },
    ]);

    await service(config, published).handleEnvelope(dm("Ev-bridge-session", "D0PEER", peerUser, "1713000000.000750"));

    expect(published).toEqual([{ sessionName: "ponte-peer" }]);
    expect(getSessionByName("ponte-peer")?.sessionKey).toStartWith("agent:ponte:");
  });

  it("announces a held colleague once on the owner review topic", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const slack = service(routerConfig(), published, { events });

    await slack.handleEnvelope(dm("Ev-pending-1", "D0PEER", peerUser, "1713000000.000800"));
    await slack.handleEnvelope(dm("Ev-pending-2", "D0PEER", peerUser, "1713000000.000810"));

    expect(published).toHaveLength(0);
    expect(events.filter((event) => event.topic.endsWith(".pending"))).toEqual([
      {
        topic: "ravi.contacts.pending",
        payload: {
          type: "account",
          reviewKind: "contact",
          channel: "slack",
          accountId,
          senderId: peerUser,
          chatId: "D0PEER",
          isGroup: false,
        },
      },
    ]);
  });

  it("reads the owner claim before the DM can be held: a colleague the owner guard holds still gets the code through", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const seen: Array<Record<string, unknown>> = [];
    const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000000.000999" }));
    const slack = service(routerConfig(), published, {
      postMessage,
      consumeOwnerClaim: (input) => {
        seen.push(input as unknown as Record<string, unknown>);
        return {
          handled: true,
          reply: "Pronto: você agora é a dona ou o dono desta instalação.",
          result: { kind: "claimed", contactId: "contact_x", codeId: "occ_1" },
        };
      },
    });

    await slack.handleEnvelope(dm("Ev-claim-first", "D0PEER", peerUser, "1713000000.000990"));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      isDirectMessage: true,
      verifiedHumanSender: true,
      sender: { channel: "slack", senderId: peerUser, accountId },
    });
    expect(published).toHaveLength(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
      channel: "D0PEER",
      text: "Pronto: você agora é a dona ou o dono desta instalação.",
    });
    // It never reached the hold: no pending review was opened for that sender.
    expect(listAccountPendingContacts(accountId)).toEqual([]);
  });

  it("reads the owner claim before the cloud chat interception: a claim wins over a run's approval reply", async () => {
    const { peerId } = seedContacts({ tagOwner: true });
    dbRecordCloudChatApproval({
      approvalId: "ab12cd34-0000-4000-8000-000000000003",
      runId: "run_3",
      sessionName: "ravi-hil",
      agentName: "triage",
      tool: "create_issue",
      actorUserId: "user-peer",
      actorContactId: peerId,
      actorName: "Colleague",
    });
    const published: Array<{ sessionName: string }> = [];
    const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000000.000998" }));
    const slack = service(routerConfig(), published, {
      postMessage,
      consumeOwnerClaim: () => ({
        handled: true,
        reply: "Pronto: você agora é a dona ou o dono desta instalação.",
        result: { kind: "claimed", contactId: peerId, codeId: "occ_2" },
      }),
    });

    await slack.handleEnvelope({
      ...dm("Ev-claim-vs-cloud", "D0PEER", peerUser, "1713000000.000980"),
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-claim-vs-cloud",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "D0PEER",
          channel_type: "im",
          user: peerUser,
          text: "aprovar ab12cd",
          ts: "1713000000.000980",
        },
      },
    });

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
      text: "Pronto: você agora é a dona ou o dono desta instalação.",
    });
    expect(published).toHaveLength(0);
  });

  it("an installation with no owner still delivers a colleague's DM inside the grace period", async () => {
    seedContacts({ tagOwner: false });
    dbSetSetting(NO_OWNER_SINCE_SETTING, String(Date.now() - 60 * 60 * 1000));
    const published: Array<{ sessionName: string }> = [];
    const slack = service(routerConfig(), published, {
      postMessage: mock(async () => ({ ok: true, ts: "1713000000.000998" })),
    });

    await slack.handleEnvelope(dm("Ev-open-1", "D0PEER", peerUser, "1713000000.000980"));

    expect(published).toHaveLength(1);
    expect(listAccountPendingContacts(accountId)).toEqual([]);
  });

  it("an installation with no owner whose grace period is over holds a colleague, and a live code still makes the sender the owner", async () => {
    const { peerId } = seedContacts({ tagOwner: false });
    dbSetSetting(NO_OWNER_SINCE_SETTING, String(Date.now() - 30 * 24 * 60 * 60 * 1000));
    const published: Array<{ sessionName: string }> = [];
    const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000000.000997" }));
    const slack = service(routerConfig(), published, { postMessage });

    // A colleague's ordinary DM is held for review (the DM is closed): nothing reaches the agent.
    await slack.handleEnvelope(dm("Ev-closed-1", "D0PEER", peerUser, "1713000000.000970"));
    expect(published).toHaveLength(0);
    expect(listAccountPendingContacts(accountId)).toMatchObject([{ accountId, phone: peerUser }]);

    // The operator issues a code at the terminal; the same colleague sends ONLY the code: the claim is read before
    // the guard that held the DM, and the sender becomes the owner.
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" });
    await slack.handleEnvelope({
      ...dm("Ev-closed-2", "D0PEER", peerUser, "1713000000.000971"),
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-closed-2",
        event_time: 1_713_000_001,
        event: {
          type: "message",
          channel: "D0PEER",
          channel_type: "im",
          user: peerUser,
          text: issued.code,
          ts: "1713000000.000971",
        },
      },
    });
    expect(published).toHaveLength(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ channel: "D0PEER" });
    expect(String(postMessage.mock.calls[0]?.[0]?.text)).toContain("dona ou o dono");
    expect(getContactById(peerId)?.tags).toContain("permission-owner");
  });

  // One cell per way a DM can be held BEFORE it reaches the dispatcher: with the real claim service, a code that arrives
  // there still makes its sender the owner, and an ordinary message from the same person is held (so the cell proves
  // the claim was read first, not that nothing would have held it).
  const claimCells: Array<{
    cell: string;
    configure: (config: RouterConfig) => void;
    controlHeld: boolean;
  }> = [
    { cell: "dmPolicy open", configure: () => {}, controlHeld: false },
    {
      cell: "dmPolicy closed",
      configure: (config) => {
        (config.instances?.[accountId] as InstanceConfig).dmPolicy = "closed";
      },
      controlHeld: true,
    },
    {
      cell: "dmPolicy pairing",
      configure: (config) => {
        (config.instances?.[accountId] as InstanceConfig).dmPolicy = "pairing";
      },
      controlHeld: true,
    },
    {
      cell: "no route",
      configure: (config) => {
        config.accountAgents = {};
        config.defaultAgent = "";
      },
      controlHeld: true,
    },
  ];

  for (const { cell, configure, controlHeld } of claimCells) {
    it(`reads the owner claim at the channel in the cell "${cell}": a code makes its sender the owner, an ordinary DM from the same person is ${controlHeld ? "held" : "not the point"}`, async () => {
      // A person nobody knows yet (no contact) sends the code; there is no owner yet.
      seedContacts({ tagOwner: false });
      const newcomer = "U0NEWCOMER";
      const published: Array<{ sessionName: string }> = [];
      const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000000.000990" }));
      const config = routerConfig();
      configure(config);
      const slack = service(config, published, { postMessage });

      if (controlHeld) {
        // An ordinary DM is held in this cell: it never reaches an agent (so, without the claim, a code would not either).
        await slack.handleEnvelope(dm(`Ev-cell-ctl-${cell}`, "D0NEWCOMER", newcomer, "1713000000.000960"));
        expect(published).toHaveLength(0);
      }

      const issued = issueOwnerClaimCode({ kind: "operator-terminal" });
      await slack.handleEnvelope({
        ...dm(`Ev-cell-claim-${cell}`, "D0NEWCOMER", newcomer, "1713000000.000961"),
        payload: {
          type: "event_callback",
          team_id: "T123",
          event_id: `Ev-cell-claim-${cell}`,
          event_time: 1_713_000_002,
          event: {
            type: "message",
            channel: "D0NEWCOMER",
            channel_type: "im",
            user: newcomer,
            text: issued.code,
            ts: "1713000000.000961",
          },
        },
      });

      expect(published).toHaveLength(0);
      expect(findContactsByTag("permission-owner")).toHaveLength(1);
      const reply = postMessage.mock.calls.at(-1)?.[0];
      expect(String(reply?.text)).toContain("dona ou o dono");
    });
  }

  it("does not offer a bot's message as a verified human sender of the owner claim", async () => {
    seedContacts({ tagOwner: true });
    const published: Array<{ sessionName: string }> = [];
    const seen: Array<Record<string, unknown>> = [];
    const slack = service(routerConfig(), published, {
      consumeOwnerClaim: (input) => {
        seen.push(input as unknown as Record<string, unknown>);
        return { handled: false };
      },
    });
    await slack.handleEnvelope({
      ...dm("Ev-claim-bot", "D0PEER", peerUser, "1713000000.000991"),
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-claim-bot",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          subtype: "bot_message",
          bot_id: "B0OTHER",
          channel: "D0PEER",
          channel_type: "im",
          text: "7KQ2-9XHM-4RTV",
          ts: "1713000000.000991",
        },
      },
    });
    for (const input of seen) expect(input).toMatchObject({ verifiedHumanSender: false });
  });

  it("hands a held colleague's cloud approval reply to the run that asked", async () => {
    const { peerId } = seedContacts({ tagOwner: true });
    const approvalId = "ab12cd34-0000-4000-8000-000000000002";
    dbRecordCloudChatApproval({
      approvalId,
      runId: "run_2",
      sessionName: "ravi-hil",
      agentName: "triage",
      tool: "create_issue",
      actorUserId: "user-peer",
      actorContactId: peerId,
      actorName: "Colleague",
    });
    const published: Array<{ sessionName: string }> = [];
    const postMessage = mock(async (_input: Record<string, unknown>) => ({ ok: true, ts: "1713000000.000901" }));

    await service(routerConfig(), published, { postMessage }).handleEnvelope({
      ...dm("Ev-cloud-reply", "D0PEER", peerUser, "1713000000.000900"),
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev-cloud-reply",
        event_time: 1_713_000_000,
        event: {
          type: "message",
          channel: "D0PEER",
          channel_type: "im",
          user: peerUser,
          text: "aprovar ab12cd",
          ts: "1713000000.000900",
        },
      },
    });

    expect(published).toHaveLength(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ channel: "D0PEER" });
    expect(listAccountPendingContacts(accountId)).toEqual([]);
  });
  describe("an event without a recognized conversation type", () => {
    function typed(
      eventId: string,
      channel: string,
      user: string,
      ts: string,
      channelType?: string,
    ): SlackSocketEnvelope {
      return {
        envelope_id: eventId,
        type: "events_api",
        payload: {
          type: "event_callback",
          team_id: "T123",
          event_id: eventId,
          event_time: 1_713_000_000,
          event: {
            type: "message",
            channel,
            user,
            text: "oi",
            ts,
            ...(channelType === undefined ? {} : { channel_type: channelType }),
          },
        },
      };
    }
    const untyped = (eventId: string, channel: string, user: string, ts: string) => typed(eventId, channel, user, ts);
    const imInfo = (channel: string, user: string) => async () => ({
      ok: true,
      channel: { id: channel, is_im: true, user },
    });

    it("asks Slack and, when it is a DM, applies the owner guard: a colleague is held", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];
      const conversationsInfo = mock(imInfo("D0PEER", peerUser));

      await service(routerConfig(), published, { conversationsInfo }).handleEnvelope(
        untyped("Ev-untyped-peer", "D0PEER", peerUser, "1713000000.000300"),
      );

      expect(conversationsInfo).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(0);
      expect(listAccountPendingContacts(accountId)).toMatchObject([{ accountId, phone: peerUser, chatId: "D0PEER" }]);
    });

    it("asks Slack and, when it is a DM, still delivers the owner's own message", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];
      const conversationsInfo = mock(imInfo("D0OWNER", ownerUser));

      await service(routerConfig(), published, { conversationsInfo }).handleEnvelope(
        untyped("Ev-untyped-owner", "D0OWNER", ownerUser, "1713000000.000310"),
      );

      expect(published).toHaveLength(1);
      expect(getSessionByName(published[0]!.sessionName)?.sessionKey).toBe("agent:main:main");
    });

    it("does not ask Slack what a DM is when the event names it, and does not let Slack's answer retype a group", async () => {
      seedContacts({ tagOwner: true });
      const dmInfo = mock(imInfo("D0OWNER", ownerUser));
      await service(routerConfig(), [], { conversationsInfo: dmInfo }).handleEnvelope(
        typed("Ev-typed-im", "D0OWNER", ownerUser, "1713000000.000320", "im"),
      );
      expect(dmInfo).not.toHaveBeenCalled();

      // A named group type is routed as a group even when a lookup, if one were made, would say DM.
      for (const [index, type] of ["mpim", "channel", "group"].entries()) {
        const published: Array<{ sessionName: string }> = [];
        await service(routerConfig(), published, {
          conversationsInfo: mock(imInfo("C0ROOM", peerUser)),
        }).handleEnvelope(typed(`Ev-typed-${type}`, "C0ROOM", peerUser, `1713000000.00032${index + 1}`, type));
        expect(published, type).toHaveLength(1);
        expect(getSessionByName(published[0]!.sessionName)?.sessionKey, type).toContain("C0ROOM");
      }
    });

    it("treats a present type the adapter does not know like an absent one: Slack is asked, and a DM is guarded", async () => {
      seedContacts({ tagOwner: true });
      for (const [index, type] of ["app_home", "", "   ", "unknown", "IM", "dm"].entries()) {
        const published: Array<{ sessionName: string }> = [];
        const conversationsInfo = mock(imInfo("D0PEER", peerUser));
        await service(routerConfig(), published, { conversationsInfo }).handleEnvelope(
          typed(`Ev-odd-${index}`, "D0PEER", peerUser, `1713000000.00033${index}`, type),
        );
        expect(conversationsInfo, JSON.stringify(type)).toHaveBeenCalledTimes(1);
        // The colleague's DM is held by the guard: it did not take the group path on a type nobody recognized.
        expect(published, JSON.stringify(type)).toHaveLength(0);
      }
    });

    it("holds an unrecognized type for every sender when Slack does not confirm it", async () => {
      seedContacts({ tagOwner: true });
      for (const [index, type] of ["app_home", "dm"].entries()) {
        const published: Array<{ sessionName: string }> = [];
        await service(routerConfig(), published, {
          conversationsInfo: async () => Promise.reject(new Error("ratelimited")),
        }).handleEnvelope(typed(`Ev-odd-held-${index}`, "D0OWNER", ownerUser, `1713000000.00034${index}`, type));
        expect(published, type).toHaveLength(0);
      }
    });

    it("holds the message, and routes nothing, when Slack cannot confirm the type", async () => {
      seedContacts({ tagOwner: true });
      const answers: Array<[string, (input: { channel: string }) => Promise<unknown>]> = [
        ["conversations.info fails", async () => Promise.reject(new Error("ratelimited"))],
        ["the answer names no kind", async () => ({ ok: true, channel: { id: "D0PEER" } })],
        ["the answer is not a conversation", async () => ({ ok: true })],
        [
          "is_im is false but no group kind is named",
          async () => ({ ok: true, channel: { id: "D0PEER", is_im: false } }),
        ],
        ["the answer is for another conversation", async () => ({ ok: true, channel: { id: "D0OTHER", is_im: true } })],
        [
          "the flags contradict each other",
          async () => ({ ok: true, channel: { id: "D0PEER", is_im: true, is_channel: true } }),
        ],
      ];
      let n = 0;
      for (const [label, conversationsInfo] of answers) {
        for (const [user, channel] of [
          [peerUser, "D0PEER"],
          [ownerUser, "D0PEER"],
        ] as const) {
          n += 1;
          const published: Array<{ sessionName: string }> = [];
          const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
          const ts = `1713000000.0004${String(n).padStart(2, "0")}`;
          const result = await service(routerConfig(), published, { conversationsInfo, events }).handleEnvelope(
            untyped(`Ev-unknown-${n}`, channel, user, ts),
          );
          const name = `${label} (${user})`;
          // Said plainly: nothing was delivered. It is not reported as processed.
          expect(result, name).toBe("ignored");
          // Not delivered, even for the owner; no contact review is opened (the sender did nothing to be reviewed).
          expect(published, name).toHaveLength(0);
          expect(listAccountPendingContacts(accountId), name).toHaveLength(0);
          // No event, no approval: the hold is a warning in the log, and the sender sends the message again.
          expect(events, name).toHaveLength(0);
        }
      }
    });

    it("a live envelope that was held is settled at the decision: the reconcile loop never delivers it", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];
      let slackAnswers = false;
      const conversationsInfo = mock(async () => {
        if (!slackAnswers) throw new Error("down");
        return { ok: true, channel: { id: "D0OWNER", is_im: true, user: ownerUser } };
      });
      const live = untyped("Ev-live-held", "D0OWNER", ownerUser, "1713000000.000820");
      const first = service(routerConfig(), published, { conversationsInfo });

      expect(await first.handleEnvelope(live)).toBe("ignored");
      expect(getSlackInboundEnvelope(accountId, "Ev-live-held")?.state).toBe("processed");
      // Another service on the same store, with Slack now answering, finds nothing to deliver.
      slackAnswers = true;
      const asked = conversationsInfo.mock.calls.length;
      await service(routerConfig(), published, { conversationsInfo }).resumePendingInboundEnvelopes();
      expect(conversationsInfo.mock.calls.length).toBe(asked);
      expect(published).toHaveLength(0);
      // The same Slack envelope again is a duplicate; the sender's new message is classified anew and delivered.
      expect(await first.handleEnvelope(live)).toBe("duplicate");
      expect(await first.handleEnvelope(untyped("Ev-live-resent", "D0OWNER", ownerUser, "1713000000.000821"))).toBe(
        "processed",
      );
      expect(published).toHaveLength(1);
    });

    it("holds the message when the client has no conversations.info method", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];

      await service(routerConfig(), published).handleEnvelope(
        untyped("Ev-untyped-nomethod", "D0OWNER", ownerUser, "1713000000.000341"),
      );

      expect(published).toHaveLength(0);
      expect(listAccountPendingContacts(accountId)).toHaveLength(0);
    });

    it("delivers a message from a channel Slack confirms, on the group path, in the channel's own session", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];
      const kinds: Array<Record<string, unknown>> = [
        { is_channel: true },
        { is_group: true },
        { is_mpim: true, is_group: true },
      ];
      for (const [index, kind] of kinds.entries()) {
        const before = published.length;
        await service(routerConfig(), published, {
          conversationsInfo: mock(async () => ({ ok: true, channel: { id: "C0ROOM", ...kind } })),
        }).handleEnvelope(untyped(`Ev-untyped-channel-${index}`, "C0ROOM", peerUser, `1713000000.00035${index}`));

        expect(published, JSON.stringify(kind)).toHaveLength(before + 1);
        expect(getSessionByName(published[before]!.sessionName)?.sessionKey).toContain("C0ROOM");
      }
      expect(listAccountPendingContacts(accountId)).toHaveLength(0);
    });

    it("remembers a positive answer for the conversation, shares a lookup in flight, and does not remember a failure", async () => {
      seedContacts({ tagOwner: true });
      const sharedService = (info: (input: { channel: string }) => Promise<unknown>) =>
        service(routerConfig(), [], { conversationsInfo: info });

      const positive = mock(imInfo("D0PEER", peerUser));
      const withCache = sharedService(positive);
      await withCache.handleEnvelope(untyped("Ev-cache-1", "D0PEER", peerUser, "1713000000.000360"));
      await withCache.handleEnvelope(untyped("Ev-cache-2", "D0PEER", peerUser, "1713000000.000361"));
      expect(positive).toHaveBeenCalledTimes(1);

      const slow = mock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ok: true, channel: { id: "D0PEER", is_im: true, user: peerUser } };
      });
      const concurrent = sharedService(slow);
      await Promise.all([
        concurrent.handleEnvelope(untyped("Ev-flight-1", "D0PEER", peerUser, "1713000000.000362")),
        concurrent.handleEnvelope(untyped("Ev-flight-2", "D0PEER", peerUser, "1713000000.000363")),
      ]);
      expect(slow).toHaveBeenCalledTimes(1);

      const failing = mock(async () => Promise.reject(new Error("down")));
      const afterFailure = sharedService(failing);
      await afterFailure.handleEnvelope(untyped("Ev-fail-1", "D0PEER", peerUser, "1713000000.000364"));
      await afterFailure.handleEnvelope(untyped("Ev-fail-2", "D0PEER", peerUser, "1713000000.000365"));
      expect(failing).toHaveBeenCalledTimes(2);
    });

    it("logs only a fixed label for a failed lookup, on the stream the logger writes to", async () => {
      seedContacts({ tagOwner: true });
      const written: string[] = [];
      const originalErr = process.stderr.write.bind(process.stderr);
      const originalOut = process.stdout.write.bind(process.stdout);
      const capture = ((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      process.stderr.write = capture;
      process.stdout.write = capture;
      try {
        const failures: Array<[string, unknown]> = [
          ["plain error text", new Error("provider-leak-text")],
          ["error name", Object.assign(new Error("x"), { name: "provider-leak-name" })],
          ["unknown slack code", new SlackApiError("conversations.info", "provider_leak_code")],
          ["known slack code", new SlackApiError("conversations.info", "ratelimited")],
        ];
        for (const [index, [, error]] of failures.entries()) {
          await service(routerConfig(), [], {
            conversationsInfo: async () => Promise.reject(error),
          }).handleEnvelope(untyped(`Ev-secret-${index}`, "D0PEER", peerUser, `1713000000.00037${index}`));
        }
      } finally {
        process.stderr.write = originalErr;
        process.stdout.write = originalOut;
      }
      const output = written.join("");
      expect(output).toContain("conversation type could not be confirmed");
      expect(output).not.toContain("provider-leak");
      expect(output).not.toContain("provider_leak");
      expect(output).toContain("ratelimited");
    });

    it("recognizes only the four exact literals: each one padded with spaces is asked about", async () => {
      seedContacts({ tagOwner: true });
      for (const [index, type] of ["im", "mpim", "channel", "group"].entries()) {
        for (const [pad, raw] of [
          ["left", ` ${type}`],
          ["right", `${type} `],
          ["both", ` ${type} `],
        ] as const) {
          const conversationsInfo = mock(imInfo("D0PEER", peerUser));
          const published: Array<{ sessionName: string }> = [];
          await service(routerConfig(), published, { conversationsInfo }).handleEnvelope(
            typed(`Ev-pad-${type}-${pad}`, "D0PEER", peerUser, `1713000000.0009${index}${pad.length}`, raw),
          );
          expect(conversationsInfo, `${type}/${pad}`).toHaveBeenCalledTimes(1);
        }
      }
    });

    it("writes the terminal receipt before any log makes the hold observable: nothing is left for a later reconcile", async () => {
      seedContacts({ tagOwner: true });
      const published: Array<{ sessionName: string }> = [];
      let slackAnswers = false;
      const conversationsInfo = mock(async () => {
        if (!slackAnswers) throw new Error("down");
        return { ok: true, channel: { id: "D0OWNER", is_im: true, user: ownerUser } };
      });
      // At the very first line written about the hold, read the persisted receipt from a second service.
      const seenStates: Array<string | undefined> = [];
      let reconciled = false;
      const adapterB = service(routerConfig(), published, { conversationsInfo });
      const originalErr = process.stderr.write.bind(process.stderr);
      const originalOut = process.stdout.write.bind(process.stdout);
      const spy = ((chunk: unknown) => {
        if (!reconciled && String(chunk).includes("conversation type could not be confirmed")) {
          reconciled = true;
          seenStates.push(getSlackInboundEnvelope(accountId, "Ev-first-line")?.state);
        }
        return true;
      }) as typeof process.stderr.write;
      process.stderr.write = spy;
      process.stdout.write = spy;
      try {
        await service(routerConfig(), published, { conversationsInfo }).handleEnvelope(
          untyped("Ev-first-line", "D0OWNER", ownerUser, "1713000000.000860"),
        );
      } finally {
        process.stderr.write = originalErr;
        process.stdout.write = originalOut;
      }
      expect(seenStates).toEqual(["processed"]);
      // Slack answers, the claim lease is long past: the second service finds nothing and delivers nothing.
      slackAnswers = true;
      const result = await adapterB.resumePendingInboundEnvelopes();
      expect(result.scanned).toBe(0);
      expect(published).toHaveLength(0);
    });
  });
});

describe("Slack App Home", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-app-home-");
    configStore.refresh();
  });

  afterEach(async () => {
    setApprovalGrantorRouterConfigForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function homeRouterConfig(input: {
    agents: Record<string, AgentConfig>;
    instanceAgent?: string;
    routes?: RouterConfig["routes"];
  }): RouterConfig {
    return {
      agents: input.agents,
      routes: input.routes ?? [],
      defaultAgent: input.instanceAgent ?? "main",
      defaultDmScope: "per-peer",
      accountAgents: input.instanceAgent ? { "slack-main": input.instanceAgent } : {},
      instanceToAccount: { "slack-main": "slack-main" },
      instances: {
        "slack-main": {
          name: "slack-main",
          instanceId: "slack-main",
          channel: "slack",
          ...(input.instanceAgent ? { agent: input.instanceAgent } : {}),
          dmPolicy: "pairing",
          groupPolicy: "allowlist",
          contactIntakeMode: "pending",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    };
  }

  function homeOpenedEnvelope(input: {
    envelopeId: string;
    tab?: string;
    currentPrivateMetadata?: string;
  }): SlackSocketEnvelope {
    return {
      envelope_id: input.envelopeId,
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T123",
        event_id: input.envelopeId,
        event_time: 1_713_000_000,
        event: {
          type: "app_home_opened",
          user: "U123",
          channel: "D123",
          tab: input.tab ?? "home",
          event_ts: "1713000000.000100",
          ...(input.currentPrivateMetadata
            ? { view: { id: "V123", type: "home", private_metadata: input.currentPrivateMetadata } }
            : {}),
        },
      },
    };
  }

  type PublishedHome = {
    userId: string;
    view: { type: string; private_metadata: string; blocks: any[] };
    signal?: AbortSignal;
  };

  function homeService(
    config: RouterConfig,
    viewsPublish: (input: PublishedHome) => Promise<unknown>,
    options: { appHomePublishTimeoutMs?: number } = {},
    viewsOpen?: (input: { triggerId: string; view: Record<string, unknown> }) => Promise<unknown>,
  ) {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: "slack-main",
      instanceId: "slack-main",
      ...options,
      getRouterConfig: () => config,
      publishPrompt: async () => {
        throw new Error("opening the Home tab must not start a turn");
      },
      webClient: {
        viewsPublish,
        ...(viewsOpen ? { viewsOpen } : {}),
        authTest: async () => ({ ok: true, bot_id: "B0BOT", user_id: "U0BOT", team_id: "T123" }),
      } as never,
    });
  }

  it("publishes a valid default Home when the Home tab of an agent with nothing configured opens", async () => {
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );
    const ack = mock(async () => {});

    await expect(service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-1" }), ack)).resolves.toBe(
      "processed",
    );

    expect(ack).toHaveBeenCalledWith("Ev-home-1");
    expect(published).toHaveLength(1);
    const [{ userId, view }] = published as [PublishedHome];
    expect(userId).toBe("U123");
    expect(view.type).toBe("home");
    expect(view.blocks.length).toBeGreaterThan(0);
    expect(view.blocks.length).toBeLessThanOrEqual(100);
    expect(view.blocks[0]).toMatchObject({ type: "header", text: { type: "plain_text", text: "Hana" } });
    const rendered = JSON.stringify(view.blocks);
    expect(rendered).toContain("Este agente ainda não tem descrição");
    expect(rendered).toContain("<@U0BOT>");
    expect(rendered).toContain("Nada por aqui ainda");
  });

  function seedHomeOwner(options: { tagOwner: boolean; status?: "allowed" | "blocked" }): string {
    const contact = createContact({ phone: "5511900000099", name: "Dono", status: options.status ?? "allowed" });
    if (options.tagOwner) addContactTag(contact.phone, "permission-owner");
    linkContactIdentity(contact.id, { channel: "slack", platformUserId: "U123", instanceId: "slack-main" });
    return contact.id;
  }

  function opsRefreshEnvelope(input: { envelopeId: string; userId?: string; viewType?: string }): SlackSocketEnvelope {
    return {
      envelope_id: input.envelopeId,
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: input.userId ?? "U123" },
        view: { id: "V123", type: input.viewType ?? "home" },
        actions: [{ action_id: "ravi_home_refresh", value: "refresh" }],
      },
    } as SlackSocketEnvelope;
  }

  it("publishes the operations panel to the installation owner, with machine, queue, threads and credentials", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await expect(service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-1" }), async () => {})).resolves.toBe(
      "processed",
    );

    expect(published).toHaveLength(1);
    const view = published[0]!.view;
    expect(view.private_metadata.startsWith("ravi.home.ops.v1:")).toBe(true);
    expect(view.blocks.length).toBeLessThanOrEqual(100);
    const rendered = JSON.stringify(view.blocks);
    // Opens on Visão geral: the four cards and the tabs that lead to the rest.
    expect(rendered).toContain("Decisões esperando você");
    expect(rendered).toContain("Threads que precisam de atenção");
    expect(rendered).toContain("ravi_home_tab_machine");
    expect(rendered).toContain("ravi_home_tab_credentials");
    expect(rendered).toContain("ravi_home_refresh");
    expect(rendered).not.toContain("Nada por aqui ainda");
  });

  function homeTabEnvelope(input: { envelopeId: string; tab: string; userId?: string; teamId?: string }) {
    return {
      envelope_id: input.envelopeId,
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: input.userId ?? "U123" },
        ...(input.teamId ? { team: { id: input.teamId } } : {}),
        view: { id: "V123", type: "home" },
        actions: [{ action_id: `ravi_home_tab_${input.tab}`, value: input.tab }],
      },
    } as SlackSocketEnvelope;
  }

  it("switches the owner's panel to the clicked tab, keeps it on the next refresh, and never starts a turn", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await expect(
      service.handleEnvelope(homeTabEnvelope({ envelopeId: "Ev-tab-1", tab: "machine" }), async () => {}),
    ).resolves.toBe("processed");
    const primary = (view: PublishedHome["view"]) =>
      view.blocks
        .find((block) => block.block_id === "ravi_ops_nav")
        .elements.filter((button: { style?: string }) => button.style === "primary")
        .map((button: { value: string }) => button.value);
    expect(published).toHaveLength(1);
    expect(primary(published[0]!.view)).toEqual(["machine"]);
    expect(JSON.stringify(published[0]!.view.blocks)).toContain("Fila de vagas");

    await service.refreshOwnerOpsHomes();
    expect(primary(published.at(-1)!.view)).toEqual(["machine"]);
  });

  it("saves no tab for anyone but the owner and gives them the default Home", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(
      homeTabEnvelope({ envelopeId: "Ev-tab-2", tab: "credentials", userId: "U0STRANGER" }),
      async () => {},
    );
    await service.handleEnvelope(
      homeTabEnvelope({ envelopeId: "Ev-tab-3", tab: "credentials", teamId: "T999OTHER" }),
      async () => {},
    );

    expect(published.map((entry) => entry.view.private_metadata.startsWith("ravi.home.default.v1:"))).toEqual([
      true,
      true,
    ]);
    expect(readOwnerHomeTab("slack-main", "U0STRANGER")).toBe("overview");
    expect(readOwnerHomeTab("slack-main", "U123")).toBe("overview");
  });

  it("answers a decision click on the Home with the card's form check, never a turn: a stranger gets the notice", async () => {
    seedHomeOwner({ tagOwner: true });
    const opened: Array<{ triggerId: string; view: Record<string, unknown> }> = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async () => ({ ok: true }),
      {},
      async (input) => {
        opened.push(input);
        return { ok: true, view: { id: "V-form" } };
      },
    );
    const ack = mock(async () => {});

    await expect(
      service.handleEnvelope(
        {
          envelope_id: "Ev-home-dec",
          type: "interactive",
          payload: {
            type: "block_actions",
            trigger_id: "trig-home",
            user: { id: "U0STRANGER" },
            view: { id: "V123", type: "home" },
            actions: [{ action_id: "ravi_home_decision_0", value: "dec_missing:1:sonnet" }],
          },
        } as SlackSocketEnvelope,
        ack,
      ),
    ).resolves.toBe("processed");

    expect(ack).toHaveBeenCalledWith("Ev-home-dec");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.triggerId).toBe("trig-home");
    expect(opened[0]!.view.callback_id).toBeUndefined();
    expect(opened[0]!.view.submit).toBeUndefined();
  });

  it("keeps the public default Home for anyone who is not the owner, even an allowed contact", async () => {
    seedHomeOwner({ tagOwner: false });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-2" }), async () => {});

    expect(published).toHaveLength(1);
    const rendered = JSON.stringify(published[0]!.view.blocks);
    expect(published[0]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
    expect(rendered).not.toContain("Máquina");
    expect(rendered).not.toContain("Credenciais");
  });

  it("does not show the panel to an owner-tagged contact that is blocked", async () => {
    seedHomeOwner({ tagOwner: true, status: "blocked" });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-3" }), async () => {});

    expect(published[0]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
  });

  it("measures and republishes on the owner's refresh tap, and never starts a turn", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await expect(service.handleEnvelope(opsRefreshEnvelope({ envelopeId: "Ev-ops-4" }), async () => {})).resolves.toBe(
      "processed",
    );

    expect(published).toHaveLength(1);
    expect(published[0]!.userId).toBe("U123");
    expect(published[0]!.view.private_metadata.startsWith("ravi.home.ops.v1:")).toBe(true);
  });

  it("republishes the owner's panel on the refresh timer without any Slack event, and nobody else's", async () => {
    seedHomeOwner({ tagOwner: true });
    const colleague = createContact({ phone: "5511900000098", name: "Colega", status: "allowed" });
    linkContactIdentity(colleague.id, { channel: "slack", platformUserId: "U0COLLEAGUE", instanceId: "slack-main" });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await expect(service.refreshOwnerOpsHomes()).resolves.toBe(1);

    expect(published.map((entry) => entry.userId)).toEqual(["U123"]);
    expect(published[0]!.view.private_metadata.startsWith("ravi.home.ops.v1:")).toBe(true);
  });

  it("gives the default Home to an owner tap that names another workspace", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );
    const envelope = homeOpenedEnvelope({ envelopeId: "Ev-ops-team" });
    (envelope.payload as Record<string, unknown>).team_id = "T999OTHER";

    await service.handleEnvelope(envelope, async () => {});

    expect(published[0]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
  });

  it("does not count a legacy identity with no instance as the owner of this workspace", async () => {
    const contact = createContact({ phone: "5511900000097", name: "Dono legado", status: "allowed" });
    addContactTag(contact.phone, "permission-owner");
    linkContactIdentity(contact.id, { channel: "slack", platformUserId: "U123", instanceId: "" });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-legacy" }), async () => {});

    expect(published[0]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
  });

  it("takes the panel back on the next tick from a user who is no longer the owner", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );
    await service.refreshOwnerOpsHomes();
    expect(published.at(-1)!.view.private_metadata.startsWith("ravi.home.ops.v1:")).toBe(true);

    removeContactTag("5511900000099", "permission-owner");
    await expect(service.refreshOwnerOpsHomes()).resolves.toBe(0);

    expect(published).toHaveLength(2);
    expect(published[1]!.userId).toBe("U123");
    expect(published[1]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
    await service.refreshOwnerOpsHomes();
    expect(published).toHaveLength(2);
  });

  it("collapses a burst of opens and taps from one user to at most two publishes", async () => {
    seedHomeOwner({ tagOwner: true });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ok: true };
      },
    );

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        service.handleEnvelope(opsRefreshEnvelope({ envelopeId: `Ev-burst-${index}` }), async () => {}),
      ),
    );

    expect(published.length).toBeGreaterThanOrEqual(1);
    expect(published.length).toBeLessThanOrEqual(2);
  });

  it("lists the owner's open threads of this app only, by the title of their request", async () => {
    seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "threads");
    const config = homeRouterConfig({
      agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } },
      instanceAgent: "hana",
    });
    const sessionKey = matchRoute(config, {
      phone: "U123",
      channel: "slack",
      accountId: "slack-main",
      isGroup: false,
      peerKind: "dm",
    })!.sessionKey;
    const session = getOrCreateSession(sessionKey, "hana", "/tmp/hana");
    const local = createSlackThreadLifecycle({
      parentSessionKey: session.sessionKey,
      parentSessionName: session.name ?? session.sessionKey,
      accountId: "slack-main",
      instanceId: "slack-main",
      platformChatId: "D123",
      initialPrompt: "Corrigir o indicador do Slack",
    });
    markSlackThreadRootDelivered({ requestId: local.requestId, providerThreadId: "1713000000.000200" });
    const claim = claimSlackThreadCreation({ requestId: local.requestId })!;
    completeSlackThreadCreation({
      requestId: local.requestId,
      claimId: claim.creationClaimId!,
      childSessionKey: "agent:hana:slack:thread:panel-1",
      childSessionName: "hana-t-panel-1",
      threadCanonicalChatId: "slack:thread:panel-1",
    });
    createSlackThreadLifecycle({
      parentSessionKey: session.sessionKey,
      parentSessionName: session.name ?? session.sessionKey,
      accountId: "other-account",
      instanceId: "other-instance",
      platformChatId: "D999",
      initialPrompt: "Texto de outra conversa",
    });
    const published: PublishedHome[] = [];
    const service = homeService(config, async (input) => {
      published.push(input);
      return { ok: true };
    });

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-threads" }), async () => {});

    const rendered = JSON.stringify(published[0]!.view.blocks);
    // Only the owner sees the panel: the thread is named by its request, the other account's thread is left out.
    expect(rendered).toContain("Corrigir o indicador do Slack");
    expect(rendered).not.toContain("Texto de outra conversa");
    expect(rendered).toContain("Threads (1)");
  });

  function homeAliasRouterConfig(): RouterConfig {
    // This runner goes by its slug ("slack-main"); its threads may be recorded under the canonical id.
    const config = homeRouterConfig({
      agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } },
      instanceAgent: "hana",
    });
    return {
      ...config,
      instanceToAccount: { [HOME_UUID]: "slack-main" },
      instances: { "slack-main": { ...config.instances!["slack-main"]!, instanceId: HOME_UUID } },
    };
  }
  const HOME_UUID = "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";

  function homeThread(
    session: { sessionKey: string; name?: string | null },
    input: { accountId: string; instanceId: string; prompt: string; ts: string; createdAt?: number },
  ) {
    const record = createSlackThreadLifecycle({
      parentSessionKey: session.sessionKey,
      parentSessionName: session.name ?? session.sessionKey,
      accountId: input.accountId,
      instanceId: input.instanceId,
      platformChatId: "D123",
      initialPrompt: input.prompt,
      ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    });
    markSlackThreadRootDelivered({ requestId: record.requestId, providerThreadId: input.ts });
    return record;
  }

  it("fails the whole decisions Home if policy reads fail and recovers without releasing guarded history", async () => {
    const ownerId = seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "decisions");
    const config = homeAliasRouterConfig();
    const session = getOrCreateSession(
      matchRoute(config, { phone: "U123", channel: "slack", accountId: "slack-main", isGroup: false, peerKind: "dm" })!
        .sessionKey,
      "hana",
      "/tmp/hana",
    );
    const root = homeThread(session, {
      accountId: "slack-main",
      instanceId: "slack-main",
      prompt: "Revisão",
      ts: "1713000000.000372",
    });
    for (const status of ["open", "answered", "superseded"]) {
      const row = askDecisionRecord(
        {
          type: "thread",
          id: root.requestId,
          chatId: "slack:D123",
          sessionKey: "agent:hana:slack:thread:" + root.requestId,
        },
        { ownerType: "human", ownerId, key: status, ask: "PROTECTED-" + status + " https://acme.ravi.page/fixture" },
      ).decision;
      if (status === "answered")
        runThreadMutation(
          getDb(),
          "UPDATE decisions SET status='answered',answer='PRIVATE RESPONSE',answered_at=1,source_message_id='m-owner' WHERE id=?",
          row.id,
        );
      if (status === "superseded")
        runThreadMutation(getDb(), "UPDATE decisions SET status='superseded' WHERE id=?", row.id);
    }
    const published: PublishedHome[] = [];
    const service = homeService(config, async (input) => {
      published.push(input);
      return { ok: true };
    });
    const publish = async (id: string) => {
      await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: id }), async () => {});
      return JSON.stringify(published.at(-1)!.view);
    };
    const db = (await import("../../knowledge/store/db.js")).getKnowledgeDb();
    const healthy = await publish("Ev-policy-clear");
    for (const status of ["open", "answered", "superseded"]) expect(healthy).toContain("PROTECTED-" + status);
    expect(healthy).toContain("PRIVATE RESPONSE");
    db.query(
      "INSERT INTO knowledge_guarded_sessions(session_name,agent_id,instance_id,channel,chat_id,normalized_chat_id,contact_id,guarded_until) VALUES(?,?,?,?,?,?,?,?)",
    ).run("fixture-policy", "hana", "slack-main", "slack", "D123", "D123", ownerId, Date.now() + 60000);
    db.exec("ALTER TABLE knowledge_guarded_sessions RENAME TO unavailable_guards");
    try {
      const failed = await publish("Ev-policy-error");
      expect(failed).toContain("Não li as decisões agora");
      expect(failed).not.toContain("PROTECTED-");
      expect(failed).not.toContain("PRIVATE RESPONSE");
      expect(failed).not.toContain("acme.ravi.page");
      expect(failed).not.toContain("ravi_home_decision_");
    } finally {
      db.exec("ALTER TABLE unavailable_guards RENAME TO knowledge_guarded_sessions");
    }
    const guarded = await publish("Ev-policy-recovered");
    expect(guarded).toContain("Pergunta indisponível");
    expect(guarded).not.toContain("PROTECTED-");
    expect(guarded).not.toContain("PRIVATE RESPONSE");
    expect(published).toHaveLength(3);
  });

  it("fails the decisions Home when the ninth origin disappears after the scoped query", async () => {
    const ownerId = seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "decisions");
    const config = homeAliasRouterConfig();
    const session = getOrCreateSession(
      matchRoute(config, { phone: "U123", channel: "slack", accountId: "slack-main", isGroup: false, peerKind: "dm" })!
        .sessionKey,
      "hana",
      "/tmp/hana",
    );
    let last = "";
    for (let i = 1; i <= 9; i++) {
      const root = homeThread(session, {
        accountId: "slack-main",
        instanceId: "slack-main",
        prompt: "Conversa " + i,
        ts: "1713000000.00038" + i,
      });
      last = root.requestId;
      const row = askDecisionRecord(
        { type: "thread", id: last, chatId: "slack:D123", sessionKey: "agent:hana:slack:thread:" + last },
        { ownerType: "human", ownerId, key: "waiting" + i, ask: "Waiting " + i },
      ).decision;
      runThreadMutation(getDb(), "UPDATE decisions SET asked_at=? WHERE id=?", i, row.id);
    }
    const published: PublishedHome[] = [];
    const service = homeService(config, async (input) => {
      published.push(input);
      return { ok: true };
    });
    const store = await import("./thread-lifecycle-store.js");
    const lookup = store.getSlackThreadLifecycle;
    const missing = spyOn(store, "getSlackThreadLifecycle").mockImplementation((id) =>
      id === last ? null : lookup(id),
    );
    try {
      await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-lost-ninth" }), async () => {});
      expect(missing).toHaveBeenCalledWith(last);
      const view = JSON.stringify(published.at(-1)!.view);
      expect(view).toContain("Não li as decisões agora");
      expect(view).not.toContain("Waiting ");
      expect(view).not.toContain("fora desta lista");
    } finally {
      missing.mockRestore();
    }
  });

  it("omits unscoped thread questions and history from the whole Home but keeps tasks", async () => {
    const ownerId = seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "decisions");
    const mine = { ownerType: "human" as const, ownerId };
    const task = askDecisionRecord(
      { type: "task", id: "task-local", chatId: null, sessionKey: null },
      { ...mine, key: "task", ask: "Priorizar a tarefa?" },
    ).decision;
    for (const status of ["open", "answered", "superseded"]) {
      const row = askDecisionRecord(
        {
          type: "thread",
          id: "missing-" + status,
          chatId: "slack:D123",
          sessionKey: "agent:hana:slack:thread:" + status,
        },
        { ...mine, key: status, ask: "ORPHAN-" + status + " https://acme.ravi.page/fixture" },
      ).decision;
      if (status === "answered")
        runThreadMutation(
          getDb(),
          "UPDATE decisions SET status='answered',answer='HIDDEN ANSWER',answered_at=1,source_message_id='m-owner' WHERE id=?",
          row.id,
        );
      if (status === "superseded")
        runThreadMutation(getDb(), "UPDATE decisions SET status='superseded' WHERE id=?", row.id);
    }
    const published: PublishedHome[] = [];
    const service = homeService(homeAliasRouterConfig(), async (input) => {
      published.push(input);
      return { ok: true };
    });
    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-no-record" }), async () => {});
    expect(published).toHaveLength(1);
    const view = published[0]!.view;
    const rendered = JSON.stringify(view);
    expect(rendered).not.toContain("ORPHAN");
    expect(rendered).not.toContain("HIDDEN ANSWER");
    expect(rendered).not.toContain("acme.ravi.page");
    expect(rendered).not.toContain("ravi_home_decision_");
    expect(rendered).toContain("Decisões (1)");
    expect(rendered).toContain("Priorizar a tarefa?");
    expect(rendered).toContain("ravi decisions answer " + task.id);
  });

  it("lists the owner's decisions of this app with their buttons under either name of the instance, only counts another workspace's, and opens the card's form", async () => {
    const ownerId = seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "decisions");
    const config = homeAliasRouterConfig();
    // The daemon's sender lookup reads the same router config (slug ↔ canonical id) as the runner.
    setApprovalGrantorRouterConfigForTest(() => config as never);
    const session = getOrCreateSession(
      matchRoute(config, { phone: "U123", channel: "slack", accountId: "slack-main", isGroup: false, peerKind: "dm" })!
        .sessionKey,
      "hana",
      "/tmp/hana",
    );
    const mine = { ownerType: "human" as const, ownerId };
    const choice = parseDecisionChoice(
      JSON.stringify({
        question: "Qual modelo?",
        options: [
          { id: "o1", label: "Sonnet", fullText: "Sonnet", risk: "unknown" },
          { id: "o2", label: "Opus", fullText: "Opus", risk: "unknown" },
        ],
        recommendation: { text: "Opus", optionId: "o2" },
      }),
    );
    const here = homeThread(session, {
      accountId: "slack-main",
      instanceId: HOME_UUID,
      prompt: "Aqui",
      ts: "1713000000.000301",
    });
    const typed = homeThread(session, {
      accountId: "slack-main",
      instanceId: "slack-main",
      prompt: "Thread de pessoa",
      ts: "1713000000.000302",
    });
    runThreadMutation(
      getDb(),
      "UPDATE slack_thread_lifecycle SET source='inbound' WHERE request_id=?",
      typed.requestId,
    );
    const otherAccount = homeThread(session, {
      accountId: "other-account",
      instanceId: "other-instance",
      prompt: "SEGREDO de outro workspace",
      ts: "1713000000.000303",
    });
    const otherInstance = homeThread(session, {
      accountId: "slack-main",
      instanceId: "other-instance",
      prompt: "SEGREDO de outra instância",
      ts: "1713000000.000304",
    });
    const chatIds = new Map<string, string>();
    for (const [row, ts] of [
      [here, "1713000000.000301"],
      [typed, "1713000000.000302"],
    ] as const) {
      const chat = dbUpsertChat({
        channel: "slack",
        instanceId: row.instanceId,
        platformChatId: "D123#" + ts,
        chatType: "thread",
      });
      const child = getOrCreateSession("agent:hana:slack:thread:" + row.requestId, "hana", "/tmp/hana", {
        channel: "slack",
        accountId: row.instanceId,
      });
      attachChatToSession({ sessionKey: child.sessionKey, chatId: chat.id, role: "primary", attachedByType: "system" });
      chatIds.set(row.requestId, chat.id);
      runThreadMutation(
        getDb(),
        "UPDATE slack_thread_lifecycle SET thread_canonical_chat_id=?, child_session_key=? WHERE request_id=?",
        chat.id,
        child.sessionKey,
        row.requestId,
      );
    }
    const ask = (requestId: string, key: string, text: string, withChoice = false) =>
      askDecisionRecord(
        {
          type: "thread",
          id: requestId,
          chatId: chatIds.get(requestId) ?? "slack:D123",
          sessionKey: `agent:hana:slack:thread:${requestId}`,
        },
        {
          key,
          ask: withChoice ? formatDecisionChoice(choice) : text,
          ...mine,
          ...(withChoice ? { choice } : {}),
        } as never,
      ).decision;
    const decision = ask(here.requestId, "k1", "Qual modelo?", true);
    const typedDecision = ask(typed.requestId, "k2", "Pergunta na thread de pessoa? https://acme.ravi.page/fixture");
    ask(otherAccount.requestId, "k3", "SEGREDO pergunta de outra conta?");
    ask(otherInstance.requestId, "k4", "SEGREDO pergunta de outra instância?");
    const published: PublishedHome[] = [];
    const opened: Array<{ triggerId: string; view: Record<string, unknown> }> = [];
    const service = homeService(
      config,
      async (input) => {
        published.push(input);
        return { ok: true };
      },
      {},
      async (input) => {
        opened.push(input);
        return { ok: true, view: { id: "V-home-form" } };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-decisions" }), async () => {});

    const blocks = published[0]!.view.blocks;
    const rendered = JSON.stringify(blocks);
    expect(rendered).toContain("Decisões (2)");
    expect(rendered).not.toContain("SEGREDO");
    expect(rendered).toContain("Mais 2 esperando você em outro workspace do Slack");
    const buttons = blocks
      .filter((block) => block.type === "actions" && String(block.block_id).startsWith("ravi_ops_decision_"))
      .flatMap((block) => block.elements as Array<{ value: string; action_id: string }>);
    const humanRoot = buttons.find((b) => b.value === typedDecision.id + ":" + typedDecision.revision);
    expect(humanRoot).toBeDefined();
    expect(buttons.map((b) => b.value).sort()).toEqual(
      [decision.id + ":1:o1", decision.id + ":1:o2", decision.id + ":1", typedDecision.id + ":1"].sort(),
    );
    expect(rendered).not.toContain("Responda no cartão da thread onde ela foi feita");

    await expect(
      service.handleEnvelope(
        {
          envelope_id: "Ev-home-dec-owner",
          type: "interactive",
          payload: {
            type: "block_actions",
            trigger_id: "trig-owner",
            user: { id: "U123" },
            view: { id: "V123", type: "home" },
            actions: [{ action_id: humanRoot!.action_id, value: humanRoot!.value }],
          },
        } as SlackSocketEnvelope,
        async () => {},
      ),
    ).resolves.toBe("processed");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.view.callback_id).toBe("ravi_decision_answer_submit");
    expect(JSON.parse(String(opened[0]!.view.private_metadata))).toEqual({
      d: typedDecision.id,
      r: typedDecision.revision,
      c: "D123",
      t: "1713000000.000302",
    });
    const { getKnowledgeDb } = await import("../../knowledge/store/db.js");
    getKnowledgeDb()
      .query(
        "INSERT INTO knowledge_guarded_sessions(session_name,agent_id,instance_id,channel,chat_id,normalized_chat_id,contact_id,guarded_until) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run("fixture-home", "hana", "slack-main", "slack", "D123", "D123", ownerId, Date.now() + 60000);
    try {
      await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-guarded" }), async () => {});
      const protectedHome = JSON.stringify(published.at(-1)!.view.blocks);
      expect(protectedHome).not.toContain("acme.ravi.page");
      expect(protectedHome).not.toContain(typedDecision.id);
      expect(protectedHome).toContain("Pergunta indisponível");
      expect(protectedHome).toContain(decision.id + ":1:o1");
    } finally {
      getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run("fixture-home");
    }
    for (const { origin } of [typedDecision, decision]) {
      expect(detachChatFromSession(origin.sessionKey!, origin.chatId!).detached).toBe(true);
    }
    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-detached" }), async () => {});
    const stale = JSON.stringify(published.at(-1)!.view.blocks);
    expect(stale).toContain("Resposta indisponível nesta thread.");
    expect(stale).not.toContain("ravi_home_decision_");
    expect(stale).not.toContain("Responda no cartão");
  });

  it.each([
    [0, 5],
    [5, 9],
  ])(
    "titles each thread by its first line in both tabs, whatever separator ends it (separators %i–%i)",
    async (from, to) => {
      const ownerId = seedHomeOwner({ tagOwner: true });
      const config = homeRouterConfig({
        agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } },
        instanceAgent: "hana",
      });
      const session = getOrCreateSession(
        matchRoute(config, {
          phone: "U123",
          channel: "slack",
          accountId: "slack-main",
          isGroup: false,
          peerKind: "dm",
        })!.sessionKey,
        "hana",
        "/tmp/hana",
      );
      // Written here, not read from the implementation: a separator removed there leaks a second line here.
      const separators = ["\r\n", "\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029", "\u200b"].slice(from, to);
      separators.forEach((separator, index) => {
        const record = homeThread(session, {
          accountId: "slack-main",
          instanceId: "slack-main",
          prompt: `Titulo${from + index}${separator}SEGREDO${from + index}`,
          ts: `1713000000.00050${index}`,
        });
        askDecisionRecord(
          {
            type: "thread",
            id: record.requestId,
            chatId: "slack:D123",
            sessionKey: `agent:hana:slack:thread:${record.requestId}`,
          },
          { key: `k${index}`, ask: `Pergunta ${from + index}?`, ownerType: "human", ownerId } as never,
        );
      });
      const published: PublishedHome[] = [];
      const service = homeService(config, async (input) => {
        published.push(input);
        return { ok: true };
      });

      for (const tab of ["threads", "decisions"] as const) {
        writeOwnerHomeTab("slack-main", "U123", tab);
        await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: `Ev-sep-${from}-${tab}` }), async () => {});
        const rendered = JSON.stringify(published.at(-1)!.view.blocks);
        for (let index = from; index < to; index++) expect(rendered).toContain(`Titulo${index}`);
        expect(rendered).not.toContain("SEGREDO");
      }
    },
  );

  it("reads this app's threads before the page limit: a page full of another account's threads is not 'none'", async () => {
    seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "threads");
    const config = homeRouterConfig({
      agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } },
      instanceAgent: "hana",
    });
    const session = getOrCreateSession(
      matchRoute(config, { phone: "U123", channel: "slack", accountId: "slack-main", isGroup: false, peerKind: "dm" })!
        .sessionKey,
      "hana",
      "/tmp/hana",
    );
    homeThread(session, {
      accountId: "slack-main",
      instanceId: "slack-main",
      prompt: "A minha thread",
      ts: "1713000000.000400",
      createdAt: 1,
    });
    for (let index = 0; index < 500; index++)
      createSlackThreadLifecycle({
        parentSessionKey: session.sessionKey,
        parentSessionName: session.name ?? session.sessionKey,
        accountId: "other-account",
        instanceId: "other-instance",
        platformChatId: "D999",
        initialPrompt: `Outra ${index}`,
        createdAt: 1000 + index,
      });
    const published: PublishedHome[] = [];
    const service = homeService(config, async (input) => {
      published.push(input);
      return { ok: true };
    });

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-page" }), async () => {});

    const rendered = JSON.stringify(published[0]!.view.blocks);
    expect(rendered).toContain("Threads (1)");
    expect(rendered).toContain("A minha thread");
    expect(rendered).not.toContain("Nenhuma thread aberta");
    expect(rendered).not.toContain("Outra ");
  }, 60_000);

  it("says the DM session does not exist yet instead of 'no threads'", async () => {
    seedHomeOwner({ tagOwner: true });
    writeOwnerHomeTab("slack-main", "U123", "threads");
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-ops-nosession" }), async () => {});

    const rendered = JSON.stringify(published[0]!.view.blocks);
    expect(rendered).toContain("a sessão da sua DM ainda não existe");
    expect(rendered).not.toContain("Nenhuma thread aberta");
  });

  it("arms the owner Home refresh on the Hub gateway transport, without any Slack event, and disarms it on stop", async () => {
    const originalFetch = globalThis.fetch;
    const claims: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/events/claim")) claims.push(String(url));
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json(String(url).endsWith("/events/claim") ? { event: null } : { ok: true });
    }) as unknown as typeof fetch;
    try {
      const runtimes = await createSlackNativeRuntimesFromEnv(
        {
          RAVI_SLACK_GATEWAY_URL: "https://hub.test",
          RAVI_RUNTIME_ID: "11111111-1111-4111-8111-111111111111",
          RAVI_RUNTIME_CREDENTIAL: "a".repeat(48),
        } as NodeJS.ProcessEnv,
        {
          channels: {
            "slack-main": slackChannel({ name: "slack-main", defaults: { transport: "hub_gateway_v1" } }),
          },
        },
      );
      const transport = runtimes[0]!.socketMode;
      expect(transport).toBeInstanceOf(SlackGatewayModeService);
      const processor = (transport as unknown as { options: { processor: SlackSocketModeService } }).options.processor;
      let ticks = 0;
      processor.refreshOwnerOpsHomes = async () => {
        ticks += 1;
        return 0;
      };
      expect(processor.opsHomeRefreshActive).toBe(false);

      transport.start();

      // The first tick runs at start, before any event is claimed: no `app_home_opened` is needed.
      expect(processor.opsHomeRefreshActive).toBe(true);
      expect(ticks).toBe(1);
      await transport.stop();
      expect(processor.opsHomeRefreshActive).toBe(false);
      expect(claims.length).toBeLessThanOrEqual(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps publishing the Home and polling when the gateway refuses views.publish, warning once per run", async () => {
    const originalFetch = globalThis.fetch;
    const originalWrite = process.stderr.write.bind(process.stderr);
    let warnings = 0;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (String(chunk).includes("este gateway não aceita views.publish")) warnings += 1;
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    let publishes = 0;
    let claims = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/views.publish")) {
        publishes += 1;
        return Response.json({ error: "Unsupported Slack method" }, { status: 404 });
      }
      if (target.endsWith("/events/claim")) claims += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json(target.endsWith("/events/claim") ? { event: null } : { ok: true });
    }) as unknown as typeof fetch;
    try {
      // U123 held the panel before: the tick reconciles it, so it publishes with no owner and no Slack event.
      addOpsHomeRecipient("slack-main", "U123");
      const runtimes = await createSlackNativeRuntimesFromEnv(
        {
          RAVI_SLACK_GATEWAY_URL: "https://hub.test",
          RAVI_RUNTIME_ID: "11111111-1111-4111-8111-111111111111",
          RAVI_RUNTIME_CREDENTIAL: "a".repeat(48),
        } as NodeJS.ProcessEnv,
        {
          channels: {
            "slack-main": slackChannel({ name: "slack-main", defaults: { transport: "hub_gateway_v1" } }),
          },
        },
      );
      const transport = runtimes[0]!.socketMode as SlackGatewayModeService;
      const processor = (transport as unknown as { options: { processor: SlackSocketModeService } }).options.processor;

      transport.start();
      for (let wait = 0; wait < 200 && warnings < 1; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(publishes).toBe(1);
      expect(warnings).toBe(1);
      // Nothing is switched off: the timer stays armed, the next interval and a manual open still try.
      expect(processor.opsHomeRefreshActive).toBe(true);
      await processor.refreshOwnerOpsHomes();
      await processor.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-unsupported" }), async () => {});
      expect(publishes).toBe(3);
      expect(warnings).toBe(1);

      // The event polling keeps going.
      const claimsBefore = claims;
      for (let wait = 0; wait < 200 && claims === claimsBefore; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(claims).toBeGreaterThan(claimsBefore);
      expect(transport.status().state).toBe("connected");

      // A new run may warn once more.
      await transport.stop();
      transport.start();
      for (let wait = 0; wait < 200 && warnings < 2; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(warnings).toBe(2);
      expect(processor.opsHomeRefreshActive).toBe(true);
      await transport.stop();
    } finally {
      globalThis.fetch = originalFetch;
      process.stderr.write = originalWrite;
    }
  });

  it("a views.publish refusal answered after a restart leaves the next run publishing", async () => {
    const originalFetch = globalThis.fetch;
    let publishes = 0;
    let answerFirst!: (response: Response) => void;
    const firstAnswer = new Promise<Response>((resolve) => {
      answerFirst = resolve;
    });
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/views.publish")) {
        publishes += 1;
        if (publishes === 1) return firstAnswer;
        return Response.json({ ok: true });
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json(target.endsWith("/events/claim") ? { event: null } : { ok: true });
    }) as unknown as typeof fetch;
    try {
      addOpsHomeRecipient("slack-main", "U123");
      const runtimes = await createSlackNativeRuntimesFromEnv(
        {
          RAVI_SLACK_GATEWAY_URL: "https://hub.test",
          RAVI_RUNTIME_ID: "11111111-1111-4111-8111-111111111111",
          RAVI_RUNTIME_CREDENTIAL: "a".repeat(48),
        } as NodeJS.ProcessEnv,
        {
          channels: {
            "slack-main": slackChannel({ name: "slack-main", defaults: { transport: "hub_gateway_v1" } }),
          },
        },
      );
      const transport = runtimes[0]!.socketMode as SlackGatewayModeService;
      const processor = (transport as unknown as { options: { processor: SlackSocketModeService } }).options.processor;

      // Run 1: its publish stays in flight across stop and the next start.
      transport.start();
      for (let wait = 0; wait < 200 && publishes < 1; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(publishes).toBe(1);
      await transport.stop();
      transport.start();

      // The late refusal of run 1 lands while run 2 is live.
      answerFirst(Response.json({ error: "Unsupported Slack method" }, { status: 404 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(processor.opsHomeRefreshActive).toBe(true);

      // Run 2 still publishes.
      await processor.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-late-refusal" }), async () => {});
      expect(publishes).toBeGreaterThanOrEqual(2);
      await transport.stop();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("stops the refresh timer when the runner drains", async () => {
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async () => ({ ok: true }),
    );
    (service as unknown as { running: boolean }).running = true;
    (service as unknown as { opsHomeRefresher: { start(): boolean } }).opsHomeRefresher.start();
    expect(service.opsHomeRefreshActive).toBe(true);

    await service.requestDrain(50);

    expect(service.opsHomeRefreshActive).toBe(false);
  });

  it("answers a refresh tap from a non-owner with the default Home, not the panel", async () => {
    seedHomeOwner({ tagOwner: false });
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(opsRefreshEnvelope({ envelopeId: "Ev-ops-5" }), async () => {});

    expect(published).toHaveLength(1);
    expect(published[0]!.view.private_metadata.startsWith("ravi.home.default.v1:")).toBe(true);
  });

  it("shows the agent that answers this user's DMs, with its directory description", async () => {
    dbSetLibraryAgentDescription("vendas", "Responde propostas e preços.");
    dbSetLibraryAgentListed("vendas", true);
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({
        agents: {
          hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" },
          vendas: { id: "vendas", name: "Vendas", cwd: "/tmp/vendas" },
        },
        instanceAgent: "hana",
        routes: [{ pattern: "U123", accountId: "slack-main", agent: "vendas" }],
      }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-route" }));

    expect(published).toHaveLength(1);
    expect(published[0]?.view.blocks[0]).toMatchObject({ text: { text: "Vendas" } });
    expect(JSON.stringify(published[0]?.view.blocks)).toContain("Responde propostas e preços.");
  });

  it("keeps the description of an agent the org directory does not list out of the Home", async () => {
    dbSetLibraryAgentDescription("hana", "Texto interno que o diretório não mostra.");
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-unlisted" }));

    expect(published).toHaveLength(1);
    const rendered = JSON.stringify(published[0]?.view.blocks);
    expect(rendered).not.toContain("Texto interno que o diretório não mostra.");
    expect(rendered).toContain("Este agente ainda não tem descrição");
    expect(published[0]?.view.blocks[0]).toMatchObject({ text: { text: "Hana" } });
  });

  it("abandons a views.publish that never answers, so the envelope settles and the drain stays open", async () => {
    let publishSignal: AbortSignal | undefined;
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      (input) => {
        publishSignal = input.signal;
        return new Promise<never>(() => {});
      },
      { appHomePublishTimeoutMs: 25 },
    );

    // Raced against a timer, so a publish that is never abandoned fails here instead of hanging the file.
    const settled = await Promise.race([
      service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-stuck" })),
      new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 1_000)),
    ]);

    expect(settled).toBe("processed");
    expect(publishSignal?.aborted).toBe(true);
    expect(service.drainStatus()).toMatchObject({ phase: "accepting", pending: 0, failures: [] });
  });

  it("does not publish again a Home the user already has, nor when the Messages tab opens", async () => {
    const published: PublishedHome[] = [];
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async (input) => {
        published.push(input);
        return { ok: true };
      },
    );

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-first" }));
    const current = published[0]?.view.private_metadata;
    expect(current).toBeString();

    await expect(
      service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-again", currentPrivateMetadata: current })),
    ).resolves.toBe("processed");
    await expect(
      service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-messages", tab: "messages" })),
    ).resolves.toBe("ignored");
    await service.handleEnvelope(
      homeOpenedEnvelope({ envelopeId: "Ev-home-stale", currentPrivateMetadata: "ravi.home.default.v1:stale" }),
    );

    expect(published).toHaveLength(2);
  });

  it("keeps the runner going when Slack refuses the Home, and the next open publishes again", async () => {
    let calls = 0;
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async () => {
        calls += 1;
        if (calls === 1) throw new SlackApiError("views.publish", "not_enabled");
        return { ok: true };
      },
    );

    await expect(service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-off" }))).resolves.toBe("processed");
    await expect(service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-on" }))).resolves.toBe("processed");

    expect(calls).toBe(2);
    expect(service.drainStatus().pending).toBe(0);
  });

  it("runs the queued Home of a user after their in-flight publish rejected, and hands the rejection to its caller", async () => {
    const service = homeService(
      homeRouterConfig({ agents: { hana: { id: "hana", name: "Hana", cwd: "/tmp/hana" } }, instanceAgent: "hana" }),
      async () => ({ ok: true }),
    );
    const runs: string[] = [];
    const internals = service as unknown as {
      publishDefaultAppHome(opened: { userId: string; tab: string; source?: string }): Promise<void>;
      queueAppHomePublish(opened: { userId: string; tab: string; source?: string }): Promise<void>;
    };
    internals.publishDefaultAppHome = async (opened) => {
      runs.push(opened.source ?? "event");
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (runs.length === 1) throw new Error("home build failed");
    };

    const first = internals.queueAppHomePublish({ userId: "U123", tab: "home" });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const second = internals.queueAppHomePublish({ userId: "U123", tab: "home", source: "timer" });

    await expect(first).rejects.toThrow("home build failed");
    await expect(second).resolves.toBeUndefined();
    expect(runs).toEqual(["event", "timer"]);
  });

  it("publishes the unbound Home when the app has no agent", async () => {
    const published: PublishedHome[] = [];
    const service = homeService(homeRouterConfig({ agents: {} }), async (input) => {
      published.push(input);
      return { ok: true };
    });

    await service.handleEnvelope(homeOpenedEnvelope({ envelopeId: "Ev-home-unbound" }));

    expect(published).toHaveLength(1);
    expect(published[0]?.view.blocks[0]).toMatchObject({ text: { text: "Ravi" } });
    expect(JSON.stringify(published[0]?.view.blocks)).toContain("Este app ainda não está ligado a um agente.");
  });
});

describe("Slack slash commands (/ravi)", () => {
  const ACCOUNT = "ravi-slack";
  const INSTANCE = "slack-instance-commands";
  const RESPONSE_URL = "https://hooks.slack.com/commands/T1/B1/slash-secret";
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-slash-commands-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function commandService(
    input: {
      authTest?: () => Promise<{ ok: boolean; bot_id?: string; user_id?: string; team_id?: string }>;
      publish?: (topic: string, payload: Record<string, unknown>) => Promise<void>;
      now?: () => number;
    } = {},
  ) {
    const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const prompts: unknown[] = [];
    const service = new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: ACCOUNT,
      routeAccountId: ACCOUNT,
      instanceId: INSTANCE,
      getRouterConfig: () => ({
        agents: {},
        routes: [],
        defaultAgent: "main",
        defaultDmScope: "main",
        accountAgents: {},
        instanceToAccount: {},
        instances: {},
      }),
      publishPrompt: async (_sessionName, payload) => {
        prompts.push(payload);
      },
      publishInteraction:
        input.publish ??
        (async (topic, payload) => {
          published.push({ topic, payload });
        }),
      ...(input.now ? { now: input.now } : {}),
      webClient: {
        authTest: input.authTest ?? (async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" })),
      } as never,
    });
    return { service, published, prompts };
  }

  function commandEnvelope(id: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    return {
      envelope_id: id,
      type: "slash_commands",
      accepts_response_payload: true,
      payload: {
        token: "legacy-verification-token",
        team_id: "T1",
        team_domain: "acme",
        channel_id: "D0CHAT",
        channel_name: "directmessage",
        user_id: "U0PERSON",
        user_name: "someone",
        command: "/ravi",
        text: "status",
        api_app_id: "A0RAVI",
        response_url: RESPONSE_URL,
        trigger_id: "trigger-1",
        ...payload,
      },
      ...extra,
    };
  }

  function acks() {
    const calls: Array<{ envelopeId: string; payload?: Record<string, unknown> }> = [];
    return {
      calls,
      ack: async (envelopeId: string, payload?: Record<string, unknown>) => {
        calls.push({ envelopeId, payload });
      },
    };
  }

  function storedResponseUrls(): number {
    // The table is created on the first stored URL: a refused command never creates it.
    const table = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'slack_interaction_response_urls'")
      .get();
    if (!table) return 0;
    return (getDb().prepare("SELECT COUNT(*) AS count FROM slack_interaction_response_urls").get() as { count: number })
      .count;
  }

  it("acks a command with nothing and publishes it for the daemon without a token or a URL", async () => {
    const { service, published, prompts } = commandService();
    const { calls, ack } = acks();

    const result = await service.handleEnvelope(commandEnvelope("env-cmd-status"), ack);

    expect(result).toBe("processed");
    expect(calls).toEqual([{ envelopeId: "env-cmd-status", payload: undefined }]);
    expect(published).toHaveLength(1);
    expect(published[0]?.topic).toBe("ravi.inbound.command");
    expect(published[0]?.payload).toMatchObject({
      provider: "slack",
      source: "slack.socket_mode",
      accountId: ACCOUNT,
      routeAccountId: ACCOUNT,
      instanceId: INSTANCE,
      envelopeId: "env-cmd-status",
      apiAppId: "A0RAVI",
      teamId: "T1",
      channelId: "D0CHAT",
      userId: "U0PERSON",
      command: "/ravi",
      text: "status",
      triggerId: "trigger-1",
      responseUrlId: expect.any(String),
      receivedAt: expect.any(Number),
    });
    expect(published[0]?.payload.ackedWithHelp).toBeUndefined();
    const wire = JSON.stringify(published[0]?.payload);
    expect(wire).not.toContain("hooks.slack.com");
    expect(wire).not.toContain("legacy-verification-token");
    expect(wire).not.toContain("slash-secret");
    expect(wire).not.toContain("someone");
    // The URL is kept only behind its id.
    expect(storedResponseUrls()).toBe(1);
    // Never an agent prompt, never the durable inbox.
    expect(prompts).toHaveLength(0);
    expect(getSlackInboundEnvelope(INSTANCE, "env-cmd-status")).toBeFalsy();
  });

  it("answers help inside the ack and tells the daemon it already did", async () => {
    const { service, published } = commandService();
    const { calls, ack } = acks();

    await service.handleEnvelope(commandEnvelope("env-cmd-help", { text: "" }), ack);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload).toMatchObject({ response_type: "ephemeral" });
    expect(String(calls[0]?.payload?.text)).toContain("/ravi status");
    expect(String(calls[0]?.payload?.text)).toContain("/ravi stop");
    expect(published[0]?.payload).toMatchObject({ ackedWithHelp: true, text: "" });
  });

  it("names a word that is neither a control nor a possible command name, and the command as it was typed", async () => {
    const { service } = commandService();
    const { calls, ack } = acks();

    // `dance` could be a command of the agent: that is asked of the route's agent, not answered here.
    await service.handleEnvelope(commandEnvelope("env-cmd-unknown", { command: "/hana", text: "dance_now" }), ack);

    expect(String(calls[0]?.payload?.text)).toContain("I don't know `dance_now`");
    expect(String(calls[0]?.payload?.text)).toContain("/hana status");
  });

  it("leaves the ack empty and lets the daemon answer when Slack takes no payload in the ack", async () => {
    const { service, published } = commandService();
    const { calls, ack } = acks();

    await service.handleEnvelope(
      commandEnvelope("env-cmd-nopayload", { text: "help" }, { accepts_response_payload: false }),
      ack,
    );

    expect(calls).toEqual([{ envelopeId: "env-cmd-nopayload", payload: undefined }]);
    expect(published).toHaveLength(1);
    expect(published[0]?.payload.ackedWithHelp).toBeUndefined();
    expect(published[0]?.payload.responseUrlId).toEqual(expect.any(String));
  });

  it("drops a command from another workspace, even though the socket carries it", async () => {
    const { service, published } = commandService();
    const { calls, ack } = acks();

    const result = await service.handleEnvelope(commandEnvelope("env-cmd-otherteam", { team_id: "T2" }), ack);

    expect(result).toBe("ignored");
    expect(calls).toHaveLength(1);
    expect(published).toHaveLength(0);
    expect(storedResponseUrls()).toBe(0);
  });

  it("drops a command it cannot tie to its own workspace", async () => {
    const { service, published } = commandService({ authTest: async () => ({ ok: false }) });

    const result = await service.handleEnvelope(commandEnvelope("env-cmd-noauth"), acks().ack);

    expect(result).toBe("ignored");
    expect(published).toHaveLength(0);
    expect(storedResponseUrls()).toBe(0);
  });

  it("pins the app of the connection: a later command from another app is dropped", async () => {
    const { service, published } = commandService();

    expect(await service.handleEnvelope(commandEnvelope("env-cmd-app-1"), acks().ack)).toBe("processed");
    expect(await service.handleEnvelope(commandEnvelope("env-cmd-app-2", { api_app_id: "A0OTHER" }), acks().ack)).toBe(
      "ignored",
    );
    expect(published).toHaveLength(1);
  });

  it("does not publish the same envelope twice", async () => {
    const { service, published } = commandService();

    expect(await service.handleEnvelope(commandEnvelope("env-cmd-dup"), acks().ack)).toBe("processed");
    expect(await service.handleEnvelope(commandEnvelope("env-cmd-dup"), acks().ack)).toBe("duplicate");
    expect(published).toHaveLength(1);
  });

  it("refuses to run what nobody could be told about: no usable response URL", async () => {
    const { service, published } = commandService();

    const withoutUrl = await service.handleEnvelope(
      commandEnvelope("env-cmd-nourl", { response_url: undefined }),
      acks().ack,
    );
    const foreignUrl = await service.handleEnvelope(
      commandEnvelope("env-cmd-badurl", { response_url: "https://evil.example/actions/x" }),
      acks().ack,
    );

    expect(withoutUrl).toBe("ignored");
    expect(foreignUrl).toBe("ignored");
    expect(published).toHaveLength(0);
  });

  it("acks and ignores a payload it cannot read", async () => {
    const { service, published } = commandService();
    const { calls, ack } = acks();

    const result = await service.handleEnvelope(commandEnvelope("env-cmd-bad", { command: "ravi" }), ack);

    expect(result).toBe("ignored");
    expect(calls).toHaveLength(1);
    expect(published).toHaveLength(0);
  });

  it("takes the workspace-hosted response URL that Slack's Socket Mode example shows", async () => {
    const { service, published } = commandService();
    // From docs.slack.dev/apis/events-api/using-socket-mode: the handle lives on the workspace host.
    const workspaceUrl = "https://rilke.slack.com/commands/T0SNL8S4S/37053613554/YMB2ZESDLNjNLqSFZ1quhNAh";

    const result = await service.handleEnvelope(
      commandEnvelope("env-cmd-workspace-host", { response_url: workspaceUrl }),
      acks().ack,
    );

    expect(result).toBe("processed");
    expect(published).toHaveLength(1);
    expect(published[0]?.payload.responseUrlId).toEqual(expect.any(String));
    expect(JSON.stringify(published[0]?.payload)).not.toContain("rilke.slack.com");
  });

  it("keeps a command's envelope id for the retry window, whatever else arrives", async () => {
    const { service, published } = commandService();

    expect(await service.handleEnvelope(commandEnvelope("env-cmd-first", { text: "help" }), acks().ack)).toBe(
      "processed",
    );
    // More unrelated command envelopes than the interaction cache holds (1,000).
    for (let index = 0; index < 1_005; index += 1) {
      await service.handleEnvelope(commandEnvelope(`env-cmd-other-${index}`, { text: "help" }), acks().ack);
    }

    expect(await service.handleEnvelope(commandEnvelope("env-cmd-first", { text: "help" }), acks().ack)).toBe(
      "duplicate",
    );
    expect(published.filter((entry) => entry.payload.envelopeId === "env-cmd-first")).toHaveLength(1);
  });

  it("tells the person when the command could not be handed over, and never publishes it again", async () => {
    let attempts = 0;
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      posts.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch);
    try {
      const { service } = commandService({
        publish: async () => {
          attempts += 1;
          throw new Error("NATS connection is closed");
        },
      });

      const result = await service.handleEnvelope(commandEnvelope("env-cmd-nopublish"), acks().ack);

      expect(result).toBe("ignored");
      expect(attempts).toBe(1);
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url).toBe(RESPONSE_URL);
      expect(posts[0]?.body).toMatchObject({ response_type: "ephemeral" });
      expect(String(posts[0]?.body.text)).toContain("nothing ran");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("stamps a command when it arrives, not after the awaits that follow the ack", async () => {
    let clock = 1_800_000_000_000;
    const { service, published } = commandService({ now: () => clock });
    const slowAck = async () => {
      // The process stalls for two minutes between the ack and the publication.
      clock += 120_000;
    };

    await service.handleEnvelope(commandEnvelope("env-cmd-stamp"), slowAck);

    expect(published[0]?.payload.receivedAt).toBe(1_800_000_000_000);
  });
});

describe("Responder on a decision card", () => {
  let decisionState: string | null = null;
  beforeEach(async () => {
    decisionState = await createIsolatedRaviState("ravi-socket-decision-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(decisionState);
    decisionState = null;
  });

  function decisionService(opened: unknown[], published: unknown[]) {
    return new SlackSocketModeService({
      accountId: "slack-decision-answer",
      appToken: "xapp-fixture",
      botToken: "xoxb-fixture",
      webClient: {
        viewsOpen: async (input: unknown) => {
          opened.push(input);
          return { ok: true, view: { id: "V-opened" } };
        },
      } as unknown as SlackWebApiClient,
      publishInteraction: async (...args) => {
        published.push(args);
      },
      publishPrompt: async (...args) => {
        published.push(args);
      },
      getRouterConfig: () => {
        throw new Error("A decision form must not enter routing");
      },
    });
  }

  it("acknowledges a private decision action without a matching receipt and never starts a turn", async () => {
    const opened: unknown[] = [];
    const published: unknown[] = [];
    const acks: string[] = [];
    const result = await decisionService(opened, published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-private-decision",
        payload: {
          type: "block_actions",
          trigger_id: "trigger-private",
          user: { id: "UOWNER" },
          container: { type: "message", channel_id: "C123", message_ts: "1713000000.000102" },
          actions: [
            { type: "button", action_id: "ravi_private_decision_1", value: "12345678-1234-1234-1234-123456789012:one" },
          ],
        },
      },
      (id) => {
        acks.push(id);
      },
    );
    expect(result).toBe("processed");
    expect(acks).toEqual(["env-private-decision"]);
    expect(opened).toEqual([]);
    expect(published).toEqual([]);
  });

  it("handles Responder in the runner and publishes nothing; a card that is not a real decision opens no form", async () => {
    const opened: unknown[] = [];
    const published: unknown[] = [];
    const acks: string[] = [];
    const result = await decisionService(opened, published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-decision-open",
        payload: {
          type: "block_actions",
          trigger_id: "trigger-decision",
          user: { id: "UOWNER" },
          channel: { id: "C123" },
          container: { type: "message", channel_id: "C123", message_ts: "1713000000.000100" },
          message: { ts: "1713000000.000100" },
          actions: [{ type: "button", action_id: "ravi_decision_answer", value: "dec_abc123:2" }],
        },
      },
      (id) => {
        acks.push(id);
      },
    );
    expect(result).toBe("processed");
    expect(acks).toEqual(["env-decision-open"]);
    expect(published).toEqual([]);
    const view = (opened[0] as { triggerId: string; view: Record<string, unknown> }).view;
    expect((opened[0] as { triggerId: string }).triggerId).toBe("trigger-decision");
    // No such decision here: an explanation, never the answer form.
    expect(view.callback_id).toBeUndefined();
    expect(view.submit).toBeUndefined();
  });

  it("handles an option button in the runner: a card that is not a real decision opens no form and publishes nothing raw", async () => {
    const opened: unknown[] = [];
    const published: unknown[] = [];
    const acks: string[] = [];
    const result = await decisionService(opened, published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-decision-option",
        payload: {
          type: "block_actions",
          trigger_id: "trigger-option",
          user: { id: "UOWNER" },
          channel: { id: "C123" },
          container: { type: "message", channel_id: "C123", message_ts: "1713000000.000100" },
          message: { ts: "1713000000.000100" },
          actions: [
            {
              type: "button",
              action_id: "ravi_decision_option_1_1",
              value: "dec_abc123:2:sonnet",
              action_ts: "1713000100.123456",
            },
          ],
        },
      },
      (id) => {
        acks.push(id);
      },
    );
    expect(result).toBe("processed");
    expect(acks).toEqual(["env-decision-option"]);
    // Not routed as a generic interaction, and no click recorded or published for a decision that does not exist.
    expect(published).toEqual([]);
    const view = (opened[0] as { triggerId: string; view: Record<string, unknown> }).view;
    expect((opened[0] as { triggerId: string }).triggerId).toBe("trigger-option");
    expect(view.callback_id).toBeUndefined();
  });

  it("keeps an empty answer's form open with an error and publishes nothing", async () => {
    const published: unknown[] = [];
    const acks: Array<{ id: string; payload?: Record<string, unknown> }> = [];
    await decisionService([], published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-decision-empty",
        payload: {
          type: "view_submission",
          user: { id: "UOWNER" },
          view: {
            id: "V-opened",
            callback_id: "ravi_decision_answer_submit",
            private_metadata: '{"d":"dec_abc123","r":2,"c":"C123","t":"1713000000.000100"}',
            state: { values: { ravi_decision_answer_text: { answer: { value: "  " } } } },
          },
        },
      },
      (id, payload) => {
        acks.push({ id, payload });
      },
    );
    expect(published).toEqual([]);
    expect(acks).toEqual([
      {
        id: "env-decision-empty",
        payload: { response_action: "errors", errors: { ravi_decision_answer_text: "Escreva a resposta." } },
      },
    ]);
  });

  it("never publishes another form's private metadata", async () => {
    const published: unknown[] = [];
    await decisionService([], published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-other-form",
        payload: {
          type: "view_submission",
          user: { id: "UOWNER" },
          view: {
            id: "V-other",
            callback_id: "some_other_form",
            private_metadata: "secret-pointer",
            state: { values: {} },
          },
        },
      },
      () => {},
    );
    const payload = (published[0] as [string, Record<string, unknown>])[1];
    expect(payload.viewCallbackId).toBe("some_other_form");
    expect("viewPrivateMetadata" in payload).toBe(false);
    expect(JSON.stringify(payload)).not.toContain("secret-pointer");
  });

  it("publishes a well-formed submission with its pointer for the daemon to check", async () => {
    const opened: unknown[] = [];
    const published: unknown[] = [];
    await decisionService(opened, published).handleEnvelope(
      {
        type: "interactive",
        envelope_id: "env-decision-submit",
        payload: {
          type: "view_submission",
          user: { id: "UOWNER" },
          view: {
            id: "V-opened",
            callback_id: "ravi_decision_answer_submit",
            private_metadata: '{"d":"dec_abc123","r":2,"c":"C123","t":"1713000000.000100"}',
            state: { values: { ravi_decision_answer_text: { answer: { value: "sonnet" } } } },
          },
        },
      },
      () => {},
    );
    expect(opened).toEqual([]);
    expect(published[0]).toEqual([
      "ravi.inbound.interaction",
      expect.objectContaining({
        interactionType: "view_submission",
        userId: "UOWNER",
        viewId: "V-opened",
        viewCallbackId: "ravi_decision_answer_submit",
        viewPrivateMetadata: '{"d":"dec_abc123","r":2,"c":"C123","t":"1713000000.000100"}',
      }),
    ]);
  });
});

it("never turns a caption into a work control when no file could be processed", async () => {
  const { slackWorkControl } = await import("./socket-mode.js");
  const message = { text: "!pause", senderKind: "user" as const, files: [{ id: "unavailable" }] };
  expect(slackWorkControl(message, false, false)).toEqual({});
  expect(slackWorkControl({ ...message, files: [] }, false, false)).toEqual({ _workControl: "!pause" });
});
