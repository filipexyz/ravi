import { configureStateJournalMode, initializeStateSchema } from "./db/schema-owner.js";
import { assertDatabaseTargetAllowed, openStateDatabase } from "./db/state-boundary.js";
import { isBridgeSessionRef } from "./bridge/isolation.js";
import { type Database, type SQLQueryBindings } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { getRaviStateDir } from "./utils/paths.js";
import type { UtteranceClass } from "./runtime/utterance-class.js";

let db: Database | null = null;
let dbPath: string | null = null;

function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "chat.db");
}

export function getChatDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDbPath(env);
}

export function getDb(): Database {
  const nextDbPath = resolveDbPath();
  assertDatabaseTargetAllowed(nextDbPath);
  if (db !== null && dbPath === nextDbPath) {
    return db;
  }
  if (db !== null && dbPath !== nextDbPath) {
    close();
  }

  mkdirSync(getRaviStateDir(), { recursive: true });

  const opened = openStateDatabase(nextDbPath);
  try {
    // WAL mode for concurrent read/write access (CLI + daemon)
    configureStateJournalMode(opened);
    opened.exec("PRAGMA busy_timeout = 5000");
    initializeStateSchema(opened, "chat", () => initializeChatSchema(opened));
  } catch (error) {
    try {
      opened.close();
    } catch {
      // no-cause: Cleanup must not replace the setup error rethrown below; the handle was never cached.
    }
    throw error;
  }
  db = opened;
  dbPath = nextDbPath;
  return db;
}

