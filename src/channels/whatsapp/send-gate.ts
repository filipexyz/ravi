import { WhatsAppTransportError } from "./transport/port.js";

export type WhatsAppSendKind = "text" | "media";

export interface WhatsAppSendAdmission {
  /** The normalized chat the message goes to. */
  readonly chat: string;
  readonly kind: WhatsAppSendKind;
  /** The stable identity of the request (its `clientId`): the same request has the same key on every redelivery. */
  readonly key: string;
}

/**
 * The one place before a text or a media goes to the sidecar where a send limit may refuse it. It runs inside the chat
 * lane, once per attempt, right before the transport call: a refusal is `sendLimitedError`, the lane holds the chat for
 * it like for a `rate_limited` from the sidecar (same order guarantees), and an admission is the only thing that may
 * spend a token. The driver ships without a gate; the per-instance limit plugs in here.
 */
export type WhatsAppSendGate = (send: WhatsAppSendAdmission) => void | Promise<void>;

/** Refuses a send for a limit of this instance. Always retryable: the request did not run. */
export function sendLimitedError(message: string): WhatsAppTransportError {
  return new WhatsAppTransportError("send_limited", message, true);
}
