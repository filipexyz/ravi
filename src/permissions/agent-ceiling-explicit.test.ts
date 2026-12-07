// `permissions allow <profile> --to agent:<id>` must leave the asked capability on the agent's ceiling. An agent that
// holds it only through a break-glass wildcard (admin:system:*, execute:executable:*) used to get "already includes":
// nothing was written, and the grant lasted only as long as the break-glass did (revoking the admin dropped it, and the
// inventory showed no source for it). The ceiling now carries the explicit capability.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PermissionsCommands } from "../cli/commands/permissions.js";
import { createContact } from "../contacts.js";
import { dbCreateAgent, dbGetAgent, dbUpsertChat, type ContextCapability } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  ensureAgentRuntimeCapability,
  namesUnderBreakGlass,
  getAgentRuntimePermissionsConfigFromDefaults,
} from "./agent-default-capabilities-provider.js";
import { applyPermissionGrant, ensureAgentCeilingCapability } from "./apply-grant.js";
import { deriveTurnPower } from "./source/turn-power.js";
import { runApprovedBreakGlassGrant } from "./break-glass.js";
import { canWithCapabilities } from "./capability-snapshot.js";

let stateDir: string | null = null;
const AGENT = "ceiling-explicit-agent";
const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
});
const ceilingKeys = () =>
  (getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(AGENT)?.defaults)?.capabilities ?? []).map((c) =>
    typeof c === "string" ? c : `${c.permission}:${c.objectType}:${c.objectId}`,
  );

describe("an agent grant is written even when a break-glass wildcard already covers it", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ceiling-explicit-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/ceiling-explicit-agent" });
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("writes the capability on an agent that holds admin:system:*", () => {
    runApprovedBreakGlassGrant("test fixture", () => ensureAgentRuntimeCapability(AGENT, cap("admin", "system", "*")));
    const result = ensureAgentCeilingCapability({
      agentId: AGENT,
      explicitOverBreakGlass: true,
      capability: cap("mutate", "apps", "run"),
    });
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toContain("mutate:apps:run");
    // The break-glass entry the agent already held stays on the ceiling.
    expect(ceilingKeys()).toContain("admin:system:*");
    expect(result.message).toContain("break-glass");
    // A second run finds the explicit entry and writes nothing.
    expect(
      ensureAgentCeilingCapability({
        agentId: AGENT,
        explicitOverBreakGlass: true,
        capability: cap("mutate", "apps", "run"),
      }).status,
    ).toBe("unchanged");
  });

  it("writes an executable on an agent that holds execute:executable:*", () => {
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
    const result = ensureAgentCeilingCapability({
      agentId: AGENT,
      explicitOverBreakGlass: true,
      capability: cap("execute", "executable", "ssh"),
    });
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toContain("execute:executable:ssh");
    expect(ceilingKeys()).toContain("execute:executable:*");
    // The operator is told the real effect: the named command now runs in turns of people with no chat grant.
    expect(result.message).toContain("sem grant de chat");
  });

  it("stays unchanged when an ordinary capability already covers it, and on a second run", () => {
    ensureAgentCeilingCapability({
      agentId: AGENT,
      explicitOverBreakGlass: true,
      capability: cap("execute", "group", "apps"),
    });
    expect(
      ensureAgentCeilingCapability({
        agentId: AGENT,
        explicitOverBreakGlass: true,
        capability: cap("execute", "group", "apps"),
      }).status,
    ).toBe("unchanged");
    ensureAgentCeilingCapability({ agentId: AGENT, explicitOverBreakGlass: true, capability: cap("use", "app", "*") });
    expect(
      ensureAgentCeilingCapability({
        agentId: AGENT,
        explicitOverBreakGlass: true,
        capability: cap("use", "app", "omie"),
      }).status,
    ).toBe("unchanged");
  });

  it("does not duplicate a break-glass capability the agent already holds exactly", () => {
    runApprovedBreakGlassGrant("test fixture", () => ensureAgentRuntimeCapability(AGENT, cap("admin", "system", "*")));
    const again = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({
        agentId: AGENT,
        explicitOverBreakGlass: true,
        capability: cap("admin", "system", "*"),
      }),
    );
    expect(again.status).toBe("unchanged");
    expect(ceilingKeys().filter((key) => key === "admin:system:*")).toHaveLength(1);
  });

  it("writes a different break-glass entry that only another break-glass wildcard covered", () => {
    runApprovedBreakGlassGrant("test fixture", () => ensureAgentRuntimeCapability(AGENT, cap("admin", "system", "*")));
    const result = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({
        agentId: AGENT,
        explicitOverBreakGlass: true,
        capability: cap("execute", "executable", "*"),
      }),
    );
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toEqual(expect.arrayContaining(["admin:system:*", "execute:executable:*"]));
  });
});

