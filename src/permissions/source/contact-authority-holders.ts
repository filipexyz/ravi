import { getDb } from "../../router/router-db.js";
import { isPermissionPolicyTag, normalizePermissionTag } from "../permission-tags.js";

/**
 * Who holds a contact's authority, read the way the contact-policy provider reads it (review of #1565, round 7).
 * A global permission tag counts by `normalizePermissionTag` (the provider reads `permission.extra` as
 * `permission-extra`); a chat grant counts by its profile slug normalized the way the definition lookup normalizes it.
 * No content analysis: these answer only "does this write reach a contact's authority?".
 */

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

/** The definition slug a tag or grant spelling resolves to, with the tag store's own normalizer. */
function definitionSlug(value: string): string | null {
  const { tryNormalizeTagSlug } = require("../../tags/tag-db.js") as typeof import("../../tags/tag-db.js");
  return tryNormalizeTagSlug(value);
}

/** The profile definition a global permission tag is read as (the provider normalizes, then looks the slug up). */
function profileOfPermissionTag(tag: string): string | null {
  if (!isPermissionPolicyTag(tag)) return null;
  const normalized = normalizePermissionTag(tag);
  return normalized ? definitionSlug(normalized) : null;
}

function contactPolicyTags(contactId: string): string[] {
  // Policy tags live in the contacts database; the contacts module reads both stores. Lazy: contacts imports this.
  const { contactPolicyTagSlugs } = require("../../contacts.js") as typeof import("../../contacts.js");
  return contactPolicyTagSlugs(contactId);
}

/** The contact holds any permission authority: a tag the provider reads as a permission profile, or a chat grant. */
export function contactHoldsAuthority(contactId: string): boolean {
  if (!contactId) return false;
  const bound = rows<{ slug: string }>(
    `SELECT t.slug AS slug FROM tag_bindings b JOIN tag_definitions t ON t.id = b.tag_id
      WHERE b.asset_type = 'contact' AND b.asset_id = ?`,
    contactId,
  ).map((row) => row.slug);
  if ([...bound, ...contactPolicyTags(contactId)].some(isPermissionPolicyTag)) return true;
  return (
    (rows<{ n: number }>("SELECT COUNT(*) AS n FROM permission_contact_chat_grants WHERE contact_id = ?", contactId)[0]
      ?.n ?? 0) > 0
  );
}

/** Every contact holding a profile, in any scope and any store, whatever spelling it was written with. */
export function profileHolders(slug: string): string[] {
  const target = definitionSlug(slug);
  if (!target) return [];
  const holders = new Set<string>();
  for (const row of rows<{ asset_id: string; slug: string }>(
    `SELECT b.asset_id AS asset_id, t.slug AS slug FROM tag_bindings b JOIN tag_definitions t ON t.id = b.tag_id
      WHERE b.asset_type = 'contact'`,
  )) {
    if (profileOfPermissionTag(row.slug) === target) holders.add(row.asset_id);
  }
  for (const row of rows<{ contact_id: string; profile_slug: string }>(
    "SELECT contact_id, profile_slug FROM permission_contact_chat_grants",
  )) {
    if (definitionSlug(row.profile_slug) === target) holders.add(row.contact_id);
  }
  const { listContactPolicyTagSlugs } = require("../../contacts.js") as typeof import("../../contacts.js");
  for (const { contactId, tags } of listContactPolicyTagSlugs()) {
    if (tags.some((tag) => profileOfPermissionTag(tag) === target)) holders.add(contactId);
  }
  return [...holders];
}

/** Contacts holding a chat grant scoped on a chat tag, whatever spelling the scope was written with. */
export function chatTagGrantHolders(slug: string): string[] {
  const target = definitionSlug(slug);
  if (!target) return [];
  return [
    ...new Set(
      rows<{ contact_id: string; scope_id: string }>(
        "SELECT contact_id, scope_id FROM permission_contact_chat_grants WHERE scope_type = 'chat_tag'",
      )
        .filter((row) => definitionSlug(row.scope_id) === target)
        .map((row) => row.contact_id),
    ),
  ];
}
