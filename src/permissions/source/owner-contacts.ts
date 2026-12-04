import { findContactsByTag } from "../../contacts.js";
import { OWNER_CONTACT_TAG } from "../../knowledge/owner.js";

/**
 * The contacts that are the installation's owner NOW: tagged `permission-owner` and allowed. A blocked or pending
 * contact holds no capability, so it is no owner either, here or anywhere: this is the one definition (the grant request
 * that widens an agent, the org decisions and the turn of the owner all read it, none keeps a variant of its own). Read
 * at the time of the check, never cached.
 */
export function installationOwnerContactIds(): Set<string> {
  return new Set(
    findContactsByTag(OWNER_CONTACT_TAG)
      .filter((contact) => contact.status === "allowed")
      .map((contact) => contact.id),
  );
}

/** Whether this contact is the installation's owner now. A missing id is nobody. */
export function isInstallationOwnerContact(contactId: string | null | undefined): boolean {
  if (!contactId) return false;
  return installationOwnerContactIds().has(contactId);
}
