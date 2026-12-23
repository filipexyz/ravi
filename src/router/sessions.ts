/**
 * Session Store
 *
 * Manages session entries and SDK session mappings.
 * Uses shared database from router-db.ts.
 */

import type { Statement } from "bun:sqlite";
import { getRecentHistory } from "../db.js";
import { toPersistedChannelContext, type ChannelContext } from "../channels/context.js";
import { getContact } from "../contacts.js";
import { buildSessionKey } from "./session-key.js";
import type { DmScope, SessionEntry } from "./types.js";
import { findOpenThreadIdentity, renameThreadSessionNames } from "./thread-identity.js";
import {
  dbCreateSessionChatSubscription,
  dbDetachSessionChatSubscription,
  dbFindActiveSubscriptionByChat,
  dbGetChat,
  dbGetSessionOutputAttachment,
  dbGetInstanceByInstanceId,
  dbListRoutesBySessionName,
  dbListSessionChatSubscriptions,
  dbGetAgent,
  dbRenameRouteSessionNameForIds,
  getDefaultDmScope,
  dbSetSessionOutputAttachment,
  getDb,
  getDbChanges,
  getRaviDbPath,
  SubscriptionChatConflictError,
  type AttachedByType,
  type CreateSessionChatSubscriptionInput,
  type SessionChatSubscriptionRecord,
} from "./router-db.js";
import { executeWrite } from "../db/write-retry.js";
import { logger } from "../utils/logger.js";
import { clearSessionReads } from "../knowledge/store/turn-reads.js";
import {
  isTriggerOwnSessionKey,
  looksLikeTriggerSessionKey,
  triggerOfSessionKey,
  triggerOwnSessionName,
} from "../triggers/authority.js";

const log = logger.child("router:sessions");

const SESSION_NAME_FORBIDDEN_CHARS = /[.\s*>]/;

// ============================================================================
// Row Type
// ============================================================================

