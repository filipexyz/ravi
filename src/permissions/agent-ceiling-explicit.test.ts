// `permissions allow <profile> --to agent:<id>` must leave the asked capability on the agent's ceiling. An agent that
// holds it only through a break-glass wildcard (admin:system:*, execute:executable:*) used to get "already includes":
// nothing was written, and the grant lasted only as long as the break-glass did (revoking the admin dropped it, and the
// inventory showed no source for it). The ceiling now carries the explicit capability.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbCreateAgent, dbGetAgent, type ContextCapability } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  ensureAgentRuntimeCapability,
  getAgentRuntimePermissionsConfigFromDefaults,
} from "./agent-default-capabilities-provider.js";
import { ensureAgentCeilingCapability } from "./apply-grant.js";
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
    const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("mutate", "apps", "run") });
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toContain("mutate:apps:run");
    // The break-glass entry the agent already held stays on the ceiling.
    expect(ceilingKeys()).toContain("admin:system:*");
    expect(result.message).toContain("break-glass");
    // A second run finds the explicit entry and writes nothing.
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("mutate", "apps", "run") }).status).toBe(
      "unchanged",
    );
  });

  it("writes an executable on an agent that holds execute:executable:*", () => {
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
    const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "ssh") });
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toContain("execute:executable:ssh");
    expect(ceilingKeys()).toContain("execute:executable:*");
    // The operator is told the real effect: the named command now runs in turns of people with no chat grant.
    expect(result.message).toContain("sem grant de chat");
  });

  it("stays unchanged when an ordinary capability already covers it, and on a second run", () => {
    ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "group", "apps") });
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "group", "apps") }).status).toBe(
      "unchanged",
    );
    ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "app", "*") });
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "app", "omie") }).status).toBe(
      "unchanged",
    );
  });

  it("does not duplicate a break-glass capability the agent already holds exactly", () => {
    runApprovedBreakGlassGrant("test fixture", () => ensureAgentRuntimeCapability(AGENT, cap("admin", "system", "*")));
    const again = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("admin", "system", "*") }),
    );
    expect(again.status).toBe("unchanged");
    expect(ceilingKeys().filter((key) => key === "admin:system:*")).toHaveLength(1);
  });

  it("writes a different break-glass entry that only another break-glass wildcard covered", () => {
    runApprovedBreakGlassGrant("test fixture", () => ensureAgentRuntimeCapability(AGENT, cap("admin", "system", "*")));
    const result = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "*") }),
    );
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toEqual(expect.arrayContaining(["admin:system:*", "execute:executable:*"]));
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
