/**
 * The WhatsApp adapter of the neutral held-message registry (`../held-messages.ts`): it watches the ack the inbound
 * handler gives each stanza that needs one, and keeps the registry in step.
 *
 * - `retry`: the message stays with WhatsApp, which redelivers it; the registry counts it as held, with the stable
 *   reason, unless the reason is a transient wait that heals by itself (`NOT_HELD_REASONS`).
 * - `accepted` or `rejected`: the message went through, or is gone for good; it is no longer held.
 * - A handler that throws is a `retry` for the transport; it is counted as `handler_error`.
 *
 * The key is the transport's redelivery key (`event.key`, stable across redeliveries of one stanza), hashed by the
 * registry; the registry never sees the chat, the sender or the text.
 */
import type { ChannelHeldMessageRegistry } from "../held-messages.js";
import {
  outcomeForHandlerResult,
  type WhatsAppEventHandler,
  type WhatsAppHandlerResult,
  type WhatsAppTransportEvent,
} from "./transport/port.js";

/**
 * Retries that are not a held message: another delivery of the same stanza is being handled (`in_flight`), or a network
 * step failed and the next redelivery normally goes through (the media download, the publish of a sentinel prompt).
 */
export const NOT_HELD_REASONS: ReadonlySet<string> = new Set(["in_flight", "media_download_failed", "publish_failed"]);

export function recordHeldOutcomes(
  handler: WhatsAppEventHandler,
  registry: Pick<ChannelHeldMessageRegistry, "held" | "released">,
): WhatsAppEventHandler {
  return async (event: WhatsAppTransportEvent): Promise<WhatsAppHandlerResult> => {
    if (!event.ack) return handler(event);
    const key = event.key ?? event.eventId;
    let result: WhatsAppHandlerResult;
    try {
      result = await handler(event);
    } catch (error) {
      registry.held(key, "handler_error");
      throw error;
    }
    const outcome = outcomeForHandlerResult(result);
    if (outcome?.status === "retry") {
      if (!NOT_HELD_REASONS.has(outcome.reason ?? "")) registry.held(key, outcome.reason);
    } else if (outcome) {
      registry.released(key);
    }
    return result;
  };
}
