// The producer side of event triggers (F2): a new agent inbox item of a watched
// category (Bases, mail, meetings, page comments) becomes pending trigger
// events in the same transaction. Never starts a run inline.
//
// Sources and the inbox items they come from (category / event type):
//   bases           bases / bases.row.{created,updated,archived,restored},
//                   bases.approval.{requested,decided}, bases.agent.{requested,backfill},
//                   bases.rows.bulk_changed                      (`bases/events.ts`)
//   mail            mail / mail.message.received (inbound)       (`agent-inbox.ts`)
//   meetings        meetings / meetings.recording.{ready,failed} (`meetings/webhook.ts`)
//   pages_comments  pages / page.comment.created                 (`pages/comment-events.ts`)
// A trigger's `filter.events` names them without the category prefix
// (`row.updated`, `message.received`, `recording.ready`, `comment.created`).
//
// What a cloud run writes is never an event for a trigger (`self_event`): the
// Console MCP marks those calls (`run-scope.ts`), and items of actor type
// `agent` count too. They are kept as `dropped` rows, so "why did it not fire"
// has an answer, and never block a later event of the same row.

import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { AgentInboxDbExecutor } from "@/server/console/agent-inbox";
import type { ConsoleEventConsumer } from "@/server/console/events";
import { schema } from "@/server/db";

import { type CloudSecretCodec, type CloudSecretScope, cloudAgentsConfigured, cloudSecretCodec } from "./crypto";
import { currentCloudRunScope } from "@/server/console/run-scope";
import type { CloudTriggerSource } from "./types";

export type CloudTriggerSourceItem = typeof schema.agentInboxItems.$inferSelect;

export type CloudTriggerFilter = { baseId?: string; viewId?: string; events?: string[]; mailboxId?: string; siteId?: string };

/** The event names a trigger of each source may filter on. */
export const TRIGGER_SOURCE_EVENTS: Readonly<Record<CloudTriggerSource, readonly string[]>> = {
  bases: [
    "row.created",
    "row.updated",
    "row.archived",
    "row.restored",
    "approval.requested",
    "approval.decided",
    "agent.requested",
    "agent.backfill",
    "rows.bulk_changed",
  ],
  mail: ["message.received"],
  meetings: ["recording.ready", "recording.failed"],
  pages_comments: ["comment.created"],
};

export const CLOUD_TRIGGER_SOURCES: readonly CloudTriggerSource[] = ["bases", "mail", "meetings", "pages_comments"];

/** What the prompt quotes about one event: ids, states and short labels, never raw bodies. */
export type TriggerEventSummary = {
  source: CloudTriggerSource;
  event: string;
  at: string;
  title: string;
  summary: string | null;
  fields: Record<string, string | number | boolean | null>;
};

const SUMMARY_TEXT_MAX = 300;
const ROW_SCOPED_BASES_EVENTS: ReadonlySet<string> = new Set([
  "row.created",
  "row.updated",
  "row.archived",
  "row.restored",
  "approval.requested",
  "approval.decided",
  "agent.requested",
]);

/** The trigger source and short event name of an inbox item, or null when no trigger watches it. */
export function triggerSourceOf(item: Pick<CloudTriggerSourceItem, "category" | "eventType" | "payloadJson">): { source: CloudTriggerSource; event: string } | null {
  switch (item.category) {
    case "bases": {
      if (!item.eventType.startsWith("bases.")) return null;
      const event = item.eventType.slice("bases.".length);
      return TRIGGER_SOURCE_EVENTS.bases.includes(event) ? { source: "bases", event } : null;
    }
    case "mail":
      if (item.eventType !== "mail.message.received" || item.payloadJson.direction === "outbound") return null;
      return { source: "mail", event: "message.received" };
    case "meetings":
      if (item.eventType === "meetings.recording.ready") return { source: "meetings", event: "recording.ready" };
      if (item.eventType === "meetings.recording.failed") return { source: "meetings", event: "recording.failed" };
      return null;
    case "pages":
      return item.eventType === "page.comment.created" ? { source: "pages_comments", event: "comment.created" } : null;
    default:
      return null;
  }
}

