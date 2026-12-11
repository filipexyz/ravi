import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { evaluateBashPermission } from "../bash/hook.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { createContact } from "../contacts.js";
import { agentCan } from "../permissions/provider-runtime.js";
import { enforceScopeCheck } from "../permissions/scope.js";
import type { AgentConfig } from "../router/index.js";
import { dbCreateAgent, dbUpdateAgent } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildRuntimeRequestContext } from "./runtime-request-context.js";
import type { TaskRuntimeResolution } from "../tasks/types.js";

let stateDir: string | null = null;
let previousTurnScopedAuthority: string | undefined;

const agent: AgentConfig = { id: "provider-agent", cwd: "/tmp/provider-agent" };
const sessionKey = "agent:provider-agent:whatsapp:group:chat_group_1";
const sessionName = "provider-group";

const runtimeResolution: TaskRuntimeResolution = {
  options: {},
  sources: { model: null, effort: null, thinking: null },
  hasTaskRuntimeContext: false,
};

function contactPrompt(contactId: string): RuntimeLaunchPrompt {
  return {
    prompt: "do something",
    source: {
      channel: "whatsapp",
      accountId: "main",
      chatId: "120363428243036323@g.us",
      canonicalChatId: "chat_group_1",
      actorType: "contact",
      contactId,
    },
    context: {
      channelId: "whatsapp",
      channelName: "WhatsApp",
      accountId: "main",
      chatId: "120363428243036323@g.us",
      canonicalChatId: "chat_group_1",
      messageId: `msg_${contactId}`,
      senderId: contactId,
      senderName: contactId,
      isGroup: true,
      groupName: "Ravi Dev",
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  };
}

function unknownPrompt(): RuntimeLaunchPrompt {
  const prompt = contactPrompt("unknown");
  delete prompt.source!.contactId;
  delete prompt.context!.contactId;
  prompt.source!.actorType = "unknown";
  prompt.context!.actorType = "unknown";
  prompt.context!.senderId = "";
  prompt.context!.senderName = "Unknown";
  return prompt;
}

function cronPrompt(): RuntimeLaunchPrompt {
  return {
    prompt: "scheduled run",
    _cron: true,
    _jobId: "job-1",
    source: {
      channel: "whatsapp",
      accountId: "main",
      chatId: "120363428243036323@g.us",
      canonicalChatId: "chat_group_1",
    },
  } as RuntimeLaunchPrompt;
}

/** Build the real delegated turn context for a prompt and return the tool context the gate sees. */
function turnContext(prompt: RuntimeLaunchPrompt): ToolContext {
  const { toolContext } = buildRuntimeRequestContext({
    dbSessionKey: sessionKey,
    sessionName,
    sessionCwd: "/tmp/provider-agent",
    agent,
    prompt,
    runtimeProviderId: "codex",
    model: "gpt-5",
    runtimeResolution,
    resolvedSource: prompt.source,
  });
  return toolContext as ToolContext;
}

describe("delegated turn enforcement (end-to-end)", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-delegated-e2e-test-");
    previousTurnScopedAuthority = process.env.RAVI_TURN_SCOPED_AUTHORITY;
    process.env.RAVI_TURN_SCOPED_AUTHORITY = "1";
    dbCreateAgent({ id: agent.id, cwd: agent.cwd });
    getOrCreateSession(sessionKey, agent.id, agent.cwd, { name: sessionName });
  });

  afterEach(async () => {
    if (previousTurnScopedAuthority === undefined) {
      delete process.env.RAVI_TURN_SCOPED_AUTHORITY;
    } else {
      process.env.RAVI_TURN_SCOPED_AUTHORITY = previousTurnScopedAuthority;
    }
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("authorizes a resolved actor through agent identity without actor or surface grants", () => {
    const ctx = turnContext(contactPrompt("luis"));

    expect(ctx.context?.kind).toBe("turn-runtime");
    expect(ctx.context?.metadata?.authorityMode).toBe("agent-identity");
    const decision = runWithContext(ctx, () => enforceScopeCheck("admin", "sessions", "info"));
    expect(decision.allowed).toBe(true);
  });

  it("fails closed for an unresolved actor in the same powerful agent session", () => {
    const ctx = turnContext(unknownPrompt());

    const decision = runWithContext(ctx, () => enforceScopeCheck("admin", "sessions", "info"));
    expect(decision.allowed).toBe(false);
    expect(decision.errorMessage).toContain("execute on group:sessions_info");
  });

  it("does not leak resolved actor state to the next unresolved speaker", () => {
    const trusted = turnContext(contactPrompt("luis"));
    // A resolved person keeps the agent's ordinary tools; the shell is withheld from a person who does not hold it.
    expect(runWithContext(trusted, () => agentCan(agent.id, "use", "tool", "Read"))).toBe(true);
    expect(runWithContext(trusted, () => agentCan(agent.id, "use", "tool", "Bash"))).toBe(false);

    // Next turn, same session/surface, but actor identity resolution failed.
    const untrusted = turnContext(unknownPrompt());
    expect(runWithContext(untrusted, () => agentCan(agent.id, "use", "tool", "Bash"))).toBe(false);
  });

  it("runs cron automation with bootstrap authority but without system admin", () => {
    const ctx = turnContext(cronPrompt());

    expect(runWithContext(ctx, () => agentCan(agent.id, "use", "tool", "Bash"))).toBe(true);
    expect(runWithContext(ctx, () => agentCan(agent.id, "admin", "system", "*"))).toBe(false);
    const decision = runWithContext(ctx, () => enforceScopeCheck("admin", "sessions", "info"));
    expect(decision.allowed).toBe(true);
  });

  it("lets cron automation inherit the executor agent runtime permission profile", () => {
    dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } });
    const ctx = turnContext(cronPrompt());

    expect(runWithContext(ctx, () => agentCan(agent.id, "admin", "system", "*"))).toBe(true);
    expect(runWithContext(ctx, () => agentCan(agent.id, "execute", "executable", "omni"))).toBe(true);
  });

  it("does not add extra cron authority without provider-owned automation config", () => {
    const ctx = turnContext(cronPrompt());

    expect(runWithContext(ctx, () => agentCan(agent.id, "execute", "group", "sessions"))).toBe(true);
    expect(runWithContext(ctx, () => agentCan(agent.id, "access", "session", "restricted"))).toBe(false);
  });

  it("keeps contact turns bounded to provider-owned agent identity authority", () => {
    const ctx = turnContext(contactPrompt("luis"));

    const decision = runWithContext(ctx, () => enforceScopeCheck("admin", "sessions", "info"));
    expect(decision.allowed).toBe(true);
    expect(runWithContext(ctx, () => agentCan(agent.id, "access", "session", "restricted"))).toBe(false);
  });

  it("lets a WhatsApp group turn execute ssh after full-access without resetting the session", () => {
    const ctx = turnContext(contactPrompt("luis"));
    const bashCtx = {
      agentId: agent.id,
      kind: ctx.context?.kind,
      capabilities: ctx.context?.capabilities,
      metadata: ctx.context?.metadata,
    };

    expect(evaluateBashPermission("ssh host uptime", bashCtx).allowed).toBe(false);

    dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } });
    expect(evaluateBashPermission("ssh host uptime", bashCtx).allowed).toBe(true);
    expect(evaluateBashPermission("timeout 1 true", bashCtx).allowed).toBe(true);
    expect(evaluateBashPermission("bash -c 'echo hi'", bashCtx).allowed).toBe(true);
    expect(evaluateBashPermission("printf '%s' $(date)", bashCtx).allowed).toBe(true);
  });

  it("keeps a group member without grants off the agent's explicit execute:executable:*", () => {
    dbUpdateAgent(agent.id, {
      defaults: { runtimePermissions: { capabilities: ["execute:executable:*"] } },
    });
    const ctx = turnContext(contactPrompt("luis"));

    expect(
      evaluateBashPermission("ssh host uptime", {
        agentId: agent.id,
        kind: ctx.context?.kind,
        capabilities: ctx.context?.capabilities,
        metadata: ctx.context?.metadata,
      }).allowed,
    ).toBe(false);
  });

  it("gives a person in an ungoverned group full-access minus break-glass", () => {
    dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } });
    const stranger = createContact({ phone: "5511900000201", name: "Stranger" });
    const ctx = turnContext(contactPrompt(stranger.id));
    const bashCtx = {
      agentId: agent.id,
      kind: ctx.context?.kind,
      capabilities: ctx.context?.capabilities,
      metadata: ctx.context?.metadata,
    };

    // Ordinary capabilities that came from the admin shortcut stay.
    expect(runWithContext(ctx, () => agentCan(agent.id, "mutate", "image", "generate"))).toBe(true);
    expect(runWithContext(ctx, () => agentCan(agent.id, "use", "tool", "WebFetch"))).toBe(true);
    // Break-glass does not reach the person, not even through the live ceiling of the shell hook.
    expect(runWithContext(ctx, () => agentCan(agent.id, "admin", "system", "*"))).toBe(false);
    expect(evaluateBashPermission("ssh host uptime", bashCtx).allowed).toBe(false);
    expect(evaluateBashPermission("rm -rf /tmp/x", bashCtx).allowed).toBe(false);
    expect(ctx.context?.metadata?.actorBreakGlassWithheld).toEqual([
      "admin:system:*",
      "execute:executable:*",
      "use:tool:Bash",
    ]);
  });

  it("keeps the owner's break-glass in the same chat", () => {
    dbUpdateAgent(agent.id, { defaults: { runtimePermissions: { profile: "full-access" } } });
    const owner = createContact({
      phone: "5511900000202",
      name: "Owner",
      tags: ["permission-owner"],
      status: "allowed",
    });
    const ctx = turnContext(contactPrompt(owner.id));

    expect(runWithContext(ctx, () => agentCan(agent.id, "admin", "system", "*"))).toBe(true);
    expect(
      evaluateBashPermission("ssh host uptime", {
        agentId: agent.id,
        kind: ctx.context?.kind,
        capabilities: ctx.context?.capabilities,
        metadata: ctx.context?.metadata,
      }).allowed,
    ).toBe(true);
    expect(ctx.context?.metadata?.actorBreakGlassWithheld).toBeUndefined();
  });
});
