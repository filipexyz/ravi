import { findContactsByTag } from "../../contacts.js";
import { OWNER_CONTACT_TAG } from "../../knowledge/owner.js";
import { deriveTurnAuthority } from "../../runtime/runtime-request-context.js";
import { agentCan, canWithCapabilities, canWithCapabilityContext, localOperatorCan } from "../provider-runtime.js";
import { createLocalPermissionSource } from "./local.js";
import type { PermissionSource } from "./types.js";

let instance: PermissionSource | null = null;

/**
 * The local permission source wired to today's calculation: the capabilities a live turn of that person in that chat
 * gets (`deriveTurnAuthority`), and the resource checks of the gateway. It lives apart from `local.ts` so the source itself has no path into the
 * runtime.
 */
export function getLocalPermissionSource(): PermissionSource {
  instance ??= createLocalPermissionSource({
    turnAuthority: deriveTurnAuthority,
    ownerContacts: () => findContactsByTag(OWNER_CONTACT_TAG),
    // The very functions the mailbox and calendar checks call today, so the answer is the same by construction.
    resourceAccess(subject, permission, objectType, objectId) {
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
    },
  });
  return instance;
}

/** For tests only: forget the shared instance (and its counters). Refused anywhere but a test run. */
export function resetLocalPermissionSourceForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("resetLocalPermissionSourceForTests is for tests only");
  instance = null;
}
