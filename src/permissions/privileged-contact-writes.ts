/**
 * Guards for contact writes that confer permission authority.
 *
 * Provider-owned `permission-*` tags (and contact chat grants) turn into
 * capabilities, with `permission-admin|owner|superadmin` giving
 * `admin:system:*`. A contact, tag or tag-rule write grant is weaker than that,
 * so writing those tags, binding identities to a contact that holds them, or
 * merging such a contact needs admin authority. `ravi permissions allow`
 * (src/permissions/apply-grant.ts) stays the way to grant them.
 */
import { CliExpectedError } from "../cli/expected-error.js";
import { findContactsByTag } from "../contacts.js";
import { dbGetTagDefinition } from "../tags/tag-db.js";
import type { TagDefinition } from "../tags/types.js";
import { readPermissionTagCapabilities } from "./authorization-guidance.js";
import {
  BREAK_GLASS_REQUEST_COMMAND,
  breakGlassCapabilities,
  callerIsAgentOrRemote,
  isPermissionProfileDefinition,
  tagDefinitionBreakGlassReasons,
} from "./break-glass.js";
import { dbListContactChatGrants } from "./contact-chat-grants.js";
import { contactPermissionPolicyTags } from "./contact-policy-permissions-provider.js";
import { isPermissionPolicyTag, normalizePermissionTag } from "./permission-tags.js";
import { getScopeContext, isScopeEnforced } from "./scope.js";
import { logger } from "../utils/logger.js";

const privilegedWritesLog = logger.child("permissions:privileged-contact-writes");

export { isPermissionPolicyTag };

/** The caller holds admin:system:* (the local operator, or an admin principal). */
export function callerHasAdminAuthority(): boolean {
  return !isScopeEnforced(getScopeContext());
}

/** Contacts whose tags or chat grants confer capabilities. */
export function contactHoldsPermissionAuthority(contactId: string): boolean {
  return contactPermissionPolicyTags(contactId).length > 0 || dbListContactChatGrants({ contactId }).length > 0;
}

function denied(message: string): CliExpectedError {
  return new CliExpectedError(
    message,
    "PERMISSION_DENIED",
    1,
    "Grant permission profiles with 'ravi permissions allow', or run this as an admin principal",
  );
}

/** Refuse writing (adding or removing) permission tags without admin authority. */
export function assertPermissionTagWriteAuthority(action: string, tags: readonly string[]): void {
  const privileged = tags.filter(isPermissionPolicyTag);
  if (privileged.length === 0 || callerHasAdminAuthority()) return;
  throw denied(`${action}: ${privileged.join(", ")} is a provider-owned permission tag and needs admin authority.`);
}

/** Refuse changing identities or bindings of contacts that hold permission authority. */
export function assertPrivilegedContactWriteAuthority(action: string, contactIds: readonly string[]): void {
  if (callerHasAdminAuthority()) {
    // Holding admin lifts the generic check below, never the break-glass one.
    assertNoBreakGlassContactChange(action, contactIds);
    return;
  }
  const privileged = contactIds.filter(contactHoldsPermissionAuthority);
  if (privileged.length === 0) return;
  throw denied(
    `${action}: contact ${privileged.join(", ")} holds permission authority, so this needs admin authority.`,
  );
}

/**
 * Refuse creating, changing, binding or unbinding a provider-owned permission
 * tag (a `permission-*` slug, or a definition with kind system and source
 * permissions) through the generic tags commands without admin authority.
 */
export function assertProviderOwnedTagWriteAuthority(
  action: string,
  slug: string,
  definitionIsPermission: boolean,
): void {
  if (!definitionIsPermission && !isPermissionPolicyTag(slug)) return;
  if (callerHasAdminAuthority()) return;
  throw denied(`${action}: ${slug} is a provider-owned permission tag and needs admin authority.`);
}

function breakGlassDenied(message: string): CliExpectedError {
  return new CliExpectedError(
    message,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    `Break-glass power (admin:system:* or execute:executable:*) reaches a contact only through operator approval: ${BREAK_GLASS_REQUEST_COMMAND}`,
  );
}

