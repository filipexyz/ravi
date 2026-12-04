// The golden of the authority a direct human turn is issued: capabilities and metadata, taken from the code as it is
// (PR 1b-i of the permission source) and kept byte for byte by the change that sends the turn through the source. A
// byte of difference is a change of the power a person's turn runs with: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the authority itself): UPDATE_GOLDEN=1 bun test <this file>.
import "../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blockContact, createContact } from "../contacts.js";
import { runApprovedBreakGlassGrant } from "../permissions/break-glass.js";
import { dbEnsureContactChatGrant } from "../permissions/contact-chat-grants.js";
import { dbCreateAgent, dbUpdateAgent, dbUpsertChat, type ChatRecord } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import type { AgentConfig } from "../router/index.js";
import { dbCreateTagDefinition } from "../tags/index.js";
import { dbCreateTask, dbDispatchTask } from "../tasks/task-db.js";
import type { TaskRuntimeResolution } from "../tasks/types.js";
import {
  cleanupIsolatedRaviState,
  clearInheritedRuntimeContextEnv,
  createIsolatedRaviState,
} from "../test/ravi-state.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { capabilitySetHash } from "../permissions/source/canonical.js";
import { getLocalPermissionSource, resetLocalPermissionSourceForTests } from "../permissions/source/local-default.js";
import { summarizeTurnPermissionDecision } from "../permissions/source/turn-decision-trace.js";
import { buildRuntimeRequestContext } from "./runtime-request-context.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "turn-authority.golden.json");

const agent: AgentConfig = { id: "golden-agent", cwd: "/tmp/golden-agent" };
const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};

let stateDir: string | null = null;
let restoreEnv: (() => void) | null = null;

function groupChat(platformChatId: string, title: string): ChatRecord {
  return dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId,
    chatType: "group",
    title,
  });
}

function promptInChat(
  contactId: string,
  chat: ChatRecord,
  extra: Partial<RuntimeLaunchPrompt> = {},
): RuntimeLaunchPrompt {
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
    prompt: "golden turn",
    source,
    context: {
      channelId: chat.channel,
      channelName: chat.channel,
      accountId: chat.instanceId,
      instanceId: chat.instanceId,
      chatId: chat.platformChatId,
      canonicalChatId: chat.id,
      messageId: "msg_golden",
      senderId: contactId,
      senderName: "Golden Sender",
      isGroup: true,
      groupName: chat.title,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
    ...extra,
  };
}

interface Issued {
  readonly capabilities: readonly { permission: string; objectType: string; objectId: string; source?: string }[];
  readonly metadata: unknown;
}

/** The context a turn of this prompt is issued, with the ids this run invented replaced by their names. */
function issue(name: string, prompt: RuntimeLaunchPrompt, names: Record<string, string>): Issued {
  const sessionKey = `agent:${agent.id}:golden:${name}`;
  const sessionName = `golden-${name}`;
  getOrCreateSession(sessionKey, agent.id, agent.cwd, { name: sessionName });
  const { runtimeContext } = buildRuntimeRequestContext({
    dbSessionKey: sessionKey,
    sessionName,
    sessionCwd: agent.cwd,
    agent,
    prompt,
    runtimeProviderId: "codex",
    model: "gpt-5",
    runtimeResolution,
    resolvedSource: prompt.source,
  });
  const capabilities = runtimeContext.capabilities
    .map((c) => ({ permission: c.permission, objectType: c.objectType, objectId: c.objectId, source: c.source }))
    .sort((a, b) =>
      `${a.permission}:${a.objectType}:${a.objectId}:${a.source}`.localeCompare(
        `${b.permission}:${b.objectType}:${b.objectId}:${b.source}`,
      ),
    );
  return normalize({ capabilities, metadata: runtimeContext.metadata ?? null }, names) as Issued;
}

function normalize(value: unknown, names: Record<string, string>): unknown {
  let text = JSON.stringify(value, (_key, v) => (v === undefined ? null : v));
  for (const [id, label] of Object.entries(names).sort((a, b) => b[0].length - a[0].length)) {
    text = text.split(id).join(`<${label}>`);
  }
  return JSON.parse(text);
}

