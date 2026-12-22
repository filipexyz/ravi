import type { ChannelAutomaticOutputOrigin, ChannelBackendPromptMetadata } from "../runtime/message-types.js";

/** A binding that cannot stand for the turn's provenance: one of its six fields is missing or blank. */
export class ChannelBackendOutputOriginError extends Error {
  readonly code = "CHANNEL_BACKEND_OUTPUT_ORIGIN_INVALID";

  constructor(reason: string) {
    super(`Invalid channel backend output origin: ${reason}`);
    this.name = "ChannelBackendOutputOriginError";
  }
}

const BINDING_FIELDS = ["channelInstanceId", "agentId", "chatId", "messageId", "sessionId", "turnId"] as const;

/**
 * Validate the six required binding strings, copy the binding, and freeze both objects so later mutation of the input
 * cannot redirect queued output. This snapshot preserves field values; it does not establish ingress provenance (the
 * delivery boundary does). Every native channel's backend output uses it.
 */
export function createChannelBackendAutomaticOutputOrigin(
  binding: ChannelBackendPromptMetadata["binding"],
): ChannelAutomaticOutputOrigin {
  if (!binding || BINDING_FIELDS.some((field) => typeof binding[field] !== "string" || !binding[field].trim())) {
    throw new ChannelBackendOutputOriginError("binding malformed");
  }
  return Object.freeze({ kind: "channel_backend", binding: Object.freeze({ ...binding }) });
}
