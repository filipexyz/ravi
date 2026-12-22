import { findContactsByTag } from "../../contacts.js";
import { OWNER_CONTACT_TAG } from "../../knowledge/owner.js";
import { deriveTurnAuthority } from "../../runtime/runtime-request-context.js";
import { createLocalPermissionSource } from "./local.js";
import { resourceAccessCalculation } from "./local-resource.js";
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
    // The very calculation the mailbox, calendar and gateway checks run, shared with the resource source below.
    resourceAccess: resourceAccessCalculation,
  });
  return instance;
}

/** For tests only: forget the shared instance (and its counters). Refused anywhere but a test run. */
export function resetLocalPermissionSourceForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("resetLocalPermissionSourceForTests is for tests only");
  instance = null;
}