describe("the authority a direct human turn is issued (golden)", () => {
  beforeEach(async () => {
    restoreEnv = clearInheritedRuntimeContextEnv();
    stateDir = await createIsolatedRaviState("ravi-turn-authority-golden-");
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

  it("matches the golden for every fixture", () => {
    const results: Record<string, Issued> = {};

    {
      const chat = groupChat("120363400000009001@g.us", "Ungoverned");
      const ana = createContact({ phone: "5511900009001", name: "Ana", status: "allowed" });
      results["no-grant-ungoverned-chat"] = issue("ungoverned", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009002@g.us", "Governed");
      const ana = createContact({ phone: "5511900009002", name: "Ana", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: ana.id,
        profileSlug: "permission-image",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["profile-grant-governed-chat"] = issue("granted", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009003@g.us", "Someone else's");
      const ana = createContact({ phone: "5511900009003", name: "Ana", status: "allowed" });
      const bia = createContact({ phone: "5511900009004", name: "Bia", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: bia.id,
        profileSlug: "permission-image",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["no-grant-in-chat-someone-else-governs"] = issue("others", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [bia.id]: "other-contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009005@g.us", "Blocked");
      const ana = createContact({ phone: "5511900009005", name: "Ana", status: "allowed" });
      blockContact("5511900009005");
      results["blocked-contact"] = issue("blocked", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009006@g.us", "Unknown");
      results["unknown-contact-id"] = issue("unknown", promptInChat("contact-that-does-not-exist", chat), {
        "contact-that-does-not-exist": "contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009007@g.us", "Owner");
      const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
        createContact({ phone: "5511900009007", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
      );
      results["installation-owner"] = issue("owner", promptInChat(owner.id, chat), {
        [owner.id]: "contact",
        [chat.id]: "chat",
      });
    }
    {
      const chat = groupChat("120363400000009008@g.us", "Task");
      const ana = createContact({ phone: "5511900009008", name: "Ana", status: "allowed" });
      const sessionName = "golden-with-task";
      getOrCreateSession(`agent:${agent.id}:golden:with-task`, agent.id, agent.cwd, { name: sessionName });
      const task = dbCreateTask({
        title: "Golden task",
        instructions: "Fixture",
        createdBy: "test",
        createdByAgentId: agent.id,
        createdBySessionName: "launcher",
      }).task;
      dbDispatchTask(task.id, { agentId: agent.id, sessionName, assignedBy: "test" });
      results["with-task-barrier"] = issue("with-task", promptInChat(ana.id, chat, { taskBarrierTaskId: task.id }), {
        [ana.id]: "contact",
        [chat.id]: "chat",
        [task.id]: "task",
      });
    }
    {
      // Raising an agent to full-access is a break-glass write: made here the way an approved request makes it.
      runApprovedBreakGlassGrant("test: full-access agent fixture", () =>
        dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } }),
      );
      const chat = groupChat("120363400000009009@g.us", "Full access");
      const ana = createContact({ phone: "5511900009009", name: "Ana", status: "allowed" });
      results["full-access-agent-no-grant"] = issue("full-access", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [chat.id]: "chat",
      });
    }

    const text = `${JSON.stringify(results, null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });

  function buildTurn(name: string, prompt: RuntimeLaunchPrompt) {
    const sessionKey = `agent:${agent.id}:golden:${name}`;
    const sessionName = `golden-${name}`;
    getOrCreateSession(sessionKey, agent.id, agent.cwd, { name: sessionName });
    return buildRuntimeRequestContext({
      dbSessionKey: sessionKey,
      sessionName,
      sessionCwd: agent.cwd,
      agent,
      prompt,
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: prompt.source,
    }).runtimeContext;
  }

  it("a direct human turn is exactly one question to the permission source, and the trace hash is the issued context's", () => {
    resetLocalPermissionSourceForTests();
    const chat = groupChat("120363400000009101@g.us", "One read");
    const ana = createContact({ phone: "5511900009101", name: "Ana", status: "allowed" });
    const reads = () => getLocalPermissionSource().status().reads;

    const before = reads();
    const context = buildTurn("one-read", promptInChat(ana.id, chat));
    expect(reads()).toBe(before + 1);
    expect(summarizeTurnPermissionDecision(context, { origin: "human" }).hash).toBe(
      capabilitySetHash(context.capabilities),
    );
    // The same person asked about with ids alone (the replay, `permissions show`) is the same set.
    const replayed = getLocalPermissionSource().decide({
      kind: "person-turn",
      agentId: agent.id,
      contactId: ana.id,
      chatId: chat.id,
      channel: chat.channel,
      accountId: chat.instanceId,
    });
    expect(replayed.hash).toBe(capabilitySetHash(context.capabilities));
    resetLocalPermissionSourceForTests();
  });

  it("a turn that is not a direct human turn does not go through the source yet", () => {
    resetLocalPermissionSourceForTests();
    const reads = () => getLocalPermissionSource().status().reads;
    const before = reads();
    // No contact, no chat: a turn with no person (here a bare launch) is still derived by the runtime.
    buildTurn("not-direct", { prompt: "no person" });
    expect(reads()).toBe(before);
    resetLocalPermissionSourceForTests();
  });

  it("names the actor and the chat of a direct turn from the message metadata, as the source reads them", () => {
    const chat = groupChat("120363400000009201@g.us", "Actor and chat");
    const ana = createContact({ phone: "5511900009201", name: "Ana", status: "allowed" });
    const context = buildTurn("actor-chat", promptInChat(ana.id, chat));
    expect(context.metadata).toMatchObject({
      actorPrincipal: `contact:${ana.id}`,
      surfacePrincipal: `chat:${chat.id}`,
      actorResolution: "resolved",
      directHumanTurn: true,
    });
    // No actor named on an external surface fails closed: the turn is not a person's.
    const noActor = buildTurn("no-actor", {
      ...promptInChat(ana.id, chat),
      source: { ...promptInChat(ana.id, chat).source!, actorType: undefined, contactId: undefined },
      context: { ...promptInChat(ana.id, chat).context!, actorType: undefined, contactId: undefined },
    });
    expect(noActor.metadata).toMatchObject({ actorResolution: "missing_contact" });
    expect(noActor.metadata?.directHumanTurn).not.toBe(true);
  });

  it("answers only for the person and the chat of the turn it is handed", () => {
    const chat = groupChat("120363400000009301@g.us", "Asked about");
    const ana = createContact({ phone: "5511900009301", name: "Ana", status: "allowed" });
    const bia = createContact({ phone: "5511900009302", name: "Bia", status: "allowed" });
    const other = groupChat("120363400000009303@g.us", "Another chat");
    const turn = { agentId: agent.id, prompt: promptInChat(ana.id, chat), capabilities: [] };
    const ask = (contactId: string, chatId: string) =>
      getLocalPermissionSource().decide({ kind: "person-turn", agentId: agent.id, contactId, chatId, turn });
    // The turn is Ana's in this chat: asked about her, it answers.
    expect(ask(ana.id, chat.id).issuance?.metadata).toMatchObject({ actorPrincipal: `contact:${ana.id}` });
    // A turn whose actor is an agent or an automation, with an id equal to the contact asked about, is not that person's.
    for (const actor of [
      { actorType: "agent" as const, actorAgentId: ana.id, contactId: undefined },
      { actorType: "automation" as const, automationId: ana.id, contactId: undefined },
    ]) {
      const base = promptInChat(ana.id, chat);
      const forged = {
        agentId: agent.id,
        capabilities: [],
        prompt: {
          ...base,
          source: { ...base.source!, ...actor },
          context: { ...base.context!, ...actor },
        },
      };
      expect(() =>
        getLocalPermissionSource().decide({
          kind: "person-turn",
          agentId: agent.id,
          contactId: ana.id,
          chatId: chat.id,
          turn: forged,
        }),
      ).toThrow(/not the turn of the person and chat that were asked/);
    }
    // Asked about another person or another chat with that turn, it refuses instead of answering for who was not asked.
    for (const [contactId, chatId] of [
      [bia.id, chat.id],
      [ana.id, other.id],
    ] as const) {
      expect(() => ask(contactId, chatId)).toThrow(/not the turn of the person and chat that were asked/);
    }
  });

  it("the trace marks the real context of a task turn, so the replay can leave it out", () => {
    const chat = groupChat("120363400000009401@g.us", "Task marked");
    const ana = createContact({ phone: "5511900009401", name: "Ana", status: "allowed" });
    const sessionName = "golden-marked-task";
    getOrCreateSession(`agent:${agent.id}:golden:marked-task`, agent.id, agent.cwd, { name: sessionName });
    const task = dbCreateTask({
      title: "Marked task",
      instructions: "Fixture",
      createdBy: "test",
      createdByAgentId: agent.id,
      createdBySessionName: "launcher",
    }).task;
    dbDispatchTask(task.id, { agentId: agent.id, sessionName, assignedBy: "test" });
    const withTask = buildTurn("marked-task", promptInChat(ana.id, chat, { taskBarrierTaskId: task.id }));
    expect(summarizeTurnPermissionDecision(withTask, { origin: "human" }).taskSelf).toBe(true);
    const plain = buildTurn("unmarked", promptInChat(ana.id, chat));
    expect(summarizeTurnPermissionDecision(plain, { origin: "human" }).taskSelf).toBe(false);
  });
});
