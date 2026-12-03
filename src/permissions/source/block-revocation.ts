import { removeContactTag, type ContactPolicyActor } from "../../contacts.js";
import { contactPermissionPolicyTags } from "../contact-policy-permissions-provider.js";
import { revokeLiveRuntimeContextsForContactGrant } from "../../runtime/context-registry.js";
import { dbDeleteContactChatGrant, dbListContactChatGrants } from "../contact-chat-grants.js";

/**
 * What blocking a contact takes away (permission design, PR 2): every chat-scoped permission grant and every global
 * permission tag the contact holds, plus the live turns that were running on them. Blocking used to change only the
 * status, so the access stayed on the contact and came back with the next unblock, merge or new route.
 */
export interface BlockRevocationPlan {
  contactId: string;
  grants: Array<{ profileSlug: string; scopeType: "chat" | "chat_tag"; scopeId: string }>;
  tags: string[];
}

export interface BlockRevocationResult {
  grantsRevoked: number;
  tagsRemoved: number;
  liveContextsRevoked: number;
}

export function planBlockRevocation(contactId: string): BlockRevocationPlan {
  return {
    contactId,
    grants: dbListContactChatGrants({ contactId }).map((grant) => ({
      profileSlug: grant.profileSlug,
      scopeType: grant.scopeType,
      scopeId: grant.scopeId,
    })),
    tags: contactPermissionPolicyTags(contactId),
  };
}

/** Apply the plan. Each step is idempotent, so a run that stopped half way is finished by running it again. */
export function applyBlockRevocation(
  plan: BlockRevocationPlan,
  contactPhoneRef: string,
  actor?: ContactPolicyActor | null,
): BlockRevocationResult {
  let grantsRevoked = 0;
  let liveContextsRevoked = 0;
  for (const grant of plan.grants) {
    const deleted = dbDeleteContactChatGrant({
      contactId: plan.contactId,
      profileSlug: grant.profileSlug,
      scopeType: grant.scopeType,
      scopeId: grant.scopeId,
    });
    if (deleted) grantsRevoked += 1;
    liveContextsRevoked += revokeLiveRuntimeContextsForContactGrant(
      plan.contactId,
      `${grant.profileSlug}@${grant.scopeType === "chat" ? "chat" : "chat-tag"}:${grant.scopeId}`,
      { reason: "contact_blocked" },
    ).length;
  }
  let tagsRemoved = 0;
  for (const tag of plan.tags) {
    removeContactTag(contactPhoneRef, tag, actor);
    liveContextsRevoked += revokeLiveRuntimeContextsForContactGrant(plan.contactId, `${tag}@global`, {
      reason: "contact_blocked",
    }).length;
    tagsRemoved += 1;
  }
  return { grantsRevoked, tagsRemoved, liveContextsRevoked };
}