/** The stored `filter_json` of a trigger; unknown keys and malformed values are dropped. */
export function parseTriggerFilter(json: unknown): CloudTriggerFilter {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  const record = json as Record<string, unknown>;
  const filter: CloudTriggerFilter = {};
  for (const key of ["baseId", "viewId", "mailboxId", "siteId"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) filter[key] = value.trim().toLowerCase();
  }
  if (Array.isArray(record.events)) {
    const events = [...new Set(record.events.filter((event): event is string => typeof event === "string" && event.length > 0))].sort();
    if (events.length) filter.events = events;
  }
  return filter;
}

/** The event and payload tests; the Bases view test runs against the database (`enqueueCloudTriggerEvents`). */
export function triggerFilterMatches(
  source: CloudTriggerSource,
  filter: CloudTriggerFilter,
  item: Pick<CloudTriggerSourceItem, "payloadJson">,
  event: string,
): boolean {
  if (filter.events?.length) {
    const events = filter.events;
    // A bulk item stands for row changes of any verb; a backfill for agent requests.
    const listed =
      event === "rows.bulk_changed"
        ? events.includes(event) || events.some((name) => name.startsWith("row."))
        : event === "agent.backfill"
          ? events.includes(event) || events.includes("agent.requested")
          : events.includes(event);
    if (!listed) return false;
  }
  const payload = item.payloadJson;
  const same = (expected: string | undefined, actual: unknown) => expected === undefined || (typeof actual === "string" && actual.toLowerCase() === expected);
  switch (source) {
    case "bases":
      // A Bases trigger always names its base.
      return filter.baseId !== undefined && same(filter.baseId, payload.baseId);
    case "mail":
      return same(filter.mailboxId, payload.mailboxId);
    case "pages_comments":
      return same(filter.siteId, payload.siteId);
    case "meetings":
      return true;
  }
}

/**
 * The trigger's dedupe key for an event. Bases events of one row (or one
 * base, for bulk and backfill items) collapse within the dedupe window
 * (fixed windows from the epoch); a window of 0 keeps every row version.
 * Mail, meetings and comments are unique per message, meeting and comment.
 * Every inbox item of one change (one per local subscription) maps to the
 * same key.
 */
export function triggerDedupeKey(
  trigger: { dedupeWindowSeconds: number },
  item: Pick<CloudTriggerSourceItem, "id" | "eventType" | "sourceId" | "payloadJson" | "occurredAt">,
  source: CloudTriggerSource,
  event: string,
): string {
  if (source !== "bases") return `${item.eventType}:${item.sourceId ?? item.id}`;
  const payload = item.payloadJson;
  const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const property = text(payload.propertyId);
  const rowScoped = ROW_SCOPED_BASES_EVENTS.has(event);
  const subject = [rowScoped ? text(payload.rowId) : text(payload.baseId), property].filter(Boolean).join(":");
  const window = Math.max(0, Math.floor(trigger.dedupeWindowSeconds));
  if (window > 0) return `${item.eventType}:${subject}:w${window}:${Math.floor(item.occurredAt.getTime() / 1000 / window)}`;
  if (rowScoped) return `${item.eventType}:${subject}:v${text(payload.version)}`;
  return `${item.eventType}:${subject}:${item.occurredAt.getTime()}:${text(payload.rowCount)}`;
}

