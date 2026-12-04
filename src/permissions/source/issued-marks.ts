// How the marks a turn is issued with are READ by the code that decides on them (PR 1b-3b of the permission source): who
// carries the owner's authority, whether a relay is narrowed, the state of the contact overlay and the chat a job may bind
// to. Moved from inline expressions in the bash hook, the cron guard, the org-tag guard, the runtime lease and env and the
// audit-provenance readers without a change of logic (the golden `issued-marks.golden.json` is byte for byte the one taken
// before). Pure over a metadata record: the issuer (`turn-power.ts`) writes the marks, these are the only readers.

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
