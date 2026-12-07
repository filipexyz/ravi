import type { ContextCapability } from "../router/router-db.js";
import { BREAK_GLASS_CAPABILITIES } from "./break-glass.js";
import { canWithCapabilities, materializeSubjectCapabilities } from "./provider-runtime.js";

/**
 * Interpreters that run any program they are handed. The agent's executable
 * floor keeps them for the agent's own work, but in a person's turn they are the
 * same power as `execute:executable:*`: a script reaches everything the agent's
 * operating-system user can reach, which no shell guard can follow. They are
 * withheld from a person's turn like break-glass, unless the person holds them.
 */
export const ARBITRARY_CODE_EXECUTABLES: readonly string[] = ["bun", "node"];

/** The break-glass set of permissions/break-glass, plus the interpreters above, as targets to withhold. */
const BREAK_GLASS_TARGETS: ReadonlyArray<Pick<ContextCapability, "permission" | "objectType" | "objectId">> = [
  ...BREAK_GLASS_CAPABILITIES.map((value) => {
    const [permission = "", objectType = "", objectId = ""] = value.split(":");
    return { permission, objectType, objectId };
  }),
  ...ARBITRARY_CODE_EXECUTABLES.map((objectId) => ({ permission: "execute", objectType: "executable", objectId })),
];

/**
 * A turn a person triggered in a chat with no contact grants acts through the
 * agent identity as "everything of the agent except break-glass": for each
 * break-glass power (and arbitrary-code interpreter) the agent holds and the
 * contact does not, the turn carries a `deny_<permission>` entry. The snapshot matcher and the shell hook honor
 * it, so the admin shortcut keeps every ordinary capability (images, web, ...)
 * while system admin and arbitrary commands stay closed. The contact's own
 * capabilities still count in full.
 */
export function breakGlassDeniesForContact(
  agentCapabilities: ContextCapability[],
  contactId: string,
  contactCapabilities: ContextCapability[] = materializeSubjectCapabilities("contact", contactId),
): ContextCapability[] {
  return BREAK_GLASS_TARGETS.filter(
    (target) =>
      canWithCapabilities(agentCapabilities, target.permission, target.objectType, target.objectId) &&
      !canWithCapabilities(contactCapabilities, target.permission, target.objectType, target.objectId),
  ).map((target) => ({
    permission: `deny_${target.permission}`,
    objectType: target.objectType,
    objectId: target.objectId,
    source: ACTOR_BREAK_GLASS_SOURCE,
  }));
}

/**
 * A person's turn: the capabilities minus what is withheld, plus the denies. An
 * explicit capability for the exact object (an interpreter in the agent's floor)
 * would outrank its deny in the matcher, so the withheld entry itself is dropped
 * too; a wildcard stays and the deny withholds it.
 */
export function withholdFromTurn(capabilities: ContextCapability[], denies: ContextCapability[]): ContextCapability[] {
  if (denies.length === 0) return capabilities;
  const withheld = new Set(
    denies.map((deny) => `${deny.permission.slice("deny_".length)}:${deny.objectType}:${deny.objectId}`),
  );
  return [
    ...capabilities.filter(
      (capability) =>
        capability.objectId === "*" ||
        !withheld.has(`${capability.permission}:${capability.objectType}:${capability.objectId}`),
    ),
    ...denies,
  ];
}

export const ACTOR_BREAK_GLASS_SOURCE = "actor-break-glass";

/**
 * A `deny_*` entry for a break-glass target (what this module adds to a
 * person's turn). Matched by shape, not by `source`, so it survives storage.
 */
export function isActorBreakGlassDeny(capability: ContextCapability): boolean {
  if (!capability.permission.startsWith("deny_")) return false;
  const permission = capability.permission.slice("deny_".length);
  return BREAK_GLASS_TARGETS.some(
    (target) =>
      target.permission === permission &&
      target.objectType === capability.objectType &&
      target.objectId === capability.objectId,
  );
}

export function dedupeBreakGlassDenies(denies: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  return denies.filter((deny) => {
    const key = `${deny.permission}:${deny.objectType}:${deny.objectId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