function initializeChatSchema(db: Database): void {
  // Initialize schema
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      sdk_session_id TEXT,
      agent_id TEXT,
      channel TEXT,
      account_id TEXT,
      chat_id TEXT,
      source_message_id TEXT,
      command_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
  `);

  // Migration: add sdk_session_id column if missing (existing DBs)
  try {
    db.exec("ALTER TABLE messages ADD COLUMN sdk_session_id TEXT");
  } catch (error) {
    if (!(error instanceof Error) || !/duplicate column name/i.test(error.message)) throw error;
  }
  for (const column of [
    "agent_id",
    "channel",
    "account_id",
    "chat_id",
    "source_message_id",
    "command_json",
    // sessions/turn-output: `final` or `commentary` for assistant rows (NULL = final, legacy).
    "utterance_class",
    // The trace turn that produced an assistant row; same-turn replay dedupes on it.
    "turn_id",
  ]) {
    try {
      db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT`);
    } catch (error) {
      if (!(error instanceof Error) || !/duplicate column name/i.test(error.message)) throw error;
    }
  }

  // Index on sdk_session_id — AFTER migration guarantees column exists
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_sdk_session ON messages(sdk_session_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_agent_chat ON messages(agent_id, chat_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_source_message ON messages(source_message_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages(session_id, turn_id)");
}

export interface Message {
  id: number;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  provider_session_id?: string | null;
  sdk_session_id: string | null;
  agent_id?: string | null;
  channel?: string | null;
  account_id?: string | null;
  chat_id?: string | null;
  source_message_id?: string | null;
  command_json?: string | null;
  /** Assistant rows: `final` or `commentary` (sessions/turn-output). NULL is a legacy final row. */
  utterance_class?: UtteranceClass | null;
  turn_id?: string | null;
  created_at: string;
}

export interface SaveMessageMetadata {
  agentId?: string | null;
  channel?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  sourceMessageId?: string | null;
  commands?: unknown[] | null;
  utteranceClass?: UtteranceClass | null;
  /** With a turn id, an exact replay of the same utterance in the same turn writes no second row. */
  turnId?: string | null;
}

/**
 * Persist one history row. Returns false when the row was an exact same-turn
 * replay (same session, turn, role, class and content), or belongs to the private
 * bridge journal, and nothing was written;
 * a new utterance that merely resembles an older one is always written.
 */
export function saveMessage(
  sessionId: string,
  role: "user" | "assistant",
  content: string,
  providerSessionId?: string | null,
  metadata: SaveMessageMetadata = {},
): boolean {
  // The human journal is authoritative; never copy private conversations into
  // the ordinary chat/knowledge store, whose readers lack Console delegation.
  if (isBridgeSessionRef(sessionId)) return false;
  const database = getDb();
  const turnId = metadata.turnId?.trim() || null;
  const utteranceClass = role === "assistant" ? (metadata.utteranceClass ?? "final") : null;
  // One SQLite write statement makes the exact-replay check atomic across processes.
  const result = database
    .prepare(
      `INSERT INTO messages (
        session_id,
        role,
        content,
        sdk_session_id,
        agent_id,
        channel,
        account_id,
        chat_id,
        source_message_id,
        command_json,
        utterance_class,
        turn_id
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ? IS NULL OR NOT EXISTS (
          SELECT 1 FROM messages
          WHERE session_id = ? AND turn_id = ? AND role = ?
            AND COALESCE(utterance_class, 'final') = ? AND content = ?
        )`,
    )
    .run(
      sessionId,
      role,
      content,
      providerSessionId ?? null,
      metadata.agentId ?? null,
      metadata.channel ?? null,
      metadata.accountId ?? null,
      metadata.chatId ?? null,
      metadata.sourceMessageId ?? null,
      metadata.commands && metadata.commands.length > 0 ? JSON.stringify(metadata.commands) : null,
      utteranceClass,
      turnId,
      turnId,
      sessionId,
      turnId,
      role,
      utteranceClass ?? "final",
      content,
    );
  return result.changes > 0;
}

/**
 * Backfill NULL sdk_session_id on messages after the SDK assigns one.
 */
export function backfillSdkSessionId(sessionId: string, sdkSessionId: string): void {
  getDb()
    .prepare("UPDATE messages SET sdk_session_id = ? WHERE session_id = ? AND sdk_session_id IS NULL")
    .run(sdkSessionId, sessionId);
}

export function backfillProviderSessionId(sessionId: string, providerSessionId: string): void {
  backfillSdkSessionId(sessionId, providerSessionId);
}

export function getHistory(sessionId: string): Message[] {
  return getDb().prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Message[];
}

export function getRecentHistory(sessionId: string, limit = 20): Message[] {
  const messages = getDb()
    .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?")
    .all(sessionId, limit) as Message[];
  return messages.reverse();
}

export function countHistory(sessionId: string): number {
  const row = getDb().prepare("SELECT COUNT(*) AS count FROM messages WHERE session_id = ?").get(sessionId) as
    | { count: number }
    | undefined;
  return row?.count ?? 0;
}

function normalizeChatIds(chatIds: string[]): string[] {
  return [...new Set(chatIds.map((chatId) => chatId.trim()).filter(Boolean))];
}

export function getRecentHistoryByChatIds(chatIds: string[], limit = 20, agentId?: string | null): Message[] {
  const normalized = normalizeChatIds(chatIds);
  if (normalized.length === 0) return [];

  const placeholders = normalized.map(() => "?").join(", ");
  const agentFilter = agentId ? " AND agent_id = ?" : "";
  const params = agentId ? [...normalized, agentId, limit] : [...normalized, limit];
  const messages = getDb()
    .prepare(`SELECT * FROM messages WHERE chat_id IN (${placeholders})${agentFilter} ORDER BY id DESC LIMIT ?`)
    .all(...params) as Message[];
  return messages.reverse();
}

export function countHistoryByChatIds(chatIds: string[], agentId?: string | null): number {
  const normalized = normalizeChatIds(chatIds);
  if (normalized.length === 0) return 0;

  const placeholders = normalized.map(() => "?").join(", ");
  const agentFilter = agentId ? " AND agent_id = ?" : "";
  const params = agentId ? [...normalized, agentId] : normalized;
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS count FROM messages WHERE chat_id IN (${placeholders})${agentFilter}`)
    .get(...params) as { count: number } | undefined;
  return row?.count ?? 0;
}

/**
 * Get recent messages for the Ravi session, across provider/runtime restarts.
 */
export function getRecentSessionHistory(sessionId: string, limit = 50): Message[] {
  return getRecentHistory(sessionId, limit);
}

export function getLatestExternalUserMessageAt(sessionId: string): number | undefined {
  const row = getDb()
    .prepare(
      `SELECT created_at
       FROM messages
       WHERE session_id = ?
         AND role = 'user'
         AND source_message_id IS NOT NULL
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(sessionId) as { created_at?: string | null } | undefined;
  return parseMessageCreatedAtMs(row?.created_at);
}

/** Unlike edit recovery this lookup must prove uniqueness, including old duplicates. */
export function uniqueInboundMessage(
  sessionName: string,
  source: {
    agentId: string;
    channel: string;
    accountId: string;
    chatId: string;
    sourceMessageId: string;
  },
) {
  const rows = getDb()
    .query<{ id: number; text: string }, string[]>(
      `SELECT id, content AS text FROM messages
     WHERE session_id = ? AND role = 'user' AND agent_id = ? AND channel = ?
       AND account_id = ? AND chat_id = ? AND source_message_id = ?
     LIMIT 2`,
    )
    .all(sessionName, source.agentId, source.channel, source.accountId, source.chatId, source.sourceMessageId);
  return rows.length === 1 ? rows[0] : undefined;
}

export interface MessageHistoryScope {
  agentId?: string | null;
  chatId?: string | null;
}

function scopedMessageWhere(scope: MessageHistoryScope, params: SQLQueryBindings[]): string {
  const clauses: string[] = [];
  if (scope.agentId) {
    clauses.push("(agent_id = ? OR agent_id IS NULL)");
    params.push(scope.agentId);
  }
  if (scope.chatId) {
    clauses.push("chat_id = ?");
    params.push(scope.chatId);
  }
  return clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "";
}

export function getUserMessageBySourceMessageId(
  sessionId: string,
  sourceMessageId: string,
  scope: MessageHistoryScope = {},
): Message | null {
  const params: SQLQueryBindings[] = [sessionId, sourceMessageId];
  const scopeWhere = scopedMessageWhere(scope, params);
  return (
    (getDb()
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ? AND source_message_id = ? AND role = 'user'${scopeWhere}
         ORDER BY id ASC
         LIMIT 1`,
      )
      .get(...params) as Message | null) ?? null
  );
}

export function getMessagesBeforeMessageId(
  sessionId: string,
  messageId: number,
  limit: number,
  scope: MessageHistoryScope = {},
): Message[] {
  if (limit <= 0) return [];
  const params: SQLQueryBindings[] = [sessionId, messageId];
  const scopeWhere = scopedMessageWhere(scope, params);
  const messages = getDb()
    .prepare(
      `SELECT * FROM messages
       WHERE session_id = ? AND id < ?${scopeWhere}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as Message[];
  return messages.reverse();
}

export function getUserMessagesAfterMessageId(
  sessionId: string,
  messageId: number,
  limit: number,
  scope: MessageHistoryScope = {},
): Message[] {
  if (limit <= 0) return [];
  const params: SQLQueryBindings[] = [sessionId, messageId];
  const scopeWhere = scopedMessageWhere(scope, params);
  return getDb()
    .prepare(
      `SELECT * FROM messages
       WHERE session_id = ? AND id > ? AND role = 'user'${scopeWhere}
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(...params, limit) as Message[];
}

/**
 * Get recent messages for the current provider session only.
 * Backed by the legacy sdk_session_id column for compatibility.
 */
export function getRecentProviderSessionHistory(sessionId: string, limit = 50): Message[] {
  const last = getDb()
    .prepare(
      "SELECT sdk_session_id FROM messages WHERE session_id = ? AND sdk_session_id IS NOT NULL ORDER BY id DESC LIMIT 1",
    )
    .get(sessionId) as { sdk_session_id: string } | null;

  if (!last) return [];

  const messages = getDb()
    .prepare("SELECT * FROM messages WHERE session_id = ? AND sdk_session_id = ? ORDER BY id DESC LIMIT ?")
    .all(sessionId, last.sdk_session_id, limit) as Message[];

  return messages.reverse();
}

export function close(): void {
  if (db !== null) {
    db.close();
    db = null;
    dbPath = null;
  }
}

function parseMessageCreatedAtMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const hasTimezone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = hasTimezone ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
