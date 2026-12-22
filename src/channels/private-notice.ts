/**
 * Private notice: a message that only one person sees, shown in the chat of the turn.
 *
 * Core features that must show something to one person (the WhatsApp pairing code of `ravi whatsapp link`) ask this
 * port and never name a channel. Each channel that can do it registers an adapter (Slack: an ephemeral message,
 * `channels/slack/private-notice.ts`). A chat whose channel has no adapter gets `null`, and the caller refuses with
 * its own stable code: the contract of the core does not change when a channel has no adapter.
 */

import type { ContextSource } from "../router/router-db.js";

/** One delivered notice. `scrub` replaces any copy the platform keeps in place, once the content stops being useful. */
export interface PrivateNoticeDelivery {
  scrub(text: string): Promise<void>;
}

export interface PrivateNotice {
  /** The channel of the notice, for results and logs (never the content). */
  readonly channel: string;
  send(text: string): Promise<PrivateNoticeDelivery>;
}

export interface PrivateNoticeTarget {
  /** Where the turn is: the notice goes to this chat (or the platform's private fallback for the person). */
  readonly source: ContextSource;
  /** The person, as a Ravi contact; the adapter finds their platform user. */
  readonly contactId: string;
}

export type PrivateNoticeResolver = (target: PrivateNoticeTarget) => PrivateNotice | null;

/** An adapter for one channel: `null` when it cannot name the person in that chat. */
export type PrivateNoticeAdapter = (target: PrivateNoticeTarget) => PrivateNotice | null;

/** The resolver over the registered adapters, keyed by the channel id of the turn (case-insensitive). */
export function createPrivateNoticeResolver(
  adapters: Readonly<Record<string, PrivateNoticeAdapter>>,
): PrivateNoticeResolver {
  const byChannel = new Map(
    Object.entries(adapters).map(([channel, adapter]) => [channel.trim().toLowerCase(), adapter]),
  );
  return (target) => {
    const channel = target.source.channel?.trim().toLowerCase();
    const adapter = channel ? byChannel.get(channel) : undefined;
    return adapter ? adapter(target) : null;
  };
}
