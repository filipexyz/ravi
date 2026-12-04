// What a derived context inherits of its parent's limits and which live contexts a revoked grant or a narrowed profile
// takes with it (PR 1b-2 of the permission source). Moved from `runtime/context-registry.ts` without a change of logic
// (the golden `context-lineage.golden.json` is byte for byte the one taken before). Pure over what a context record
// carries: the registry keeps the store, the cascade and the revocation itself.

import type { ContextCapability } from "../../router/router-db.js";

type MetadataLike = Record<string, unknown> | null | undefined;

export const TURN_LIMIT_METADATA_KEYS = [
  "actorBreakGlassWithheld",
  "relayNarrowing",
  "relayCallerUnrestricted",
  "userOverlayChat",
] as const;

/**
 * The marks that hold a turn below its agent, as a child context must carry
 * them: the parent's `deny_*` capabilities (break-glass withheld) and the
 * metadata the automation, cron and Bash guards read (`actorBreakGlassWithheld`,
 * the relay marks, the contact chat overlay). Those guards read the caller's own
 * context, not its lineage, so a child issued without them (an app hook's key,
 * an app operation, `context issue`) would write automation as the whole agent
 * from a turn held below it (review of #1260, B1; the class of #953 and #962).
 */
export function inheritedTurnLimits(parent: {
  capabilities?: ReadonlyArray<ContextCapability> | null;
  metadata?: Record<string, unknown> | null;
}): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
} {
  const capabilities = (parent.capabilities ?? []).filter((capability) => capability.permission.startsWith("deny_"));
  const metadata: Record<string, unknown> = {};
  const source = parent.metadata ?? {};
  for (const key of TURN_LIMIT_METADATA_KEYS) if (source[key] !== undefined) metadata[key] = source[key];
  if (source.actorAuthorizationMode === "user-overlay") metadata.actorAuthorizationMode = "user-overlay";
  return { capabilities, metadata };
}

/**
 * Whether a live context rests on one contact grant (`<profile>@<scope>` in `userOverlayGrants`). The grants' owner is
 * the actor of a chat turn, and `userOverlayContact` of a cron run, whose actor is the job (`automation:cron:<id>`) while
 * it runs under its owner's overlay.
 */
export function contextRestsOnContactGrant(metadata: MetadataLike, contactId: string, grantRef: string): boolean {
  const actorPrincipal = `contact:${contactId}`;
  const grants = metadata?.userOverlayGrants;
  const owner = metadata?.actorPrincipal === actorPrincipal || metadata?.userOverlayContact === actorPrincipal;
  return owner && Array.isArray(grants) && grants.includes(grantRef);
}

/**
 * Whether a context rests on a permission profile: a chat grant of that profile in its overlay, or a capability it was
 * issued from that profile (a contact tag or a contact's chat profile). A definition is shared by every holder.
 */
export function contextRestsOnProfile(
  context: { metadata?: MetadataLike; capabilities: ReadonlyArray<ContextCapability> },
  profile: string,
): boolean {
  const grants = context.metadata?.userOverlayGrants;
  return (
    (Array.isArray(grants) && grants.some((grant) => typeof grant === "string" && grant.startsWith(`${profile}@`))) ||
    context.capabilities.some(
      ({ source }) =>
        source?.match(/^contact-policy:contact:[^:]+:tag:(.+)$/)?.[1] === profile ||
        source?.match(/^contact-policy:contact:[^:]+:chat:[^:]+:profile:(.+)$/)?.[1] === profile,
    )
  );
}

/** The context a relay was queued after, when the context is a narrowed relay; whatever it names, as the record holds it. */
export function relayCallerContextIdOf(metadata: MetadataLike): unknown {
  const turnOrigin = metadata?.turnOrigin;
  return metadata?.relayNarrowing === true && turnOrigin && typeof turnOrigin === "object"
    ? (turnOrigin as Record<string, unknown>).callerContextId
    : undefined;
}

/**
 * The limits are host-owned like the lineage: a derived context drops whatever the caller supplied, then takes the parent's
 * (`inheritedTurnLimits`), so caller-supplied metadata can neither forge nor drop them.
 */
export function dropCallerSuppliedTurnLimits(derived: Record<string, unknown>): void {
  for (const key of TURN_LIMIT_METADATA_KEYS) delete derived[key];
  if (derived.actorAuthorizationMode === "user-overlay") delete derived.actorAuthorizationMode;
}
