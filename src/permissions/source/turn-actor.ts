// Who acted and where, read from the message metadata of a turn: the first facts the authority of a turn is derived from
// (PR 1b-0a of the permission source). Pure: no read of any store, no runtime module; the runtime hands in the metadata
// and the two facts about the surface it alone can compute.

import type { AuthorityPrincipal } from "../delegation.js";

/** The fields of the message metadata the actor and the surface are read from. */
export interface TurnActorMetadata {
  readonly actorType?: string;
  readonly contactId?: string;
  readonly actorAgentId?: string;
  readonly automationId?: string;
  readonly canonicalChatId?: string;
  readonly chatId?: unknown;
}

/** The person, agent or automation that acted, or null when the metadata names none. */
export function resolveActorPrincipal(actorMetadata: TurnActorMetadata | undefined): AuthorityPrincipal | null {
  if (actorMetadata?.actorType === "contact" && actorMetadata.contactId) {
    return { subjectType: "contact", subjectId: actorMetadata.contactId };
  }
  if (actorMetadata?.actorType === "agent" && actorMetadata.actorAgentId) {
    return { subjectType: "agent", subjectId: actorMetadata.actorAgentId };
  }
  if (actorMetadata?.actorType === "automation" && actorMetadata.automationId) {
    return { subjectType: "automation", subjectId: actorMetadata.automationId };
  }
  return null;
}

/** The chat the turn happened in (the canonical id first, the platform id as a fallback), or null. */
export function resolveSurfacePrincipal(actorMetadata: TurnActorMetadata | undefined): AuthorityPrincipal | null {
  const rawChatId = actorMetadata?.chatId;
  const chatId = actorMetadata?.canonicalChatId ?? (typeof rawChatId === "string" ? rawChatId : undefined);
  if (!chatId) return null;
  return { subjectType: "chat", subjectId: chatId };
}

/**
 * Whether the actor was resolved: a person or agent was named; or the producer supplied an external surface but no
 * actor (`missing_contact`, fail closed); or neither (`not_applicable`). Whether a surface counts as external is the
 * runtime's to say (it knows the local sentinel that is not one), so it hands in both facts.
 */
export function resolveActorResolution(
  actorPrincipal: AuthorityPrincipal | null,
  facts: { readonly promptHasExternalSurface: boolean; readonly actorHasExternalSurface: boolean },
): "resolved" | "missing_contact" | "not_applicable" {
  if (actorPrincipal) return "resolved";
  if (facts.promptHasExternalSurface && facts.actorHasExternalSurface) return "missing_contact";
  return "not_applicable";
}
