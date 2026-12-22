// The golden of what the issuer records of a turn next to its capabilities (the "turn metadata": the actor, the
// resolution, the overlay state, the observation grants, the break-glass withheld, the owner authority), for the turns
// the other goldens do not reach: a lifted overlay, an observation turn with grants, an actor that did not resolve, a
// turn with no person. Taken from the code as it is (PR 1b-0c of the permission source) and kept byte for byte by the
// change that moves that derivation behind the source. A byte of difference is a change of the power a turn runs with:
// stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the authority itself): UPDATE_GOLDEN=1 bun test <this file>.
import "../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContact } from "../contacts.js";
import { runApprovedBreakGlassGrant } from "../permissions/break-glass.js";
import { dbEnsureContactChatGrant } from "../permissions/contact-chat-grants.js";
import { dbCreateAgent, dbUpdateAgent, dbUpsertChat, type ChatRecord } from "../router/router-db.js";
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

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "turn-metadata.golden.json");

const agent: AgentConfig = { id: "metadata-golden-agent", cwd: "/tmp/metadata-golden-agent" };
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

describe("what a turn is issued beside its capabilities (golden)", () => {
  beforeEach(async () => {
    restoreEnv = clearInheritedRuntimeContextEnv();
    stateDir = await createIsolatedRaviState("ravi-turn-metadata-golden-");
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
      // A chat grant never lifts the overlay, full access included (automation written under it would outlive the grant).
      const chat = groupChat("120363400000007001@g.us", "Lifted");
      const ana = createContact({ phone: "5511900007001", name: "Ana", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: ana.id,
        profileSlug: "permission-full-access",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["full-access-chat-grant-stays-governed"] = issue("lifted", promptInChat(ana.id, chat), {
        [ana.id]: "contact",
        [chat.id]: "chat",
      });
    }
    {
      // An observation turn in an ungoverned chat, with a direct grant, a tool shortcut and the no-tools grant.
      const chat = groupChat("120363400000007002@g.us", "Observed");
      const ana = createContact({ phone: "5511900007002", name: "Ana", status: "allowed" });
      results["observation-turn-with-grants"] = issue(
        "observation",
        promptInChat(ana.id, chat, {
          _observation: {
            sourceSessionKey: "agent:watched:main",
            sourceSessionName: "watched",
            bindingId: "binding_golden",
            ruleId: "rule_golden",
            role: "observer",
            mode: "react",
            permissionGrants: ["use:tool:Read", "sessions.list"],
            eventIds: ["evt_golden"],
          },
        }),
        { [ana.id]: "contact", [chat.id]: "chat" },
      );
      results["observation-turn-with-no-tools-grant"] = issue(
        "observation-none",
        promptInChat(ana.id, chat, {
          _observation: {
            sourceSessionKey: "agent:watched:main",
            sourceSessionName: "watched",
            bindingId: "binding_golden",
            ruleId: "rule_golden",
            role: "observer",
            mode: "react",
            permissionGrants: ["none"],
            eventIds: ["evt_golden"],
          },
        }),
        { [ana.id]: "contact", [chat.id]: "chat" },
      );
    }
    {
      // An actor that is named nowhere on an external surface does not resolve: no identity capabilities at all.
      const chat = groupChat("120363400000007003@g.us", "No actor");
      const ana = createContact({ phone: "5511900007003", name: "Ana", status: "allowed" });
      const base = promptInChat(ana.id, chat);
      results["external-surface-with-no-actor"] = issue(
        "no-actor",
        {
          ...base,
          source: { ...base.source!, actorType: undefined, contactId: undefined },
          context: { ...base.context!, actorType: undefined, contactId: undefined },
        },
        { [ana.id]: "contact", [chat.id]: "chat" },
      );
    }
    // A launch with no person and no surface.
    results["bare-prompt-no-person"] = issue("bare", { prompt: "no person" }, {});
    {
      // The installation owner in a chat that governs someone else: their own power lifts the overlay and they act with owner authority.
      const chat = groupChat("120363400000007004@g.us", "Owner among governed");
      const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
        createContact({ phone: "5511900007004", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
      );
      const bia = createContact({ phone: "5511900007005", name: "Bia", status: "allowed" });
      dbEnsureContactChatGrant({
        contactId: bia.id,
        profileSlug: "permission-image",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["owner-lifts-the-overlay-in-a-governed-chat"] = issue("owner-governed", promptInChat(owner.id, chat), {
        [owner.id]: "owner",
        [bia.id]: "other-contact",
        [chat.id]: "chat",
      });
    }
    {
      // A contact whose own global tag holds full access, without being the installation owner: the overlay is lifted
      // and the turn is the agent identity's, with no owner authority.
      dbCreateTagDefinition({
        slug: "permission-global-admin",
        label: "Global admin",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["admin:system:*"] } },
      });
      const chat = groupChat("120363400000007005@g.us", "Admin who is not the owner");
      const admin = runApprovedBreakGlassGrant("test: global admin fixture", () =>
        createContact({ phone: "5511900007006", name: "Admin", status: "allowed", tags: ["permission-global-admin"] }),
      );
      dbEnsureContactChatGrant({
        contactId: admin.id,
        profileSlug: "permission-image",
        scopeType: "chat",
        scopeId: chat.id,
      });
      results["global-admin-who-is-not-the-owner-lifts-the-overlay"] = issue(
        "admin-lifts",
        promptInChat(admin.id, chat),
        {
          [admin.id]: "contact",
          [chat.id]: "chat",
        },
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
