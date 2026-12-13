/**
 * Triggers Database Operations
 *
 * CRUD operations for event triggers stored in SQLite.
 */

import { assertAutomationStoreWrite } from "../permissions/user-overlay-automation.js";
import { randomUUID } from "node:crypto";
import { getDb, getDbChanges } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import type { Trigger, TriggerInput, SessionTarget, TriggerReplySource } from "./types.js";

const log = logger.child("triggers:db");

// ============================================================================
// Row Types
// ============================================================================

interface TriggerRow {
  id: string;
  name: string;
  agent_id: string | null;
  account_id: string | null;
  topic: string;
  message: string;
  execution_type: string | null;
  shell_command: string | null;
  shell_timeout_ms: number | null;
  shell_env_file: string | null;
  on_error: string | null;
  message_source: string | null;
  message_template_id: string | null;
  session: string;
  reply_session: string | null;
  thread_visible?: number | null;
  reply_source: string | null;
  enabled: number;
  cooldown_ms: number;
  debounce_ms?: number | null;
  filter: string | null;
  owner_principal?: string | null;
  last_fired_at: number | null;
  fire_count: number;
  filter_reject_count?: number | null;
  last_filter_reject_at?: number | null;
  created_at: number;
  updated_at: number;
}

function parseReplySource(raw: string | null): TriggerReplySource | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<TriggerReplySource>;
    if (
      typeof parsed.channel === "string" &&
      typeof parsed.accountId === "string" &&
      typeof parsed.chatId === "string"
    ) {
      const source: TriggerReplySource = {
        channel: parsed.channel,
        accountId: parsed.accountId,
        chatId: parsed.chatId,
      };
      if (typeof parsed.threadId === "string" && parsed.threadId.length > 0) {
        source.threadId = parsed.threadId;
      }
      return source;
    }
  } catch {
    // malformed JSON — treat as missing
  }
  return undefined;
}

export function serializeReplySource(source: TriggerReplySource | undefined): string | null {
  if (!source) return null;
  if (!source.channel || !source.accountId || !source.chatId) return null;
  const payload: TriggerReplySource = {
    channel: source.channel,
    accountId: source.accountId,
    chatId: source.chatId,
    ...(source.threadId ? { threadId: source.threadId } : {}),
  };
  return JSON.stringify(payload);
}

// ============================================================================
// Row Mapping
// ============================================================================

