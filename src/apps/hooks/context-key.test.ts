/**
 * PR 6 of the app hooks (spec apps/hooks): the key a hook gets to call Ravi live. Real context registry, real turn
 * derivation (`buildRuntimeRequestContext`), isolated state. The forgery cases are the point: the hook never holds
 * more than the turn, never more than its manifest, never past its run, and a turn its key starts runs no hook.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../../contacts.js";
import { dbCreateAgent, dbGetContext, type ContextCapability } from "../../router/router-db.js";
import { getOrCreateSession } from "../../router/sessions.js";
import type { TaskRuntimeResolution } from "../../tasks/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { createRuntimeContext, resolveRuntimeContext } from "../../runtime/context-registry.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import {
  APP_HOOK_TURN_AUTHORITY_TTL_MS,
  buildRuntimeRequestContext,
  issueTurnAuthorityForAppHook,
} from "../../runtime/runtime-request-context.js";
import { APP_PROMPT_HOOK_MAX_TIMEOUT_MS } from "./types.js";
import { buildSessionRelayTurnOrigin } from "../../runtime/turn-origin.js";
import { canWithCapabilityContext } from "../../permissions/capability-context.js";
import type { RaviAppManifestRecord } from "../types.js";
import { APP_HOOK_CONTEXT_KIND, isAppHookLineage, isAppHookLoopTurn, issueAppHookContextKey } from "./context-key.js";

const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};
const agent = { id: "hookkey-agent", cwd: "/tmp/hookkey-agent" };
const SESSION = "hookkey-dm";
const KEY = `agent:${agent.id}:whatsapp:dm:hookkey`;

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-app-hook-key-");
  dbCreateAgent(agent);
  getOrCreateSession(KEY, agent.id, agent.cwd, { name: SESSION });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function contactPrompt(contactId: string): RuntimeLaunchPrompt {
  const chat = { channel: "whatsapp", accountId: "line", chatId: "5500000000101@s.whatsapp.net" };
  return {
    prompt: "cadê meu pedido?",
    source: { ...chat, actorType: "contact", contactId },
    context: {
      channelId: "whatsapp",
      channelName: "WhatsApp",
      accountId: "line",
      chatId: chat.chatId,
      messageId: "msg_1",
      senderId: contactId,
      senderName: "Cliente",
      isGroup: false,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  } as RuntimeLaunchPrompt;
}

function app(allow: string[]): RaviAppManifestRecord {
  return {
    id: "crm",
    version: "1.0.0",
    path: "/apps/crm/ravi.app.json",
    valid: true,
    errors: [],
    manifest: {
      id: "crm",
      context: { allow },
      operations: { "crm.prompt": { interface: "cli", command: "x" } },
      hooks: { prompt: { operation: "crm.prompt", context: true } },
    },
  } as unknown as RaviAppManifestRecord;
}

function turnAuthority(capabilities: ContextCapability[]) {
  return () =>
    createRuntimeContext({
      kind: "turn-runtime",
      agentId: agent.id,
      sessionKey: KEY,
      sessionName: SESSION,
      capabilities,
      metadata: { appHookAuthority: { appId: "crm" } },
      ttlMs: 30_000,
    });
}

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
});

describe("app hook context key: lifetimes", () => {
  it("the borrowed turn authority outlives the longest hook key, so the key never outlives its parent (review of #1260, N3)", () => {
    expect(APP_HOOK_TURN_AUTHORITY_TTL_MS).toBeGreaterThanOrEqual(APP_PROMPT_HOOK_MAX_TIMEOUT_MS + 5_000);
  });
});

describe("app hook context key: never more than the turn", () => {
  it("the hook authority is the turn's own authority for the same prompt (contact turn)", () => {
    const contact = createContact({ phone: "5500000000101", name: "Cliente" });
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
    const hook = issueTurnAuthorityForAppHook({
      agentId: agent.id,
      sessionKey: KEY,
      sessionName: SESSION,
      prompt,
      resolvedSource: prompt.source,
      appId: "crm",
    });
    const norm = (caps: ContextCapability[]) => caps.map((c) => `${c.permission}:${c.objectType}:${c.objectId}`).sort();
    expect(norm(hook.capabilities)).toEqual(norm(turn.capabilities));
    // The person's restriction travels too: a contact turn without a grant holds no admin.
    for (const probe of [cap("admin", "system", "*"), cap("execute", "executable", "*")]) {
      expect(canWithCapabilityContext(hook, probe.permission, probe.objectType, probe.objectId)).toBe(
        canWithCapabilityContext(turn, probe.permission, probe.objectType, probe.objectId),
      );
    }
  });

  it("drops every context.allow entry the turn cannot grant (no widening)", () => {
    const result = issueAppHookContextKey(
      {
        app: app(["execute:group:bases", "admin:system:ravi"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      { issueAuthority: turnAuthority([cap("execute", "group", "bases")]), resolveSource: () => undefined },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.key.capabilities).toEqual(["execute:group:bases"]);
    expect(result.key.dropped).toEqual(["admin:system:ravi"]);
    const child = resolveRuntimeContext(result.key.contextKey);
    expect(child?.kind).toBe(APP_HOOK_CONTEXT_KIND);
    expect(canWithCapabilityContext(child!, "admin", "system", "ravi")).toBe(false);
    expect(canWithCapabilityContext(child!, "execute", "group", "bases")).toBe(true);
    result.key.revoke();
  });

  it("drops an entry a deny capability withholds, even when a wildcard grant would allow it", () => {
    const result = issueAppHookContextKey(
      {
        app: app(["execute:group:bases", "execute:group:sessions"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      {
        issueAuthority: turnAuthority([cap("admin", "system", "*"), cap("deny_execute", "group", "sessions")]),
        resolveSource: () => undefined,
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.key.capabilities).toEqual(["execute:group:bases"]);
    expect(result.key.dropped).toEqual(["execute:group:sessions"]);
    result.key.revoke();
  });

  it("never more than the manifest: a turn with admin gives the hook only what context.allow names", () => {
    const result = issueAppHookContextKey(
      {
        app: app(["execute:group:bases"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      { issueAuthority: turnAuthority([cap("admin", "system", "*")]), resolveSource: () => undefined },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const child = resolveRuntimeContext(result.key.contextKey)!;
    expect(canWithCapabilityContext(child, "execute", "group", "bases")).toBe(true);
    expect(canWithCapabilityContext(child, "admin", "system", "*")).toBe(false);
    expect(canWithCapabilityContext(child, "execute", "group", "sessions")).toBe(false);
    result.key.revoke();
  });

  it("no key when the turn grants none of the list, and the borrowed authority is revoked", () => {
    let authorityId = "";
    const result = issueAppHookContextKey(
      {
        app: app(["admin:system:ravi"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      {
        issueAuthority: (input) => {
          const record = turnAuthority([cap("execute", "group", "bases")])();
          authorityId = record.contextId;
          void input;
          return record;
        },
        resolveSource: () => undefined,
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("grants none");
    expect(dbGetContext(authorityId)?.revokedAt).toBeTruthy();
  });

  it("revoke() kills the key and the borrowed authority: the key is dead after the hook", () => {
    const result = issueAppHookContextKey(
      {
        app: app(["execute:group:bases"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      { issueAuthority: turnAuthority([cap("execute", "group", "bases")]), resolveSource: () => undefined },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolveRuntimeContext(result.key.contextKey)).not.toBeNull();
    result.key.revoke();
    expect(resolveRuntimeContext(result.key.contextKey)).toBeNull();
  });

  it("an app without context.allow gets no key", () => {
    const result = issueAppHookContextKey({
      app: app([]),
      appId: "crm",
      agentId: agent.id,
      sessionName: SESSION,
      prompt: contactPrompt("c_1"),
      timeoutMs: 1_500,
    });
    expect(result).toEqual({ ok: false, reason: "the app declares no context.allow" });
  });

  it("a Console bridge turn does not lend its authority", () => {
    expect(() =>
      issueTurnAuthorityForAppHook({
        agentId: agent.id,
        sessionKey: KEY,
        sessionName: SESSION,
        prompt: { ...contactPrompt("c_1"), _bridgeTurnId: "bt_1" } as RuntimeLaunchPrompt,
        appId: "crm",
      }),
    ).toThrow("bridge");
  });
});

describe("app hook loop guard", () => {
  it("a turn relayed by a hook's key (or its child) is a loop; a normal relay is not", () => {
    const result = issueAppHookContextKey(
      {
        app: app(["execute:group:sessions"]),
        appId: "crm",
        agentId: agent.id,
        sessionName: SESSION,
        prompt: contactPrompt("c_1"),
        timeoutMs: 1_500,
      },
      { issueAuthority: turnAuthority([cap("execute", "group", "sessions")]), resolveSource: () => undefined },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const relayFrom = (contextId: string): RuntimeLaunchPrompt =>
      ({
        prompt: "[System] Execute: oi",
        _turnOrigin: buildSessionRelayTurnOrigin("execute", {
          agentId: agent.id,
          sessionKey: KEY,
          sessionName: SESSION,
          contextId,
        }),
      }) as RuntimeLaunchPrompt;
    expect(isAppHookLoopTurn(relayFrom(result.key.contextId))).toBe(true);
    // Still a loop after the hook ended and the key was revoked: the record keeps its kind.
    result.key.revoke();
    expect(isAppHookLoopTurn(relayFrom(result.key.contextId))).toBe(true);

    const plainTurn = createRuntimeContext({
      kind: "turn-runtime",
      agentId: agent.id,
      sessionKey: KEY,
      sessionName: SESSION,
      capabilities: [],
    });
    expect(isAppHookLoopTurn(relayFrom(plainTurn.contextId))).toBe(false);
    expect(isAppHookLoopTurn({ prompt: "oi" } as RuntimeLaunchPrompt)).toBe(false);
  });

  it("walks the lineage: a grandchild of the hook key is still a loop", () => {
    const chain: Record<string, { kind: string; metadata: Record<string, unknown> }> = {
      c3: { kind: "app-runtime", metadata: { parentContextId: "c2" } },
      c2: { kind: "cli-runtime", metadata: { parentContextId: "c1" } },
      c1: { kind: APP_HOOK_CONTEXT_KIND, metadata: {} },
    };
    const read = (id: string) => (chain[id] ? ({ contextId: id, ...chain[id] } as never) : null);
    expect(isAppHookLineage("c3", read)).toBe(true);
    expect(isAppHookLineage("c2", read)).toBe(true);
    // An origin it cannot read is not proof of "no loop": the guard throws and the caller runs no hook (N4).
    expect(() => isAppHookLineage("zz", read)).toThrow("no longer exists");
    expect(() =>
      isAppHookLineage("c3", () => {
        throw new Error("database is locked");
      }),
    ).toThrow("could not be read");
    // A turn with no caller context has nothing to walk: not a loop.
    expect(isAppHookLineage(undefined, read)).toBe(false);
    // A clean chain that ends without a hook is not a loop.
    const clean: Record<string, { kind: string; metadata: Record<string, unknown> }> = {
      d2: { kind: "cli-runtime", metadata: { parentContextId: "d1" } },
      d1: { kind: "turn-runtime", metadata: {} },
    };
    expect(
      isAppHookLineage("d2", (id: string) => (clean[id] ? ({ contextId: id, ...clean[id] } as never) : null)),
    ).toBe(false);
  });

  it("fails closed on a context.allow entry that is not an explicit capability (N3)", () => {
    let issued = false;
    for (const bad of ["admin:system:*", "not a capability", 42]) {
      const result = issueAppHookContextKey(
        {
          app: app(["execute:group:bases", bad as string]),
          appId: "crm",
          agentId: agent.id,
          sessionName: SESSION,
          prompt: contactPrompt("c_1"),
          timeoutMs: 1_500,
        },
        {
          issueAuthority: () => {
            issued = true;
            return turnAuthority([cap("execute", "group", "bases")])();
          },
          resolveSource: () => undefined,
        },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toContain("context.allow[1]");
      expect(result.reason).toContain("ravi apps check crm");
    }
    // Refused before any authority is borrowed.
    expect(issued).toBe(false);
  });
});
