import { getDb } from "../../router/router-db.js";
import type { ContextCapability } from "../../router/router-db.js";
import { normalizePermissionTag } from "../permission-tags.js";
import { capabilitiesReachShell } from "./shell-reach.js";

/**
 * Whether a contact's EFFECTIVE authority reaches the shell (review of #1565, round 6): the union of every permission
 * profile the contact holds, in any scope (global tags in both stores, every chat grant), read without the denies.
 * A contact's turn in a chat gets the union of the grants that cover it, so one profile can carry `use:tool:Bash` and
 * another `execute:executable:bun`; judging profiles one at a time misses that. Deliberately coarse: scopes are not
 * separated and denies are not subtracted, so it can only say "reaches" more often than the provider grants, never less.
 */

type Capability = Pick<ContextCapability, "permission" | "objectType" | "objectId">;

export interface ContactShellReachInput {
  contactId: string;
  /** A profile definition being written: these capabilities replace the stored ones (null = not a profile). */
  override?: { slug: string; capabilities: readonly Capability[] | null };
  /** Profiles the write adds to the contact (a new tag binding, policy tag or chat grant). */
  addedProfiles?: readonly string[];
}

/** Capabilities of a stored profile, read the way the provider reads it; null when the slug is not a profile. */
export type ProfileCapabilitiesLookup = (slug: string) => readonly Capability[] | null;

function missingTable(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

function rows<T>(sql: string, ...params: string[]): T[] {
  try {
    return getDb()
      .prepare(sql)
      .all(...params) as T[];
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
}

/** Every profile slug a contact holds, in any scope and any store. */
export function contactProfileSlugs(contactId: string): string[] {
  const bound = rows<{ slug: string }>(
    `SELECT t.slug AS slug FROM tag_bindings b JOIN tag_definitions t ON t.id = b.tag_id
      WHERE b.asset_type = 'contact' AND b.asset_id = ?`,
    contactId,
  ).map((row) => row.slug);
  // Policy tags live in the contacts database; the contacts module reads both stores. Lazy: contacts imports this.
  const { contactPolicyTagSlugs } = require("../../contacts.js") as typeof import("../../contacts.js");
  const policy = contactPolicyTagSlugs(contactId);
  const granted = rows<{ profile_slug: string }>(
    "SELECT profile_slug FROM permission_contact_chat_grants WHERE contact_id = ?",
    contactId,
  ).map((row) => row.profile_slug);
  return [...new Set([...bound, ...policy, ...granted])];
}

/** Every contact holding a profile, in any scope and any store. */
export function profileHolders(slug: string): string[] {
  const spellings = [...new Set([slug, normalizePermissionTag(slug) ?? slug])];
  const holders = spellings.flatMap((spelling) => [
    ...rows<{ asset_id: string }>(
      `SELECT b.asset_id AS asset_id FROM tag_bindings b JOIN tag_definitions t ON t.id = b.tag_id
        WHERE b.asset_type = 'contact' AND t.slug = ?`,
      spelling,
    ).map((row) => row.asset_id),
    // Policy tags are mirrored into tag bindings, so the bindings above already list their holders.
    ...rows<{ contact_id: string }>(
      "SELECT contact_id FROM permission_contact_chat_grants WHERE profile_slug = ?",
      spelling,
    ).map((row) => row.contact_id),
  ]);
  return [...new Set(holders)];
}

/** Contacts holding a chat grant scoped on a chat tag. */
export function chatTagGrantHolders(slug: string): string[] {
  return [
    ...new Set(
      rows<{ contact_id: string }>(
        "SELECT contact_id FROM permission_contact_chat_grants WHERE scope_type = 'chat_tag' AND scope_id = ?",
        slug,
      ).map((row) => row.contact_id),
    ),
  ];
}

/** The contact's effective authority, with the write applied, reaches the shell. */
export function contactReachesShell(input: ContactShellReachInput, lookup: ProfileCapabilitiesLookup): boolean {
  const slugs = [...new Set([...contactProfileSlugs(input.contactId), ...(input.addedProfiles ?? [])])];
  const overridden = input.override
    ? new Set([input.override.slug, normalizePermissionTag(input.override.slug) ?? input.override.slug])
    : null;
  const capabilities = slugs.flatMap((slug) => {
    const spellings = [...new Set([slug, normalizePermissionTag(slug) ?? slug])];
    return spellings.flatMap((spelling) =>
      overridden?.has(spelling) ? [...(input.override?.capabilities ?? [])] : [...(lookup(spelling) ?? [])],
    );
  });
  // An executable acts only with the shell, so for a contact a profile naming any executable, or a deny on an
  // executable or on the shell, counts as shell power (security lens B1, round 5): whichever profile carries Bash.
  if (capabilities.some(namesShellPower)) return true;
  const positive = capabilities
    .filter((capability) => !capability.permission.trim().toLowerCase().startsWith("deny_"))
    .map((capability) => ({
      permission: capability.permission.trim().toLowerCase(),
      objectType: capability.objectType.trim().toLowerCase(),
      objectId: capability.objectId.trim(),
      source: "grant",
    }));
  return capabilitiesReachShell(positive);
}

function namesShellPower(capability: Capability): boolean {
  const permission = capability.permission.trim().toLowerCase();
  const objectType = capability.objectType.trim().toLowerCase();
  if (objectType === "executable" && (permission === "execute" || permission === "deny_execute")) return true;
  return permission === "deny_use" && objectType === "tool" && capability.objectId.trim().toLowerCase() === "bash";
}
