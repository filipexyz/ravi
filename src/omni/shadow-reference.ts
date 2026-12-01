/**
 * The Omni consumer as the reference observer of the shadow comparison (A3b of the native-channel design, §6).
 *
 * For an account whose native channel row is in `shadow`, the Omni path keeps delivering; after it normalizes a message
 * it records what it saw, with the same join key and the same fingerprint the native driver records, so
 * `ravi channels shadow-report` can compare the two. This never changes what the consumer does next: it returns a
 * boolean, swallows its own failures and logs only a stable reason.
 */

import { type OutboundAccountConfig, nativeShadowChannel } from "../channels/account-resolution.js";
import {
  type ShadowFingerprint,
  type ShadowObservationInput,
  hashShadowText,
  recordShadowObservation,
  shadowMessageKey,
} from "../channels/shadow.js";
import { logger } from "../utils/logger.js";

const log = logger.child("omni:shadow-reference");

const MEDIA_CONTENT_TYPES = new Set(["image", "video", "audio", "voice", "document", "sticker"]);

export interface OmniReferenceInput {
  readonly config: OutboundAccountConfig;
  readonly channelType: string;
  /** The account the Omni instance maps to; the stored account is the native row's name. */
  readonly accountId: string;
  readonly externalId: string;
  /** The route peer the consumer computed with the neutral layer. */
  readonly routePhone: string;
  /** The normalized sender the consumer computed (resolved phone, or the raw id). */
  readonly senderId: string;
  /** The raw `from` of the event, to tell a LID sender. */
  readonly from: string;
  readonly isGroup: boolean;
  readonly contentType: string;
  /** The text as the event carried it, before the consumer rewrote mentions (the native side sees it raw). */
  readonly text: string | undefined;
  readonly replyToId: string | undefined;
  readonly fromMe: boolean;
  readonly history: boolean;
  /** An edit is not a message: the native side does not observe edits yet. */
  readonly isEdit: boolean;
  readonly now?: number;
}

export interface OmniReferenceDeps {
  readonly record: (input: ShadowObservationInput) => boolean;
  readonly hashText: (text: string) => string;
}

const defaultDeps: OmniReferenceDeps = { record: recordShadowObservation, hashText: hashShadowText };

/** Records the reference observation when the account has a native row in `shadow`. Returns whether one was stored. */
export function observeShadowReference(input: OmniReferenceInput, deps: OmniReferenceDeps = defaultDeps): boolean {
  try {
    if (input.isEdit) return false;
    const row = nativeShadowChannel(input.config, input.channelType, input.accountId);
    if (!row) return false;
    const type = input.contentType.toLowerCase();
    const kind: ShadowFingerprint["kind"] =
      type === "text" ? "text" : MEDIA_CONTENT_TYPES.has(type) ? "media" : "other";
    const text = input.text?.trim() ? input.text : undefined;
    const fingerprint: ShadowFingerprint = {
      chat: input.routePhone,
      sender: input.senderId,
      isGroup: input.isGroup,
      senderLid: input.from.trim().toLowerCase().endsWith("@lid"),
      kind,
      // The native side calls a voice note "voice" and the Omni "audio": both are compared as audio.
      ...(kind === "media" ? { mediaKind: type === "voice" ? "audio" : type } : {}),
      ...(text ? { textHash: deps.hashText(text) } : {}),
      ...(input.replyToId ? { quotedId: input.replyToId } : {}),
      fromMe: input.fromMe,
      history: input.history,
    };
    return deps.record({
      account: row.name,
      source: "reference",
      messageKey: shadowMessageKey(row.name, input.routePhone, input.externalId),
      fingerprint,
      observedAt: input.now ?? Date.now(),
    });
  } catch (error) {
    // Paths and names only: a value may be message text.
    log.warn("Reference shadow observation failed; the consumer carries on", {
      reason: "shadow_reference_failed",
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}
