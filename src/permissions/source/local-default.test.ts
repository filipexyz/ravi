// Registers who counts as the owner for a contact status write: these tests block contacts as the local operator.
import "./owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { blockContact, createContact } from "../../contacts.js";
import { runApprovedBreakGlassGrant } from "../break-glass.js";
import { dbEnsureContactChatGrant } from "../contact-chat-grants.js";
import { buildRuntimeRequestContext } from "../../runtime/runtime-request-context.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateAgent, dbUpdateAgent, dbUpsertChat, type ChatRecord } from "../../router/router-db.js";
import { getOrCreateSession } from "../../router/sessions.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import type { AgentConfig } from "../../router/index.js";
import type { TaskRuntimeResolution } from "../../tasks/types.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { canonicalCapabilityKeys, capabilitySetHash } from "./canonical.js";
import { getLocalPermissionSource, resetLocalPermissionSourceForTests } from "./local-default.js";

let stateDir: string | null = null;

const agent: AgentConfig = { id: "perm-source-agent", cwd: "/tmp/perm-source-agent" };
const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};

function groupChat(platformChatId: string): ChatRecord {
  return dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId,
    chatType: "group",
    title: platformChatId,
  });
}

function promptInChat(contactId: string, chat: ChatRecord): RuntimeLaunchPrompt {
  const source = {
    channel: chat.channel,
    accountId: chat.instanceId,
    instanceId: chat.instanceId,
    chatId: chat.platformChatId,
    canonicalChatId: chat.id,
    actorType: "contact" as const,
    contactId,
  };
  return {
    prompt: "permission source turn",
    source,
    context: {
      channelId: chat.channel,
      channelName: chat.channel,
      accountId: chat.instanceId,
      instanceId: chat.instanceId,
      chatId: chat.platformChatId,
      canonicalChatId: chat.id,
      messageId: `msg_${contactId}_${chat.id}`,
      senderId: contactId,
      senderName: contactId,
      isGroup: true,
      groupName: chat.title,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  };
}

/** What a live turn of this contact in this chat is issued today: the oracle the local source must equal. */
function liveTurnCapabilities(contactId: string, chat: ChatRecord) {
  const prompt = promptInChat(contactId, chat);
  const key = `agent:${agent.id}:chat:${chat.id}:${contactId}`;
  const name = `perm-source-${chat.id}-${contactId}`;
  getOrCreateSession(key, agent.id, agent.cwd, { name });
  return buildRuntimeRequestContext({
    dbSessionKey: key,
    sessionName: name,
    sessionCwd: agent.cwd,
    agent,
    prompt,
    runtimeProviderId: "codex",
    model: "gpt-5",
    runtimeResolution,
    resolvedSource: prompt.source,
  }).runtimeContext.capabilities;
}

describe("the default local permission source, against a live turn", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permission-source-local-test-");
    resetLocalPermissionSourceForTests();
    dbCreateAgent({ id: agent.id, cwd: agent.cwd });
    dbUpdateAgent(agent.id, {
      defaults: { runtimePermissions: { capabilities: ["mutate:image:generate", "execute:executable:curl"] } },
    });
    dbCreateTagDefinition({
      slug: "permission-image",
      label: "Image",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["mutate:image:generate", "mutate:mail:send"] } },
    });
  });

  afterEach(async () => {
    resetLocalPermissionSourceForTests();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function expectSameAsLiveTurn(contactId: string, chat: ChatRecord) {
    const decision = getLocalPermissionSource().decide({
      kind: "person-turn",
      agentId: agent.id,
      contactId,
      chatId: chat.id,
      channel: chat.channel,
      accountId: chat.instanceId,
    });
    const live = liveTurnCapabilities(contactId, chat);
    expect(canonicalCapabilityKeys(decision.capabilities)).toEqual(canonicalCapabilityKeys(live));
    expect(decision.hash).toBe(capabilitySetHash(live));
    return decision;
  }

  it("a person in a chat nobody governs gets what a live turn gets", () => {
    const chat = groupChat("120363400000001001@g.us");
    const ana = createContact({ phone: "5511900001001", name: "Ana", status: "allowed" });
    const decision = expectSameAsLiveTurn(ana.id, chat);
    expect(decision.kind).toBe("local");
    expect(decision.sources.length).toBeGreaterThan(0);
  });

  it("a person with a profile grant in a governed chat gets what a live turn gets, narrower than the agent", () => {
    const chat = groupChat("120363400000001002@g.us");
    const ana = createContact({ phone: "5511900001002", name: "Ana", status: "allowed" });
    dbEnsureContactChatGrant({
      contactId: ana.id,
      profileSlug: "permission-image",
      scopeType: "chat",
      scopeId: chat.id,
    });
    const decision = expectSameAsLiveTurn(ana.id, chat);
    expect(canonicalCapabilityKeys(decision.capabilities)).toContain("mutate:image:generate");
    expect(canonicalCapabilityKeys(decision.capabilities)).not.toContain("execute:executable:curl");
  });

  it("a person with no grant in a chat someone else governs gets what a live turn gets", () => {
    const chat = groupChat("120363400000001003@g.us");
    const ana = createContact({ phone: "5511900001003", name: "Ana", status: "allowed" });
    const bia = createContact({ phone: "5511900001004", name: "Bia", status: "allowed" });
    dbEnsureContactChatGrant({
      contactId: bia.id,
      profileSlug: "permission-image",
      scopeType: "chat",
      scopeId: chat.id,
    });
    expectSameAsLiveTurn(ana.id, chat);
  });

  it("a blocked contact gets what a live turn gets", () => {
    const chat = groupChat("120363400000001005@g.us");
    const ana = createContact({ phone: "5511900001005", name: "Ana", status: "allowed" });
    blockContact("5511900001005");
    expectSameAsLiveTurn(ana.id, chat);
  });

  it("an unknown contact id gets what a live turn gets", () => {
    const chat = groupChat("120363400000001006@g.us");
    expectSameAsLiveTurn("contact-that-does-not-exist", chat);
  });

  it("a person with no grant, with a full-access agent, gets what a live turn gets: the agent's power minus break-glass", () => {
    // Raising an agent to full-access is a break-glass write: made here the way an approved request makes it.
    runApprovedBreakGlassGrant("test: full-access agent fixture", () =>
      dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } }),
    );
    const chat = groupChat("120363400000001008@g.us");
    const ana = createContact({ phone: "5511900001008", name: "Ana", status: "allowed" });
    const decision = expectSameAsLiveTurn(ana.id, chat);
    const keys = canonicalCapabilityKeys(decision.capabilities);
    expect(keys).toContain("deny_admin:system:*");
    expect(keys).toContain("deny_execute:executable:*");
    // The wildcard is still in the list but held back by the deny entries, so the turn cannot use it.
    expect(canWithCapabilities([...decision.capabilities], "admin", "system", "*")).toBe(false);
    expect(canWithCapabilities([...decision.capabilities], "execute", "executable", "*")).toBe(false);
  });

  it("the installation owner gets what a live turn gets", () => {
    const chat = groupChat("120363400000001009@g.us");
    const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
      createContact({ phone: "5511900001009", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
    );
    expectSameAsLiveTurn(owner.id, chat);
  });

  it("is one shared instance until reset, and counts its reads", () => {
    const chat = groupChat("120363400000001007@g.us");
    const ana = createContact({ phone: "5511900001007", name: "Ana", status: "allowed" });
    const source = getLocalPermissionSource();
    expect(getLocalPermissionSource()).toBe(source);
    source.decide({ kind: "person-turn", agentId: agent.id, contactId: ana.id, chatId: chat.id });
    expect(source.status().reads).toBe(1);
    resetLocalPermissionSourceForTests();
    expect(getLocalPermissionSource().status().reads).toBe(0);
  });
});
