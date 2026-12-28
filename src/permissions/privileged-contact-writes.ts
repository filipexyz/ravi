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
import { canonicalTagSlugsForAsset } from "../tags/helpers.js";
import { dbGetTagDefinition } from "../tags/tag-db.js";
import type { TagDefinition } from "../tags/types.js";
import { readPermissionTagCapabilities } from "./authorization-guidance.js";
import {
  BREAK_GLASS_REQUEST_COMMAND,
  breakGlassCapabilities,
  breakGlassOnlyReasons,
  CONTACT_AUTHORITY_REASON,
  contactAuthorityWriteRefused,
  contactsHoldingAuthorityReasons,
  isPermissionProfileDefinition,
  tagDefinitionBreakGlassReasons,
} from "./break-glass.js";
import { dbListContactChatGrants, dbListContactChatGrantsCoveringChat } from "./contact-chat-grants.js";
import { contactPermissionPolicyTags } from "./contact-policy-permissions-provider.js";
import { isPermissionPolicyTag, normalizePermissionTag } from "./permission-tags.js";
import "./source/owner-check.js";

/** Command guards never honor an approved scope (only the storage sinks do). */
const COMMAND_GUARD = { honorApproval: false } as const;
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
 * <contact> permission-owner`). Removing a tag is judged at the storage sink.
 */
export function assertBreakGlassTagWriteAllowed(action: string, addedSlugs: readonly string[]): void {
  const reasons = addedSlugs.flatMap((raw) => {
    // Same spelling the contact-policy provider reads (`permission.owner` = `permission-owner`).
    const slug = normalizePermissionTag(raw);
    return slug ? tagDefinitionBreakGlassReasons(slug, dbGetTagDefinition(slug)) : [];
  });
  if (!contactAuthorityWriteRefused(reasons, COMMAND_GUARD)) {
    // Round 7 of the review of #1565: any permission tag on a contact is the contact's authority; only the owner adds it.
    const authority = addedSlugs.some(isPermissionPolicyTag) ? [CONTACT_AUTHORITY_REASON] : [];
    if (!contactAuthorityWriteRefused(authority, COMMAND_GUARD)) return;
    throw new CliExpectedError(
      `${action}: a permission tag on a contact is that contact's permissions; only the owner adds it.`,
      "FULL_ACCESS_APPROVAL_REQUIRED",
      3,
      "Nothing was written. The owner runs the same command from their own turn (their verified DM) or from the operator terminal; no other agent turn can.",
    );
  }
  if (breakGlassOnlyReasons(reasons).length === 0) {
    throw new CliExpectedError(
      `${action}: a permission tag on a contact is that contact's permissions; only the owner adds it.`,
      "FULL_ACCESS_APPROVAL_REQUIRED",
      3,
      "Nothing was written. The owner runs the same command from their own turn (their verified DM) or from the operator terminal; no other agent turn can.",
    );
  }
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
  /** Removes exactly this origin. Revoking is a person's decision, never a retry step. */
  revokeCommand: string;
  /**
   * The grant is the only one in its chat or chat tag: revoking it leaves that
   * scope with no contact grant, so turns there use the agent identity, which
   * WIDENS access there (spec permissions/user-overlay).
   */
  widensChatAccess?: boolean;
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
    // A chat stays governed while any contact grant covers it (its own or one on a tag it carries).
    const lastInScope =
      grant.scopeType === "chat"
        ? dbListContactChatGrantsCoveringChat({
            chatId: grant.scopeId,
            chatTags: canonicalTagSlugsForAsset("chat", grant.scopeId),
          }).length === 1
        : dbListContactChatGrants({ scopeType: grant.scopeType, scopeId: grant.scopeId }).length === 1;
    return [
      {
        ...(lastInScope ? { widensChatAccess: true } : {}),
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

/**
 * The owner contacts (`permission-owner`), as ids only, for the structured
 * refusal. The free text never carries an owner's name or id: it can reach a
 * chat whose people may not see that identity (review N2 on #1188).
 */
function ownerContactRefs(): string[] {
  try {
    return findContactsByTag("permission-owner").map((contact) => `contact:${contact.id}`);
  } catch (error) {
    // The refusal must still say what to do; it names the operator without the owner.
    privilegedWritesLog.warn("Owner lookup failed while explaining a break-glass refusal", { error });
    return [];
  }
}

const OPERATOR_TEXT = "the operator of this installation, at a terminal on the host that runs this Ravi";

/**
 * Refuse, from an agent turn or a Console invocation, any write that makes an
 * identity resolve to a contact holding break-glass power, or that activates
 * such a contact: linking an identity, merging, setting its email or phone,
 * allowing or approving it (spec permissions/break-glass). Holding admin does
 * not lift this. The operator terminal is not refused.
 *
 * The refusal names every origin of the power (tag, or grant id + scope +
 * profile) and the two ways out: revoke the origin (the owner's write: from the owner's own turn or the
 * operator terminal, never another agent turn, round 7 of #1565), or have the operator run the same command
 * from the host terminal to keep the power.
 */
export function assertNoBreakGlassContactChange(action: string, contactIds: readonly string[]): void {
  const origins = contactIds.flatMap(contactBreakGlassOrigins);
  const reasons = [...new Set(origins.flatMap((origin) => origin.reasons))];
  if (breakGlassOnlyReasons(reasons).length === 0) {
    // Round 7 of the review of #1565: changing the identity, activation or merge of a contact that holds any
    // permission authority (the shell included) changes that authority; only the owner does it.
    const authority = [...reasons, ...contactsHoldingAuthorityReasons(contactIds)];
    if (!contactAuthorityWriteRefused(authority, COMMAND_GUARD)) return;
    throw new CliExpectedError(
      `${action}: the contact holds permissions; only the owner changes its identity, activation or merge.`,
      "FULL_ACCESS_APPROVAL_REQUIRED",
      3,
      "Nothing was written. The owner runs the same command from their own turn (their verified DM) or from the operator terminal; no other agent turn can.",
    );
  }
  if (!contactAuthorityWriteRefused(reasons, COMMAND_GUARD)) return;
  const revokeCommands = [...new Set(origins.map((origin) => origin.revokeCommand))];
  const widening = origins.filter((origin) => origin.widensChatAccess).map((origin) => origin.scope);
  const owners = ownerContactRefs();
  throw new CliExpectedError(
    `${action}: the contact holds break-glass power (${reasons.join(", ")}); an agent never changes its identities or activates it. ` +
      `Where it comes from: ${origins.map(describeOrigin).join("; ")}.`,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    "Do not revoke this on your own to get past the refusal: removing a person's power is a decision for the person responsible for this access (the operator or whoever asked). " +
      `Ask them first. Only if they explicitly want that power removed, the owner runs exactly (from their own turn or the operator terminal; another agent turn is refused): ${revokeCommands.join(" ; ")}; then retry. ` +
      (widening.length > 0
        ? `Warning: that is the last contact grant in ${widening.join(", ")}; revoking it makes that scope ungoverned, so turns there use the agent identity, which WIDENS access there. `
        : "") +
      `If the contact should keep the power, only ${OPERATOR_TEXT} can run this same command; no agent can. ` +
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
          ...(origin.widensChatAccess ? { widensChatAccess: true } : {}),
        })),
        revokeNeedsDecision: true,
        keepPowerBy: "operator-terminal",
        ...(owners.length > 0 ? { ownerContacts: owners } : {}),
      },
    },
  );
}
