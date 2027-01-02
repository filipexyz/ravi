import { findContactsByTag } from "../../contacts.js";
import { OWNER_CONTACT_TAG } from "../../knowledge/owner.js";
import { deriveTurnAuthority } from "../../runtime/runtime-request-context.js";
import { authorityDocumentReaderStatus } from "../../cloud-auth/authority-reader.js";
import { shadowWriter, simulateConsoleTurn } from "../../cloud-auth/authority-simulation.js";
import { capabilitySetCovers } from "../delegation.js";
import { withConsoleShadow } from "./console-shadow.js";
import { createLocalPermissionSource } from "./local.js";
import { resourceAccessCalculation } from "./local-resource.js";
import type { PermissionSource } from "./types.js";

let instance: PermissionSource | null = null;

/**
 * The local permission source wired to today's calculation: the capabilities a live turn of that person in that chat
 * gets (`deriveTurnAuthority`), and the resource checks of the gateway. It lives apart from `local.ts` so the source itself has no path into the
 * runtime.
 *
 * Beside it runs the simulation of the Console as the authority (slice 0 of spec cloud/authority): only inside the
 * daemon, where the authority reader holds the signed document, every person-turn decision is also computed as the
 * document would give it and recorded next to the local one. The decision applied is always the local one.
 */
export function getLocalPermissionSource(): PermissionSource {
  instance ??= withConsoleShadow(
    createLocalPermissionSource({
      turnAuthority: deriveTurnAuthority,
      ownerContacts: () => findContactsByTag(OWNER_CONTACT_TAG),
      // The very calculation the mailbox, calendar and gateway checks run, shared with the resource source below.
      resourceAccess: resourceAccessCalculation,
    }),
    {
      simulate: ({ contactId, ceiling }) => {
        const reader = authorityDocumentReaderStatus();
        // Outside the daemon (a CLI process, a test) there is no reader: nothing to simulate, nothing recorded.
        if (!reader) throw new Error("no authority reader in this process");
        return simulateConsoleTurn(reader.document, { contactId, ceiling });
      },
      // Queued and written off the turn's path; a full queue or a failed write is counted, never blocks the turn.
      record: (entry) => shadowWriter().enqueue(entry),
      covers: (set, entry) => capabilitySetCovers([...set], [entry]),
      now: () => Date.now(),
    },
  );
  return instance;
}

/** For tests only: forget the shared instance (and its counters). Refused anywhere but a test run. */
export function resetLocalPermissionSourceForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("resetLocalPermissionSourceForTests is for tests only");
  instance = null;
}