/**
 * Refuse giving break-glass power by tagging, from an agent turn or a Console
 * invocation (spec permissions/break-glass). Holding admin does not lift this.
 * The local operator terminal keeps the owner bootstrap (`ravi contacts tag
 * <contact> permission-owner`). Removing a tag is never refused here.
 */
export function assertBreakGlassTagWriteAllowed(action: string, addedSlugs: readonly string[]): void {
  if (!callerIsAgentOrRemote()) return;
  const reasons = addedSlugs.flatMap((raw) => {
    // Same spelling the contact-policy provider reads (`permission.owner` = `permission-owner`).
    const slug = normalizePermissionTag(raw);
    return slug ? tagDefinitionBreakGlassReasons(slug, dbGetTagDefinition(slug)) : [];
  });
  if (reasons.length === 0) return;
  throw breakGlassDenied(
    `${action}: ${[...new Set(reasons)].join(", ")} confers break-glass power; an agent never grants it by tagging.`,
  );
}

/**
 * Refuse a permission profile definition (kind system, source permissions)
 * that would carry break-glass capabilities, from any caller. Admin profiles
 * have no definition, and full-access is built in: no definition needs them.
 */
export function assertPermissionDefinitionWithoutBreakGlass(
  action: string,
  slug: string,
  resulting: Pick<TagDefinition, "kind" | "source" | "metadata"> | null,
): void {
  if (!resulting || !isPermissionProfileDefinition(resulting)) return;
  const reasons = breakGlassCapabilities(readPermissionTagCapabilities(resulting as TagDefinition));
  if (reasons.length === 0) return;
  throw breakGlassDenied(
    `${action}: ${slug} would carry ${reasons.join(", ")}; a permission profile never carries break-glass power.`,
  );
}

/** Where one piece of a contact's break-glass power comes from, and how to remove it. */
export interface ContactBreakGlassOrigin {
  contactId: string;
  /** A global permission tag on the contact, or a grant bound to a chat or chat tag. */
  source: "contact-tag" | "contact-chat-grant";
  profile: string;
  /** `global`, `chat:<id>` or `chat-tag:<tag>`. */
  scope: string;
  /** The grant row id; absent for a tag. */
  grantId?: string;
  /** The break-glass power this origin carries (`admin:system:*`, `<slug> (admin profile)`, ...). */
  reasons: string[];
  /** Removes exactly this origin (reducing power; it never needs approval). */
  revokeCommand: string;
}

/**
 * Every place a contact's break-glass power comes from: its permission tags
 * (global) and its grants in ANY chat or chat tag. A dormant (not allowed)
 * contact counts too. The same reads as `contactBreakGlassReasons`, kept apart
 * so the refusal can say where the power is.
 */
export function contactBreakGlassOrigins(contactId: string): ContactBreakGlassOrigin[] {
  const fromTags = contactPermissionPolicyTags(contactId).flatMap((slug): ContactBreakGlassOrigin[] => {
    const reasons = tagDefinitionBreakGlassReasons(slug, dbGetTagDefinition(slug));
    if (reasons.length === 0) return [];
    return [
      {
        contactId,
        source: "contact-tag",
        profile: slug,
        scope: "global",
        reasons,
        revokeCommand: `ravi permissions deny ${slug} --to contact:${contactId} --force --apply`,
      },
    ];
  });
  const fromGrants = dbListContactChatGrants({ contactId }).flatMap((grant): ContactBreakGlassOrigin[] => {
    const reasons = tagDefinitionBreakGlassReasons(grant.profileSlug, dbGetTagDefinition(grant.profileSlug));
    if (reasons.length === 0) return [];
    const scopeFlag = grant.scopeType === "chat" ? `--chat ${grant.scopeId}` : `--chat-tag ${grant.scopeId}`;
    return [
      {
        contactId,
        source: "contact-chat-grant",
        profile: grant.profileSlug,
        scope: grant.scopeType === "chat" ? `chat:${grant.scopeId}` : `chat-tag:${grant.scopeId}`,
        grantId: grant.id,
        reasons,
        revokeCommand: `ravi permissions deny ${grant.profileSlug} --to contact:${contactId} ${scopeFlag} --apply`,
      },
    ];
  });
  return [...fromTags, ...fromGrants];
}

