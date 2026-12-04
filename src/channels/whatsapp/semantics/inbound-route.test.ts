import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { nats } from "../../../nats.js";
import {
  attachChatToSession,
  findSessionByAttachedChat,
  getOrCreateSession,
  listSessionSubscriptions,
} from "../../../router/index.js";
import { applyChannelAccountConfigs } from "../../../router/config.js";
import { addContactTag, createContact } from "../../../contacts.js";
import { dbGetMessageMeta, dbSetSetting, dbUpsertChat, getDb, type ChannelConfig } from "../../../router/router-db.js";
import { NO_OWNER_CLOSE_DM_SETTING, NO_OWNER_SINCE_SETTING } from "../../../permissions/source/no-owner.js";
import { listRecentSessionEventsByType } from "../../../session-trace/session-trace-db.js";
import type { RouterConfig } from "../../../router/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../../test/ravi-state.js";
import { type InboundRouteInput, resolveInboundRoute, saveInboundMessageMeta } from "./inbound-route.js";

const PEER = "5511988887777";
const CHAT_JID = `${PEER}@s.whatsapp.net`;
const GROUP_JID = "120363000000000001@g.us";

let stateDir: string | null = null;
let emitSpy: ReturnType<typeof spyOn<typeof nats, "emit">> | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-inbound-route-");
  emitSpy = spyOn(nats, "emit").mockResolvedValue(undefined as never);
});

afterEach(async () => {
  emitSpy?.mockRestore();
  emitSpy = null;
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const config = (overrides: Partial<RouterConfig> = {}): RouterConfig => ({
  agents: { main: { id: "main", cwd: "/tmp/main", dmScope: "per-peer" } },
  routes: [],
  defaultAgent: "main",
  defaultDmScope: "per-peer",
  accountAgents: { acc: "main" },
  instanceToAccount: { "instance-1": "acc" },
  instances: {},
  ...overrides,
});

function seedChat(): string {
  return dbUpsertChat({
    channel: "whatsapp",
    instanceId: "acc",
    platformChatId: CHAT_JID,
    chatType: "dm",
    title: "peer",
    rawProvenance: { source: "test" },
    seenAt: 1_713_000_000_000,
  }).id;
}

function input(overrides: Partial<InboundRouteInput> = {}): InboundRouteInput {
  return {
    routerConfig: config(),
    event: {
      id: "evt-1",
      subject: "message.received.whatsapp-baileys.instance-1",
      type: "message.received",
      timestamp: 1,
    },
    channelType: "whatsapp-baileys",
    instanceId: "instance-1",
    sessionChannel: "whatsapp",
    effectiveAccountId: "acc",
    chatJid: CHAT_JID,
    canonicalChatId: "chat_1",
    isGroup: false,
    sessionGroupId: undefined,
    threadId: undefined,
    peerKind: undefined,
    routePhone: PEER,
    routePhoneAliases: undefined,
    senderPhone: PEER,
    resolvedSenderPhone: PEER,
    externalId: "m-1",
    contentType: "text",
    contentPreview: "oi",
    rawPayload: { pushName: "Alice" },
    msgTs: 1_713_000_000_000,
    providerSelfEcho: false,
    actor: {
      metadata: { canonicalChatId: "chat_1", actorType: "contact", contactId: "contact_1" },
      type: "contact",
      agentId: undefined,
      contactId: "contact_1",
      platformIdentityId: "pi_1",
      rawSenderId: PEER,
      normalizedSenderId: PEER,
    },
    editedMessageId: null,
    timing: { pluginReceivedAtMs: null, handlerStartedAt: 1, consumerLagMs: null },
    ...overrides,
  };
}

describe("resolveInboundRoute: no route", () => {
  const unrouted = () => config({ accountAgents: {} });

  it("holds the sender as pending and announces it once", () => {
    const first = resolveInboundRoute(input({ routerConfig: unrouted() }));
    expect(first).toEqual({ kind: "pending", isNew: true });
    expect(emitSpy?.mock.calls.map((call) => call[0])).toEqual(["ravi.contacts.pending"]);

    const second = resolveInboundRoute(input({ routerConfig: unrouted() }));
    expect(second).toEqual({ kind: "pending", isNew: false });
    expect(emitSpy?.mock.calls).toHaveLength(1);
  });

  it("holds a group as a pending chat and announces the chat topic and the deprecated contact topic", () => {
    const outcome = resolveInboundRoute(
      input({ routerConfig: unrouted(), isGroup: true, chatJid: GROUP_JID, sessionGroupId: "120363000000000001" }),
    );
    expect(outcome).toEqual({ kind: "pending", isNew: true });
    expect(emitSpy?.mock.calls.map((call) => call[0])).toEqual(["ravi.chats.pending", "ravi.contacts.pending"]);
  });
});

describe("resolveInboundRoute: routed", () => {
  it("commits the session, subscribes the chat to it and returns the resolved route", () => {
    const chatId = seedChat();
    const outcome = resolveInboundRoute(input({ canonicalChatId: chatId }));
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.agentMode).toBe("active");
    const subscriptions = listSessionSubscriptions(outcome.resolved.sessionKey);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      chatId,
      role: "primary",
      attachedByType: "system",
      attachedReason: "inbound-route",
    });
  });
});

