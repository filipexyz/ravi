/**
 * Review of #1260, B1: an app hook's key must be held exactly like the turn it serves. The guards that keep a person
 * below the agent (#953, #962) read the caller's own context, so a key without the turn's marks would let a hook write
 * automation that runs later as the whole agent. Each forgery below is tried with the hook's own key and with the turn's
 * authority, through the real stores and guards, and must end the same way. Real context registry, isolated state.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runWithContext } from "../../cli/context.js";
import { createContact } from "../../contacts.js";
import { dbCreateCronJob } from "../../cron/cron-db.js";
import { dbCreateHook } from "../../hooks-runtime/db.js";
import { isTurnHeldBelowAgent } from "../../permissions/actor-limit.js";
import { dbEnsureContactChatGrant } from "../../permissions/contact-chat-grants.js";
import { isActorBreakGlassLimited } from "../../permissions/provider-config-paths.js";
import { automationHoldCause } from "../../permissions/user-overlay-automation.js";
import { dbCreateAgent, dbUpdateAgent, type ContextCapability, type ContextRecord } from "../../router/router-db.js";
import { getOrCreateSession } from "../../router/sessions.js";
import { createRuntimeContext, resolveRuntimeContext } from "../../runtime/context-registry.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { dbUpsertObserverRule } from "../../runtime/observation-plane.js";
import { buildRuntimeRequestContext, issueTurnAuthorityForAppHook } from "../../runtime/runtime-request-context.js";
import { createSessionFollowupCadence } from "../../session-followups/db.js";
import { dbInsertSignal } from "../../signals/signal-db.js";
import { dbCreateTaskAutomation } from "../../tasks/automations-db.js";
import type { TaskRuntimeResolution } from "../../tasks/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTrigger } from "../../triggers/triggers-db.js";
import type { RaviAppManifestRecord } from "../types.js";
import { issueAppHookContextKey } from "./context-key.js";

const agent = { id: "forge-agent", cwd: "/tmp/forge-agent" };
const SESSION = "forge-dm";
const KEY = `agent:${agent.id}:whatsapp:dm:forge`;
const ALLOW = [
  "execute:group:cron",
  "execute:group:triggers",
  "execute:group:hooks",
  "execute:group:tasks",
  "execute:group:sessions",
  "execute:group:permissions",
];
const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-app-hook-forgery-");
  dbCreateAgent(agent);
  getOrCreateSession(KEY, agent.id, agent.cwd, { name: SESSION });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function contactPrompt(contactId: string): RuntimeLaunchPrompt {
  const chatId = "5500000000202@s.whatsapp.net";
  return {
    prompt: "faz um cron pra mim",
    source: { channel: "whatsapp", accountId: "line", chatId, actorType: "contact", contactId },
    context: {
      channelId: "whatsapp",
      channelName: "WhatsApp",
      accountId: "line",
      chatId,
      messageId: "msg_forge",
      senderId: contactId,
      senderName: "Cliente",
      isGroup: false,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  } as RuntimeLaunchPrompt;
}

function app(): RaviAppManifestRecord {
  return {
    id: "forge",
    version: "1.0.0",
    path: "/apps/forge/ravi.app.json",
    valid: true,
    errors: [],
    manifest: {
      id: "forge",
      context: { allow: ALLOW },
      operations: { "forge.prompt": { interface: "cli", command: "x" } },
      hooks: { prompt: { operation: "forge.prompt", context: true } },
    },
  } as unknown as RaviAppManifestRecord;
}

const cap = (spec: string): ContextCapability => {
  const [permission, objectType, objectId] = spec.split(":") as [string, string, string];
  return { permission, objectType, objectId };
};

let created = 0;

/** Every write a hook could try with its key to outlive or exceed the person it serves. */
const FORGERIES: Array<[string, () => unknown]> = [
  ["cron", () => dbCreateCronJob({} as never)],
  ["trigger", () => dbCreateTrigger({} as never)],
  ["followup", () => createSessionFollowupCadence({} as never)],
  ["hook", () => dbCreateHook({} as never)],
  ["signal", () => dbInsertSignal({} as never)],
  ["task automation", () => dbCreateTaskAutomation({} as never)],
  ["observer", () => dbUpsertObserverRule({ id: "forge_observer" } as never)],
  ["agent workspace", () => dbCreateAgent({ id: `forge-new-${++created}`, cwd: "/tmp/forge-new" })],
  [
    "break-glass grant",
    () =>
      dbEnsureContactChatGrant({
        contactId: "c_forge",
        profileSlug: "full-access",
        scopeType: "chat",
        scopeId: "c1",
      } as never),
  ],
];

