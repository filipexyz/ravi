import { findContactsByTag } from "../../contacts.js";
import { OWNER_CONTACT_TAG } from "../../knowledge/owner.js";
import { contactTurnAuthority } from "../../runtime/runtime-request-context.js";
import { agentCan, canWithCapabilityContext, localOperatorCan } from "../provider-runtime.js";
import { createLocalPermissionSource } from "./local.js";
import type { PermissionSource } from "./types.js";

let instance: PermissionSource | null = null;

/**
 * The local permission source wired to today's calculation: the capabilities a live turn of that person in that chat
 * gets (`contactTurnAuthority`). Nothing imports this yet; the PRs that migrate callers will, area by area, behind
 * their `permissions.source.<area>` flag. It lives apart from `local.ts` so the source itself has no path into the
 * runtime.
 */
export function getLocalPermissionSource(): PermissionSource {
  instance ??= createLocalPermissionSource({
    turnAuthority: contactTurnAuthority,
    ownerContacts: () => findContactsByTag(OWNER_CONTACT_TAG),
    // The very functions the mailbox and calendar checks call today, so the answer is the same by construction.
    resourceAccess(query) {
      const { subject, permission, objectType, objectId } = query;
      switch (subject.kind) {
        case "local-operator":
          return localOperatorCan(permission, objectType, objectId);
        case "agent":
          return agentCan(subject.agentId, permission, objectType, objectId);
        case "context":
          return canWithCapabilityContext(subject.context, permission, objectType, objectId);
      }
    },
  });
  return instance;
}

/** For tests: forget the shared instance (and its counters). */
export function resetLocalPermissionSourceForTests(): void {
  instance = null;
}