function rowToTrigger(row: TriggerRow): Trigger {
  const trigger: Trigger = {
    id: row.id,
    name: row.name,
    topic: row.topic,
    message: row.message,
    executionType: row.execution_type === "shell" ? "shell" : "agent",
    messageSource: row.message_source === "catalog" ? "catalog" : "manual",
    session: row.session as SessionTarget,
    enabled: row.enabled === 1,
    cooldownMs: row.cooldown_ms,
    debounceMs: row.debounce_ms ?? 0,
    fireCount: row.fire_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (row.agent_id !== null) trigger.agentId = row.agent_id;
  if (row.account_id !== null) trigger.accountId = row.account_id;
  if (row.shell_command !== null) trigger.shellCommand = row.shell_command;
  if (row.shell_timeout_ms !== null) trigger.shellTimeoutMs = row.shell_timeout_ms;
  if (row.shell_env_file !== null) trigger.shellEnvFile = row.shell_env_file;
  if (row.on_error !== null) trigger.onError = row.on_error;
  if (row.message_template_id !== null) trigger.messageTemplateId = row.message_template_id;
  if (row.reply_session !== null) trigger.replySession = row.reply_session;
  if (row.thread_visible) trigger.threadVisible = true;
  const replySource = parseReplySource(row.reply_source);
  if (replySource) trigger.replySource = replySource;
  if (row.filter !== null) trigger.filter = row.filter;
  if (row.owner_principal) trigger.ownerPrincipal = row.owner_principal;
  if (row.last_fired_at !== null) trigger.lastFiredAt = row.last_fired_at;
  if (row.filter_reject_count) trigger.filterRejectCount = row.filter_reject_count;
  if (row.last_filter_reject_at != null) trigger.lastFilterRejectAt = row.last_filter_reject_at;

  return trigger;
}

// ============================================================================
// CRUD Operations
// ============================================================================

/**
 * Create a new trigger.
 */
export function dbCreateTrigger(input: TriggerInput): Trigger {
  assertAutomationStoreWrite("trigger");
  const db = getDb();
  const id = randomUUID().slice(0, 8);
  const now = Date.now();

  const stmt = db.prepare(`
    INSERT INTO triggers (
      id, name, agent_id, account_id, topic, message, execution_type, shell_command, shell_timeout_ms,
      shell_env_file, on_error, message_source, message_template_id, session, reply_session, thread_visible,
      reply_source, enabled, cooldown_ms, debounce_ms, filter, owner_principal, fire_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    input.name,
    input.agentId ?? null,
    input.accountId ?? null,
    input.topic,
    input.message,
    input.executionType ?? "agent",
    input.shellCommand ?? null,
    input.shellTimeoutMs ?? null,
    input.shellEnvFile ?? null,
    input.onError ?? null,
    input.messageSource ?? "manual",
    input.messageTemplateId ?? null,
    input.session ?? "isolated",
    input.replySession ?? null,
    input.threadVisible ? 1 : 0,
    serializeReplySource(input.replySource),
    input.enabled !== false ? 1 : 0,
    input.cooldownMs ?? 5000,
    input.debounceMs ?? 0,
    input.filter ?? null,
    normalizeTriggerOwner(input.ownerPrincipal),
    0,
    now,
    now,
  );

  log.info("Created trigger", { id, name: input.name, topic: input.topic });
  return dbGetTrigger(id)!;
}

/**
 * Get a trigger by ID.
 */
export function dbGetTrigger(id: string): Trigger | null {
  const db = getDb();
  const stmt = db.prepare("SELECT * FROM triggers WHERE id = ?");
  const row = stmt.get(id) as TriggerRow | undefined;
  return row ? rowToTrigger(row) : null;
}

/**
 * List all triggers.
 */
export function dbListTriggers(opts?: { enabledOnly?: boolean }): Trigger[] {
  const db = getDb();
  const sql = opts?.enabledOnly
    ? "SELECT * FROM triggers WHERE enabled = 1 ORDER BY created_at DESC"
    : "SELECT * FROM triggers ORDER BY created_at DESC";
  const stmt = db.prepare(sql);
  const rows = stmt.all() as TriggerRow[];
  return rows.map(rowToTrigger);
}

/**
 * The triggers that reply into any of the given sessions (key or name), newest first. The same rows `dbListTriggers`
 * would return for those sessions, read without scanning and decoding the whole table: hot paths (thread waits,
 * auto-close) call this many times a second, and the table holds a row per published Page.
 */
export function dbListTriggersByReplySession(
  replySessions: ReadonlyArray<string | null | undefined>,
  opts?: { enabledOnly?: boolean },
): Trigger[] {
  const targets = uniqueSessionTargets(replySessions);
  if (targets.length === 0) return [];
  const placeholders = targets.map(() => "?").join(", ");
  const sql = `SELECT * FROM triggers WHERE reply_session IN (${placeholders})${
    opts?.enabledOnly ? " AND enabled = 1" : ""
  } ORDER BY created_at DESC`;
  const rows = getDb()
    .prepare(sql)
    .all(...targets) as TriggerRow[];
  return rows.map(rowToTrigger);
}

/** The triggers that run in any of the given sessions (key or name), newest first; see `dbListTriggersByReplySession`. */
export function dbListTriggersBySession(
  sessions: ReadonlyArray<string | null | undefined>,
  opts?: { enabledOnly?: boolean },
): Trigger[] {
  const targets = uniqueSessionTargets(sessions);
  if (targets.length === 0) return [];
  const placeholders = targets.map(() => "?").join(", ");
  const sql = `SELECT * FROM triggers WHERE session IN (${placeholders})${
    opts?.enabledOnly ? " AND enabled = 1" : ""
  } ORDER BY created_at DESC`;
  const rows = getDb()
    .prepare(sql)
    .all(...targets) as TriggerRow[];
  return rows.map(rowToTrigger);
}

/** The triggers whose name starts with `prefix` (a literal prefix, not a pattern), newest first. */
export function dbListTriggersByNamePrefix(prefix: string, opts?: { enabledOnly?: boolean }): Trigger[] {
  if (prefix.length === 0) return dbListTriggers(opts);
  const sql = `SELECT * FROM triggers WHERE substr(name, 1, ?) = ?${
    opts?.enabledOnly ? " AND enabled = 1" : ""
  } ORDER BY created_at DESC`;
  const rows = getDb().prepare(sql).all(prefix.length, prefix) as TriggerRow[];
  return rows.map(rowToTrigger);
}

function uniqueSessionTargets(values: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))];
}

/** An owner is a principal; an unattributable turn (`unknown`) owns nothing. */
function normalizeTriggerOwner(ownerPrincipal: string | null | undefined): string | null {
  const owner = ownerPrincipal?.trim();
  return owner && owner !== "unknown" ? owner : null;
}

export type TriggerUpdate = Omit<
  Partial<Trigger>,
  | "replySession"
  | "messageTemplateId"
  | "shellCommand"
  | "shellTimeoutMs"
  | "shellEnvFile"
  | "onError"
  | "filter"
  | "ownerPrincipal"
> & {
  filter?: string | null;
  messageTemplateId?: string | null;
  replySession?: string | null;
  shellCommand?: string | null;
  shellTimeoutMs?: number | null;
  shellEnvFile?: string | null;
  onError?: string | null;
};

export interface TriggerUpdateOptions {
  /**
   * The principal making this change. The trigger keeps its owner only when
   * that owner is this same principal; checked in the same statement, so a
   * concurrent change of owner is never overwritten.
   */
  keepOwnerFor?: string;
}

/**
 * Whether a patch leaves alone what a trigger runs, on which events, with
 * which agent and session, and where it answers: its frequency, a shell
 * timeout, or turning it off.
 */
export function isOwnerNeutralTriggerUpdate(updates: TriggerUpdate): boolean {
  return Object.entries(updates).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === "cooldownMs" || key === "shellTimeoutMs") return true;
    return key === "enabled" && value === false;
  });
}

/**
 * Update a trigger.
 *
 * A trigger's owner is written only when it is created. Any change here that
 * is not owner-neutral takes the owner away, unless the owner is the one
 * making it (`keepOwnerFor`): whatever a trigger runs, sees or answers into
 * was then chosen by someone else, so nobody's authority goes with it. No
 * update can give a trigger an owner.
 */
/**
 * Turns off a shell trigger whose owner does not act as the operator. Only the
 * call that changes the row returns true, so only one runner sends the notice,
 * also across reloads and competing daemons.
 */
export function dbDisableShellTriggerForOwner(trigger: Pick<Trigger, "id" | "ownerPrincipal">): boolean {
  const result = getDb()
    .prepare(
      `UPDATE triggers SET enabled = 0, updated_at = ?
       WHERE id = ? AND enabled = 1 AND execution_type = 'shell' AND owner_principal IS ?`,
    )
    .run(Date.now(), trigger.id, trigger.ownerPrincipal ?? null);
  return result.changes > 0;
}

export function dbUpdateTrigger(id: string, updates: TriggerUpdate, options: TriggerUpdateOptions = {}): Trigger {
  const disablesOnly = Object.entries(updates as Record<string, unknown>).every(
    ([key, value]) => value === undefined || (key === "enabled" && value === false),
  );
  assertAutomationStoreWrite("trigger", { disablesOnly });
  const db = getDb();
  const existing = dbGetTrigger(id);

  if (!existing) {
    throw new Error(`Trigger not found: ${id}`);
  }

  const now = Date.now();

  type SQLValue = string | number | null;
  const fields: string[] = [];
  const values: SQLValue[] = [];

  if (updates.name !== undefined) {
    fields.push("name = ?");
    values.push(updates.name);
  }
  if (updates.agentId !== undefined) {
    fields.push("agent_id = ?");
    values.push(updates.agentId ?? null);
  }
  if (updates.accountId !== undefined) {
    fields.push("account_id = ?");
    values.push(updates.accountId ?? null);
  }
  if (updates.topic !== undefined) {
    fields.push("topic = ?");
    values.push(updates.topic);
  }
  if (updates.message !== undefined) {
    fields.push("message = ?");
    values.push(updates.message);
  }
  if (updates.executionType !== undefined) {
    fields.push("execution_type = ?");
    values.push(updates.executionType ?? "agent");
  }
  if (updates.shellCommand !== undefined) {
    fields.push("shell_command = ?");
    values.push(updates.shellCommand ?? null);
  }
  if (updates.shellTimeoutMs !== undefined) {
    fields.push("shell_timeout_ms = ?");
    values.push(updates.shellTimeoutMs ?? null);
  }
  if (updates.shellEnvFile !== undefined) {
    fields.push("shell_env_file = ?");
    values.push(updates.shellEnvFile ?? null);
  }
  if (updates.onError !== undefined) {
    fields.push("on_error = ?");
    values.push(updates.onError ?? null);
  }
  if (updates.messageSource !== undefined) {
    fields.push("message_source = ?");
    values.push(updates.messageSource ?? "manual");
  }
  if (updates.messageTemplateId !== undefined) {
    fields.push("message_template_id = ?");
    values.push(updates.messageTemplateId ?? null);
  }
  if (updates.session !== undefined) {
    fields.push("session = ?");
    values.push(updates.session);
  }
  if (updates.replySession !== undefined) {
    fields.push("reply_session = ?");
    values.push(updates.replySession ?? null);
  }
  if (updates.threadVisible !== undefined) {
    fields.push("thread_visible = ?");
    values.push(updates.threadVisible ? 1 : 0);
  }
  if (updates.replySource !== undefined) {
    fields.push("reply_source = ?");
    values.push(serializeReplySource(updates.replySource));
  }
  if (updates.enabled !== undefined) {
    fields.push("enabled = ?");
    values.push(updates.enabled ? 1 : 0);
  }
  if (updates.cooldownMs !== undefined) {
    fields.push("cooldown_ms = ?");
    values.push(updates.cooldownMs);
  }
  if (updates.debounceMs !== undefined) {
    fields.push("debounce_ms = ?");
    values.push(updates.debounceMs);
  }
  if (updates.filter !== undefined) {
    fields.push("filter = ?");
    values.push(updates.filter ?? null);
  }

  if (fields.length === 0) {
    return existing;
  }

  if (!isOwnerNeutralTriggerUpdate(updates)) {
    const keeper = normalizeTriggerOwner(options.keepOwnerFor);
    if (keeper) {
      fields.push("owner_principal = CASE WHEN owner_principal = ? THEN owner_principal ELSE NULL END");
      values.push(keeper);
    } else {
      fields.push("owner_principal = NULL");
    }
  }

  // Reject counters describe the previous filter/topic; start over when either changes.
  if (updates.filter !== undefined || updates.topic !== undefined) {
    fields.push("filter_reject_count = 0", "last_filter_reject_at = NULL");
  }

  fields.push("updated_at = ?");
  values.push(now);
  values.push(id);

  const sql = `UPDATE triggers SET ${fields.join(", ")} WHERE id = ?`;
  db.prepare(sql).run(...values);

  log.info("Updated trigger", { id });
  return dbGetTrigger(id)!;
}

/**
 * Delete a trigger.
 */
export function dbDeleteTrigger(id: string): boolean {
  const db = getDb();
  db.prepare("DELETE FROM triggers WHERE id = ?").run(id);
  const deleted = getDbChanges() > 0;
  if (deleted) {
    log.info("Deleted trigger", { id });
  }
  return deleted;
}

/**
 * Update trigger state after firing.
 */
export function dbUpdateTriggerState(id: string, state: { lastFiredAt: number; incrementFire: boolean }): void {
  const db = getDb();
  const now = Date.now();

  const stmt = db.prepare(`
    UPDATE triggers SET
      last_fired_at = ?,
      fire_count = fire_count + ?,
      updated_at = ?
    WHERE id = ?
  `);

  stmt.run(state.lastFiredAt, state.incrementFire ? 1 : 0, now, id);

  log.debug("Updated trigger state", { id });
}

/**
 * Add filter rejects counted by the runner. Matching on topic and filter keeps a
 * late flush from charging rejects of an old filter to a trigger that was edited.
 */
export function dbRecordTriggerFilterRejects(
  id: string,
  rejects: { count: number; lastRejectAt: number; topic: string; filter: string | undefined },
): void {
  const db = getDb();
  db.prepare(`
    UPDATE triggers SET
      filter_reject_count = COALESCE(filter_reject_count, 0) + ?,
      last_filter_reject_at = ?
    WHERE id = ? AND topic = ? AND filter IS ?
  `).run(rejects.count, rejects.lastRejectAt, id, rejects.topic, rejects.filter ?? null);
}

// Core NATS can replay the same task event after an interrupted publisher.
// This is a durable at-most-once reservation. An uncertain external action
// must not be retried automatically, even by a different runner.
function taskEventClaims() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS trigger_task_event_claims (
    trigger_id TEXT NOT NULL, task_id TEXT NOT NULL, event_id INTEGER NOT NULL, claimed_at INTEGER NOT NULL,
    PRIMARY KEY(trigger_id,task_id,event_id)
  ) WITHOUT ROWID`);
  return db;
}

export function dbHasTriggerTaskEvent(triggerId: string, taskId: string, eventId: number): boolean {
  return !!taskEventClaims()
    .query("SELECT 1 FROM trigger_task_event_claims WHERE trigger_id=? AND task_id=? AND event_id=?")
    .get(triggerId, taskId, eventId);
}

export function dbClaimTriggerTaskEvent(triggerId: string, taskId: string, eventId: number): boolean {
  return (
    taskEventClaims()
      .query("INSERT OR IGNORE INTO trigger_task_event_claims VALUES(?,?,?,?)")
      .run(triggerId, taskId, eventId, Date.now()).changes === 1
  );
}
