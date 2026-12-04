// The golden of the authority a RELAYED turn is issued (an inform, answer or handoff queued after a caller's turn):
// capabilities and metadata, taken from the code as it is (PR 1b-0b of the permission source) and kept byte for byte by
// the change that moves the relay-caller derivation behind the source. A byte of difference is a change of the power a
// relayed turn runs with: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the authority itself): UPDATE_GOLDEN=1 bun test <this file>.
import "../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContact, removeContactTag } from "../contacts.js";
import { runApprovedBreakGlassGrant } from "../permissions/break-glass.js";
import { dbDeleteContactChatGrant, dbEnsureContactChatGrant } from "../permissions/contact-chat-grants.js";
import { dbCreateAgent, dbUpdateAgent, dbUpsertChat, dbGetContext, type ChatRecord } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import type { AgentConfig } from "../router/index.js";
import { dbCreateTagDefinition } from "../tags/index.js";
import type { TaskRuntimeResolution } from "../tasks/types.js";
import {
  cleanupIsolatedRaviState,
  clearInheritedRuntimeContextEnv,
  createIsolatedRaviState,
} from "../test/ravi-state.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildRuntimeRequestContext } from "./runtime-request-context.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "turn-authority-relay.golden.json");

const agent: AgentConfig = { id: "relay-golden-agent", cwd: "/tmp/relay-golden-agent" };
const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};

let stateDir: string | null = null;
let restoreEnv: (() => void) | null = null;

function groupChat(platformChatId: string, title: string): ChatRecord {
  return dbUpsertChat({ channel: "whatsapp", instanceId: "main", platformChatId, chatType: "group", title });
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
    prompt: "golden caller turn",
    source,
    context: {
      channelId: chat.channel,
      channelName: chat.channel,
      accountId: chat.instanceId,
      instanceId: chat.instanceId,
      chatId: chat.platformChatId,
      canonicalChatId: chat.id,
      messageId: "msg_relay_golden",
      senderId: contactId,
      senderName: "Golden Sender",
      isGroup: true,
      groupName: chat.title,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  };
}

/** The turn of a person: the caller a relay is queued after. */
function callerTurn(contactId: string, chat: ChatRecord) {
  const prompt = promptInChat(contactId, chat);
  const key = `agent:${agent.id}:chat:${chat.id}:${contactId}`;
  const name = `caller-${chat.id}-${contactId}`;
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
  }).runtimeContext;
}

/** The relayed turn queued after `caller`: an inform from the caller's session. */
function relayAfter(caller: { contextId: string; sessionKey?: string; sessionName?: string }, kind = "inform") {
  const name = `relay-${caller.contextId}`;
  const key = `agent:${agent.id}:relay:${caller.contextId}`;
  getOrCreateSession(key, agent.id, agent.cwd, { name });
  return buildRuntimeRequestContext({
    dbSessionKey: key,
    sessionName: name,
    sessionCwd: agent.cwd,
    agent,
    prompt: {
      prompt: "[System] Inform: complete the queued request",
      _turnOrigin: buildSessionRelayTurnOrigin(kind as "inform", {
        agentId: agent.id,
        sessionKey: caller.sessionKey,
        sessionName: caller.sessionName,
        contextId: caller.contextId,
      }),
    },
    runtimeProviderId: "codex",
    model: "gpt-5",
    runtimeResolution,
  }).runtimeContext;
}

interface Issued {
  readonly capabilities: readonly { permission: string; objectType: string; objectId: string; source?: string }[];
  readonly metadata: unknown;
}

function snapshot(
  context: {
    capabilities: readonly { permission: string; objectType: string; objectId: string; source?: string }[];
    metadata?: unknown;
  },
  names: Record<string, string>,
): Issued {
  const capabilities = context.capabilities
    .map((c) => ({ permission: c.permission, objectType: c.objectType, objectId: c.objectId, source: c.source }))
    .sort((a, b) =>
      `${a.permission}:${a.objectType}:${a.objectId}:${a.source}`.localeCompare(
        `${b.permission}:${b.objectType}:${b.objectId}:${b.source}`,
      ),
    );
  let text = JSON.stringify({ capabilities, metadata: context.metadata ?? null }, (_k, v) =>
    v === undefined ? null : v,
  );
  for (const [id, label] of Object.entries(names).sort((a, b) => b[0].length - a[0].length)) {
    text = text.split(id).join(`<${label}>`);
  }
  return JSON.parse(text) as Issued;
}

