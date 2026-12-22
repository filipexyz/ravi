import { logger } from "../../../utils/logger.js";
import {
  combineAckOutcomes,
  outcomeForHandlerResult,
  retryEvent,
  type WhatsAppAckOutcome,
  type WhatsAppEventHandler,
  type WhatsAppTransportEvent,
} from "./port.js";

const log = logger.child("channels:whatsapp:events");

/**
 * Event handlers of one transport and the rule that turns their results into an ack outcome. Both transports use it, so
 * the CI runs the production rule:
 *
 * - no handler registered, or every handler abstained (returned nothing): `retry` (nothing took the event, WhatsApp
 *   must send it again);
 * - a handler throws: `retry` (a failure is never a refusal);
 * - the handlers' explicit outcomes combine as retry over rejected over accepted.
 */
export class TransportEventHub {
  private readonly handlers = new Set<WhatsAppEventHandler>();

  add(handler: WhatsAppEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  get size(): number {
    return this.handlers.size;
  }

  /** Runs every handler and returns the outcome to send for an event that needs an ack. */
  async dispatch(event: WhatsAppTransportEvent): Promise<WhatsAppAckOutcome> {
    const handlers = [...this.handlers];
    if (handlers.length === 0) return retryEvent("no_handler");
    const outcomes: Array<WhatsAppAckOutcome | undefined> = [];
    for (const handler of handlers) {
      try {
        outcomes.push(outcomeForHandlerResult(await handler(event)));
      } catch (error) {
        // Only the event name and a stable code are logged: an error message may carry message text.
        log.warn("WhatsApp event handler failed; the event will be retried", {
          event: event.name,
          error: error instanceof Error ? error.name : "unknown",
        });
        outcomes.push(retryEvent("handler_error"));
      }
    }
    return combineAckOutcomes(outcomes);
  }
}