/**
 * What break-glass power a contact holds or would hold once allowed: admin
 * tags by name, permission tags that carry break-glass, and chat grants whose
 * profile carries it. A dormant (not allowed) contact counts too.
 */
export function contactBreakGlassReasons(contactId: string): string[] {
  return [...new Set(contactBreakGlassOrigins(contactId).flatMap((origin) => origin.reasons))];
}

function describeOrigin(origin: ContactBreakGlassOrigin): string {
  const where =
    origin.source === "contact-tag"
      ? `tag ${origin.profile} (global)`
      : `grant ${origin.grantId}: ${origin.profile} in ${origin.scope}`;
  return `contact:${origin.contactId} ${where} carries ${origin.reasons.join(", ")}`;
}

/** Who can run the refused command with the power kept: the operator, named by the owner tag when there is one. */
function operatorDescription(): string {
  let owners: Array<{ id: string; name: string | null }> = [];
  try {
    owners = findContactsByTag("permission-owner").map((contact) => ({ id: contact.id, name: contact.name }));
  } catch (error) {
    // The refusal must still say what to do; it names the operator without the owner.
    privilegedWritesLog.warn("Owner lookup failed while explaining a break-glass refusal", { error });
  }
  if (owners.length === 0) return "the operator, at a terminal on the host that runs this Ravi";
  const names = owners.map((owner) => (owner.name ? `${owner.name} (contact:${owner.id})` : `contact:${owner.id}`));
  return `the operator (owner: ${names.join(", ")}), at a terminal on the host that runs this Ravi`;
}

/**
 * Refuse, from an agent turn or a Console invocation, any write that makes an
 * identity resolve to a contact holding break-glass power, or that activates
 * such a contact: linking an identity, merging, setting its email or phone,
 * allowing or approving it (spec permissions/break-glass). Holding admin does
 * not lift this. The operator terminal is not refused.
 *
 * The refusal names every origin of the power (tag, or grant id + scope +
 * profile) and the two ways out: revoke the origin (a reduction, which any
 * caller allowed to revoke may run), or have the operator run the same command
 * from the host terminal to keep the power.
 */
export function assertNoBreakGlassContactChange(action: string, contactIds: readonly string[]): void {
  if (!callerIsAgentOrRemote()) return;
  const origins = contactIds.flatMap(contactBreakGlassOrigins);
  const reasons = [...new Set(origins.flatMap((origin) => origin.reasons))];
  if (reasons.length === 0) return;
  const revokeCommands = [...new Set(origins.map((origin) => origin.revokeCommand))];
  const operator = operatorDescription();
  throw new CliExpectedError(
    `${action}: the contact holds break-glass power (${reasons.join(", ")}); an agent never changes its identities or activates it. ` +
      `Where it comes from: ${origins.map(describeOrigin).join("; ")}.`,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    `If the contact should NOT keep that power, revoke it and retry: ${revokeCommands.join(" ; ")}. ` +
      `If it should keep it, only ${operator} can run this same command; no agent can. ` +
      `To give full access in one conversation later, use: ${BREAK_GLASS_REQUEST_COMMAND}`,
    {
      suggestions: revokeCommands,
      refusal: {
        kind: "contact_break_glass",
        action,
        contacts: [...new Set(contactIds)].map((id) => `contact:${id}`),
        origins: origins.map((origin) => ({
          contact: `contact:${origin.contactId}`,
          source: origin.source,
          profile: origin.profile,
          scope: origin.scope,
          ...(origin.grantId ? { grantId: origin.grantId } : {}),
          reasons: origin.reasons,
        })),
        keepPowerBy: operator,
      },
    },
  );
}
