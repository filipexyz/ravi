/**
 * The retired Fechar and Parar of a Ravi thread.
 *
 * A thread is closed or stopped by a typed command: `/ravi close <thread>` and `/ravi stop <thread>`
 * (src/chat-commands/engine.ts). The buttons on the thread card and the Fechar and Parar message
 * shortcuts, with their confirmation cards, were taken out: nobody used them, and each was a second way
 * to the same command.
 *
 * Slack keeps what it already posted. A card that still shows a button, a shortcut still registered in
 * the Slack app and a confirmation card left on screen can all be tapped, and a tap that answers nothing
 * looks like a broken product. So a tap on one of the retired ids gets one private answer that names the
 * typed command, and nothing else happens: no command runs, no thread changes.
 *
 * Spec: channels/slack/commands.
 */

import { nats as runtimeNats } from "../../nats.js";
import { logger } from "../../utils/logger.js";
import { createEnvelopeDedupe } from "./envelope-dedupe.js";
import { respondToSlackInteraction } from "./interactions.js";

const log = logger.child("channels:slack:thread-controls");

export const SLACK_THREAD_CONTROLS_TOPIC = "ravi.inbound.interaction";
export const SLACK_THREAD_CONTROLS_QUEUE_GROUP = "ravi-slack-thread-controls";
/** The command a retired control points to, as the person types it. */
export const SLACK_CLICK_COMMAND_NAME = "/ravi";
/** Slack timestamps are digits, a dot and digits; anything else is not the root of a thread. */
export const SLACK_TS_PATTERN = /^[0-9]{6,12}\.[0-9]{1,9}$/;

/** Action ids of the buttons that were on the thread card and on the confirmation card of a shortcut. */
const RETIRED_ACTION_IDS: ReadonlyMap<string, "close" | "stop" | "either"> = new Map([
  ["ravi_thread_close", "close"],
  ["ravi_thread_stop", "stop"],
  ["ravi_confirm_close_thread", "close"],
  ["ravi_confirm_stop_thread", "stop"],
  ["ravi_cancel_thread_action", "either"],
]);
/** Callback ids of the message shortcuts that were taken out. `ravi_status_thread` is still served. */
const RETIRED_CALLBACK_IDS: ReadonlyMap<string, "close" | "stop"> = new Map([
  ["ravi_close_thread", "close"],
  ["ravi_stop_thread", "stop"],
]);

export interface SlackRetiredControlTap {
  readonly action: "close" | "stop" | "either";
  readonly responseUrlId: string;
  readonly envelopeId?: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The tap on a retired Fechar, Parar or their confirmation, or null for any other interaction. */
export function parseSlackRetiredControlTap(data: unknown): SlackRetiredControlTap | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.provider !== "slack" || record.source !== "slack.socket_mode") return null;
  let action: SlackRetiredControlTap["action"] | undefined;
  if (record.interactionType === "block_actions") {
    action = RETIRED_ACTION_IDS.get(text(record.actionId));
  } else if (record.interactionType === "message_action") {
    action = RETIRED_CALLBACK_IDS.get(text(record.callbackId));
  }
  if (!action) return null;
  // Without a response handle there is nowhere to answer: the tap is dropped, never run.
  const responseUrlId = text(record.responseUrlId);
  if (!responseUrlId) return null;
  const envelopeId = text(record.envelopeId);
  return { action, responseUrlId, ...(envelopeId ? { envelopeId } : {}) };
}

/** What the person is told: the typed command that does what the control did. */
export function retiredControlAnswer(action: SlackRetiredControlTap["action"]): string {
  const close = `\`${SLACK_CLICK_COMMAND_NAME} close <thread>\``;
  const stop = `\`${SLACK_CLICK_COMMAND_NAME} stop <thread>\``;
  const status = `\`${SLACK_CLICK_COMMAND_NAME} status <thread>\``;
  const which = action === "close" ? close : action === "stop" ? stop : `${close} ou ${stop}`;
  return `Os botões Fechar e Parar saíram. Use ${which}; ${status} mostra o estado. Nada foi feito agora.`;
}

export interface SlackThreadControlsDeps {
  readonly respond?: typeof respondToSlackInteraction;
}

/** One tap, start to answer. Returns what was said, or null for an interaction that is not ours. */
export async function handleSlackRetiredControlTap(
  data: unknown,
  deps: SlackThreadControlsDeps = {},
): Promise<{ readonly action: SlackRetiredControlTap["action"]; readonly text: string } | null> {
  const tap = parseSlackRetiredControlTap(data);
  if (!tap) return null;
  const answer = retiredControlAnswer(tap.action);
  // Said out loud: on a button's `response_url` Slack replaces the message the button is on when the
  // field is missing, and the card must stay as it is.
  await (deps.respond ?? respondToSlackInteraction)({
    responseUrlId: tap.responseUrlId,
    payload: { response_type: "ephemeral", replace_original: false, text: answer },
  });
  return { action: tap.action, text: answer };
}

// ---------------------------------------------------------------------------
// Daemon consumer

let consumerStop: (() => void) | null = null;
let activeTap: Promise<unknown> | null = null;
/** True the first time an envelope id is seen; Slack may deliver the same tap again. */
const firstDelivery = createEnvelopeDedupe();

/** Daemon: answers the taps on retired controls (`ravi.inbound.interaction`, its own queue group). */
export async function startSlackThreadControls(
  natsClient: Pick<typeof runtimeNats, "subscribe"> = runtimeNats,
  deps: SlackThreadControlsDeps = {},
): Promise<void> {
  if (consumerStop) return;
  const stream = natsClient.subscribe(SLACK_THREAD_CONTROLS_TOPIC, { queue: SLACK_THREAD_CONTROLS_QUEUE_GROUP });
  let stopped = false;
  consumerStop = () => {
    stopped = true;
    void stream.return?.(undefined);
  };
  void (async () => {
    try {
      for await (const event of stream) {
        if (stopped) return;
        try {
          const tap = parseSlackRetiredControlTap(event.data);
          if (!tap || !firstDelivery(tap.envelopeId)) continue;
          activeTap = handleSlackRetiredControlTap(event.data, deps);
          await activeTap;
        } catch (error) {
          log.warn("Failed to answer a tap on a retired thread control", {
            error: error instanceof Error ? error.message : error,
          });
        } finally {
          activeTap = null;
        }
      }
    } catch (error) {
      if (!stopped) log.error("Slack thread controls consumer stopped", { error });
    }
  })();
}

export async function stopSlackThreadControls(): Promise<void> {
  consumerStop?.();
  consumerStop = null;
  // The tap being answered finishes first: its answer may still be on its way, and shutdown closes NATS
  // right after this returns.
  await activeTap?.catch((error) =>
    log.debug("In-flight answer to a retired thread control ended with an error", {
      error: error instanceof Error ? error.message : error,
    }),
  );
}