/** What one event says, for the prompt. Comment text is the inbox excerpt (240 chars); mail never carries subject or body. */
export function triggerEventSummary(item: CloudTriggerSourceItem, source: CloudTriggerSource, event: string): TriggerEventSummary {
  const payload = item.payloadJson;
  const pick = (keys: readonly string[]) => {
    const fields: Record<string, string | number | boolean | null> = {};
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === "string") fields[key] = value.slice(0, SUMMARY_TEXT_MAX);
      else if (typeof value === "number" || typeof value === "boolean") fields[key] = value;
    }
    return fields;
  };
  let fields: TriggerEventSummary["fields"];
  let summary: string | null = item.summary?.slice(0, SUMMARY_TEXT_MAX) ?? null;
  switch (source) {
    case "bases":
      fields = pick(["baseId", "baseSlug", "rowId", "version", "propertyId", "state", "rowCount", "changedPropertyCount", "surface"]);
      break;
    case "mail":
      fields = pick(["mailboxId", "mailboxAddress", "messageId", "threadId", "attachmentCount", "receivedAt"]);
      break;
    case "meetings":
      fields = pick(["meetingId", "title", "platform", "meetingCode", "status", "transcriptStatus", "recordingSeconds", "failureReason", "endedAt"]);
      break;
    case "pages_comments": {
      fields = pick(["siteId", "path", "commentId", "parentId", "url"]);
      const author = payload.author as { displayName?: unknown } | undefined;
      if (author && typeof author.displayName === "string") fields.author = author.displayName.slice(0, 120);
      summary = typeof payload.body === "string" ? payload.body.slice(0, 240) : summary;
      break;
    }
  }
  if (item.actorType) fields.actorType = item.actorType;
  return { source, event, at: item.occurredAt.toISOString(), title: item.title.slice(0, 200), summary, fields };
}

/** Codec scopes: a trigger's prompt and one event's summary (purpose `prompt`, record ids prefixed). */
export function triggerPromptScope(organizationId: string, triggerId: string): CloudSecretScope {
  return { organizationId, purpose: "prompt", recordId: `trigger:${triggerId}` };
}

export function triggerEventScope(organizationId: string, eventId: string): CloudSecretScope {
  return { organizationId, purpose: "prompt", recordId: `trigger_event:${eventId}` };
}

/** True when the current write is a cloud run's, or the item's actor is an agent. */
export function isSelfEvent(item: Pick<CloudTriggerSourceItem, "actorType">) {
  return currentCloudRunScope() !== null || item.actorType === "agent";
}

type Executor = AgentInboxDbExecutor;
type CandidateTrigger = { id: string; actorUserId: string; filterJson: unknown; dedupeWindowSeconds: number };

/** Inserts pending events for every enabled trigger that matches. Never throws. */
export async function enqueueCloudTriggerEvents(item: CloudTriggerSourceItem, tx: AgentInboxDbExecutor): Promise<void> {
  const mapped = triggerSourceOf(item);
  if (!mapped || !item.projectId) return;
  try {
    if (!cloudAgentsConfigured(process.env)) return;
    // A savepoint: a failed insert must not abort the producer's transaction.
    const nested = (tx as { transaction?: unknown }).transaction;
    if (typeof nested === "function") {
      await (tx as unknown as { transaction<T>(fn: (inner: Executor) => Promise<T>): Promise<T> }).transaction((inner) =>
        enqueue(item, inner, mapped.source, mapped.event),
      );
    } else {
      await enqueue(item, tx, mapped.source, mapped.event);
    }
  } catch (error) {
    console.error("cloud agents trigger enqueue failed", {
      inboxItemId: item.id,
      eventType: item.eventType,
      message: error instanceof Error ? error.message : "unknown",
    });
  }
}

/** The consumer of `inbox.item.recorded` that the cloud composition root installs: the new item may become trigger events. */
export const onInboxItemRecorded: ConsoleEventConsumer<"inbox.item.recorded"> = ({ item, executor }) => enqueueCloudTriggerEvents(item, executor);

