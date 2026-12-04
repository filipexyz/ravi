import { agentCan, canWithCapabilities, canWithCapabilityContext, localOperatorCan } from "../provider-runtime.js";
import { createLocalPermissionSource } from "./local.js";
import type { PermissionSource, ResourceSubject } from "./types.js";

/**
 * The resource-access calculation: what the mailbox, calendar, automation, scope and context checks ask the permission
 * provider chain. Shared by the default local source and by the resource source below, so the answer is the same by
 * construction.
 */
export function resourceAccessCalculation(
  subject: ResourceSubject,
  permission: string,
  objectType: string,
  objectId: string,
): boolean {
  switch (subject.kind) {
    case "local-operator":
      return localOperatorCan(permission, objectType, objectId);
    case "agent":
      return agentCan(subject.agentId, permission, objectType, objectId);
    case "capabilities":
      return canWithCapabilities([...subject.capabilities], permission, objectType, objectId);
    case "context":
      return canWithCapabilityContext(
        { ...subject.context, agentId: subject.context.agentId ?? subject.agentId },
        permission,
        objectType,
        objectId,
      );
  }
}

let instance: PermissionSource | null = null;

/**
 * The local permission source for resource questions (`resource-access`). Like the snapshot source it has no person-turn
 * calculation wired, so it never reaches into the runtime: the low-level modules that must ask (the scope gate, the
 * context registry, shell automation, the cron-shell allowlist) can import it without an import cycle. A person-turn
 * question to it fails with `AUTHORITY_UNAVAILABLE`; use `getLocalPermissionSource()`.
 */
export function getResourcePermissionSource(): PermissionSource {
  instance ??= createLocalPermissionSource({ resourceAccess: resourceAccessCalculation });
  return instance;
}
