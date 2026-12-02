/**
 * Who a runtime turn acts for, read from the authority the turn's context
 * already resolved (runtime-request-context). This module decides nothing:
 * it only describes, for the session trace, the person (or agent/automation)
 * a turn acts for and how Ravi verified it.
 *
 * Why it exists (NBA, 01/12/2026): a turn relayed by `sessions ask` carried
 * the verified person (`humanRequest`, src/runtime/human-request.ts), but its
 * trace showed no actor at all, because the trace columns only copy the
 * prompt's channel source and a relay has none. The investigation concluded
 * the identity had been lost in the relay when it had not.
 */

export type TurnActingForVerification =
  /**
   * A message the person sent on a channel, resolved through a platform identity of that same
   * contact (`actor.platformIdentityId` with the channel recorded): the platform's verified sender.
   */
  | "channel_sender"
  /**
   * A contact the context resolved without a platform identity behind it (a producer that supplied
   * the contact itself). The trace never calls that verified.
   */
  | "unverified"
  /** Work an agent handed over (send/ask/execute, thread bootstrap) from a turn of that person. */
  | "human_request"
  /** A relay made with the person's own credential (a paired device or a call): their turn. */
  | "person_credential"
  /** A turn another turn produced without a person behind it: the producer acts. */
  | "relay"
  /** A cron, trigger, job or other automation. */
  | "automation";

export interface TurnActingFor {
  /** `contact:<id>`, `agent:<id>` or `automation:<id>`. */
  principal: string;
  displayName?: string;
  verifiedBy: TurnActingForVerification;
  /** The relay that produced this turn, when one did. */
  relay?: { action: string; fromSession?: string; fromAgent?: string };
  /** The turn of the person where the handed-over request started (`humanRequest.originContextId`). */
  originContextId?: string;
  /** The person acts with the installation owner's own authority on this turn. */
  ownerAuthority?: boolean;
}

const PRINCIPAL_PATTERN = /^(contact|agent|automation):\S+$/;
const VERIFICATIONS = new Set<TurnActingForVerification>([
  "channel_sender",
  "unverified",
  "human_request",
  "person_credential",
  "relay",
  "automation",
]);

/**
 * Describe the actor of a turn from its runtime context metadata, or null when
 * the context resolved no actor (an unresolved sender stays unresolved here).
 */
export function describeTurnActingFor(metadata: Record<string, unknown> | undefined | null): TurnActingFor | null {
  if (!metadata) return null;
  const principal = stringField(metadata.actorPrincipal);
  if (!principal || !PRINCIPAL_PATTERN.test(principal)) return null;
  if (metadata.actorResolution !== "resolved") return null;

  const relay = readRelay(metadata.turnOrigin);
  const humanRequest = isRecord(metadata.humanRequest) ? metadata.humanRequest : undefined;
  const originContextId = humanRequest ? stringField(humanRequest.originContextId) : undefined;
  const isContact = principal.startsWith("contact:");

  // The context resolver makes a relayed turn act for a person in two cases
  // only: a verified human request, or the person's own credential. Any other
  // relay acts for the agent or automation that produced it.
  // A contact turn that is not a relay is called a channel sender only when the context
  // recorded the platform identity it was resolved through, for this same contact, on a channel.
  // Anything else (a contact a producer supplied) is labeled unverified, never assumed.
  const verifiedBy: TurnActingForVerification = principal.startsWith("automation:")
    ? "automation"
    : !isContact
      ? "relay"
      : humanRequest
        ? "human_request"
        : relay
          ? "person_credential"
          : resolvedThroughPlatformIdentity(metadata.actor, principal.slice("contact:".length))
            ? "channel_sender"
            : "unverified";

  const displayName = stringField(metadata.actorDisplayName);
  const ownerAuthority = isContact && metadata.ownerAuthority === principal;
  return {
    principal,
    ...(displayName ? { displayName } : {}),
    verifiedBy,
    ...(relay ? { relay } : {}),
    ...(originContextId ? { originContextId } : {}),
    ...(ownerAuthority ? { ownerAuthority: true } : {}),
  };
}

/** Read back what the trace stored, tolerating rows written before this field existed. */
export function readTurnActingFor(value: unknown): TurnActingFor | null {
  if (!isRecord(value)) return null;
  const principal = stringField(value.principal);
  const verifiedBy = stringField(value.verifiedBy) as TurnActingForVerification | undefined;
  if (!principal || !PRINCIPAL_PATTERN.test(principal) || !verifiedBy || !VERIFICATIONS.has(verifiedBy)) return null;
  const relay = isRecord(value.relay) && stringField(value.relay.action) ? value.relay : undefined;
  const displayName = stringField(value.displayName);
  const originContextId = stringField(value.originContextId);
  return {
    principal,
    ...(displayName ? { displayName } : {}),
    verifiedBy,
    ...(relay
      ? {
          relay: {
            action: stringField(relay.action) as string,
            ...(stringField(relay.fromSession) ? { fromSession: stringField(relay.fromSession) } : {}),
            ...(stringField(relay.fromAgent) ? { fromAgent: stringField(relay.fromAgent) } : {}),
          },
        }
      : {}),
    ...(originContextId ? { originContextId } : {}),
    ...(value.ownerAuthority === true ? { ownerAuthority: true } : {}),
  };
}

/** One trace line, e.g. `actingFor=contact:abc "R M" verifiedBy=human_request via=ask from nba-oraculo`. */
export function formatTurnActingFor(value: TurnActingFor): string {
  const via = value.relay
    ? `via=${value.relay.action}${value.relay.fromSession ? ` from ${value.relay.fromSession}` : value.relay.fromAgent ? ` from agent:${value.relay.fromAgent}` : ""}`
    : null;
  return [
    `actingFor=${value.principal}`,
    value.displayName ? JSON.stringify(value.displayName.slice(0, 80)) : null,
    `verifiedBy=${value.verifiedBy}`,
    via,
    value.originContextId ? `origin=${value.originContextId}` : null,
    value.ownerAuthority ? "ownerAuthority=true" : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The context's actor names this contact and the platform identity and channel it came through. */
function resolvedThroughPlatformIdentity(actor: unknown, contactId: string): boolean {
  if (!isRecord(actor)) return false;
  return (
    actor.actorType === "contact" &&
    stringField(actor.contactId) === contactId &&
    Boolean(stringField(actor.platformIdentityId)) &&
    Boolean(stringField(actor.channel) ?? stringField(actor.channelId))
  );
}

function readRelay(value: unknown): TurnActingFor["relay"] | undefined {
  if (!isRecord(value)) return undefined;
  const action = stringField(value.action);
  if (!action) return undefined;
  const session = isRecord(value.session) ? value.session : undefined;
  const fromSession = session ? (stringField(session.name) ?? stringField(session.key)) : undefined;
  const principal = isRecord(value.principal) ? value.principal : undefined;
  const fromAgent = principal?.type === "agent" ? stringField(principal.id) : undefined;
  return {
    action,
    ...(fromSession ? { fromSession } : {}),
    ...(fromAgent ? { fromAgent } : {}),
  };
}

function stringField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
