/**
 * Apply an approved `agent-full-access` grant request: raise one agent's own
 * runtime profile to full-access, exactly as the approved plan says.
 *
 * Core only, no channel. It runs inside `runApprovedBreakGlassGrant`, the one
 * scope where the storage sinks accept break-glass from a non-terminal caller,
 * and only after `decideGrantRequest` claimed an owner's verified approval.
 */
import {
  agentContactSandboxMode,
  buildAgentRuntimePermissionsDefaults,
  getAgentRuntimePermissionsConfigFromDefaults,
} from "../agent-default-capabilities-provider.js";
import { CONTACT_SANDBOX_APPROVAL_PREFIX, runApprovedBreakGlassGrant } from "../break-glass.js";
import { getAgent, rebaseAgentDefaults } from "../../router/config.js";
import { revokeLiveRuntimeContextsForAgent } from "../../runtime/context-registry.js";
import type { AgentContactSandboxGrantPlan, AgentFullAccessGrantPlan } from "./types.js";

/** The agent's runtime profile as a plan records it: `bootstrap` when nothing is stored. */
export function agentRuntimeProfileOf(agentId: string): string | null {
  const agent = getAgent(agentId);
  if (!agent) return null;
  return getAgentRuntimePermissionsConfigFromDefaults(agent.defaults)?.profile ?? "bootstrap";
}

export class AgentPlanStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentPlanStaleError";
  }
}

export interface AgentFullAccessApplyResult {
  readonly changed: boolean;
  readonly beforeProfile: string;
}

/**
 * Raise the agent to full-access. Refuses (throws) when the agent is gone or
 * its profile is no longer the one the approver saw: the approval was for that
 * exact change. Live runtime contexts of the agent are revoked before and after
 * the write, as `ravi agents permissions` does, so the new authority appears
 * only in a newly issued context.
 */
export function applyAgentFullAccessPlan(
  requestId: string,
  plan: AgentFullAccessGrantPlan,
): AgentFullAccessApplyResult {
  return runApprovedBreakGlassGrant(requestId, () => {
    const agent = getAgent(plan.agentId);
    if (!agent) throw new AgentPlanStaleError(`Agent ${plan.agentId} no longer exists; nothing was applied.`);
    const before = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
    const current = before?.profile ?? "bootstrap";
    if (current === "full-access") return { changed: false, beforeProfile: current };
    if (current !== plan.beforeProfile) {
      throw new AgentPlanStaleError(
        `Agent ${plan.agentId} changed from ${plan.beforeProfile} to ${current} after the request; nothing was applied. Ask again.`,
      );
    }
    const after = { ...(before ?? {}), profile: "full-access" as const };
    revokeLiveRuntimeContextsForAgent(plan.agentId);
    rebaseAgentDefaults(plan.agentId, agent.defaults, buildAgentRuntimePermissionsDefaults(agent.defaults, after));
    revokeLiveRuntimeContextsForAgent(plan.agentId);
    return { changed: true, beforeProfile: current };
  });
}

/** The agent's contact sandbox mode as a plan records it: `agent` when nothing is stored (the default). */
export function agentContactSandboxOf(agentId: string): string | null {
  const agent = getAgent(agentId);
  if (!agent) return null;
  return agentContactSandboxMode(getAgentRuntimePermissionsConfigFromDefaults(agent.defaults));
}

/**
 * Lift `contactSandbox: "restricted"` (back to the default, the agent's own sandbox) for the agent the owner approved, from the
 * mode it had when asked. The approval scope is the only one that opens the
 * contact-sandbox guard (`CONTACT_SANDBOX_APPROVAL_PREFIX`); a full-access
 * approval does not. Live contexts are revoked around the write.
 */
export function applyAgentContactSandboxPlan(
  requestId: string,
  plan: AgentContactSandboxGrantPlan,
): { readonly changed: boolean; readonly beforeContactSandbox: string } {
  return runApprovedBreakGlassGrant(`${CONTACT_SANDBOX_APPROVAL_PREFIX}${requestId}`, () => {
    const agent = getAgent(plan.agentId);
    if (!agent) throw new AgentPlanStaleError(`Agent ${plan.agentId} no longer exists; nothing was applied.`);
    const before = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
    const current = agentContactSandboxMode(before);
    if (current === "agent") return { changed: false, beforeContactSandbox: current };
    if (current !== plan.beforeContactSandbox) {
      throw new AgentPlanStaleError(
        `Agent ${plan.agentId} contact sandbox changed from ${plan.beforeContactSandbox} to ${current} after the request; nothing was applied. Ask again.`,
      );
    }
    // "agent" is the default: the approved change drops the explicit restriction.
    const { contactSandbox: _restricted, ...after } = before ?? {};
    revokeLiveRuntimeContextsForAgent(plan.agentId);
    rebaseAgentDefaults(plan.agentId, agent.defaults, buildAgentRuntimePermissionsDefaults(agent.defaults, after));
    revokeLiveRuntimeContextsForAgent(plan.agentId);
    return { changed: true, beforeContactSandbox: current };
  });
}
