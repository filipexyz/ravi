import { randomUUID } from "node:crypto";
import { getDb } from "../router/router-db.js";
import { executeWrite } from "../db/write-retry.js";
import type { MailMessageWithAddresses } from "../mailbox/types.js";
import { emitLocalInboxMailReceived } from "./local-events.js";

export type LocalInboxStatus = "open" | "seen" | "assigned" | "snoozed" | "done" | "archived" | "dismissed";
export type LocalInboxPriority = "low" | "normal" | "high" | "urgent";
export type LocalInboxActorType = "contact" | "agent" | "system" | "unknown";

export interface LocalInboxItem {
  id: string;
  sourceDomain: string;
  sourceType: string;
  sourceId: string;
  dedupeKey: string;
  title: string | null;
  summary: string | null;
  status: LocalInboxStatus;
  priority: LocalInboxPriority;
  assignedToAgentId: string | null;
  assignedToContactId: string | null;
  snoozedUntil: number | null;
  occurredAt: number | null;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface LocalInboxEvent {
  id: string;
  itemId: string;
  eventType: string;
  actorType: LocalInboxActorType;
  actorId: string | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface UpsertLocalInboxItemInput {
  id?: string;
  sourceDomain: string;
  sourceType: string;
  sourceId: string;
  dedupeKey: string;
  title?: string | null;
  summary?: string | null;
  status?: LocalInboxStatus;
  priority?: LocalInboxPriority;
  assignedToAgentId?: string | null;
  assignedToContactId?: string | null;
  snoozedUntil?: number | null;
  occurredAt?: number | null;
  metadata?: Record<string, unknown>;
  actorType?: LocalInboxActorType;
  actorId?: string | null;
  now?: number;
}

export interface ListLocalInboxItemsInput {
  status?: LocalInboxStatus;
  sourceDomain?: string;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
}

interface LocalInboxItemRow {
  id: string;
  source_domain: string;
  source_type: string;
  source_id: string;
  dedupe_key: string;
  title: string | null;
  summary: string | null;
  status: LocalInboxStatus;
  priority: LocalInboxPriority;
  assigned_to_agent_id: string | null;
  assigned_to_contact_id: string | null;
  snoozed_until: number | null;
  occurred_at: number | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface LocalInboxEventRow {
  id: string;
  item_id: string;
  event_type: string;
  actor_type: LocalInboxActorType;
  actor_id: string | null;
  payload_json: string | null;
  created_at: number;
}

export function ensureLocalInboxSchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS inbox_items (
      id TEXT PRIMARY KEY,
      source_domain TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      title TEXT,
      summary TEXT,
      status TEXT NOT NULL CHECK(status IN ('open','seen','assigned','snoozed','done','archived','dismissed')),
      priority TEXT NOT NULL CHECK(priority IN ('low','normal','high','urgent')),
      assigned_to_agent_id TEXT,
      assigned_to_contact_id TEXT,
      snoozed_until INTEGER,
      occurred_at INTEGER,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_items_status_updated
      ON inbox_items(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_inbox_items_source
      ON inbox_items(source_domain, source_type, source_id);
    CREATE INDEX IF NOT EXISTS idx_inbox_items_snoozed
      ON inbox_items(snoozed_until);

    CREATE INDEX IF NOT EXISTS idx_inbox_runtime_bootstrap
      ON inbox_items(json_extract(metadata_json, '$.sessionKey'))
      WHERE source_domain = 'system' AND source_type = 'runtime_start_rejected'
        AND json_extract(metadata_json, '$.prompt._turnOrigin.action') = 'session.bootstrap';

    CREATE INDEX IF NOT EXISTS idx_inbox_bootstrap_dependents
      ON inbox_items(json_extract(metadata_json, '$.waitingForBootstrap'), COALESCE(occurred_at,created_at))
      WHERE source_domain = 'system' AND source_type = 'runtime_start_rejected'
        AND json_extract(metadata_json, '$.waitingForBootstrap') IS NOT NULL
        AND status IN ('open','seen','assigned','snoozed');

    CREATE TABLE IF NOT EXISTS inbox_item_events (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor_type TEXT NOT NULL CHECK(actor_type IN ('contact','agent','system','unknown')),
      actor_id TEXT,
      payload_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_item_events_item
      ON inbox_item_events(item_id, created_at ASC);
  `);
}

export function upsertLocalInboxItem(input: UpsertLocalInboxItemInput): { item: LocalInboxItem; created: boolean } {
  ensureLocalInboxSchema();
  return executeWrite(getDb(), () => upsertLocalInboxItemInTransaction(input), { label: "local_inbox_upsert" });
}

/** For ownership transfers that must commit the source receipt and inbox event together. */
export function upsertLocalInboxItemInTransaction(input: UpsertLocalInboxItemInput) {
  const db = getDb();
  if (!db.inTransaction) throw new Error("Inbox transfer requires a write transaction");
  const now = input.now ?? Date.now();
  const id = input.id?.trim() || uniqueId("inbox_item");
  const existing = getItemRowByDedupe(input.dedupeKey);
  db.prepare(
    `
        INSERT INTO inbox_items (
          id, source_domain, source_type, source_id, dedupe_key, title, summary,
          status, priority, assigned_to_agent_id, assigned_to_contact_id,
          snoozed_until, occurred_at, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dedupe_key) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          priority = excluded.priority,
          assigned_to_agent_id = COALESCE(excluded.assigned_to_agent_id, inbox_items.assigned_to_agent_id),
          assigned_to_contact_id = COALESCE(excluded.assigned_to_contact_id, inbox_items.assigned_to_contact_id),
          snoozed_until = COALESCE(excluded.snoozed_until, inbox_items.snoozed_until),
          occurred_at = COALESCE(excluded.occurred_at, inbox_items.occurred_at),
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `,
  ).run(
    id,
    requireText(input.sourceDomain, "sourceDomain"),
    requireText(input.sourceType, "sourceType"),
    requireText(input.sourceId, "sourceId"),
    requireText(input.dedupeKey, "dedupeKey"),
    nullableText(input.title),
    nullableText(input.summary),
    input.status ?? "open",
    input.priority ?? "normal",
    nullableText(input.assignedToAgentId),
    nullableText(input.assignedToContactId),
    input.snoozedUntil ?? null,
    input.occurredAt ?? null,
    stableJson(input.metadata ?? {}),
    now,
    now,
  );

  const row = getItemRowByDedupe(input.dedupeKey);
  if (!row) throw new Error("Failed to upsert inbox item.");
  const created = !existing;
  appendInboxEvent(row.id, created ? "created" : "updated", {
    actorType: input.actorType ?? "system",
    actorId: input.actorId ?? null,
    payload: { sourceDomain: input.sourceDomain, sourceType: input.sourceType, sourceId: input.sourceId },
    now,
  });
  return { item: rowToItem(row), created };
}

export function projectMailMessageToInbox(
  message: MailMessageWithAddresses,
): { item: LocalInboxItem; created: boolean } | null {
  if (message.direction !== "inbound" || message.status !== "received") return null;
  const projection = upsertLocalInboxItem({
    sourceDomain: "mail",
    sourceType: "mail_message",
    sourceId: message.id,
    dedupeKey: `mail:${message.id}`,
    title: message.subject ?? "(sem assunto)",
    summary: message.snippet,
    status: "open",
    priority: "normal",
    occurredAt: message.receivedAt ?? message.createdAt,
    metadata: {
      mailboxId: message.mailboxId,
      threadId: message.threadId,
      from: message.addresses
        .filter((address) => address.kind === "from")
        .map((address) => ({ address: address.address, name: address.displayName })),
    },
    actorType: "system",
  });
  if (projection.created) {
    emitLocalInboxMailReceived({ item: projection.item, message });
  }
  return projection;
}

export function listLocalInboxItems(input: ListLocalInboxItemsInput = {}): LocalInboxItem[] {
  ensureLocalInboxSchema();
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.status) {
    where.push("status = ?");
    params.push(input.status);
  } else if (!input.includeArchived) {
    where.push("status NOT IN ('done','archived','dismissed')");
  }
  if (input.sourceDomain) {
    where.push("source_domain = ?");
    params.push(input.sourceDomain);
  }
  const limit = clampInt(input.limit, 50, 1, 500);
  const offset = clampInt(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  params.push(limit, offset);
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM inbox_items
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY
        CASE priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END DESC,
        COALESCE(occurred_at, updated_at, created_at) DESC
      LIMIT ? OFFSET ?
    `,
    )
    .all(...params) as LocalInboxItemRow[];
  return rows.map(rowToItem);
}

/**
 * Open items (not done/archived/dismissed) of one exact source that happened strictly before `occurredBefore`.
 * Unpaged on purpose: a caller resolving a source's alerts must see all of them, not the first page.
 */
export function listOpenLocalInboxItemsForSource(input: {
  sourceDomain: string;
  sourceType: string;
  sourceId: string;
  occurredBefore: number;
}): LocalInboxItem[] {
  ensureLocalInboxSchema();
  const rows = getDb()
    .prepare(
      `SELECT * FROM inbox_items
        WHERE source_domain = ? AND source_type = ? AND source_id = ?
          AND status NOT IN ('done','archived','dismissed')
          AND COALESCE(occurred_at, created_at) < ?
        ORDER BY COALESCE(occurred_at, created_at) ASC`,
    )
    .all(input.sourceDomain, input.sourceType, input.sourceId, input.occurredBefore) as LocalInboxItemRow[];
  return rows.map(rowToItem);
}

/** Lookup without marking an item seen or appending an inbox event. */
export function findLocalInboxItemByDedupeKey(dedupeKey: string): LocalInboxItem | null {
  ensureLocalInboxSchema();
  const row = getItemRowByDedupe(dedupeKey);
  return row ? rowToItem(row) : null;
}

const TERMINAL_INBOX_STATUSES: ReadonlySet<LocalInboxStatus> = new Set(["done", "archived", "dismissed"]);

/** Current status of an item without marking it seen or appending an event; null when it does not exist. */
export function peekLocalInboxItemStatus(id: string): LocalInboxStatus | null {
  ensureLocalInboxSchema();
  const row = getDb().prepare(`SELECT status FROM inbox_items WHERE id = ?`).get(id) as { status: string } | undefined;
  return row ? (row.status as LocalInboxStatus) : null;
}

export function readLocalInboxItem(id: string): { item: LocalInboxItem; events: LocalInboxEvent[] } {
  ensureLocalInboxSchema();
  const row = getDb().prepare(`SELECT * FROM inbox_items WHERE id = ?`).get(id) as LocalInboxItemRow | undefined;
  if (!row) throw new Error(`Inbox item not found: ${id}`);
  // Reading history must not reopen it: a closed item stays closed, its events are still returned.
  if (!TERMINAL_INBOX_STATUSES.has(row.status as LocalInboxStatus) && row.status !== "snoozed")
    markLocalInboxItem(id, "seen", { eventType: "seen", inspection: true });
  return {
    item: rowToItem((getDb().prepare(`SELECT * FROM inbox_items WHERE id = ?`).get(id) as LocalInboxItemRow) ?? row),
    events: listLocalInboxEvents(id),
  };
}

export function markLocalInboxItem(
  id: string,
  status: LocalInboxStatus,
  options: {
    eventType?: string;
    snoozedUntil?: number | null;
    /** Record the asynchronous outcome even if an operator abandoned the item meanwhile. */
    preserveAbandonment?: boolean;
    inspection?: boolean;
    actorType?: LocalInboxActorType;
    actorId?: string | null;
    payload?: Record<string, unknown>;
  } = {},
): LocalInboxItem {
  ensureLocalInboxSchema();
  const now = Date.now();
  return executeWrite(
    getDb(),
    (db) => {
      const change = db
        .prepare(
          `UPDATE inbox_items
         SET status = ?, snoozed_until = ?, updated_at = ?
         WHERE id = ? AND (? = 0 OR status NOT IN ('archived','dismissed'))
           AND (? = 0 OR status IN ('open','seen','assigned'))`,
        )
        .run(
          status,
          options.snoozedUntil ?? null,
          now,
          id,
          options.preserveAbandonment ? 1 : 0,
          options.inspection ? 1 : 0,
        );
      const row = db.prepare(`SELECT * FROM inbox_items WHERE id = ?`).get(id) as LocalInboxItemRow | undefined;
      if (!row) throw new Error(`Inbox item not found: ${id}`);
      if (options.inspection && !change.changes) return rowToItem(row);
      appendInboxEvent(id, options.eventType ?? status, {
        actorType: options.actorType ?? "unknown",
        actorId: options.actorId ?? null,
        payload: options.payload ?? { status },
        now,
      });
      return rowToItem(row);
    },
    { label: "local_inbox_mark" },
  );
}

/**
 * Compare-and-set on status: moves the item to `to` only while it is still in one of `from`.
 * Returns false when another owner already moved it, so two runners never act on the same item.
 */
export function claimLocalInboxItem(
  id: string,
  from: readonly LocalInboxStatus[],
  to: LocalInboxStatus,
  options: {
    eventType?: string;
    payload?: Record<string, unknown>;
    /**
     * Ownership kept in the append-only event log, not in the mutable status: the claim is refused while the
     * latest of `claimEvents` + `releaseEvents` is a claim, even if someone reset the status (inbox read, mark).
     */
    fence?: { claimEvents: readonly string[]; releaseEvents: readonly string[] };
    canClaim?: () => boolean;
    onClaim?: () => void;
  } = {},
): boolean {
  ensureLocalInboxSchema();
  if (from.length === 0) return false;
  const now = Date.now();
  return executeWrite(
    getDb(),
    (db) => {
      if (options.canClaim && !options.canClaim()) return false;
      if (options.fence && latestLocalInboxEventIsClaim(id, options.fence)) return false;
      const result = db
        .prepare(
          `UPDATE inbox_items SET status = ?, updated_at = ?
           WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`,
        )
        .run(to, now, id, ...from);
      if (Number(result.changes ?? 0) !== 1) return false;
      options.onClaim?.();
      appendInboxEvent(id, options.eventType ?? to, {
        actorType: "system",
        actorId: null,
        payload: options.payload ?? { status: to },
        now,
      });
      return true;
    },
    { label: "local_inbox_claim" },
  );
}

/**
 * True when the latest event of `claimEvents` + `releaseEvents` on this item is a claim. Ties on the
 * millisecond are broken by insertion order, so a release written right after a claim wins.
 */
export function latestLocalInboxEventIsClaim(
  itemId: string,
  fence: { claimEvents: readonly string[]; releaseEvents: readonly string[] },
): boolean {
  ensureLocalInboxSchema();
  const types = [...fence.claimEvents, ...fence.releaseEvents];
  if (types.length === 0) return false;
  const row = getDb()
    .prepare(
      `SELECT event_type FROM inbox_item_events
        WHERE item_id = ? AND event_type IN (${types.map(() => "?").join(",")})
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId, ...types) as { event_type: string } | undefined;
  return row ? fence.claimEvents.includes(row.event_type) : false;
}

/** Latest event of one of `types` on this item, or null. Read-only: does not mark the item seen. */
export function latestLocalInboxEventOf(itemId: string, types: readonly string[]): string | null {
  ensureLocalInboxSchema();
  if (types.length === 0) return null;
  const row = getDb()
    .prepare(
      `SELECT event_type FROM inbox_item_events
        WHERE item_id = ? AND event_type IN (${types.map(() => "?").join(",")})
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId, ...types) as { event_type: string } | undefined;
  return row?.event_type ?? null;
}

/**
 * Items of one exact source in the given statuses, oldest first. Filters in SQL so unrelated items of the same
 * domain never consume the limit.
 */
export function listLocalInboxItemsBySourceType(input: {
  sourceDomain: string;
  sourceType: string;
  statuses: readonly LocalInboxStatus[];
  limit?: number;
  afterId?: string;
}): LocalInboxItem[] {
  ensureLocalInboxSchema();
  if (input.statuses.length === 0) return [];
  const limit = clampInt(input.limit, 500, 1, 5000);
  const rows = getDb()
    .prepare(
      `SELECT * FROM inbox_items
        WHERE source_domain = ? AND source_type = ? AND status IN (${input.statuses.map(() => "?").join(",")})
        AND (? IS NULL OR (COALESCE(occurred_at, created_at),rowid) >
           (SELECT COALESCE(occurred_at,created_at),rowid FROM inbox_items WHERE id=?))
        ORDER BY COALESCE(occurred_at, created_at) ASC, rowid ASC
        LIMIT ?`,
    )
    .all(
      input.sourceDomain,
      input.sourceType,
      ...input.statuses,
      input.afterId ?? null,
      input.afterId ?? null,
      limit,
    ) as LocalInboxItemRow[];
  return rows.map(rowToItem);
}

/** One item by id without marking it seen or appending an event; null when it does not exist. */
export function peekLocalInboxItem(id: string): LocalInboxItem | null {
  ensureLocalInboxSchema();
  const row = getDb().prepare(`SELECT * FROM inbox_items WHERE id = ?`).get(id) as LocalInboxItemRow | undefined;
  return row ? rowToItem(row) : null;
}

/**
 * When an event of this type last happened on any item of one source, whatever the item's status
 * (open, done, archived) and however many other items exist. Null if never.
 */
export function latestLocalInboxEventAt(input: {
  sourceDomain: string;
  sourceType: string;
  sourceId: string;
  eventType: string;
}): number | null {
  ensureLocalInboxSchema();
  const row = getDb()
    .prepare(
      `SELECT MAX(e.created_at) AS at FROM inbox_item_events e
       JOIN inbox_items i ON i.id = e.item_id
       WHERE i.source_domain = ? AND i.source_type = ? AND i.source_id = ? AND e.event_type = ?`,
    )
    .get(input.sourceDomain, input.sourceType, input.sourceId, input.eventType) as { at: number | null } | undefined;
  return row?.at ?? null;
}

/** How many events of this kind the items of one source got at or after `since`. */
export function countLocalInboxEventsSince(input: {
  sourceDomain: string;
  sourceType: string;
  sourceId: string;
  eventType: string;
  since: number;
}): number {
  ensureLocalInboxSchema();
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM inbox_item_events e
       JOIN inbox_items i ON i.id = e.item_id
       WHERE i.source_domain = ? AND i.source_type = ? AND i.source_id = ? AND e.event_type = ? AND e.created_at >= ?`,
    )
    .get(input.sourceDomain, input.sourceType, input.sourceId, input.eventType, input.since) as
    | { n: number }
    | undefined;
  return row?.n ?? 0;
}

export function listLocalInboxEvents(itemId: string): LocalInboxEvent[] {
  ensureLocalInboxSchema();
  const rows = getDb()
    .prepare(`SELECT * FROM inbox_item_events WHERE item_id = ? ORDER BY created_at ASC`)
    .all(itemId) as LocalInboxEventRow[];
  return rows.map(rowToEvent);
}

export function listLocalInboxSources(): Array<{ sourceDomain: string; count: number; open: number }> {
  ensureLocalInboxSchema();
  const rows = getDb()
    .prepare(
      `
      SELECT source_domain AS sourceDomain,
             COUNT(*) AS count,
             SUM(CASE WHEN status NOT IN ('done','archived','dismissed') THEN 1 ELSE 0 END) AS open
      FROM inbox_items
      GROUP BY source_domain
      ORDER BY source_domain ASC
    `,
    )
    .all() as Array<{ sourceDomain: string; count: number; open: number | null }>;
  return rows.map((row) => ({ sourceDomain: row.sourceDomain, count: row.count, open: row.open ?? 0 }));
}

export function recordLocalInboxSystemEvent(itemId: string, eventType: string, payload: Record<string, unknown>): void {
  ensureLocalInboxSchema();
  const db = getDb();
  const append = () =>
    appendInboxEvent(itemId, eventType, {
      actorType: "system",
      actorId: null,
      payload,
      now: Date.now(),
    });
  // Restart handoff commits the note transfer alongside the contact receipt.
  if (db.inTransaction) append();
  else executeWrite(db, append);
}

/** Appends several system events in one transaction: all of them are recorded or none is. Returns their ids. */
export function recordLocalInboxSystemEvents(
  events: ReadonlyArray<{ itemId: string; eventType: string; payload: Record<string, unknown> }>,
): string[] {
  if (!events.length) return [];
  ensureLocalInboxSchema();
  return executeWrite(getDb(), () => {
    const now = Date.now();
    return events.map((event) =>
      appendInboxEvent(event.itemId, event.eventType, {
        actorType: "system",
        actorId: null,
        payload: event.payload,
        now,
      }),
    );
  });
}

function appendInboxEvent(
  itemId: string,
  eventType: string,
  input: { actorType: LocalInboxActorType; actorId: string | null; payload: Record<string, unknown>; now: number },
): string {
  const id = uniqueId("inbox_evt");
  getDb()
    .prepare(
      `
      INSERT INTO inbox_item_events (
        id, item_id, event_type, actor_type, actor_id, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(id, itemId, eventType, input.actorType, input.actorId, stableJson(input.payload), input.now);
  return id;
}

function getItemRowByDedupe(dedupeKey: string): LocalInboxItemRow | null {
  return (
    (getDb().prepare(`SELECT * FROM inbox_items WHERE dedupe_key = ?`).get(dedupeKey) as
      | LocalInboxItemRow
      | undefined) ?? null
  );
}

function rowToItem(row: LocalInboxItemRow): LocalInboxItem {
  return {
    id: row.id,
    sourceDomain: row.source_domain,
    sourceType: row.source_type,
    sourceId: row.source_id,
    dedupeKey: row.dedupe_key,
    title: row.title,
    summary: row.summary,
    status: row.status,
    priority: row.priority,
    assignedToAgentId: row.assigned_to_agent_id,
    assignedToContactId: row.assigned_to_contact_id,
    snoozedUntil: row.snoozed_until,
    occurredAt: row.occurred_at,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEvent(row: LocalInboxEventRow): LocalInboxEvent {
  return {
    id: row.id,
    itemId: row.item_id,
    eventType: row.event_type,
    actorType: row.actor_type,
    actorId: row.actor_id,
    payload: parseJsonObject(row.payload_json),
    createdAt: row.created_at,
  };
}

function uniqueId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function requireText(value: string | undefined | null, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`Missing ${label}.`);
  return text;
}

function nullableText(value: string | undefined | null): string | null {
  const text = value?.trim();
  return text || null;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}
