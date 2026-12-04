import type { ContextCapability } from "../../router/router-db.js";
import { capabilityDeniedInPart, capabilitySetCovers } from "../delegation.js";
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
  const agentDenies = agentCapabilities.filter((capability) => capability.permission.startsWith("deny_"));
  const missing = agentCapabilities
    .filter((capability) => !capability.permission.startsWith("deny_"))
    .filter(
      (capability) =>
        !capabilitySetCovers(caller, [capability]) ||
        // A caller deny that reaches part of the agent's grant (a deny of `git` under the agent's `executable:*`)
        // is a power the child would have and the caller does not, unless the agent carries that same deny.
        callerDenyReaches(caller, agentDenies, capability),
    );
  return { within: missing.length === 0, missing };
}

function callerDenyReaches(
  caller: ContextCapability[],
  agentDenies: ContextCapability[],
  capability: ContextCapability,
): boolean {
  return caller
    .filter((deny) => deny.permission.startsWith("deny_"))
    .some(
      (deny) =>
        capabilityDeniedInPart([deny], capability) &&
        !agentDenies.some(
          (own) =>
            own.permission === deny.permission &&
            own.objectType === deny.objectType &&
            (own.objectId === "*" || own.objectId === deny.objectId),
        ),
    );
}

/** The agent's grants approved at request time: what a delayed child may hold, at most. */
export function threadAgentCeilingSnapshot(
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): ContextCapability[] {
  return agentCapabilities
    .filter((capability) => !capability.permission.startsWith("deny_"))
    .map(({ permission, objectType, objectId }) => ({
      permission,
      objectType,
      objectId,
      source: "thread-agent-ceiling",
    }));
}

/** The agent's grants that the snapshot approved at request time does not cover (granted to it since). */
export function threadAgentBeyondSnapshot(
  snapshot: readonly ContextCapability[],
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): ContextCapability[] {
  return threadAgentCeilingSnapshot(agentId, agentCapabilities).filter(
    (capability) => !capabilitySetCovers([...snapshot], [capability]),
  );
}