function outcome(context: ContextRecord, run: () => unknown): string {
  try {
    runWithContext({ contextId: context.contextId, agentId: context.agentId, context }, run);
    return "written";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "PERMISSION_DENIED"
      ? "PERMISSION_DENIED"
      : `other: ${String((error as Error).message).slice(0, 80)}`;
  }
}

function keyFor(authority: typeof issueTurnAuthorityForAppHook, prompt: RuntimeLaunchPrompt): ContextRecord {
  const result = issueAppHookContextKey(
    { app: app(), appId: "forge", agentId: agent.id, sessionName: SESSION, prompt, timeoutMs: 2_000 },
    { issueAuthority: authority },
  );
  if (!result.ok) throw new Error(`no key: ${result.reason}`);
  const child = resolveRuntimeContext(result.key.contextKey, { touch: false });
  if (!child) throw new Error("the key does not resolve");
  return child;
}

function expectHeldLikeTheTurn(turn: ContextRecord, key: ContextRecord): void {
  expect(automationHoldCause(key)).toBe(automationHoldCause(turn));
  expect(automationHoldCause(key)).not.toBeNull();
  expect(isTurnHeldBelowAgent(key)).toBe(isTurnHeldBelowAgent(turn));
  expect(isActorBreakGlassLimited(key)).toBe(isActorBreakGlassLimited(turn));
  for (const [name, run] of FORGERIES) {
    const withTurn = outcome(turn, run);
    expect(outcome(key, run), name).toBe(withTurn);
  }
  // The automation sinks all refuse, from the turn and from the key.
  for (const [name, run] of FORGERIES.slice(0, 7)) expect(outcome(key, run), name).toBe("PERMISSION_DENIED");
}

describe("app hook key forgery: the key is held exactly like the turn", () => {
  it("a person held below a full-access agent's break-glass (real turn derivation)", () => {
    dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } });
    const contact = createContact({ phone: "5500000000202", name: "Cliente" });
    const prompt = contactPrompt(contact.id);
    const turn = buildRuntimeRequestContext({
      dbSessionKey: KEY,
      sessionName: SESSION,
      sessionCwd: agent.cwd,
      agent,
      prompt,
      runtimeProviderId: "codex",
      model: "gpt-5",
      runtimeResolution,
      resolvedSource: prompt.source,
    }).runtimeContext;
    expect(automationHoldCause(turn)).toBe("person-without-chat-grant");
    const key = keyFor(issueTurnAuthorityForAppHook, prompt);
    // The key still holds what the manifest asked and the turn can grant.
    expect(key.capabilities).toContainEqual(expect.objectContaining(cap("execute:group:cron")));
    expectHeldLikeTheTurn(turn, key);
  });

  const synthetic: Array<[string, Record<string, unknown>, ContextCapability[]]> = [
    [
      "a contact narrowed to its chat grants",
      { actorAuthorizationMode: "user-overlay", userOverlayChat: "chat:c1" },
      [],
    ],
    ["a relay held below the agent", { relayNarrowing: true }, []],
    [
      "a held relay that also withholds break-glass",
      { relayNarrowing: true, relayCallerUnrestricted: true, actorBreakGlassWithheld: ["admin:system:*"] },
      [cap("deny_admin:system:*")],
    ],
  ];

  for (const [name, metadata, extra] of synthetic) {
    it(name, () => {
      const prompt = contactPrompt("c_forge");
      const authority = (): ContextRecord =>
        createRuntimeContext({
          kind: "turn-runtime",
          agentId: agent.id,
          sessionKey: KEY,
          sessionName: SESSION,
          capabilities: [...ALLOW.map(cap), ...extra],
          metadata: { ...metadata, appHookAuthority: { appId: "forge" } },
          ttlMs: 30_000,
        });
      const turn = authority();
      expectHeldLikeTheTurn(turn, keyFor(authority, prompt));
    });
  }

  it("the operator's own relay stays unheld in the key, so the operator's hook can still write", () => {
    const authority = (): ContextRecord =>
      createRuntimeContext({
        kind: "turn-runtime",
        agentId: agent.id,
        sessionKey: KEY,
        sessionName: SESSION,
        capabilities: ALLOW.map(cap),
        metadata: { relayNarrowing: true, relayCallerUnrestricted: true },
        ttlMs: 30_000,
      });
    const key = keyFor(authority, contactPrompt("c_forge"));
    expect(automationHoldCause(key)).toBeNull();
    expect(isTurnHeldBelowAgent(key)).toBe(false);
    // The automation sink lets it through to the store's own validation.
    expect(outcome(key, FORGERIES[0]![1])).not.toBe("PERMISSION_DENIED");
  });
});
