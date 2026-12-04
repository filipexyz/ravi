import type { ContextCapability } from "../../router/router-db.js";
import { capabilitySetCovers } from "../delegation.js";
import { materializeSubjectCapabilities } from "../provider-runtime.js";

/**
 * May a caller holding `callerCapabilities` open a thread that runs as `agentId` (`create-thread --agent`)?
 *
 * The child runs with the agent's own permissions, so opening it must never give the caller more power than it
 * holds: every capability the agent has must be one the caller already has, by the core matcher (wildcards and the
 * caller's own denies included). The agent's denies only narrow the child and are not required of the caller.
 * Each later turn in the thread is still limited by the verified person who sent it; this check is the ceiling at
 * creation. `missing` lists what the caller lacks, for an error that says what to ask for.
 */
export function threadAgentWithinCaller(
  callerCapabilities: readonly ContextCapability[],
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): { within: boolean; missing: ContextCapability[] } {
  const caller = [...callerCapabilities];
  const missing = agentCapabilities
    .filter((capability) => !capability.permission.startsWith("deny_"))
    .filter((capability) => !capabilitySetCovers(caller, [capability]));
  return { within: missing.length === 0, missing };
}
