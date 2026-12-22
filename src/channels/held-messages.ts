/**
 * Messages a channel line holds: it answered the provider `retry` (the message stays with the provider, which redelivers
 * it) and has not accepted it since. Before this registry a line kept reporting `connected` while every redelivery of a
 * message failed the same way, and nothing counted the held messages (WA-6 of the 02/12 audit).
 *
 * Neutral on purpose: it knows a line (the channel instance), an opaque reference of the message and a stable reason.
 * A channel driver feeds it through its own adapter; the registry never sees the chat, the sender or the text: the
 * reference is a hash of the provider's redelivery key, and the reason is a stable code.
 *
 * Durable (a table of the router database), so `ravi doctor` reads it even while the runner is down, and bounded: rows
 * older than the retention go, and a line keeps at most `HELD_MESSAGE_MAX_PER_INSTANCE` rows.
 */
import { createHash } from "node:crypto";
import {
  dbClearHeldMessage,
  dbListHeldMessageInstances,
  dbPruneHeldMessages,
  dbRecordHeldMessage,
  dbSummarizeHeldMessages,
  type HeldMessageSummaryRecord,
} from "../router/router-db.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { logger } from "../utils/logger.js";

const log = logger.child("channels:held-messages");

/** A held message the provider did not redeliver for this long is dropped from the registry. */
export const HELD_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** The most rows one line keeps (the most recently held). */
export const HELD_MESSAGE_MAX_PER_INSTANCE = 500;
/** How many reasons a summary carries, most frequent first. */
export const HELD_MESSAGE_SUMMARY_REASONS = 5;
/** Retention runs at most this often per line. */
const PRUNE_INTERVAL_MS = 60 * 1000;
/** A cached summary older than this is read again (rows age out of the retention window). */
const SUMMARY_MAX_AGE_MS = 30 * 1000;

const STABLE_REASON = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

/** What a line holds now. `count` 0 means nothing is held; the other fields are omitted then. */
export interface ChannelHeldMessagesSummary {
  readonly count: number;
  readonly oldestHeldAt?: number;
  readonly lastHeldAt?: number;
  readonly reasons: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
}

export interface ChannelHeldMessageStore {
  record(input: { channelInstance: string; messageRef: string; reason: string; heldAt: number }): void;
  clear(channelInstance: string, messageRef: string): boolean;
  prune(channelInstance: string, beforeMs: number, maxPerInstance: number): number;
  summarize(channelInstance: string, sinceMs: number, reasonLimit: number): HeldMessageSummaryRecord;
}

export const sqliteChannelHeldMessageStore: ChannelHeldMessageStore = {
  record: (input) => dbRecordHeldMessage(input),
  clear: (channelInstance, messageRef) => dbClearHeldMessage(channelInstance, messageRef),
  prune: (channelInstance, beforeMs, maxPerInstance) => dbPruneHeldMessages(channelInstance, beforeMs, maxPerInstance),
  summarize: (channelInstance, sinceMs, reasonLimit) => dbSummarizeHeldMessages(channelInstance, sinceMs, reasonLimit),
};

/** The opaque reference of a message: a hash of the provider's redelivery key, never the key itself. */
export function heldMessageRef(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/** A reason is stored only as a stable code; free text becomes `held`. */
export function stableHeldReason(reason: string | undefined): string {
  return reason && reason.length <= 96 && STABLE_REASON.test(reason) ? reason : "held";
}

export function toHeldMessagesSummary(record: HeldMessageSummaryRecord): ChannelHeldMessagesSummary {
  if (record.count <= 0) return { count: 0, reasons: [] };
  return {
    count: record.count,
    ...(record.oldestHeldAt !== null ? { oldestHeldAt: record.oldestHeldAt } : {}),
    ...(record.lastHeldAt !== null ? { lastHeldAt: record.lastHeldAt } : {}),
    reasons: record.reasons.map((row) => ({ reason: row.reason, count: row.count })),
  };
}

/** The held messages of every line, read from the store (for `ravi doctor`, which may run while the runner is down). */
export function listHeldMessageSummaries(
  now: number = Date.now(),
): Array<{ channelInstance: string } & ChannelHeldMessagesSummary> {
  const since = now - HELD_MESSAGE_RETENTION_MS;
  return dbListHeldMessageInstances(since)
    .map((channelInstance) => ({
      channelInstance,
      ...toHeldMessagesSummary(dbSummarizeHeldMessages(channelInstance, since, HELD_MESSAGE_SUMMARY_REASONS)),
    }))
    .filter((summary) => summary.count > 0);
}

/**
 * The registry of one line. Writes go to the store at once (a held message is durable before the provider redelivers);
 * the summary the line's health reads is cached and refreshed after each write, so a health read never waits on the
 * database. A store failure never touches the message: it is logged with its cause and the message flow goes on.
 */
export class ChannelHeldMessageRegistry {
  private readonly store: ChannelHeldMessageStore;
  private readonly now: () => number;
  private cached: { summary: ChannelHeldMessagesSummary; at: number } | undefined;
  private lastPruneAt = 0;

  constructor(
    private readonly channelInstance: string,
    options: { store?: ChannelHeldMessageStore; now?: () => number } = {},
  ) {
    this.store = options.store ?? sqliteChannelHeldMessageStore;
    this.now = options.now ?? Date.now;
  }

  /** One more hold of the message with this provider key. */
  held(key: string, reason: string | undefined): void {
    const heldAt = this.now();
    try {
      this.store.record({
        channelInstance: this.channelInstance,
        messageRef: heldMessageRef(key),
        reason: stableHeldReason(reason),
        heldAt,
      });
      this.cached = undefined;
      if (heldAt - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = heldAt;
        this.store.prune(this.channelInstance, heldAt - HELD_MESSAGE_RETENTION_MS, HELD_MESSAGE_MAX_PER_INSTANCE);
      }
    } catch (error) {
      // The cached summary stays: nothing was written, so it is still what the store holds.
      this.failed("record", error);
    }
  }

  /** The message with this provider key went through (or is gone for good): it is no longer held. */
  released(key: string): void {
    try {
      if (this.store.clear(this.channelInstance, heldMessageRef(key))) this.cached = undefined;
    } catch (error) {
      this.failed("clear", error);
    }
  }

  /** What the line holds now (cached; read again after a write or after `SUMMARY_MAX_AGE_MS`). */
  summary(): ChannelHeldMessagesSummary {
    const now = this.now();
    if (this.cached && now - this.cached.at < SUMMARY_MAX_AGE_MS) return this.cached.summary;
    let summary: ChannelHeldMessagesSummary;
    try {
      summary = toHeldMessagesSummary(
        this.store.summarize(this.channelInstance, now - HELD_MESSAGE_RETENTION_MS, HELD_MESSAGE_SUMMARY_REASONS),
      );
    } catch (error) {
      this.failed("summarize", error);
      // A summary that could not be read keeps the last one rather than reporting zero held messages.
      return this.cached?.summary ?? { count: 0, reasons: [] };
    }
    this.cached = { summary, at: now };
    return summary;
  }

  private failed(operation: "record" | "clear" | "summarize", error: unknown): void {
    log.warn("The held-message registry could not be updated; the message flow is not affected", {
      channelInstance: this.channelInstance,
      operation,
      ...errorDiagnostic(error, { operation: `held_messages_${operation}` }),
    });
  }
}