interface SessionRow {
  session_key: string;
  name: string | null;
  sdk_session_id: string | null;
  runtime_provider: string | null;
  runtime_provider_override: string | null;
  runtime_provider_config_revision: number;
  runtime_session_json: string | null;
  history_reset_after_id: number | null;
  trigger_owner_lent_at: number | null;
  runtime_session_display_id: string | null;
  agent_id: string;
  agent_cwd: string;
  chat_type: string | null;
  channel: string | null;
  account_id: string | null;
  group_id: string | null;
  subject: string | null;
  display_name: string | null;
  last_channel: string | null;
  last_to: string | null;
  last_account_id: string | null;
  last_thread_id: string | null;
  last_context: string | null;
  model_override: string | null;
  effort_override: string | null;
  thinking_level: string | null;
  queue_mode: string | null;
  queue_debounce_ms: number | null;
  queue_cap: number | null;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  context_tokens: number;
  system_sent: number;
  aborted_last_run: number;
  compaction_count: number;
  // Heartbeat columns
  last_heartbeat_text: string | null;
  last_heartbeat_sent_at: number | null;
  // Ephemeral columns
  ephemeral: number;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

function rowToEntry(row: SessionRow): SessionEntry {
  const runtimeSessionParams = parseRuntimeSessionParams(row.runtime_session_json);
  const providerSessionId = row.runtime_session_display_id ?? row.sdk_session_id ?? undefined;
  return {
    sessionKey: row.session_key,
    name: row.name ?? undefined,
    runtimeProvider: row.runtime_provider ?? undefined,
    runtimeProviderOverride: row.runtime_provider_override ?? undefined,
    runtimeProviderConfigRevision: row.runtime_provider_config_revision ?? 0,
    runtimeSessionParams,
    historyResetAfterId: row.history_reset_after_id ?? undefined,
    triggerOwnerLentAt: row.trigger_owner_lent_at ?? undefined,
    runtimeSessionDisplayId: row.runtime_session_display_id ?? undefined,
    providerSessionId,
    sdkSessionId: row.sdk_session_id ?? undefined,
    agentId: row.agent_id,
    agentCwd: row.agent_cwd,
    chatType: row.chat_type as SessionEntry["chatType"],
    channel: row.channel ?? undefined,
    accountId: row.account_id ?? undefined,
    groupId: row.group_id ?? undefined,
    subject: row.subject ?? undefined,
    displayName: row.display_name ?? undefined,
    lastChannel: row.last_channel ?? undefined,
    lastTo: row.last_to ?? undefined,
    lastAccountId: row.last_account_id ?? undefined,
    lastThreadId: row.last_thread_id ?? undefined,
    lastContext: row.last_context ?? undefined,
    modelOverride: row.model_override ?? undefined,
    effortOverride: (row.effort_override ?? undefined) as SessionEntry["effortOverride"],
    thinkingLevel: row.thinking_level as SessionEntry["thinkingLevel"],
    queueMode: row.queue_mode as SessionEntry["queueMode"],
    queueDebounceMs: row.queue_debounce_ms ?? undefined,
    queueCap: row.queue_cap ?? undefined,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    contextTokens: row.context_tokens,
    systemSent: row.system_sent === 1,
    abortedLastRun: row.aborted_last_run === 1,
    compactionCount: row.compaction_count,
    // Heartbeat fields
    lastHeartbeatText: row.last_heartbeat_text ?? undefined,
    lastHeartbeatSentAt: row.last_heartbeat_sent_at ?? undefined,
    // Ephemeral fields
    ephemeral: row.ephemeral === 1,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ============================================================================
// Prepared Statements (lazy init)
// ============================================================================

interface SessionStatements {
  upsert: Statement;
  getByKey: Statement;
  getByName: Statement;
  getBySdkId: Statement;
  getByAgent: Statement;
  findByAttributes: Statement;
  updateSdkId: Statement;
  updateProviderState: Statement;
  updateRuntimeProviderOnly: Statement;
  updateRuntimeProviderOverride: Statement;
  bumpRuntimeProviderConfigRevision: Statement;
  clearProviderState: Statement;
  updateTokens: Statement;
  updateName: Statement;
  nameExists: Statement;
  delete: Statement;
  deleteByName: Statement;
  listAll: Statement;
  updateAgent: Statement;
  updateSource: Statement;
  updateThreadId: Statement;
  updateDisplayName: Statement;
  updateContext: Statement;
  updateModelOverride: Statement;
  updateEffortOverride: Statement;
  updateThinkingLevel: Statement;
  restoreRuntimeConfigIfOwned: Statement;
  runtimeConfigOwned: Statement;
  clearProviderStateIfRuntimeConfigOwned: Statement;
}

export interface SessionTurnUsage {
  runId: string | null;
  status: string;
  startedAt: number;
  completedAt: number | null;
  durationMs: number | null;
  /** `null` = the provider reported no usage for this turn: render `unknown`, never `0`. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  effectiveContextTokens: number | null;
  costUsd: number | null;
  /** `incomplete` when the turn ended with commentary and no final utterance. */
  outputState: string | null;
}

export interface SessionRecentTurnUsage {
  windowMs: number;
  completeTurns: number;
  inputTokensAvg: number;
  outputTokensAvg: number;
  effectiveContextTokensAvg: number;
  effectiveContextTokensMax: number;
  durationMsAvg: number | null;
  costUsdTotal: number;
  /** Finished turns in the window (any status) with no reported usage; never summed as zero. */
  unknownUsageTurns: number;
}

export interface SessionTurnUsageSummary {
  lastTurn: SessionTurnUsage | null;
  recent: SessionRecentTurnUsage;
}

let stmts: SessionStatements | null = null;
let statementsDbPath: string | null = null;

export function closeSessionStore(): void {
  stmts = null;
  statementsDbPath = null;
}

function getStatements(): SessionStatements {
  const currentDbPath = getRaviDbPath();
  if (stmts !== null && statementsDbPath === currentDbPath) return stmts;
  if (stmts !== null && statementsDbPath !== currentDbPath) {
    stmts = null;
  }

  const db = getDb();

  stmts = {
    upsert: db.prepare(`
      INSERT INTO sessions (
        session_key, name, sdk_session_id, runtime_provider, runtime_provider_override, runtime_session_json, runtime_session_display_id, agent_id, agent_cwd,
        chat_type, channel, account_id, group_id, subject, display_name,
        last_channel, last_to, last_account_id, last_thread_id,
        model_override, effort_override, thinking_level,
        queue_mode, queue_debounce_ms, queue_cap,
        input_tokens, output_tokens, total_tokens, context_tokens,
        system_sent, aborted_last_run, compaction_count,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(session_key) DO UPDATE SET
        name = COALESCE(excluded.name, sessions.name),
        sdk_session_id = COALESCE(excluded.sdk_session_id, sessions.sdk_session_id),
        runtime_provider = COALESCE(excluded.runtime_provider, sessions.runtime_provider),
        runtime_provider_override = COALESCE(excluded.runtime_provider_override, sessions.runtime_provider_override),
        runtime_session_json = COALESCE(excluded.runtime_session_json, sessions.runtime_session_json),
        runtime_session_display_id = COALESCE(excluded.runtime_session_display_id, sessions.runtime_session_display_id),
        chat_type = COALESCE(excluded.chat_type, sessions.chat_type),
        channel = COALESCE(excluded.channel, sessions.channel),
        account_id = COALESCE(excluded.account_id, sessions.account_id),
        subject = COALESCE(excluded.subject, sessions.subject),
        display_name = COALESCE(excluded.display_name, sessions.display_name),
        last_channel = COALESCE(excluded.last_channel, sessions.last_channel),
        last_to = COALESCE(excluded.last_to, sessions.last_to),
        last_account_id = COALESCE(excluded.last_account_id, sessions.last_account_id),
        last_thread_id = COALESCE(excluded.last_thread_id, sessions.last_thread_id),
        model_override = COALESCE(excluded.model_override, sessions.model_override),
        effort_override = COALESCE(excluded.effort_override, sessions.effort_override),
        thinking_level = COALESCE(excluded.thinking_level, sessions.thinking_level),
        input_tokens = sessions.input_tokens + excluded.input_tokens,
        output_tokens = sessions.output_tokens + excluded.output_tokens,
        total_tokens = sessions.total_tokens + excluded.total_tokens,
        updated_at = excluded.updated_at
    `),
    getByKey: db.prepare("SELECT * FROM sessions WHERE session_key = ?"),
    getByName: db.prepare("SELECT * FROM sessions WHERE name = ?"),
    getBySdkId: db.prepare("SELECT * FROM sessions WHERE sdk_session_id = ? OR runtime_session_display_id = ?"),
    getByAgent: db.prepare("SELECT * FROM sessions WHERE agent_id = ? ORDER BY updated_at DESC"),
    findByAttributes: db.prepare(
      "SELECT * FROM sessions WHERE agent_id = ? AND channel = ? AND group_id = ? ORDER BY updated_at DESC LIMIT 1",
    ),
    updateSdkId: db.prepare(
      "UPDATE sessions SET sdk_session_id = ?, runtime_session_display_id = COALESCE(runtime_session_display_id, ?), updated_at = ? WHERE session_key = ?",
    ),
    updateProviderState: db.prepare(
      "UPDATE sessions SET sdk_session_id = ?, runtime_provider = ?, runtime_session_json = ?, runtime_session_display_id = ?, updated_at = ? WHERE session_key = ?",
    ),
    updateRuntimeProviderOnly: db.prepare(
      "UPDATE sessions SET runtime_provider = ?, updated_at = ? WHERE session_key = ?",
    ),
    updateRuntimeProviderOverride: db.prepare(
      "UPDATE sessions SET runtime_provider_override = ?, runtime_provider_config_revision = runtime_provider_config_revision + 1 WHERE session_key = ?",
    ),
    bumpRuntimeProviderConfigRevision: db.prepare(
      "UPDATE sessions SET runtime_provider_config_revision = runtime_provider_config_revision + 1 WHERE session_key = ?",
    ),
    clearProviderState: db.prepare(
      "UPDATE sessions SET sdk_session_id = NULL, runtime_provider = NULL, runtime_session_json = NULL, runtime_session_display_id = NULL, updated_at = ? WHERE session_key = ?",
    ),
    updateTokens: db.prepare(`
      UPDATE sessions SET
        input_tokens = input_tokens + ?,
        output_tokens = output_tokens + ?,
        total_tokens = total_tokens + ?,
        context_tokens = COALESCE(?, context_tokens),
        updated_at = ?
      WHERE session_key = ?
    `),
    updateName: db.prepare("UPDATE sessions SET name = ?, updated_at = ? WHERE session_key = ?"),
    nameExists: db.prepare("SELECT 1 FROM sessions WHERE name = ?"),
    delete: db.prepare("DELETE FROM sessions WHERE session_key = ?"),
    deleteByName: db.prepare("DELETE FROM sessions WHERE name = ?"),
    listAll: db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC"),
    updateAgent: db.prepare(
      "UPDATE sessions SET agent_id = ?, agent_cwd = ?, sdk_session_id = NULL, runtime_provider = NULL, runtime_session_json = NULL, runtime_session_display_id = NULL, updated_at = ? WHERE session_key = ?",
    ),
    updateSource: db.prepare(
      "UPDATE sessions SET last_channel = ?, last_account_id = ?, last_to = ?, updated_at = ? WHERE session_key = ?",
    ),
    updateThreadId: db.prepare("UPDATE sessions SET last_thread_id = ?, updated_at = ? WHERE session_key = ?"),
    updateDisplayName: db.prepare("UPDATE sessions SET display_name = ?, updated_at = ? WHERE session_key = ?"),
    updateContext: db.prepare("UPDATE sessions SET last_context = ?, updated_at = ? WHERE session_key = ?"),
    updateModelOverride: db.prepare("UPDATE sessions SET model_override = ? WHERE session_key = ?"),
    updateEffortOverride: db.prepare("UPDATE sessions SET effort_override = ? WHERE session_key = ?"),
    updateThinkingLevel: db.prepare("UPDATE sessions SET thinking_level = ? WHERE session_key = ?"),
    restoreRuntimeConfigIfOwned: db.prepare(
      `UPDATE sessions SET
        runtime_provider_override = ?, model_override = ?, effort_override = ?, thinking_level = ?,
        runtime_provider_config_revision = runtime_provider_config_revision + 1
      WHERE session_key = ? AND runtime_provider_config_revision = ?
        AND runtime_provider_override IS ? AND model_override IS ? AND effort_override IS ? AND thinking_level IS ?`,
    ),
    runtimeConfigOwned: db.prepare(
      `SELECT 1 FROM sessions
      WHERE session_key = ? AND runtime_provider_config_revision = ?
        AND runtime_provider_override IS ? AND model_override IS ? AND effort_override IS ? AND thinking_level IS ?`,
    ),
    clearProviderStateIfRuntimeConfigOwned: db.prepare(
      `UPDATE sessions SET sdk_session_id = NULL, runtime_provider = NULL, runtime_session_json = NULL, runtime_session_display_id = NULL
      WHERE session_key = ? AND runtime_provider_config_revision = ?
        AND runtime_provider_override IS ? AND model_override IS ? AND effort_override IS ? AND thinking_level IS ?`,
    ),
  };
  statementsDbPath = currentDbPath;

  return stmts;
}

// ============================================================================
// Session Store API
// ============================================================================

/**
 * A session key only the trigger runner may create: `agent:<agent>:trigger:<id>`
 * and its `:key:<hash>` form. A session under such a key is one a trigger
 * created, which is what lends the trigger owner's authority in Bases, so no
 * session created from a name someone chose may take one.
 */
export function isReservedSessionKey(sessionKey: string): boolean {
  return triggerOfSessionKey(sessionKey) !== null;
}

/** Refusal to create a session under a key reserved for the trigger runner. */
export class ReservedSessionKeyError extends Error {
  readonly code = "SESSION_KEY_RESERVED" as const;
  constructor(public readonly sessionKey: string) {
    super(`Session key ${sessionKey} is reserved for the trigger that creates it; use another session name.`);
    this.name = "ReservedSessionKeyError";
  }
}

/**
 * Whether a session may not go by this name.
 *
 * - A trigger's own session goes by one name, its key (`triggerOwnSessionName`),
 *   and nothing else. The name is therefore never free for another session to
 *   take, while the own session exists or after it is deleted: what was stored
 *   under that name stays that trigger's.
 * - No other session goes by a name spelled like a trigger's session key,
 *   unless it is that session's own key. Names and keys share one namespace
 *   (a session is found by either), so a session going by the key a trigger's
 *   session has, or will have, would be taken for it by whatever looks it up
 *   by name first.
 */
export function isSessionNameReserved(sessionKey: string, name: string): boolean {
  const trimmed = name.trim();
  if (isTriggerOwnSessionKey(sessionKey)) return trimmed !== triggerOwnSessionName(sessionKey);
  return trimmed !== sessionKey && looksLikeTriggerSessionKey(trimmed);
}

function assertSessionMayTakeName(sessionKey: string, name: string): void {
  if (!isSessionNameReserved(sessionKey, name)) return;
  if (isTriggerOwnSessionKey(sessionKey)) {
    throw new Error(`A trigger's own session goes by its own name only: ${triggerOwnSessionName(sessionKey)}`);
  }
  throw new Error(`Session name ${name.trim()} is reserved for the trigger's session with that key`);
}

export interface CreateSessionOptions {
  /** The trigger runner creating a trigger's own session. Nothing else sets this. */
  triggerRunner?: boolean;
}

/**
 * Get or create a session entry. An existing session is returned whatever its
 * key; a new one under a reserved key is created for the trigger runner only.
 */
export function getOrCreateSession(
  sessionKey: string,
  agentId: string,
  agentCwd: string,
  defaults?: Partial<SessionEntry>,
  options: CreateSessionOptions = {},
): SessionEntry {
  const s = getStatements();
  const existing = s.getByKey.get(sessionKey) as SessionRow | undefined;

  if (existing) {
    // Update agent_id/cwd if changed (e.g., routing config updated)
    if (existing.agent_id !== agentId || existing.agent_cwd !== agentCwd) {
      log.info("Updating session agent", {
        sessionKey,
        oldAgent: existing.agent_id,
        newAgent: agentId,
      });
      s.updateAgent.run(agentId, agentCwd, Date.now(), sessionKey);
      existing.agent_id = agentId;
      existing.agent_cwd = agentCwd;
      existing.sdk_session_id = null;
      existing.runtime_provider = null;
      existing.runtime_session_json = null;
      existing.runtime_session_display_id = null;
    }
    return rowToEntry(existing);
  }

  if (!options.triggerRunner && isReservedSessionKey(sessionKey)) {
    throw new ReservedSessionKeyError(sessionKey);
  }
  if (defaults?.name) assertSessionMayTakeName(sessionKey, defaults.name);
  // A trigger's own session goes by its own name, whatever the caller left out.
  const name = isTriggerOwnSessionKey(sessionKey) ? triggerOwnSessionName(sessionKey) : (defaults?.name ?? null);

  const now = Date.now();
  s.upsert.run(
    sessionKey,
    name,
    defaults?.providerSessionId ?? defaults?.sdkSessionId ?? null,
    defaults?.runtimeProvider ?? null,
    defaults?.runtimeProviderOverride ?? null,
    serializeRuntimeSessionParams(defaults?.runtimeSessionParams),
    defaults?.runtimeSessionDisplayId ?? defaults?.providerSessionId ?? defaults?.sdkSessionId ?? null,
    agentId,
    agentCwd,
    defaults?.chatType ?? null,
    defaults?.channel ?? null,
    defaults?.accountId ?? null,
    defaults?.groupId ?? null,
    defaults?.subject ?? null,
    defaults?.displayName ?? null,
    defaults?.lastChannel ?? null,
    defaults?.lastTo ?? null,
    defaults?.lastAccountId ?? null,
    defaults?.lastThreadId ?? null,
    defaults?.modelOverride ?? null,
    defaults?.effortOverride ?? null,
    defaults?.thinkingLevel ?? null,
    defaults?.queueMode ?? null,
    defaults?.queueDebounceMs ?? null,
    defaults?.queueCap ?? null,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    now,
    now,
  );

  log.debug("Created session", { sessionKey, agentId });

  return getOrCreateSession(sessionKey, agentId, agentCwd);
}

/**
 * Get session by key
 */
/** A row may outlive its ephemeral session until the next cleanup pass. */
export function getUnexpiredSession(sessionKey: string, now = Date.now()): SessionEntry | null {
  const session = getSession(sessionKey);
  return session?.ephemeral && session.expiresAt != null && session.expiresAt <= now ? null : session;
}

export function getSession(sessionKey: string): SessionEntry | null {
  const s = getStatements();
  const row = s.getByKey.get(sessionKey) as SessionRow | undefined;
  return row ? rowToEntry(row) : null;
}

/**
 * Get session by SDK session ID
 */
export function getSessionBySdkId(sdkSessionId: string): SessionEntry | null {
  const s = getStatements();
  const row = s.getBySdkId.get(sdkSessionId, sdkSessionId) as SessionRow | undefined;
  return row ? rowToEntry(row) : null;
}

export function getSessionByProviderId(providerSessionId: string): SessionEntry | null {
  return getSessionBySdkId(providerSessionId);
}

/**
 * Get all sessions for an agent
 */
export function getSessionsByAgent(agentId: string): SessionEntry[] {
  const s = getStatements();
  const rows = s.getByAgent.all(agentId) as SessionRow[];
  return rows.map(rowToEntry);
}

/**
 * Update SDK session ID
 */
export function updateSdkSessionId(sessionKey: string, sdkSessionId: string): void {
  const s = getStatements();
  s.updateSdkId.run(sdkSessionId, sdkSessionId, Date.now(), sessionKey);
  log.debug("Updated SDK session ID", { sessionKey, sdkSessionId });
}

export function updateProviderSession(
  sessionKey: string,
  runtimeProvider: SessionEntry["runtimeProvider"],
  providerSessionId: string,
  options: {
    runtimeSessionParams?: SessionEntry["runtimeSessionParams"];
    runtimeSessionDisplayId?: string;
  } = {},
): void {
  const s = getStatements();
  const runtimeSessionDisplayId = options.runtimeSessionDisplayId ?? providerSessionId;
  s.updateProviderState.run(
    providerSessionId,
    runtimeProvider ?? null,
    serializeRuntimeSessionParams(options.runtimeSessionParams),
    runtimeSessionDisplayId,
    Date.now(),
    sessionKey,
  );
  log.debug("Updated provider session state", {
    sessionKey,
    runtimeProvider,
    providerSessionId,
    runtimeSessionDisplayId,
  });
}

export function updateRuntimeProviderState(
  sessionKey: string,
  runtimeProvider: SessionEntry["runtimeProvider"],
  options: {
    providerSessionId?: string;
    runtimeSessionParams?: SessionEntry["runtimeSessionParams"];
    runtimeSessionDisplayId?: string;
  } = {},
): void {
  const s = getStatements();
  const hasProviderSessionId =
    typeof options.providerSessionId === "string" && options.providerSessionId.trim().length > 0;
  const hasRuntimeSessionParams = options.runtimeSessionParams !== undefined;
  const hasRuntimeSessionDisplayId = typeof options.runtimeSessionDisplayId === "string";

  if (!hasProviderSessionId && !hasRuntimeSessionParams && !hasRuntimeSessionDisplayId) {
    s.updateRuntimeProviderOnly.run(runtimeProvider ?? null, Date.now(), sessionKey);
    log.debug("Updated runtime provider metadata without clearing provider session state", {
      sessionKey,
      runtimeProvider,
    });
    return;
  }

  const providerSessionId = options.providerSessionId?.trim() || null;
  const runtimeSessionDisplayId = options.runtimeSessionDisplayId ?? providerSessionId;
  s.updateProviderState.run(
    providerSessionId,
    runtimeProvider ?? null,
    serializeRuntimeSessionParams(options.runtimeSessionParams),
    runtimeSessionDisplayId,
    Date.now(),
    sessionKey,
  );
  log.debug("Updated runtime provider state", {
    sessionKey,
    runtimeProvider,
    providerSessionId,
    runtimeSessionDisplayId,
  });
}

export function updateSessionRuntimeProviderOverride(
  sessionKey: string,
  runtimeProvider: SessionEntry["runtimeProviderOverride"] | null,
): void {
  const s = getStatements();
  s.updateRuntimeProviderOverride.run(runtimeProvider ?? null, sessionKey);
  log.debug("Updated session runtime provider override", {
    sessionKey,
    runtimeProvider,
  });
}

/** Invalidate prior launch snapshots when administrative selection is rematerialized. */
export function bumpSessionRuntimeProviderConfigRevision(sessionKey: string): void {
  getStatements().bumpRuntimeProviderConfigRevision.run(sessionKey);
}

export function updateProviderSessionId(
  sessionKey: string,
  providerSessionId: string,
  runtimeProvider?: SessionEntry["runtimeProvider"],
): void {
  if (runtimeProvider) {
    updateProviderSession(sessionKey, runtimeProvider, providerSessionId);
    return;
  }
  updateSdkSessionId(sessionKey, providerSessionId);
}

/**
 * Records that a turn in this session runs with its trigger's owner's
 * authority, answering to no chat. Written before that turn starts and kept
 * with the session's history: from then on the session answers to no chat,
 * whoever is attached to it later, until a reset drops the history
 * (`resetSession`). Returns whether the session now carries the mark; a turn
 * whose mark could not be written must not lend anything.
 */
export function markSessionTriggerOwnerLent(sessionKey: string): boolean {
  getDb()
    .prepare("UPDATE sessions SET trigger_owner_lent_at = ? WHERE session_key = ? AND trigger_owner_lent_at IS NULL")
    .run(Date.now(), sessionKey);
  return sessionHoldsTriggerOwnerHistory(sessionKey);
}

/**
 * Whether this session's history holds what a turn read with its trigger's
 * owner's authority: read for nobody but the owner, so no chat is answered
 * from it.
 */
export function sessionHoldsTriggerOwnerHistory(sessionKey: string): boolean {
  const row = getDb()
    .prepare("SELECT trigger_owner_lent_at AS at FROM sessions WHERE session_key = ?")
    .get(sessionKey) as { at: number | null } | undefined;
  return typeof row?.at === "number";
}

export function clearProviderSession(sessionKey: string): void {
  const s = getStatements();
  s.clearProviderState.run(Date.now(), sessionKey);
  log.debug("Cleared provider session state", { sessionKey });
}

/**
 * Drop the stored provider session because the session's runtime configuration changed (a new provider
 * pin). Configuration is not activity: `updated_at` orders recent sessions and picks a chat's latest
 * session, so restoring a pin must not move the session to the top.
 */
export function clearProviderSessionForConfigChange(sessionKey: string): void {
  getDb()
    .prepare(
      "UPDATE sessions SET sdk_session_id = NULL, runtime_provider = NULL, runtime_session_json = NULL, runtime_session_display_id = NULL WHERE session_key = ?",
    )
    .run(sessionKey);
  log.debug("Cleared provider session state for a runtime config change", { sessionKey });
}

/**
 * Administrative rematerialize (agents set / --propagate): point a session at the agent's runtime
 * provider and invalidate prior launch snapshots, optionally dropping the stored provider session.
 *
 * Configuration is not activity: `updated_at` orders "recent sessions" and picks the latest session
 * of a chat, so an admin sweep over hundreds of sessions must not move them to the top or change
 * which session a chat resolves to.
 */
export function rematerializeSessionRuntimeProviderQuietly(
  sessionKey: string,
  runtimeProvider: SessionEntry["runtimeProvider"],
  options: { clearStoredSession: boolean },
): void {
  const sql = options.clearStoredSession
    ? "UPDATE sessions SET sdk_session_id = NULL, runtime_session_json = NULL, runtime_session_display_id = NULL, runtime_provider = ?, runtime_provider_config_revision = runtime_provider_config_revision + 1 WHERE session_key = ?"
    : "UPDATE sessions SET runtime_provider = ?, runtime_provider_config_revision = runtime_provider_config_revision + 1 WHERE session_key = ?";
  getDb()
    .prepare(sql)
    .run(runtimeProvider ?? null, sessionKey);
  log.debug("Rematerialized session runtime provider", {
    sessionKey,
    runtimeProvider,
    clearedStoredSession: options.clearStoredSession,
  });
}

/** The four runtime-config override axes an atomic update owns while its probe runs. */
export interface SessionRuntimeConfigSnapshot {
  runtimeProviderOverride: string | null;
  modelOverride: string | null;
  effortOverride: string | null;
  thinkingLevel: string | null;
}

function runtimeConfigOwnershipParams(
  sessionKey: string,
  ownedRevision: number,
  written: SessionRuntimeConfigSnapshot,
) {
  return [
    sessionKey,
    ownedRevision,
    written.runtimeProviderOverride,
    written.modelOverride,
    written.effortOverride,
    written.thinkingLevel,
  ] as const;
}

/**
 * Run the axis writes of one atomic runtime update as a single SQLite
 * transaction. The writes (and the read that captures their ownership) all
 * land or none does: a setter that throws midway rolls back the statements
 * before it, and no other writer can slot a statement between them — a writer
 * from another process waits for the commit or the rollback. That removes the
 * need to infer, from persisted values, whether a half-applied configuration is
 * "ours" before undoing it (CodeRabbit finding on #829).
 *
 * `write` must be synchronous: a transaction cannot span an await. The error it
 * throws, if any, is rethrown unchanged after the rollback.
 */
export function applySessionRuntimeConfigAtomically<T>(write: () => T): T {
  return getDb().transaction(write)();
}

/**
 * Conditionally restore the four runtime-config axes after a failed probe.
 *
 * The restore applies only while the caller still owns the configuration: the
 * persisted revision and all four values must still be exactly what the caller
 * wrote. One statement, so there is no window between the ownership check and
 * the write. Returns false when a concurrent update superseded the caller —
 * the newer configuration is left untouched (CodeRabbit lost-update finding
 * on #829). Bumps the revision so the live daemon reloads the restored config.
 */
export function restoreSessionRuntimeConfigIfOwned(
  sessionKey: string,
  ownedRevision: number,
  written: SessionRuntimeConfigSnapshot,
  restore: SessionRuntimeConfigSnapshot,
): boolean {
  const result = getStatements().restoreRuntimeConfigIfOwned.run(
    restore.runtimeProviderOverride,
    restore.modelOverride,
    restore.effortOverride,
    restore.thinkingLevel,
    ...runtimeConfigOwnershipParams(sessionKey, ownedRevision, written),
  );
  const restored = Number(result.changes ?? 0) > 0;
  log.debug(restored ? "Restored runtime config after failed probe" : "Runtime config superseded; restore skipped", {
    sessionKey,
    ownedRevision,
  });
  return restored;
}

/** True while the atomic update that persisted (ownedRevision, written) still owns the runtime config. */
export function sessionRuntimeConfigOwned(
  sessionKey: string,
  ownedRevision: number,
  written: SessionRuntimeConfigSnapshot,
): boolean {
  return Boolean(
    getStatements().runtimeConfigOwned.get(...runtimeConfigOwnershipParams(sessionKey, ownedRevision, written)),
  );
}

/**
 * Clear provider continuity only while the caller still owns the runtime
 * config (same single-statement ownership condition as the restore): a
 * superseded update must not destroy the continuity of the configuration that
 * replaced it.
 */
export function clearProviderSessionIfRuntimeConfigOwned(
  sessionKey: string,
  ownedRevision: number,
  written: SessionRuntimeConfigSnapshot,
): boolean {
  const result = getStatements().clearProviderStateIfRuntimeConfigOwned.run(
    ...runtimeConfigOwnershipParams(sessionKey, ownedRevision, written),
  );
  return Number(result.changes ?? 0) > 0;
}

/**
 * Update additive usage. A null context preserves the current owner's snapshot.
 */
export function updateTokens(sessionKey: string, input: number, output: number, context?: number | null): void {
  const s = getStatements();
  s.updateTokens.run(input, output, input + output, context === null ? null : (context ?? 0), Date.now(), sessionKey);
}

function numberFromRow(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nullableNumberFromRow(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function turnUsageFromRow(row: Record<string, unknown> | null): SessionTurnUsage | null {
  if (!row) return null;
  const inputTokens = nullableNumberFromRow(row.input_tokens);
  const cacheReadTokens = nullableNumberFromRow(row.cache_read_tokens);
  const cacheCreationTokens = nullableNumberFromRow(row.cache_creation_tokens);
  return {
    runId: typeof row.run_id === "string" ? row.run_id : null,
    status: typeof row.status === "string" ? row.status : "unknown",
    startedAt: numberFromRow(row.started_at),
    completedAt: nullableNumberFromRow(row.completed_at),
    durationMs: nullableNumberFromRow(row.duration_ms),
    inputTokens,
    outputTokens: nullableNumberFromRow(row.output_tokens),
    cacheReadTokens,
    cacheCreationTokens,
    effectiveContextTokens:
      inputTokens === null ? null : inputTokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0),
    costUsd: nullableNumberFromRow(row.cost_usd),
    outputState: typeof row.output_state === "string" ? row.output_state : null,
  };
}

/**
 * Read recent per-turn usage for session diagnostics.
 *
 * The `sessions.input_tokens`/`output_tokens` counters are lifetime accumulators.
 * This query is the source for "how large is this session right now/recently?"
 * style inspection.
 */
export function getSessionTurnUsageSummary(
  sessionKey: string,
  options: { windowMs?: number } = {},
): SessionTurnUsageSummary {
  const windowMs = options.windowMs ?? 24 * 60 * 60_000;
  const since = Date.now() - windowMs;
  const db = getDb();
  const lastTurn = turnUsageFromRow(
    (db
      .prepare(
        `
        SELECT
          run_id,
          status,
          started_at,
          completed_at,
          CASE
            WHEN completed_at IS NOT NULL THEN completed_at - started_at
            ELSE NULL
          END AS duration_ms,
          input_tokens,
          output_tokens,
          cache_read_tokens,
          cache_creation_tokens,
          cost_usd,
          output_state
        FROM session_turns
        WHERE session_key = ?
        ORDER BY started_at DESC
        LIMIT 1
      `,
      )
      .get(sessionKey) as Record<string, unknown> | null) ?? null,
  );

  const recentRow =
    (db
      .prepare(
        `
      SELECT
        COUNT(*) AS complete_turns,
        AVG(input_tokens) AS input_tokens_avg,
        AVG(output_tokens) AS output_tokens_avg,
        -- NULL usage is unknown, not zero: AVG/MAX/SUM skip it and it is counted apart.
        AVG(input_tokens + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) AS effective_context_tokens_avg,
        MAX(input_tokens + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) AS effective_context_tokens_max,
        AVG(completed_at - started_at) AS duration_ms_avg,
        SUM(cost_usd) AS cost_usd_total,
        (
          SELECT COUNT(*) FROM session_turns unknown_usage
          WHERE unknown_usage.session_key = ?
            AND unknown_usage.started_at >= ?
            AND unknown_usage.input_tokens IS NULL
            AND unknown_usage.completed_at IS NOT NULL
        ) AS unknown_usage_turns
      FROM session_turns
      WHERE session_key = ?
        AND status = 'complete'
        AND started_at >= ?
    `,
      )
      .get(sessionKey, since, sessionKey, since) as Record<string, unknown> | null) ?? {};

  return {
    lastTurn,
    recent: {
      windowMs,
      completeTurns: numberFromRow(recentRow.complete_turns),
      inputTokensAvg: numberFromRow(recentRow.input_tokens_avg),
      outputTokensAvg: numberFromRow(recentRow.output_tokens_avg),
      effectiveContextTokensAvg: numberFromRow(recentRow.effective_context_tokens_avg),
      effectiveContextTokensMax: numberFromRow(recentRow.effective_context_tokens_max),
      durationMsAvg: nullableNumberFromRow(recentRow.duration_ms_avg),
      costUsdTotal: numberFromRow(recentRow.cost_usd_total),
      unknownUsageTurns: numberFromRow(recentRow.unknown_usage_turns),
    },
  };
}

/**
 * Delete a session
 */
export function deleteSession(sessionKey: string): boolean {
  const s = getStatements();
  s.delete.run(sessionKey);
  return getDbChanges() > 0;
}

/**
 * Reset a session — clears conversation state but keeps the session entry
 * (name, agent, routing, display name, etc. are preserved).
 */
export function resetSession(sessionKey: string, options: { preserveHistoryContext?: boolean } = {}): boolean {
  const db = getDb();
  const session = getSession(sessionKey);
  const historyResetAfterId = options.preserveHistoryContext
    ? (session?.historyResetAfterId ?? null)
    : (getRecentHistory(session?.name ?? sessionKey, 1).at(-1)?.id ?? 0);
  // What a trigger owner's turns read goes with the history: kept with it,
  // dropped with it.
  const triggerOwnerLentAt = options.preserveHistoryContext ? (session?.triggerOwnerLentAt ?? null) : null;
  db.prepare(
    `
    UPDATE sessions SET
      sdk_session_id = NULL,
      runtime_provider = NULL,
      runtime_session_json = NULL,
      runtime_session_display_id = NULL,
      history_reset_after_id = ?,
      trigger_owner_lent_at = ?,
      system_sent = 0,
      aborted_last_run = 0,
      compaction_count = 0,
      input_tokens = 0,
      output_tokens = 0,
      total_tokens = 0,
      context_tokens = 0,
      updated_at = ?
    WHERE session_key = ?
  `,
  ).run(historyResetAfterId, triggerOwnerLentAt, Date.now(), sessionKey);
  const changed = getDbChanges() > 0;
  try {
    // What the old context read no longer gates writes (Knowledge §11.4).
    clearSessionReads(sessionKey);
  } catch (error) {
    log.warn("knowledge session reads not cleared", { sessionKey, error: String(error) });
  }
  return changed;
}

function parseRuntimeSessionParams(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function serializeRuntimeSessionParams(params: Record<string, unknown> | undefined): string | null {
  if (!params || Object.keys(params).length === 0) {
    return null;
  }

  return JSON.stringify(params);
}

function normalizeCanonicalSessionName(name: string): string {
  const normalized = name.trim();
  if (!normalized) {
    throw new Error("Session name must not be empty");
  }
  if (SESSION_NAME_FORBIDDEN_CHARS.test(normalized)) {
    throw new Error(`Session name must be a single NATS-safe token without whitespace, dots, '*' or '>': "${name}"`);
  }
  return normalized;
}

/**
 * Find the most recent session that routes to a given chatId (last_to).
 * Useful for resolving a phone/LID to a session key.
 */
export function findSessionByChatId(chatId: string): SessionEntry | null {
  const db = getDb();
  // A trigger's own session (`agent:<agent>:trigger:<id>:own`) runs that
  // trigger's fires only: a chat it last answered is not reached through it,
  // so the chat id is not a way to it.
  const row = db
    .prepare(
      `SELECT * FROM sessions
       WHERE last_to = ? COLLATE NOCASE AND last_channel IS NOT NULL
         AND session_key NOT GLOB 'agent:*:trigger:*:own'
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(chatId) as SessionRow | undefined;
  return row ? rowToEntry(row) : null;
}

/**
 * List all sessions
 */
export function listSessions(): SessionEntry[] {
  const s = getStatements();
  const rows = s.listAll.all() as SessionRow[];
  return rows.map(rowToEntry);
}

/**
 * Update session source (last channel/account/chat for response routing)
 */
export function updateSessionSource(
  sessionKey: string,
  source: { channel?: string; accountId?: string; chatId?: string },
): void {
  if (!source.channel && !source.accountId && !source.chatId) return;
  const s = getStatements();
  s.updateSource.run(source.channel ?? null, source.accountId ?? null, source.chatId ?? null, Date.now(), sessionKey);
}

export function updateSessionThreadId(sessionKey: string, threadId: string | null): void {
  const s = getStatements();
  s.updateThreadId.run(threadId, Date.now(), sessionKey);
}

export function updateSessionDisplayName(sessionKey: string, displayName: string): void {
  const s = getStatements();
  s.updateDisplayName.run(displayName, Date.now(), sessionKey);
}

/**
 * Update session's channel context (stable group/channel metadata as JSON)
 */
export function updateSessionContext(sessionKey: string, context: ChannelContext): void {
  const s = getStatements();
  s.updateContext.run(JSON.stringify(toPersistedChannelContext(context)), Date.now(), sessionKey);
}

/**
 * Update session heartbeat info
 */
/**
 * Update session model override (null to clear)
 */
export function updateSessionModelOverride(sessionKey: string, model: string | null): void {
  const s = getStatements();
  s.updateModelOverride.run(model, sessionKey);
}

/**
 * Update session reasoning effort override (null to clear)
 */
export function updateSessionEffortOverride(sessionKey: string, effort: SessionEntry["effortOverride"] | null): void {
  const s = getStatements();
  s.updateEffortOverride.run(effort, sessionKey);
}

/**
 * Update session thinking level (null to clear)
 */
export function updateSessionThinkingLevel(sessionKey: string, level: string | null): void {
  const s = getStatements();
  s.updateThinkingLevel.run(level, sessionKey);
}

export function updateSessionHeartbeat(sessionKey: string, text: string): void {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE sessions SET
      last_heartbeat_text = ?,
      last_heartbeat_sent_at = ?,
      updated_at = ?
    WHERE session_key = ?
  `);
  const now = Date.now();
  stmt.run(text, now, now, sessionKey);
}

// ============================================================================
// Name-based lookups
// ============================================================================

/**
 * Get session by name
 */
export function getSessionByName(name: string): SessionEntry | null {
  const s = getStatements();
  const row = s.getByName.get(name) as SessionRow | undefined;
  return row ? rowToEntry(row) : null;
}

/**
 * Update session name.
 * Names must be one NATS subject token.
 */
export function updateSessionName(sessionKey: string, name: string): void {
  const normalized = normalizeCanonicalSessionName(name);
  assertSessionMayTakeName(sessionKey, normalized);
  const s = getStatements();
  s.updateName.run(normalized, Date.now(), sessionKey);
}

/**
 * The peer a route's pattern lands on. A WhatsApp LID DM that resolved to a phone
 * keys its session on the phone (the live path since #1093), so a `lid:` pattern
 * resolves through its contact to that phone; unresolved, it stays as written.
 */
function routePeerIdentity(pattern: string): string {
  if (!pattern.toLowerCase().startsWith("lid:")) return pattern;
  const phone = getContact(pattern)?.phone;
  return phone && /^\d+$/.test(phone) ? phone : pattern;
}

/**
 * Does a route's forced session name target THIS session key? Routes force a
 * session by name, so a name shared with another session's route must not be
 * dragged along by a rename of this one (29/11: renaming agent:main:main moved
 * the luis-dm DM routes back to `main`). Only routes whose resolved key equals
 * the renamed session follow; wildcard/unresolvable patterns do not.
 */
function routeResolvesToSession(
  route: { pattern: string; accountId: string; agent: string; dmScope?: string | null; channel?: string | null },
  sessionKey: string,
): boolean {
  const dmScope = (route.dmScope ?? dbGetAgent(route.agent)?.dmScope ?? getDefaultDmScope()) as DmScope;
  const isPeerPattern = !route.pattern.includes("*") && !/^(group|thread):/i.test(route.pattern);
  if (dmScope !== "main" && !isPeerPattern) return false;
  return (
    buildSessionKey({
      agentId: route.agent,
      ...(route.channel ? { channel: route.channel } : {}),
      accountId: route.accountId,
      peerKind: "dm",
      peerId: routePeerIdentity(route.pattern),
      dmScope,
    }) === sessionKey
  );
}

export interface RenameSessionNameResult {
  before: SessionEntry;
  after: SessionEntry;
  oldName: string | null;
  newName: string;
  changed: boolean;
  routeReferencesUpdated: number;
  /** `<instance>:<pattern>` of every route whose forced session name followed the rename. */
  routePatternsUpdated: string[];
  /** Routes forcing the old name that were left alone because they target another session. */
  routePatternsSkipped: string[];
}

/**
 * Rename the canonical session name. The session_key remains stable; routes
 * that force the old canonical name are moved with the rename so routing does
 * not recreate the stale name later.
 */
export function renameSessionName(sessionKey: string, name: string): RenameSessionNameResult {
  const before = getSession(sessionKey);
  if (!before) {
    throw new Error(`Session not found: ${sessionKey}`);
  }

  const newName = normalizeCanonicalSessionName(name);
  const existing = getSessionByName(newName);
  if (existing && existing.sessionKey !== sessionKey) {
    throw new Error(`Session name already exists: ${newName}`);
  }
  // Names and keys share one namespace: runners resolve both by name first, so
  // a name equal to another session's key would capture that session's prompts.
  const keyHolder = getSession(newName);
  if (keyHolder && keyHolder.sessionKey !== sessionKey) {
    throw new Error(`Session name collides with a session key: ${newName}`);
  }
  assertSessionMayTakeName(sessionKey, newName);
  // An own session's one name is spelled like a key and was checked just above.
  if (newName.toLowerCase().startsWith("agent:") && newName !== sessionKey && !isTriggerOwnSessionKey(sessionKey)) {
    throw new Error(`Session names starting with 'agent:' are reserved for session keys: ${newName}`);
  }
  const reservedBy = findOpenThreadIdentity(newName);
  if (reservedBy && reservedBy.childSessionKey !== sessionKey) {
    throw new Error(`Session name is reserved by an open channel thread: ${newName}`);
  }

  const oldName = before.name ?? null;
  if (oldName === newName) {
    return {
      before,
      after: before,
      oldName,
      newName,
      changed: false,
      routeReferencesUpdated: 0,
      routePatternsUpdated: [],
      routePatternsSkipped: [],
    };
  }

  const db = getDb();
  // Routes force a session by NAME, not key: a route written for another session
  // under the same name follows this rename silently. Report which ones moved.
  // Captured inside the same write as the UPDATE so the report matches what moved.
  let routePatternsUpdated: string[] = [];
  let routePatternsSkipped: string[] = [];
  const routeReferencesUpdated = executeWrite(
    db,
    () => {
      const s = getStatements();
      s.updateName.run(newName, Date.now(), sessionKey);
      renameThreadSessionNames(db, sessionKey, newName);
      // Task assignments still store a session name. Keep active bindings attached
      // to this runtime so renaming cannot bypass decision self-answer protection.
      // Task tables are lazily initialized; do not create them just for a rename.
      if (oldName && db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_assignments'").get()) {
        db.query(`UPDATE tasks SET assignee_session_name=? WHERE assignee_session_name=? AND id IN
          (SELECT task_id FROM task_assignments WHERE session_name=? AND status IN ('assigned','accepted','blocked'))`).run(
          newName,
          oldName,
          oldName,
        );
        db.query(
          "UPDATE task_assignments SET session_name=? WHERE session_name=? AND status IN ('assigned','accepted','blocked')",
        ).run(newName, oldName);
      }
      // Deferred notices wait under the session name (runtime/session-inbox): they follow it, or
      // the next owner turn of the renamed session would never drain them.
      if (oldName && db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_inbox'").get()) {
        db.query("UPDATE session_inbox SET target_session_name=? WHERE target_session_name=?").run(newName, oldName);
      }
      if (!oldName) return 0;
      const forcing = dbListRoutesBySessionName(oldName);
      const own = forcing.filter((route) => routeResolvesToSession(route, sessionKey));
      routePatternsUpdated = own.map((route) => `${route.accountId}:${route.pattern}`);
      routePatternsSkipped = forcing
        .filter((route) => !own.includes(route))
        .map((route) => `${route.accountId}:${route.pattern}`);
      return dbRenameRouteSessionNameForIds(
        own.map((route) => route.id),
        oldName,
        newName,
      );
    },
    { label: "router:renameSessionCanonical" },
  );

  const after = getSession(sessionKey);
  if (!after) {
    throw new Error(`Session disappeared during rename: ${sessionKey}`);
  }

  log.info("Renamed session canonical name", {
    sessionKey,
    oldName,
    newName,
    routeReferencesUpdated,
    routePatternsUpdated,
    routePatternsSkipped,
  });

  return {
    before,
    after,
    oldName,
    newName,
    changed: true,
    routeReferencesUpdated,
    routePatternsUpdated,
    routePatternsSkipped,
  };
}

/**
 * Check if a session name is already taken (cached prepared statement).
 */
export function isNameTaken(name: string): boolean {
  const s = getStatements();
  return !!s.nameExists.get(name);
}

/**
 * Delete session by name
 */
export function deleteSessionByName(name: string): boolean {
  const s = getStatements();
  s.deleteByName.run(name);
  return getDbChanges() > 0;
}

// ============================================================================
// Ephemeral Sessions
// ============================================================================

/**
 * Make a session ephemeral with a TTL.
 * Sets ephemeral=1 and expires_at = now + ttlMs.
 */
export function setSessionEphemeral(sessionKey: string, ttlMs: number): void {
  const db = getDb();
  const now = Date.now();
  db.prepare("UPDATE sessions SET ephemeral = 1, expires_at = ?, updated_at = ? WHERE session_key = ?").run(
    now + ttlMs,
    now,
    sessionKey,
  );
}

/**
 * Extend an ephemeral session's TTL by the given amount.
 */
export function extendSession(nameOrKey: string, ttlMs: number): boolean {
  const session = resolveSession(nameOrKey);
  if (!session) return false;

  const db = getDb();
  const now = Date.now();
  const newExpiry = Math.max(session.expiresAt ?? now, now) + ttlMs;
  db.prepare("UPDATE sessions SET expires_at = ?, updated_at = ? WHERE session_key = ?").run(
    newExpiry,
    now,
    session.sessionKey,
  );
  return true;
}

/**
 * Make an ephemeral session permanent (removes TTL).
 */
export function makeSessionPermanent(nameOrKey: string): boolean {
  const session = resolveSession(nameOrKey);
  if (!session) return false;

  const db = getDb();
  db.prepare("UPDATE sessions SET ephemeral = 0, expires_at = NULL, updated_at = ? WHERE session_key = ?").run(
    Date.now(),
    session.sessionKey,
  );
  return true;
}

/** The orphan sweep needs no provider state or permanent sessions. */
export function listEphemeralSessionIdentities(): Array<{ sessionKey: string; name: string | null }> {
  return getDb().query("SELECT session_key AS sessionKey, name FROM sessions WHERE ephemeral = 1").all() as Array<{
    sessionKey: string;
    name: string | null;
  }>;
}

/** Get ephemeral sessions expiring within the next `withinMs` milliseconds. */
export function getExpiringSessions(withinMs: number): SessionEntry[] {
  const db = getDb();
  const now = Date.now();
  const rows = db
    .prepare(
      "SELECT * FROM sessions WHERE ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ? AND expires_at > ?",
    )
    .all(now + withinMs, now) as SessionRow[];
  return rows.map(rowToEntry);
}

/**
 * Mark an ephemeral session expired immediately so the next cleanup tick
 * deletes it. Used by the task-aware reaper after a one-shot abort.
 */
export function expireEphemeralSession(sessionKey: string): boolean {
  const db = getDb();
  const now = Date.now();
  db.prepare("UPDATE sessions SET ephemeral = 1, expires_at = ?, updated_at = ? WHERE session_key = ?").run(
    now,
    now,
    sessionKey,
  );
  return getDbChanges() > 0;
}

/**
 * Get ephemeral sessions that have already expired.
 */
export function getExpiredSessions(): SessionEntry[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM sessions WHERE ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ?")
    .all(Date.now()) as SessionRow[];
  return rows.map(rowToEntry);
}

/**
 * Find session by attributes (agent + channel + group/peer).
 * Used by resolveRoute to find existing sessions.
 */
export function findSessionByAttributes(agentId: string, channel: string, groupId: string): SessionEntry | null {
  const s = getStatements();
  const row = s.findByAttributes.get(agentId, channel, groupId) as SessionRow | undefined;
  return row ? rowToEntry(row) : null;
}

/**
 * Find the main session for an agent.
 * Tries name = slugified agentId first, falls back to chat_type = 'main'.
 */
export function getMainSession(agentId: string): SessionEntry | null {
  const db = getDb();
  // Main session name is the slugified agent ID
  const slug = agentId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const row = db.prepare("SELECT * FROM sessions WHERE name = ? AND agent_id = ?").get(slug, agentId) as
    | SessionRow
    | undefined;
  if (row) return rowToEntry(row);
  // Fallback: if main session was renamed, find by session_key suffix
  const fallback = db
    .prepare("SELECT * FROM sessions WHERE agent_id = ? AND session_key LIKE '%:main' ORDER BY updated_at DESC LIMIT 1")
    .get(agentId) as SessionRow | undefined;
  return fallback ? rowToEntry(fallback) : null;
}

/**
 * Resolve a session: try by name first, then by session_key.
 * This allows CLI commands to accept either format.
 */
export function resolveSession(nameOrKey: string): SessionEntry | null {
  // A key-shaped ref is a key: a name may not shadow another session's key.
  if (nameOrKey.startsWith("agent:")) {
    const byKey = getSession(nameOrKey);
    if (byKey) return byKey;
  }
  // Try name first
  const byName = getSessionByName(nameOrKey);
  if (byName) return byName;
  // Fall back to session_key
  return getSession(nameOrKey);
}

// ============================================================================
// sessions/attach — subscriptions
// See .ravi/specs/sessions/attach/SPEC.md
// ============================================================================

export class SessionAttachConflictError extends Error {
  readonly code = "SESSION_ATTACH_CONFLICT" as const;
  constructor(
    public readonly chatId: string,
    public readonly currentSessionKey: string,
    public readonly requestedSessionKey: string,
  ) {
    super(
      `Chat ${chatId} is already attached to session ${currentSessionKey}; cannot attach to ${requestedSessionKey}. Detach from the current owner first.`,
    );
    this.name = "SessionAttachConflictError";
  }
}

export class SessionAttachInstanceMismatchError extends Error {
  readonly code = "SESSION_ATTACH_INSTANCE_MISMATCH" as const;
  constructor(
    public readonly chatId: string,
    public readonly chatInstance: string,
    public readonly sessionInstance: string,
  ) {
    super(
      `Cross-instance attach not allowed: chat ${chatId} lives on instance '${chatInstance}', session is on instance '${sessionInstance}'. Outbound via a chat's instance must use a session that also belongs to that instance (see sessions/attach spec: Instance Isolation).`,
    );
    this.name = "SessionAttachInstanceMismatchError";
  }
}

/**
 * Returns true when the chat and the session can be attached together.
 * Same-channel cross-instance attach is forbidden because output would be
 * sent via the chat's instance — which may be a different account entirely
 * (e.g. an "observer" instance bound to the operator's personal WhatsApp
 * number rather than the bot's number). The 2026-05-21 production loop was
 * caused by exactly this jump.
 *
 * Cross-channel attach is allowed: that is the native model for one session
 * consuming WhatsApp, Slack, and future channels without forking history.
 *
 * The session_key encodes `agent:<agent>:<channel>:<account>:...` where
 * `<account>` is the instance NAME. The chat row stores `instance_id`
 * (UUID). We resolve the chat's UUID back to its instance name and
 * compare. Sessions with no `accountId` (e.g. `main`-scoped agents with
 * no per-account binding) are treated as instance-agnostic and the
 * check is a no-op.
 */
function checkChatSessionInstanceCompatibility(
  chatId: string,
  sessionKey: string,
): { ok: true } | { ok: false; chatInstance: string; sessionInstance: string } {
  const session = getSession(sessionKey);
  const sessionInstance = session?.accountId;
  if (!sessionInstance) return { ok: true };
  const chat = dbGetChat(chatId);
  if (!chat) return { ok: true };
  const sessionChannel = canonicalAttachChannel(session?.channel);
  const chatChannel = canonicalAttachChannel(chat.channel);
  if (sessionChannel && chatChannel && sessionChannel !== chatChannel) return { ok: true };
  const chatInstanceRow = dbGetInstanceByInstanceId(chat.instanceId);
  const chatInstance = chatInstanceRow?.name ?? chat.instanceId;
  if (chatInstance === sessionInstance) return { ok: true };
  return { ok: false, chatInstance, sessionInstance };
}

function canonicalAttachChannel(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.startsWith("whatsapp")) return "whatsapp";
  return normalized;
}

/**
 * Throwing wrapper for attach write paths.
 */
function assertChatInstanceMatchesSession(chatId: string, sessionKey: string): void {
  const check = checkChatSessionInstanceCompatibility(chatId, sessionKey);
  if (!check.ok) {
    throw new SessionAttachInstanceMismatchError(chatId, check.chatInstance, check.sessionInstance);
  }
}

/**
 * Soft check for the consumer subscription override: returns false when
 * applying the subscription would jump instances, so the caller can fall
 * back to the route-derived sessionKey instead of crossing the boundary.
 */
export function isChatCompatibleWithSession(chatId: string, sessionKey: string): boolean {
  return checkChatSessionInstanceCompatibility(chatId, sessionKey).ok;
}

export interface AttachChatToSessionInput {
  sessionKey: string;
  chatId: string;
  role?: "primary" | "input" | "mirror";
  attachedByType?: AttachedByType;
  attachedById?: string | null;
  attachedReason?: string | null;
  contextSnapshotAtAttach?: Record<string, unknown> | null;
  setOutputTarget?: boolean;
}

export interface AttachChatToSessionResult {
  subscription: SessionChatSubscriptionRecord;
  created: boolean;
  outputAttached: boolean;
}

export interface SessionChatAssociationSubscriptionState {
  chatId: string;
  role: SessionChatSubscriptionRecord["role"];
  defaultOutput: boolean;
  detached: boolean;
}

export interface SessionChatAssociationState {
  session: { name?: string; sessionKey: string };
  chatId: string;
  attached: boolean;
  defaultOutput: boolean;
  subscriptions: SessionChatAssociationSubscriptionState[];
  legacy: { table: "session_chat_bindings"; status: "none" | "removed" };
}

export interface DetachChatFromSessionResult extends SessionChatAssociationState {
  detached: boolean;
  outputDetached: boolean;
}

export function describeSessionChatAssociation(
  sessionKey: string,
  chatId: string,
  sessionName?: string | null,
): SessionChatAssociationState {
  const active = dbListSessionChatSubscriptions(sessionKey);
  const requested = active.find((subscription) => subscription.chatId === chatId);
  return {
    session: {
      ...(sessionName ? { name: sessionName } : {}),
      sessionKey,
    },
    chatId,
    attached: Boolean(requested),
    defaultOutput: requested?.outputAttachedAt !== undefined,
    subscriptions: active.map((subscription) => ({
      chatId: subscription.chatId,
      role: subscription.role,
      defaultOutput: subscription.outputAttachedAt !== undefined,
      detached: false,
    })),
    legacy: {
      table: "session_chat_bindings",
      status: "none",
    },
  };
}

/**
 * Attach a chat to a session. Enforces the cross-session uniqueness rule:
 * a canonical chat can only be attached to one session at a time. Re-attach
 * is idempotent — the existing active row is returned.
 *
 * Caller is expected to validate that the session and chat exist; this
 * function does not check referential integrity, since the SQL foreign
 * keys do that on insert.
 */
export function attachChatToSession(input: AttachChatToSessionInput): AttachChatToSessionResult {
  // Instance isolation: a chat may only be attached to a session that
  // belongs to the chat's own instance. Cross-instance attach was the
  // root cause of the 2026-05-21 production loop. Checked before the
  // idempotent path so legacy bad rows still throw on re-attach attempts
  // (operator must detach + re-attach to the correct session).
  assertChatInstanceMatchesSession(input.chatId, input.sessionKey);

  // Idempotent path: if this session already has an active row for
  // this chat, return it. Avoids the cross-session probe and short-circuits
  // re-attach calls cheaply.
  const ownActive = dbListSessionChatSubscriptions(input.sessionKey).find((s) => s.chatId === input.chatId);
  if (ownActive) {
    if (input.setOutputTarget ?? true) {
      const subscription = dbSetSessionOutputAttachment(input.sessionKey, input.chatId);
      return { subscription, created: false, outputAttached: true };
    }
    return { subscription: ownActive, created: false, outputAttached: false };
  }

  // Enforce the spec's single-owner rule with a clear error. The DB also
  // enforces it via UNIQUE(chat_id) WHERE detached_at IS NULL, but the
  // app-layer check provides a typed error pointing at the current owner.
  const existingOwner = dbFindActiveSubscriptionByChat(input.chatId);
  if (existingOwner) {
    throw new SessionAttachConflictError(input.chatId, existingOwner.sessionKey, input.sessionKey);
  }
  try {
    const setOutputTarget = input.setOutputTarget ?? true;
    const subscription = dbCreateSessionChatSubscription(input as CreateSessionChatSubscriptionInput);
    if (setOutputTarget) {
      const outputSubscription = dbSetSessionOutputAttachment(input.sessionKey, input.chatId);
      return {
        subscription: outputSubscription,
        created: true,
        outputAttached: true,
      };
    }
    if (input.role === "primary" && !dbGetSessionOutputAttachment(input.sessionKey)) {
      const outputSubscription = dbSetSessionOutputAttachment(input.sessionKey, input.chatId);
      return {
        subscription: outputSubscription,
        created: true,
        outputAttached: true,
      };
    }
    return { subscription, created: true, outputAttached: false };
  } catch (err) {
    // The pre-INSERT existingOwner check is racy: another consumer turn
    // may have inserted between the SELECT and the INSERT. Translate the
    // DB-level conflict into the typed app-layer error so callers stay
    // on the same error contract regardless of which path lost the race.
    if (err instanceof SubscriptionChatConflictError) {
      throw new SessionAttachConflictError(err.chatId, err.currentSessionKey, err.requestedSessionKey);
    }
    throw err;
  }
}

/** Detach a chat from a session, including the final active subscription. */
export function detachChatFromSession(
  sessionKey: string,
  chatId: string,
  sessionName?: string | null,
): DetachChatFromSessionResult {
  const active = dbListSessionChatSubscriptions(sessionKey);
  const target = active.find((s) => s.chatId === chatId);
  if (!target) {
    return {
      detached: false,
      outputDetached: false,
      ...describeSessionChatAssociation(sessionKey, chatId, sessionName),
    };
  }

  const detached = dbDetachSessionChatSubscription(sessionKey, chatId);
  return {
    detached,
    outputDetached: target.outputAttachedAt !== undefined,
    ...describeSessionChatAssociation(sessionKey, chatId, sessionName),
  };
}

/**
 * List active subscriptions for a session, primary first.
 */
export function listSessionSubscriptions(sessionKey: string): SessionChatSubscriptionRecord[] {
  return dbListSessionChatSubscriptions(sessionKey);
}

/**
 * Find the session that currently owns a given chat (if any). Used by the
 * consumer to route inbound from attached chats into the owner session.
 */
export function findSessionByAttachedChat(chatId: string): SessionChatSubscriptionRecord | null {
  return dbFindActiveSubscriptionByChat(chatId);
}
