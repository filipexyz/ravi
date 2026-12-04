// What a relayed turn borrows from the turn that produced it: the caller's capabilities as a ceiling, the break-glass it
// withheld, the contact it acted for and the owner authority it still holds (PR 1b-0b of the permission source). Moved
// from the runtime without a change of logic: the runtime resolves what only it can (the turn origin, a person
// credential, a verified human request) and hands it in; everything that decides is here. It reads the store (the caller's
// context, the contact's chat overlay), unlike `turn-actor.ts`, which is pure.

import { canWithCapabilities } from "../capability-snapshot.js";
import { isActorBreakGlassDeny } from "../actor-break-glass.js";
import { isRelayHeldBelowAgent } from "../actor-limit.js";
import {
  resolveContactChatOverlay,
  USER_OVERLAY_AUTHORIZATION_MODE,
  type ContactChatOverlay,
} from "../contact-policy-permissions-provider.js";
import { DENY_RELATION_PREFIX } from "../delegation.js";
import { dbGetContext, type ContextCapability } from "../../router/router-db.js";

/** What the runtime resolves of a relayed prompt before asking who it borrows from. */
export interface RelayCallerInput {
  /**
   * The turn origin of the prompt: the context of the caller the relay was queued after, and whether the relay is a work
   * handoff (a bootstrap or a send, ask or execute between sessions). Null when the prompt has none.
   */
  readonly origin: { readonly callerContextId?: string; readonly workHandoff: boolean } | null;
  /** The person credential the relay carries, read only once the caller is known (a dead credential lends nothing). */
  readonly personCredential: () => { readonly usable: boolean; readonly contactId: string } | null;
  /** Whether a verified human request caller resolved for the prompt, read in the same order. */
  readonly humanRequest: () => boolean;
}

export interface RelayCaller {
  narrowing?: ContextCapability[];
  /** The producing turn's withheld break-glass (`deny_*`), carried as-is to the relayed turn. */
  breakGlassDenies?: ContextCapability[];
  /** The contact the producing turn acted for, so Console calls stay attributed to them. */
  contactId?: string;
  /** The producing turn held the agent's whole authority: the relay narrows its lineage, not its power. */
  unrestricted?: boolean;
  /**
   * The owner whose authority the producing turn carried (`permissions/owner-authority`), still valid now:
   * that turn's chat does not narrow them today. Never set for a person credential.
   */
  ownerContactId?: string;
}

export function deriveRelayCaller(input: RelayCallerInput): RelayCaller {
  const origin = input.origin;
  const callerContextId = origin?.callerContextId;
  if (!callerContextId) return {};
  const caller = dbGetContext(callerContextId);
  if (!caller) return { narrowing: [] };
  // A person's credential lends nothing of its own: the relay is that person's
  // turn (resolveAuthorityActorMetadata), built from their grants and with the
  // break-glass they do not hold withheld. A dead credential lends nothing.
  const person = input.personCredential();
  if (person) return person.usable ? { contactId: person.contactId } : { narrowing: [], contactId: person.contactId };
  const metadata = caller.metadata ?? {};
  const human = input.humanRequest();
  // A lost/revoked human handoff must not fall back to the agent's ambient
  // ceiling. The requester is explicit even when its proof no longer passes.
  const humanHandoffRefused = Boolean(
    origin &&
      origin.workHandoff &&
      (String(metadata.actorPrincipal).startsWith("contact:") || metadata.humanRequest) &&
      !human,
  );
  // Ordinary turn rotation revokes the key but intentionally keeps queued relays
  // usable. A profile reduction invalidates the authority snapshot as well.
  const profileRevoked = typeof metadata.permissionProfileRevokedAt === "number";
  // A lifted caller lent the agent's authority because its contact's own full access lifted the
  // chat overlay. A relay built later (an inform, answer or return queued after that turn, or any
  // handoff) re-validates the lift as the grants and tags stand now: once the full access is
  // withdrawn (an untag or `permissions deny`) or a grant in the chat narrows the contact, the
  // caller lends nothing, as a profile withdrawal does (review of #990, N2).
  const liftWithdrawn = metadata.userOverlay === "lifted" && !callerLiftStillHolds(metadata);
  const narrowed =
    metadata.actorAuthorizationMode === USER_OVERLAY_AUTHORIZATION_MODE || metadata.relayNarrowing === true || human;
  const actorPrincipal = typeof metadata.actorPrincipal === "string" ? metadata.actorPrincipal : "";
  const contactId = actorPrincipal.startsWith("contact:")
    ? actorPrincipal.slice("contact:".length)
    : typeof metadata.relayCallerContactId === "string"
      ? metadata.relayCallerContactId
      : undefined;
  // A person's turn in an ungoverned chat carries `deny_*` for withheld
  // break-glass. They are never a positive narrowing (a deny of the admin
  // shortcut would erase everything): the relayed turn gets the caller's
  // positive capabilities and re-applies the same denies, whether or not the
  // relay is a narrowed work handoff.
  const breakGlassDenies = caller.capabilities.filter(isActorBreakGlassDeny);
  const positiveCapabilities = caller.capabilities.filter((capability) => !isActorBreakGlassDeny(capability));
  // `narrowed` also covers a verified human handoff whose person (the operator) holds the agent's
  // whole authority: that relay carries its caller's capabilities as a ceiling, nothing less.
  // Held means the caller was narrowed to a contact's grants, held below break-glass, revoked or
  // itself a held relay; automation guards refuse only those (`isRelayHeldBelowAgent`).
  const callerHeld =
    profileRevoked ||
    humanHandoffRefused ||
    liftWithdrawn ||
    metadata.actorAuthorizationMode === USER_OVERLAY_AUTHORIZATION_MODE ||
    breakGlassDenies.length > 0 ||
    isRelayHeldBelowAgent(metadata);
  // A caller held below break-glass also caps the relay at its own positive
  // authority (even for inform/answer), so the target agent's own admin does
  // not reopen what the caller's denies withheld.
  const narrowedByCaller = narrowed || breakGlassDenies.length > 0;
  const lendsNothing = profileRevoked || humanHandoffRefused || liftWithdrawn;
  // Owner authority travels only from a turn that carried it, for the same contact, and only while the
  // chat that turn ran in still does not narrow the owner: a `deny_*` added there after a queued inform
  // was produced withdraws it (Devin on #1029).
  const callerOwner =
    typeof metadata.ownerAuthority === "string" && metadata.ownerAuthority.startsWith("contact:")
      ? metadata.ownerAuthority.slice("contact:".length)
      : undefined;
  const callerChat =
    typeof metadata.surfacePrincipal === "string" && metadata.surfacePrincipal.startsWith("chat:")
      ? metadata.surfacePrincipal.slice("chat:".length)
      : undefined;
  const ownerStillHolds = callerOwner !== undefined && !ownerNarrowedInChat(callerOwner, callerChat);
  const ownerContactId = callerOwner === contactId && !lendsNothing && ownerStillHolds ? callerOwner : undefined;
  return {
    ...(lendsNothing || narrowedByCaller ? { narrowing: lendsNothing ? [] : positiveCapabilities } : {}),
    ...(narrowed && !callerHeld ? { unrestricted: true } : {}),
    ...(ownerContactId ? { ownerContactId } : {}),
    ...(breakGlassDenies.length > 0 ? { breakGlassDenies } : {}),
    ...(contactId ? { contactId } : {}),
  };
}

