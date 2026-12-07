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
  });

  it("writes an executable on an agent that holds execute:executable:*", () => {
    runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentRuntimeCapability(AGENT, cap("execute", "executable", "*")),
    );
    const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "ssh") });
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toContain("execute:executable:ssh");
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
});
