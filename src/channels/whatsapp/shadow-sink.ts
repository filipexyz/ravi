import { recordShadowObservation, shadowMessageKey } from "../shadow.js";
import type { WhatsAppShadowObservation, WhatsAppShadowSink } from "./inbound.js";

/**
 * Records what the native driver saw into the shared shadow store, where `ravi channels shadow-report` joins it with the
 * reference path. Durable: the driver answers `accepted` only after this returns, so a store that is down makes the
 * message `retry` (WhatsApp redelivers it), never lost.
 *
 * The join key carries the account, the route peer and the provider's message id, not the instance name: the native side
 * names the instance by the channel row and the Omni by a UUID.
 */
export class StoreShadowSink implements WhatsAppShadowSink {
  record(observation: WhatsAppShadowObservation): void {
    recordShadowObservation({
      account: observation.accountId,
      source: "native",
      messageKey: shadowMessageKey(observation.accountId, observation.routePhone, observation.messageId),
      observedAt: observation.at,
      fingerprint: {
        chat: observation.routePhone,
        sender: observation.normalizedSenderId,
        isGroup: observation.isGroup,
        senderLid: observation.senderJid.endsWith("@lid") || observation.senderLid !== undefined,
        kind: observation.kind,
        // A voice note is "voice" here and "audio" on the Omni side: both are compared as audio.
        ...(observation.mediaKind
          ? { mediaKind: observation.mediaKind === "voice" ? "audio" : observation.mediaKind }
          : {}),
        ...(observation.textHash ? { textHash: observation.textHash } : {}),
        ...(observation.quotedId ? { quotedId: observation.quotedId } : {}),
        fromMe: observation.fromMe,
        history: observation.history,
      },
    });
  }
}
