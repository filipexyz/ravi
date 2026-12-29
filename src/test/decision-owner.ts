import { createContact } from "../contacts.js";

/**
 * A thread decision always has a human owner (`decisions/owner-resolution.ts`): a test that asks one without an
 * owner needs an installation owner to fall back to. This seeds one contact with the owner tag and returns its id.
 */
export function seedDecisionOwner(phone = "5511900009901"): string {
  return createContact({ phone, name: "Owner", tags: ["permission-owner"], status: "allowed" }).id;
}