describe("the authority a relayed turn is issued (golden)", () => {
  beforeEach(async () => {
    restoreEnv = clearInheritedRuntimeContextEnv();
    stateDir = await createIsolatedRaviState("ravi-turn-authority-relay-golden-");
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
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    restoreEnv?.();
    restoreEnv = null;
  });

  it("matches the golden for every relay fixture", () => {
    const results: Record<string, Issued> = {};

    {
      const chat = groupChat("120363400000008001@g.us", "Ungoverned");
      const ana = createContact({ phone: "5511900008001", name: "Ana", status: "allowed" });
      const caller = callerTurn(ana.id, chat);
      results["relay-of-a-person-in-an-ungoverned-chat"] = snapshot(relayAfter(caller), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
    }
    {
      const chat = groupChat("120363400000008002@g.us", "Governed");
      const ana = createContact({ phone: "5511900008002", name: "Ana", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: ana.id,
        profileSlug: "permission-image",
        scopeType: "chat",
        scopeId: chat.id,
      });
      const caller = callerTurn(ana.id, chat);
      results["relay-of-a-person-with-a-profile-grant"] = snapshot(relayAfter(caller), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
      results["relay-answer-of-a-person-with-a-profile-grant"] = snapshot(relayAfter(caller, "answer"), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
    }
    {
      const chat = groupChat("120363400000008003@g.us", "Full access chat grant");
      const ana = createContact({ phone: "5511900008003", name: "Ana", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: ana.id,
        profileSlug: "permission-full-access",
        scopeType: "chat",
        scopeId: chat.id,
      });
      const caller = callerTurn(ana.id, chat);
      results["relay-of-a-person-with-a-full-access-chat-grant"] = snapshot(relayAfter(caller), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
    }
    {
      const chat = groupChat("120363400000008004@g.us", "Owner");
      const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
        createContact({ phone: "5511900008004", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
      );
      const caller = callerTurn(owner.id, chat);
      results["relay-of-the-installation-owner"] = snapshot(relayAfter(caller), {
        [owner.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
      // The owner is narrowed in the chat after the relay was queued: the owner authority is withdrawn.
      dbCreateTagDefinition({
        slug: "permission-no-shell-owner",
        label: "No shell",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["deny_execute:executable:*"] } },
      });
      dbEnsureContactChatGrant({
        contactId: owner.id,
        profileSlug: "permission-no-shell-owner",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["relay-of-the-owner-narrowed-in-the-chat-after-queueing"] = snapshot(relayAfter(caller), {
        [owner.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
      dbDeleteContactChatGrant({
        contactId: owner.id,
        profileSlug: "permission-no-shell-owner",
        scopeType: "chat",
        scopeId: chat.id,
      });
      removeContactTag("5511900008004", "permission-owner");
      results["relay-of-the-owner-untagged-after-queueing"] = snapshot(relayAfter(caller), {
        [owner.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
    }
    {
      const chat = groupChat("120363400000008005@g.us", "Full access agent");
      runApprovedBreakGlassGrant("test: full-access agent fixture", () =>
        dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } }),
      );
      const ana = createContact({ phone: "5511900008005", name: "Ana", status: "allowed" });
      const caller = callerTurn(ana.id, chat);
      results["relay-of-a-person-under-a-full-access-agent-break-glass-withheld"] = snapshot(relayAfter(caller), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [caller.contextId]: "caller-context",
      });
    }
    {
      const chat = groupChat("120363400000008006@g.us", "Missing caller");
      const ana = createContact({ phone: "5511900008006", name: "Ana", status: "allowed" });
      const caller = callerTurn(ana.id, chat);
      expect(dbGetContext(caller.contextId)).toBeTruthy();
      // A caller the store no longer knows lends nothing.
      results["relay-of-a-caller-the-store-lost"] = snapshot(
        relayAfter({
          contextId: "ctx_gone_for_the_golden",
          sessionKey: caller.sessionKey,
          sessionName: caller.sessionName,
        }),
        { [ana.id]: "contact", [chat.id]: "chat", ctx_gone_for_the_golden: "caller-context" },
      );
    }

    const text = `${JSON.stringify(results, null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });
});