// A contact grant brings the executor ceiling along (`permissions resolve`, `allow --agent`, an approved card). That
// ceiling keeps the old rule: a capability a break-glass wildcard covers is not written, because a written named
// executable would let every person with no chat grant, in any chat, run it, while the grant was for one person in one
// chat (security review of #1398).
describe("the executor ceiling that comes with a contact grant keeps the old rule", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ceiling-explicit-contact-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/ceiling-explicit-agent" });
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("does not write the executable for allow --to contact --agent, and does for allow --to agent", () => {
    const contact = createContact({ phone: "+15550001398", name: "Person A", status: "allowed" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363400000013980@g.us",
      chatType: "group",
    });
    const commands = new PermissionsCommands();
    commands.allow(
      "bash-here",
      `contact:${contact.id}`,
      AGENT,
      "execute:executable:bash",
      undefined,
      undefined,
      true,
      true,
      chat.id,
    );
    expect(ceilingKeys()).not.toContain("execute:executable:bash");
    expect(
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "bash") }).status,
    ).toBe("unchanged");

    commands.allow(
      "bash-agent",
      `agent:${AGENT}`,
      undefined,
      "execute:executable:bash",
      undefined,
      undefined,
      true,
      true,
    );
    expect(ceilingKeys()).toContain("execute:executable:bash");
  });
});

describe("an approved grant card for one person keeps the executor ceiling as it was", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ceiling-explicit-card-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/ceiling-explicit-agent" });
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("does not write bash on the ceiling, and a person in another chat with no grant still cannot run it", () => {
    const personA = createContact({ phone: "+15550001401", name: "Person A", status: "allowed" });
    const personB = createContact({ phone: "+15550001402", name: "Person B", status: "allowed" });
    const chatA = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363400000014010@g.us",
      chatType: "group",
    });
    const chatB = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363400000014020@g.us",
      chatType: "group",
    });

    const result = applyPermissionGrant({
      intent: "exact",
      scope: { type: "chat", chatId: chatA.id },
      capability: cap("execute", "executable", "bash"),
      contactId: personA.id,
      agentId: AGENT,
      requestId: "test-card",
    });
    const ceilingOperation = result.operations.find((operation) => operation.kind === "agent-ceiling");
    expect(ceilingOperation?.status).toBe("unchanged");
    expect(ceilingKeys()).not.toContain("execute:executable:bash");

    const ceiling = (
      getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(AGENT)?.defaults)?.capabilities ?? []
    ).filter((c): c is ContextCapability => typeof c !== "string");
    const turn = deriveTurnPower({
      agentId: AGENT,
      capabilities: ceiling,
      observationCapabilities: [],
      compartment: { type: "chat", id: chatB.id },
      actorPrincipal: { subjectType: "contact", subjectId: personB.id },
      actorResolution: "resolved",
      surfacePrincipal: { subjectType: "chat", subjectId: chatB.id },
      relayCaller: () => ({}),
    });
    expect(canWithCapabilities(turn.capabilities, "execute", "executable", "bash")).toBe(false);
  });
});

describe("which entries are named under a break-glass wildcard", () => {
  it("names a single executable, never a wildcard or a break-glass entry", () => {
    expect(namesUnderBreakGlass(cap("execute", "executable", "ssh"))).toBe(true);
    expect(namesUnderBreakGlass(cap("execute", "executable", "*"))).toBe(false);
    expect(namesUnderBreakGlass(cap("admin", "system", "*"))).toBe(false);
    expect(namesUnderBreakGlass(cap("admin", "system", "users"))).toBe(false);
    expect(namesUnderBreakGlass(cap("mutate", "apps", "run"))).toBe(false);
  });
});

describe("the allow preview warns as the apply will", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ceiling-explicit-preview-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/ceiling-explicit-agent" });
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("says the named executable will run in turns of people with no chat grant, and writes nothing", () => {
    const payload = new PermissionsCommands().allow(
      "ssh-agent",
      `agent:${AGENT}`,
      undefined,
      "execute:executable:ssh",
      undefined,
      undefined,
      false,
      true,
    );
    const operation = payload.operations.find((op) => op.kind === "agent-profile");
    expect(operation?.status).toBe("planned");
    expect(operation?.message).toContain("sem grant de chat");
    expect(ceilingKeys()).not.toContain("execute:executable:ssh");
  });
});

// The effect the grant has, fixed on purpose: a person's turn with no chat grant holds the break-glass wildcards back
// (`deny_execute:executable:*`), and an explicit, named executable on the agent ceiling passes that hold. So writing
// `execute:executable:ssh` lets that one command run in such a turn; any other command stays held.
describe("a named executable written on an admin agent's ceiling, in a person's turn with no chat grant", () => {
  const personTurn = (ceiling: ContextCapability[]) => [
    ...ceiling,
    { permission: "deny_admin", objectType: "system", objectId: "*" },
    { permission: "deny_execute", objectType: "executable", objectId: "*" },
  ];
  const admin = [cap("admin", "system", "*"), cap("execute", "executable", "*")];

  it("is held while only the wildcard covers it, and runs once written; other commands stay held", () => {
    expect(canWithCapabilities(personTurn(admin), "execute", "executable", "ssh")).toBe(false);
    const written = personTurn([...admin, cap("execute", "executable", "ssh")]);
    expect(canWithCapabilities(written, "execute", "executable", "ssh")).toBe(true);
    expect(canWithCapabilities(written, "execute", "executable", "rm")).toBe(false);
    expect(canWithCapabilities(written, "admin", "system", "*")).toBe(false);
  });
});