/** The chat (if any) holds this owner below the agent now: a governing overlay with a `deny_*` that keeps it. */
function ownerNarrowedInChat(contactId: string, chatId: string | undefined): boolean {
  if (!chatId) return false;
  const overlay = resolveContactChatOverlay({ contactId, chatId });
  return overlay.active && !contactPowerCoversAgent(overlay);
}

/**
 * Whether a lifted caller's lift still holds: the same rule, read from the owner and chat its context recorded, against
 * the grants and tags as they are now. A lifted context without both fails closed.
 */
function callerLiftStillHolds(metadata: Record<string, unknown>): boolean {
  const owner = typeof metadata.userOverlayContact === "string" ? metadata.userOverlayContact : "";
  const chat = typeof metadata.userOverlayChat === "string" ? metadata.userOverlayChat : "";
  if (!owner.startsWith("contact:") || !chat.startsWith("chat:")) return false;
  return contactPowerCoversAgent(
    resolveContactChatOverlay({ contactId: owner.slice("contact:".length), chatId: chat.slice("chat:".length) }),
  );
}

/**
 * Lifted overlay (`permissions/user-overlay`). A governed chat narrows each sender to their chat
 * grants, but a contact whose own power covers the agent loses nothing to that: like the operator
 * relaying a thread, the turn takes the ungoverned path (agent identity, nothing withheld), so
 * automation it writes and the threads it opens are not held. Both must hold:
 *
 * - The contact's own power, held wherever it acts (global permission tags), holds full access
 *   (`admin:system:*`, the capability `permissions request full-access` grants). Admin on system
 *   short-circuits every check of the core matcher, in the issued snapshot and in the Bash hook's
 *   live executor ceiling alike, so it covers this agent, every agent a relay or a job of this turn
 *   can reach, and this agent raised later. Covering the agent's current effective set is not
 *   enough: an agent `deny_*` drops admin from that set while the live ceiling keeps the admin
 *   shortcut, and an inform relay or a job reaches a stronger agent (Devin on #990). A chat grant
 *   never counts, full access included: automation written under it would outlive the grant.
 * - Nothing in the overlay narrows the contact: no `deny_*` in a grant covering this chat, nor in
 *   the contact's own tags. With admin of its own, positive grants reduce nothing, so a deny is the
 *   only way the chat can hold the contact below the agent, and it keeps the overlay. Comparing
 *   effective sets cannot see it: an agent `deny_*` drops admin from both sides, while the live
 *   ceiling would hand back what the chat denied (CodeRabbit on #990).
 */
export function contactPowerCoversAgent(overlay: ContactChatOverlay): boolean {
  if (!canWithCapabilities(overlay.globalCapabilities, "admin", "system", "*")) return false;
  return !overlay.capabilities.some((capability) => capability.permission.startsWith(DENY_RELATION_PREFIX));
}
