import type { ContextCapability } from "../../router/router-db.js";
import { capabilityDeniedInPart, capabilitySetCovers } from "../delegation.js";
import { canWithCapabilities, materializeSubjectCapabilities } from "../provider-runtime.js";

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
    .map((deny) => scopeDenyTo(deny, capability))
    .some(
      (deny) =>
        capabilityDeniedInPart([deny], capability) &&
        // A deny of one object that the caller's own grants override (an exact grant of it) takes nothing away. A
        // pattern deny (`git*`) is never exempt: asking about the literal pattern says nothing of `git-push`.
        !(
          !/[*?]/.test(deny.objectId) &&
          canWithCapabilities(caller, deny.permission.slice("deny_".length), deny.objectType, deny.objectId)
        ) &&
        !agentDenies.some((own) => {
          const scoped = scopeDenyTo(own, capability);
          return (
            scoped.permission === deny.permission &&
            scoped.objectType === deny.objectType &&
            (scoped.objectId === "*" || scoped.objectId === deny.objectId)
          );
        }),
    );
}

/**
 * A deny with a wildcard object type (`deny_execute:*:git`) applies to every type, as the core matcher reads it:
 * compare it with `capability` as the deny of that type, so the overlap check sees it.
 */
function scopeDenyTo(deny: ContextCapability, capability: ContextCapability): ContextCapability {
  return deny.objectType === "*" ? { ...deny, objectType: capability.objectType } : deny;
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