describe("resolveInboundRoute: an account with no instance, configured on its channel line", () => {
  const line = (account: Record<string, unknown>): ChannelConfig => ({
    name: "acc",
    provider: "whatsapp",
    mode: "active",
    defaults: { account },
    createdAt: 1,
    updatedAt: 1,
  });
  const nativeConfig = (account: Record<string, unknown>): RouterConfig => {
    const instances: RouterConfig["instances"] = {};
    const accountAgents: Record<string, string> = {};
    applyChannelAccountConfigs(instances, accountAgents, [line(account)]);
    return config({ instances, accountAgents });
  };

  it("routes a DM to the line's default agent, with no instance row and no route", () => {
    const chatId = seedChat();
    const outcome = resolveInboundRoute(
      input({ canonicalChatId: chatId, routerConfig: nativeConfig({ agent: "main", dmPolicy: "open" }) }),
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.resolved.agent.id).toBe("main");
  });

  it("applies the line's dmPolicy and groupPolicy", () => {
    expect(resolveInboundRoute(input({ routerConfig: nativeConfig({ agent: "main", dmPolicy: "closed" }) }))).toEqual({
      kind: "ignored",
      reason: "dm_closed",
    });
    expect(
      resolveInboundRoute(
        input({
          routerConfig: nativeConfig({ agent: "main", groupPolicy: "closed" }),
          isGroup: true,
          chatJid: GROUP_JID,
          sessionGroupId: "120363000000000001",
        }),
      ),
    ).toEqual({ kind: "ignored", reason: "group_closed" });
  });
});

describe("resolveInboundRoute: chat subscriptions", () => {
  it("makes the first chat of a session its primary and a second chat an input", () => {
    const first = seedChat();
    const second = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "acc",
      platformChatId: "5511977776666@s.whatsapp.net",
      chatType: "dm",
      title: "other",
      rawProvenance: { source: "test" },
      seenAt: 1_713_000_000_000,
    }).id;
    const sharedRoute = config({
      routes: [{ pattern: "*", accountId: "acc", agent: "main", session: "shared-room" }],
    });

    const a = resolveInboundRoute(input({ routerConfig: sharedRoute, canonicalChatId: first }));
    const b = resolveInboundRoute(input({ routerConfig: sharedRoute, canonicalChatId: second }));
    expect(a.kind === "routed" && b.kind === "routed" && a.resolved.sessionKey === b.resolved.sessionKey).toBe(true);
    if (a.kind !== "routed") return;
    const roles = Object.fromEntries(listSessionSubscriptions(a.resolved.sessionKey).map((s) => [s.chatId, s.role]));
    expect(roles).toEqual({ [first]: "primary", [second]: "input" });
  });
});

describe("resolveInboundRoute: subscription precedence", () => {
  const subscriptionKey = "agent:main:legacy-room";

  function subscribeChatTo(chatId: string) {
    getOrCreateSession(subscriptionKey, "main", "/tmp/main", {
      name: "legacy-room",
      channel: "whatsapp",
      accountId: "acc",
    });
    attachChatToSession({
      sessionKey: subscriptionKey,
      chatId,
      role: "primary",
      attachedByType: "system",
      attachedReason: "test",
      setOutputTarget: true,
    });
  }

  it("sends the message to the session the chat is subscribed to", () => {
    const chatId = seedChat();
    subscribeChatTo(chatId);
    const outcome = resolveInboundRoute(input({ canonicalChatId: chatId }));
    expect(outcome.kind === "routed" && outcome.resolved.sessionKey).toBe(subscriptionKey);
  });

  it("ignores a subscription whose session lives on another instance and keeps the route's session", () => {
    const chatId = seedChat();
    subscribeChatTo(chatId);
    getDb().prepare("UPDATE sessions SET account_id = ? WHERE session_key = ?").run("other-account", subscriptionKey);

    const outcome = resolveInboundRoute(input({ canonicalChatId: chatId }));
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.resolved.sessionKey).not.toBe(subscriptionKey);
    // The foreign subscription is left alone: the chat is not rebound across instances.
    expect(findSessionByAttachedChat(chatId)?.sessionKey).toBe(subscriptionKey);
  });
});