async function enqueue(item: CloudTriggerSourceItem, tx: Executor, source: CloudTriggerSource, event: string) {
  const candidates: CandidateTrigger[] = await tx
    .select({
      id: schema.cloudAgentTriggers.id,
      actorUserId: schema.cloudAgentTriggers.actorUserId,
      filterJson: schema.cloudAgentTriggers.filterJson,
      dedupeWindowSeconds: schema.cloudAgentTriggers.dedupeWindowSeconds,
    })
    .from(schema.cloudAgentTriggers)
    .where(
      and(
        eq(schema.cloudAgentTriggers.organizationId, item.organizationId),
        eq(schema.cloudAgentTriggers.source, source),
        eq(schema.cloudAgentTriggers.enabled, true),
        eq(schema.cloudAgentTriggers.projectId, item.projectId!),
      ),
    );
  if (!candidates.length) return;

  const matched = candidates
    .map((trigger) => ({ trigger, filter: parseTriggerFilter(trigger.filterJson) }))
    .filter(({ filter }) => triggerFilterMatches(source, filter, item, event));
  if (!matched.length) return;

  const self = isSelfEvent(item);
  let inView: ReadonlySet<string> | null = null;
  if (!self && source === "bases" && ROW_SCOPED_BASES_EVENTS.has(event) && matched.some(({ filter }) => filter.viewId)) {
    inView = await viewMatches(tx, item, matched.filter(({ filter }) => filter.viewId));
  }

  const codec: CloudSecretCodec = cloudSecretCodec(process.env);
  const summary = JSON.stringify(triggerEventSummary(item, source, event));
  const now = new Date();
  const rows: (typeof schema.cloudAgentTriggerEvents.$inferInsert)[] = [];
  for (const { trigger, filter } of matched) {
    // Bulk and backfill items name no single row: the view test does not apply to them.
    if (!self && filter.viewId && inView && !inView.has(trigger.id)) continue;
    const id = randomUUID();
    rows.push({
      id,
      triggerId: trigger.id,
      organizationId: item.organizationId,
      inboxItemId: item.id,
      dedupeKey: self ? `self_event:${item.id}` : triggerDedupeKey(trigger, item, source, event),
      eventType: item.eventType,
      summaryEncrypted: codec.encrypt(summary, triggerEventScope(item.organizationId, id)),
      receivedAt: now,
      ...(self ? { status: "dropped", dropReason: "self_event", processedAt: now } : {}),
    });
  }
  if (rows.length) await tx.insert(schema.cloudAgentTriggerEvents).values(rows).onConflictDoNothing();
}

/**
 * The triggers whose view shows the item's row, with the trigger's person as
 * `$viewer` (the Bases subscription view test). A missing base or row, an
 * archived row or view, or a view that no longer compiles match nothing.
 */
async function viewMatches(tx: Executor, item: CloudTriggerSourceItem, triggers: readonly { trigger: CandidateTrigger; filter: CloudTriggerFilter }[]) {
  const rowId = typeof item.payloadJson.rowId === "string" ? item.payloadJson.rowId : null;
  const baseId = typeof item.payloadJson.baseId === "string" ? item.payloadJson.baseId : null;
  if (!rowId || !baseId) return new Set<string>();
  const [base] = await tx
    .select({
      id: schema.bases.id,
      slug: schema.bases.slug,
      name: schema.bases.name,
      organizationId: schema.bases.organizationId,
      projectId: schema.bases.projectId,
      schemaVersion: schema.bases.schemaVersion,
      timezone: schema.bases.timezone,
    })
    .from(schema.bases)
    .where(and(eq(schema.bases.id, baseId), eq(schema.bases.organizationId, item.organizationId)))
    .limit(1);
  if (!base) return new Set<string>();
  const actorIds = [...new Set(triggers.map(({ trigger }) => trigger.actorUserId))];
  const people = await tx
    .select({ id: schema.users.id, email: schema.users.primaryEmail })
    .from(schema.users)
    .where(inArray(schema.users.id, actorIds));
  const emails = new Map(people.map((person) => [person.id, person.email.trim().toLowerCase() || null]));
  // `bases/events.ts` records inbox items itself: imported lazily, never at module load.
  const events = await import("@/server/console/bases/events");
  const subscriptions = triggers.map(({ trigger, filter }) => ({
    id: trigger.id,
    installationId: "",
    userId: trigger.actorUserId,
    email: emails.get(trigger.actorUserId) ?? null,
    filter: { viewId: filter.viewId ?? null, propertyIds: [], events: [] },
  }));
  const matches = await events.evaluateSubscriptionViewMatches(
    tx as unknown as Parameters<typeof events.evaluateSubscriptionViewMatches>[0],
    base,
    subscriptions,
    [rowId],
  );
  return new Set(triggers.filter(({ trigger }) => matches.has(events.viewMatchKey(trigger.id, rowId))).map(({ trigger }) => trigger.id));
}
