import type { ContextCapability } from "../../router/router-db.js";
import { capabilityDeniedInPart, capabilitySetCovers } from "../delegation.js";
import { materializeSubjectCapabilities } from "../provider-runtime.js";

/**
 * May a caller holding `callerCapabilities` open a thread that runs as `agentId` (`create-thread --agent`)?
 *
 * The child runs with the agent's own permissions, so opening it must never give the caller more power than it
 * holds. Each grant of the agent must be covered by the caller's grants (`capabilitySetCovers`) and reached by none
 * of the caller's denies (`capabilityDeniedInPart`, the overlap the core uses to build effective capabilities: a
 * deny of one object reaches a wildcard grant that includes it). No exception is made: a caller deny that reaches
 * part of a grant refuses the agent even when the agent carries a similar deny or the caller an exact grant. The
 * agent's own denies are not required of the caller. `missing` lists what the caller lacks, for the error.
 */
export function threadAgentWithinCaller(
  callerCapabilities: readonly ContextCapability[],
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): { within: boolean; missing: ContextCapability[] } {
  const caller = [...callerCapabilities];
  const missing = agentCapabilities
    .filter((capability) => !capability.permission.startsWith("deny_"))
    .filter((capability) => !capabilitySetCovers(caller, [capability]) || capabilityDeniedInPart(caller, capability));
  return { within: missing.length === 0, missing };
}

/**
 * The agent's grants and denies approved at request time: a delayed child may hold no grant beyond them and must
 * still carry every deny among them.
 */
export function threadAgentCeilingSnapshot(
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): ContextCapability[] {
  return agentCapabilities.map(({ permission, objectType, objectId }) => ({
    permission,
    objectType,
    objectId,
    source: "thread-agent-ceiling",
  }));
}

/**
 * What changed in the agent since the request's snapshot that gives the child more: a grant the snapshot does not
 * cover (granted since) or a deny of the snapshot the agent no longer carries (removed since).
 */
export function threadAgentBeyondSnapshot(
  snapshot: readonly ContextCapability[],
  agentId: string,
  agentCapabilities: readonly ContextCapability[] = materializeSubjectCapabilities("agent", agentId),
): ContextCapability[] {
  const isDeny = (capability: ContextCapability) => capability.permission.startsWith("deny_");
  const snapshotGrants = snapshot.filter((capability) => !isDeny(capability));
  const current = threadAgentCeilingSnapshot(agentId, agentCapabilities);
  const addedGrants = current
    .filter((capability) => !isDeny(capability))
    .filter((capability) => !capabilitySetCovers([...snapshotGrants], [capability]));
  const removedDenies = snapshot
    .filter(isDeny)
    .filter(
      (deny) =>
        !current.some(
          (own) =>
            own.permission === deny.permission && own.objectType === deny.objectType && own.objectId === deny.objectId,
        ),
    );
  return [...addedGrants, ...removedDenies];
}