describe("saveInboundMessageMeta", () => {
  const actorMetadata = { canonicalChatId: "chat_1", actorType: "contact", contactId: "contact_1" };

  it("saves the actor under the provider message id, with the extra media fields", () => {
    saveInboundMessageMeta({
      externalId: "m-9",
      chatJid: CHAT_JID,
      actorMetadata,
      extra: { mediaPath: "/tmp/x.jpg", mediaType: "image" },
    });
    expect(dbGetMessageMeta("m-9")).toMatchObject({
      messageId: "m-9",
      chatId: CHAT_JID,
      canonicalChatId: "chat_1",
      contactId: "contact_1",
      mediaPath: "/tmp/x.jpg",
      mediaType: "image",
    });
  });

  it("saves nothing without a provider message id or a chat", () => {
    saveInboundMessageMeta({ externalId: undefined, chatJid: CHAT_JID, actorMetadata });
    saveInboundMessageMeta({ externalId: "m-10", chatJid: "", actorMetadata });
    expect(dbGetMessageMeta("m-10")).toBeNull();
  });
});

describe("resolveInboundRoute: owner DM close (an installation with no owner after the grace period)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const sharedSession = () =>
    config({ defaultDmScope: "main", agents: { main: { id: "main", cwd: "/tmp/main", dmScope: "main" } } });

  function pastGrace() {
    dbSetSetting(NO_OWNER_SINCE_SETTING, String(Date.now() - 30 * DAY));
  }

  function rejections() {
    return listRecentSessionEventsByType("agent:main:main", "route.rejected");
  }

  it("holds a stranger with the switch on and the grace over: the result and the trace carry the cause (NO_OWNER)", () => {
    dbSetSetting(NO_OWNER_CLOSE_DM_SETTING, "on");
    pastGrace();

    const outcome = resolveInboundRoute(input({ routerConfig: sharedSession() }));

    expect(outcome).toEqual({ kind: "ignored", reason: "dm_no_owner_closed" });
    expect(rejections().map((event) => event.payloadJson)).toEqual([
      expect.objectContaining({ reason: "dm_no_owner_closed", code: "NO_OWNER", senderPhone: PEER }),
    ]);
    // The sender waits as a pending contact for review, like any other held DM.
    expect(emitSpy?.mock.calls.map((call) => call[0])).toContain("ravi.contacts.pending");
  });

  it("delivers the same DM with the switch off (nothing closes)", () => {
    pastGrace();

    const outcome = resolveInboundRoute(input({ routerConfig: sharedSession() }));

    expect(outcome.kind).toBe("routed");
    expect(rejections()).toEqual([]);
  });

  it("delivers a DM inside the grace period even with the switch on, and never starts the clock on the message path", () => {
    dbSetSetting(NO_OWNER_CLOSE_DM_SETTING, "on");

    const outcome = resolveInboundRoute(input({ routerConfig: sharedSession() }));

    expect(outcome.kind).toBe("routed");
    expect(getDb().prepare("SELECT value FROM settings WHERE key = ?").get(NO_OWNER_SINCE_SETTING)).toBeNull();
  });

  it("delivers the owner's DM, and holds a colleague with the generic cause once an owner exists", () => {
    dbSetSetting(NO_OWNER_CLOSE_DM_SETTING, "on");
    pastGrace();
    const owner = createContact({ phone: "5511900000009", name: "Owner", status: "allowed" });
    addContactTag(owner.phone, "permission-owner");
    const ownerActor = { ...input().actor, contactId: owner.id };

    expect(resolveInboundRoute(input({ routerConfig: sharedSession(), actor: ownerActor })).kind).toBe("routed");
    expect(resolveInboundRoute(input({ routerConfig: sharedSession() }))).toEqual({
      kind: "ignored",
      reason: "dm_owner_session_non_owner",
    });
  });
});
