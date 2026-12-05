// How the marks a turn is issued with are READ by the code that decides on them (PR 1b-3b of the permission source): who
// carries the owner's authority, whether a relay is narrowed, the state of the contact overlay and the chat a job may bind
// to. Moved from inline expressions in the bash hook, the cron guard, the org-tag guard, the runtime lease and env and the
// audit-provenance readers without a change of logic (the golden `issued-marks.golden.json` is byte for byte the one taken
// before). Pure over a metadata record: the issuer (`turn-power.ts`) writes the marks, these are the only readers.

import type { ContextCapability } from "../../router/router-db.js";

type MetadataLike = Record<string, unknown> | null | undefined;

/** The turn carries an installation owner's authority (`ownerAuthority` names a principal). */
export function carriesOwnerAuthority(metadata: MetadataLike): boolean {
  return typeof metadata?.ownerAuthority === "string";
}

/** The contact whose owner authority the turn carries, from a `contact:<id>` mark; undefined for any other mark. */
export function ownerContactOfTurn(metadata: MetadataLike): string | undefined {
  const owner = metadata?.ownerAuthority;
  return typeof owner === "string" && owner.startsWith("contact:") ? owner.slice("contact:".length) : undefined;
}

/**
 * The contact behind the turn, whoever they are: the resolved actor (`actorPrincipal: contact:<id>`) or, for a relay, the
 * contact who asked (`relayCallerContactId`). Undefined when no person stands behind the turn (a job, an automation).
 */
export function personContactOfTurn(metadata: MetadataLike): string | undefined {
  const actor = metadata?.actorPrincipal;
  if (typeof actor === "string" && actor.startsWith("contact:") && actor.length > "contact:".length) {
    return actor.slice("contact:".length);
  }
  const relay = metadata?.relayCallerContactId;
  return typeof relay === "string" && relay.trim() ? relay.trim() : undefined;
}

/** The turn is a relay narrowed to its caller's capabilities (the lineage a revocation follows). */
export function isNarrowedRelay(metadata: MetadataLike): boolean {
  return metadata?.relayNarrowing === true;
}

/** The mark an issuer writes to say a context is a narrowed relay: the writer pairs with `isNarrowedRelay`. */
export function narrowedRelayMark(): { relayNarrowing: true } {
  return { relayNarrowing: true };
}

/** The sender's own power lifted the chat overlay for this turn. */
export function isOverlayLifted(metadata: MetadataLike): boolean {
  return metadata?.userOverlay === "lifted";
}

/** A contact grant in this chat governs the turn. */
export function isOverlayActive(metadata: MetadataLike): boolean {
  return metadata?.userOverlay === "active";
}

/**
 * The chat a job written by this turn may be bound to: the overlay chat of a turn narrowed to a contact's chat grants,
 * and, when `includeLifted`, of a turn whose overlay was lifted (re-evaluated on every run). Without the `chat:` prefix;
 * undefined when the turn is not bindable or records no chat.
 */
export function bindableOverlayChat(
  metadata: MetadataLike,
  options: { includeLifted?: boolean } = {},
): string | undefined {
  const bindable =
    metadata?.actorAuthorizationMode === "user-overlay" ||
    (options.includeLifted === true && metadata?.userOverlay === "lifted");
  if (!bindable) return undefined;
  const chat =
    typeof metadata?.userOverlayChat === "string" ? (metadata.userOverlayChat as string).replace(/^chat:/, "") : "";
  return chat || undefined;
}

/** The chat reference the overlay was issued for, as a provenance record or a metadata record holds it; undefined if none. */
export function overlayChatRef(record: { userOverlayChat?: unknown } | null | undefined): string | undefined {
  return typeof record?.userOverlayChat === "string" && record.userOverlayChat !== ""
    ? record.userOverlayChat
    : undefined;
}

/** The turn is narrowed to a contact's chat grants (`actorAuthorizationMode: user-overlay`); works on metadata or provenance. */
export function isOverlayTurn(record: { actorAuthorizationMode?: unknown } | null | undefined): boolean {
  return record?.actorAuthorizationMode === "user-overlay";
}

/** The turn carries a narrowing of its own capabilities: a narrowed relay, or a recorded set of turn capabilities. */
export function hasTurnCapabilityNarrowing(metadata: MetadataLike): boolean {
  if (isNarrowedRelay(metadata)) return true;
  const count = metadata?.turnCapabilityCount;
  if (typeof count === "number" && count > 0) return true;
  return Array.isArray(metadata?.turnCapabilities) && (metadata.turnCapabilities as unknown[]).length > 0;
}

const IDENTITY_FIELDS = [
  "actorPrincipal",
  "actorResolution",
  "actorAuthorizationMode",
  "agentIdentityPrincipal",
] as const;

/**
 * Whether the identity an issued turn ran with is still the one derived now (the runtime lease revokes the turn when it
 * is not). An overlay turn whose overlay is lifted now (the contact gained full access mid-turn) gained authority and lost
 * none: it keeps its issued overlay snapshot, mode and holds until it ends, and the lift applies from the next turn. The
 * reverse (lifted, then the power is withdrawn) still changes the mode and revokes.
 */
export function issuedIdentityStillHolds(issued: MetadataLike, current: Record<string, unknown>): boolean {
  const liftedSinceIssued = isOverlayTurn(issued) && isOverlayLifted(current);
  return IDENTITY_FIELDS.every(
    (field) => current[field] === issued?.[field] || (field === "actorAuthorizationMode" && liftedSinceIssued),
  );
}

/**
 * The marks the Console bridge writes when it issues the context of a turn: the authorization mode (`console-bridge`)
 * and the capabilities the Console delegated to the turn. A writer that pairs with the readers above (the narrowing
 * and the lease read `turnCapabilities` back); the bridge asks for it here so the marks are named in one place.
 */
export function consoleBridgeTurnMarks(capabilities: ContextCapability[]): {
  actorAuthorizationMode: "console-bridge";
  turnCapabilities: ContextCapability[];
} {
  return { actorAuthorizationMode: "console-bridge", turnCapabilities: capabilities };
}
