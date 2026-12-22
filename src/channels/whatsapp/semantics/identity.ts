/**
 * WhatsApp identity semantics, independent of the transport.
 *
 * Normalization of JID, LID and phone, the sender's phone as resolved by the
 * provider, the routing peer of a DM, and the platform identity lookup order.
 * The Omni consumer calls this today; the native `whatsapp` driver calls the
 * same functions, so both transports resolve one sender to one identity.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). Behavior is pinned by `identity.golden.json`.
 */

import { resolveAgentPlatformIdentity, resolvePlatformIdentity, type PlatformIdentity } from "../../../contacts.js";
import { canonicalizeRouteIdentity, normalizePhone, parseJid } from "../../../utils/phone.js";
import { cleanString, rawPayloadString } from "./raw-payload.js";

/**
 * Strip @-suffix from JID to get the phone/id portion.
 * "5511999999999@s.whatsapp.net" → "5511999999999"
 * "5511999999999:12@s.whatsapp.net" → "5511999999999" (device is transport)
 * "120363xxx@g.us" → "120363xxx"
 * "5511999999999" → "5511999999999"
 */
export function stripJid(jid: string): string {
  const trimmed = jid.trim();
  const parsed = parseJid(trimmed);
  // parseJid removes the WhatsApp device suffix (`:12`), which is not part of
  // the identity: the same number must resolve whether the provider includes
  // it or not. LIDs/groups keep their own canonicalization downstream.
  if (parsed && !parsed.isLid && !parsed.isGroup) return parsed.user;
  const atIdx = trimmed.indexOf("@");
  const bare = atIdx !== -1 ? trimmed.slice(0, atIdx) : trimmed;
  // Only WhatsApp-shaped ids own a device suffix; other channels may use a
  // colon inside their own opaque ids and must not be truncated.
  const whatsappJid = /@(?:s\.whatsapp\.net|lid|g\.us)$/i.test(trimmed);
  const barePhoneWithDevice = /^\d+:\d+$/.test(trimmed);
  if (whatsappJid || barePhoneWithDevice) {
    const deviceIdx = bare.indexOf(":");
    if (deviceIdx !== -1) return bare.slice(0, deviceIdx);
  }
  return bare;
}

function uniqueStrings(values: Array<string | undefined | null>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value && value.trim()))));
}

export function isWhatsAppLidSender(value: string): boolean {
  return value.trim().toLowerCase().endsWith("@lid");
}

/** Explicit provider phone for a LID sender. Bare LID digits are not a phone. */
export function explicitResolvedWhatsAppPhone(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || isWhatsAppLidSender(trimmed) || trimmed.toLowerCase().startsWith("lid:")) return null;
  const normalized = normalizePhone(trimmed);
  if (!/^\d+$/.test(normalized)) return null;
  return normalized;
}

/**
 * The sender id the provider resolved by itself (a phone for a LID sender):
 * `resolvedSenderPhone`, or the `participantAlt` of the message key.
 */
export function explicitResolvedSender(rawPayload: Record<string, unknown> | undefined): string | undefined {
  return (
    rawPayloadString(rawPayload, "resolvedSenderPhone") ??
    cleanString((rawPayload?.key as Record<string, unknown> | undefined)?.participantAlt)
  );
}

/** Phone of the sender, preferring what the provider resolved over the raw `from`. */
export function resolveSenderPhone(rawPayload: Record<string, unknown> | undefined, fallback: string): string {
  const resolved = rawPayloadString(rawPayload, "resolvedSenderPhone");
  if (resolved) return stripJid(resolved);

  const participantAlt = (rawPayload?.key as Record<string, unknown> | undefined)?.participantAlt;
  const alt = cleanString(participantAlt);
  if (alt) return stripJid(alt);

  return fallback;
}

export interface RoutePeerInput {
  isGroup: boolean;
  /** Channel without the transport suffix (`whatsapp`, not `whatsapp-baileys`). */
  channel: string;
  /** Raw provider sender id (`payload.from`). */
  from: string;
  chatJid: string;
  rawPayload: Record<string, unknown> | undefined;
  senderPhone: string;
  resolvedSenderPhone: string;
}

export interface RoutePeer {
  routePhone: string;
  /** A LID DM that resolved to a phone keeps the LID as a routing alias. */
  routePhoneAliases?: string[];
}

/**
 * The peer a message is routed by. A WhatsApp LID DM may resolve to a phone;
 * routes written as `lid:<id>` must keep matching it, so the LID stays a
 * routing alias (not the key).
 */
export function resolveRoutePeer(input: RoutePeerInput): RoutePeer {
  const { isGroup, channel, from, chatJid, rawPayload, senderPhone, resolvedSenderPhone } = input;
  let routePhone: string;
  let routePhoneAliases: string[] | undefined;
  if (isGroup) {
    routePhone = chatJid;
  } else if (channel === "whatsapp" && isWhatsAppLidSender(from)) {
    const explicitResolvedPhone = explicitResolvedSender(rawPayload);
    const resolvedIsPhone =
      explicitResolvedPhone != null &&
      !isWhatsAppLidSender(explicitResolvedPhone) &&
      !explicitResolvedPhone.trim().toLowerCase().startsWith("lid:");
    routePhone = canonicalizeRouteIdentity(resolvedIsPhone ? explicitResolvedPhone : from);
    const lidRouteIdentity = canonicalizeRouteIdentity(from);
    if (lidRouteIdentity !== routePhone) routePhoneAliases = [lidRouteIdentity];
  } else if (channel === "whatsapp") {
    routePhone = canonicalizeRouteIdentity(resolvedSenderPhone || from);
  } else {
    routePhone = resolvedSenderPhone || senderPhone;
  }
  return routePhoneAliases ? { routePhone, routePhoneAliases } : { routePhone };
}

