/**
 * The message shortcut on a Slack thread: status, from the "..." menu of any message in it.
 *
 * A message shortcut is a `message_action` interaction the runner publishes on
 * `ravi.inbound.interaction`, with the `callback_id` the Slack app declares for
 * it. Here it becomes the same engine command that `/ravi status <thread>` is
 * (src/chat-commands/engine.ts), so the authority, the freshness window, the
 * operations and the audit are the ones a typed command gets, never a second copy:
 *
 * - The person is the Slack user id of the interaction payload, resolved to a
 *   contact. Nothing typed is read. The thread is the root of the thread the
 *   message belongs to (`thread_ts`, or the message's own `ts` when it starts
 *   one), looked up among the threads of the session the chat resolves to.
 * - The answer is private to the person, in the thread: an ephemeral card where
 *   they are, or their DM with the app.
 *
 * Closing and stopping a thread are not shortcuts: they are `/ravi close <thread>` and
 * `/ravi stop <thread>`. The old Fechar and Parar shortcuts are answered with that
 * guidance by thread-controls.ts.
 *
 * Spec: channels/slack/commands.
 */

import { type ChatCommandOutcome, runChatCommand } from "../../chat-commands/engine.js";
import { nats as runtimeNats } from "../../nats.js";
import { logger } from "../../utils/logger.js";
import { createEnvelopeDedupe } from "./envelope-dedupe.js";
import {
  slackChatCommandDeps,
  slackCommandChannel,
  type SlackCommandDeps,
  type SlackCommandSource,
} from "./slash-command-handler.js";

const log = logger.child("channels:slack:thread-shortcuts");

/** The command a shortcut becomes, as the person types it. */
export const SLACK_CLICK_COMMAND_NAME = "/ravi";
/** Slack timestamps are digits, a dot and digits; anything else is not the root of a thread. */
export const SLACK_TS_PATTERN = /^[0-9]{6,12}\.[0-9]{1,9}$/;

export const SLACK_THREAD_SHORTCUTS_TOPIC = "ravi.inbound.interaction";
export const SLACK_THREAD_SHORTCUTS_QUEUE_GROUP = "ravi-slack-thread-shortcuts";

/** The `callback_id` of the message shortcut: what the operator types when creating it in the Slack app. */
export const SLACK_THREAD_STATUS_SHORTCUT_ID = "ravi_status_thread";

export interface SlackThreadShortcutEvent {
  readonly kind: "shortcut";
  readonly action: "status";
  /** The root of the thread the message is in. */
  readonly threadTs: string;
  readonly accountId: string;
  readonly instanceId: string;
  readonly routeAccountId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly receivedAt: number;
  readonly envelopeId?: string;
  readonly responseUrlId?: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The status shortcut an interaction is, or null for any other interaction. */
export function parseSlackThreadShortcutEvent(data: unknown): SlackThreadShortcutEvent | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.interactionType !== "message_action") return null;
  if (text(record.callbackId) !== SLACK_THREAD_STATUS_SHORTCUT_ID) return null;
  if (record.provider !== "slack" || record.source !== "slack.socket_mode") return null;

  const accountId = text(record.accountId);
  const instanceId = text(record.instanceId);
  const channelId = text(record.channelId);
  const userId = text(record.userId);
  if (!accountId || !instanceId || !channelId || !userId) return null;
  // A tap with no arrival time cannot be held to the freshness window, so it does not run.
  if (typeof record.receivedAt !== "number" || !Number.isFinite(record.receivedAt)) return null;
  // The thread a message belongs to: its root, or the message itself when it starts one.
  const threadTs = text(record.threadTs) || text(record.messageTs);
  if (!SLACK_TS_PATTERN.test(threadTs)) return null;

  const envelopeId = text(record.envelopeId);
  const responseUrlId = text(record.responseUrlId);
  return {
    kind: "shortcut",
    action: "status",
    threadTs,
    accountId,
    instanceId,
    routeAccountId: text(record.routeAccountId) || accountId,
    channelId,
    userId,
    receivedAt: record.receivedAt,
    ...(envelopeId ? { envelopeId } : {}),
    ...(responseUrlId ? { responseUrlId } : {}),
  };
}

export type SlackThreadShortcutResult = { readonly kind: "ran"; readonly outcome: ChatCommandOutcome };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One shortcut, start to answer. Null for an interaction that is not ours. */
export async function handleSlackThreadShortcut(
  data: unknown,
  deps: SlackCommandDeps = {},
): Promise<SlackThreadShortcutResult | null> {
  const event = parseSlackThreadShortcutEvent(data);
  if (!event) return null;
  const source: SlackCommandSource = {
    accountId: event.accountId,
    instanceId: event.instanceId,
    routeAccountId: event.routeAccountId,
    channelId: event.channelId,
    userId: event.userId,
    text: `status ${event.threadTs}`,
    receivedAt: event.receivedAt,
    command: SLACK_CLICK_COMMAND_NAME,
    surface: "shortcut",
    privateThreadTs: event.threadTs,
    ...(event.envelopeId ? { envelopeId: event.envelopeId } : {}),
    ...(event.responseUrlId ? { responseUrlId: event.responseUrlId } : {}),
  };
  const outcome = await runChatCommand(slackCommandChannel(source, deps), slackChatCommandDeps(deps));
  return { kind: "ran", outcome };
}

// ---------------------------------------------------------------------------
// Daemon consumer

let consumerStop: (() => void) | null = null;
let activeShortcut: Promise<unknown> | null = null;
/** True the first time an envelope id is seen; Slack may deliver the same tap again. */
const firstDelivery = createEnvelopeDedupe();

/** Daemon: answers the status shortcut (`ravi.inbound.interaction`, its own queue group). */
export async function startSlackThreadShortcuts(
  natsClient: Pick<typeof runtimeNats, "subscribe"> = runtimeNats,
  deps: SlackCommandDeps = {},
): Promise<void> {
  if (consumerStop) return;
  const stream = natsClient.subscribe(SLACK_THREAD_SHORTCUTS_TOPIC, { queue: SLACK_THREAD_SHORTCUTS_QUEUE_GROUP });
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
          const parsed = parseSlackThreadShortcutEvent(event.data);
          if (!parsed || !firstDelivery(parsed.envelopeId)) continue;
          activeShortcut = handleSlackThreadShortcut(event.data, deps);
          await activeShortcut;
        } catch (error) {
          log.warn("Failed to answer a thread shortcut", { error: errorText(error) });
        } finally {
          activeShortcut = null;
        }
      }
    } catch (error) {
      if (!stopped) log.error("Slack thread shortcuts consumer stopped", { error });
    }
  })();
}

export async function stopSlackThreadShortcuts(): Promise<void> {
  consumerStop?.();
  consumerStop = null;
  // The tap being answered finishes first: it may still have its card and its audit event to send,
  // and shutdown closes NATS and the database right after this returns.
  await activeShortcut?.catch((error) =>
    log.debug("In-flight thread shortcut ended with an error", { error: errorText(error) }),
  );
}