export interface PlatformIdentityLookups {
  resolvePlatformIdentity: typeof resolvePlatformIdentity;
  resolveAgentPlatformIdentity: typeof resolveAgentPlatformIdentity;
}

// Resolved at call time, like a direct import: tests replace these module exports.
const defaultLookups: PlatformIdentityLookups = {
  resolvePlatformIdentity: (input) => resolvePlatformIdentity(input),
  resolveAgentPlatformIdentity: (input) => resolveAgentPlatformIdentity(input),
};

export interface SenderIdentityInput {
  channel: string;
  instanceId: string;
  normalizedSenderId: string;
  rawSenderId: string;
  rawProviderSenderId: string;
  /**
   * Proof that Ravi itself wrote this message (its provider id is in Ravi's send record). When given, an agent identity
   * registered by ANOTHER instance makes the sender that agent only with the proof: the same number can be a person's
   * phone that an agent account also uses, and a person's message must not become agent-origin. Without it (the Omni
   * consumer, a group) the number alone decides, as before.
   */
  foreignAgentProof?: () => boolean;
}

/** An agent identity some other instance registered (not the receiving one, not the legacy empty scope). */
export function isForeignAgentIdentity(identity: PlatformIdentity, receivingInstanceId: string): boolean {
  return identity.ownerType === "agent" && identity.instanceId !== "" && identity.instanceId !== receivingInstanceId;
}

/**
 * The agent identity of another instance that the cross-instance step would take for this sender, or null when the
 * receiving instance already knows the sender or no other instance registered the number as an agent's.
 */
export function findForeignAgentIdentity(
  input: SenderIdentityInput,
  lookups: PlatformIdentityLookups = defaultLookups,
): PlatformIdentity | null {
  const { senderIds } = senderIdCandidates(input);
  for (const platformUserId of senderIds) {
    if (lookups.resolvePlatformIdentity({ channel: input.channel, instanceId: input.instanceId, platformUserId })) {
      return null;
    }
  }
  for (const platformUserId of senderIds) {
    const identity = lookups.resolveAgentPlatformIdentity({ channel: input.channel, platformUserId });
    if (identity) return isForeignAgentIdentity(identity, input.instanceId) ? identity : null;
  }
  return null;
}

function senderIdCandidates(input: SenderIdentityInput): { senderIds: string[]; phoneFallbackIds: string[] } {
  const rawSenderIsLid = input.channel === "whatsapp" && isWhatsAppLidSender(input.rawProviderSenderId);
  const senderIds = uniqueStrings([
    input.normalizedSenderId,
    input.rawSenderId,
    rawSenderIsLid ? `lid:${input.rawSenderId}` : undefined,
  ]);
  const phoneFallbackIds =
    input.channel === "whatsapp" && rawSenderIsLid && input.normalizedSenderId === input.rawSenderId
      ? []
      : uniqueStrings([input.normalizedSenderId, input.rawSenderId]);
  return { senderIds, phoneFallbackIds };
}

export function resolveSenderPlatformIdentity(
  input: SenderIdentityInput,
  lookups: PlatformIdentityLookups = defaultLookups,
): PlatformIdentity | null {
  const { senderIds, phoneFallbackIds } = senderIdCandidates(input);

  for (const platformUserId of senderIds) {
    const identity = lookups.resolvePlatformIdentity({
      channel: input.channel,
      instanceId: input.instanceId,
      platformUserId,
    });
    if (identity) return identity;
  }

  // Agent channel accounts are scoped to the instance they own, but in a
  // shared WhatsApp group their messages are received by every connected
  // Ravi instance in the group. Resolve exact agent-owned platform ids
  // across instances before generic/global fallbacks so agent accounts do
  // not get downgraded to legacy phone contacts on sibling accounts.
  for (const platformUserId of senderIds) {
    const identity = lookups.resolveAgentPlatformIdentity({ channel: input.channel, platformUserId });
    if (!identity) continue;
    // A person's number that another instance's agent also uses: the agent only with Ravi's send record as proof.
    if (input.foreignAgentProof && isForeignAgentIdentity(identity, input.instanceId) && !input.foreignAgentProof()) {
      break;
    }
    return identity;
  }

  const fallbackLookups = [
    { channel: input.channel, instanceIds: [""], senderIds },
    ...(input.channel === "whatsapp" ? [{ channel: "phone", instanceIds: [""], senderIds: phoneFallbackIds }] : []),
  ];

  for (const lookup of fallbackLookups) {
    for (const instanceId of lookup.instanceIds) {
      if (lookup.senderIds.length === 0) continue;
      for (const platformUserId of lookup.senderIds) {
        const identity = lookups.resolvePlatformIdentity({ channel: lookup.channel, instanceId, platformUserId });
        if (identity) return identity;
      }
    }
  }

  return null;
}
