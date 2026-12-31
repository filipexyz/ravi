import { configureStateJournalMode, initializeStateSchema } from "../db/schema-owner.js";
import { assertAgentBreakGlassRaiseAllowed } from "../permissions/break-glass.js";
import { assertDatabaseTargetAllowed, openStateDatabase, isSchemaConsumer } from "../db/state-boundary.js";
import { migrateDecisions } from "../decisions/schema.js";
import { assertThreadFenceReady } from "../threads/schema-fence.js";
import { ensureSessionGoalStatusSchema } from "../runtime/session-goal-schema.js";
import { isHandoffPreservingRevocation } from "../runtime/context-revocation.js";
/**
 * Router Database - SQLite-backed configuration storage
 *
 * Stores agents, routes, and settings in SQLite to prevent
 * direct file editing by bots (which could bypass validation).
 *
 * Uses lazy initialization - database is only created when first accessed.
 */

import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { z } from "zod";
import { join } from "node:path";
import { mkdirSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { callSiteForLog, logger } from "../utils/logger.js";
import { defaultChannelModeFor } from "../channels/native-only.js";
import {
  agentDefaultsDiffIsEmpty,
  describeAgentWriteActor,
  diffAgentDefaults,
  previousAgentDefaultsValues,
} from "./agent-write-audit.js";
import { mergeAgentDefaultsPatch, rebaseAgentDefaultsObject } from "./agent-defaults-patch.js";
import { getCredentialConnection } from "../credentials/store.js";
import { createReadWatchdog } from "../db/read-watchdog.js";
import { getRaviStateDir } from "../utils/paths.js";
import { normalizePhone, normalizeRoutePattern } from "../utils/phone.js";
import { normalizeLimitOffsetPage, type ListPage } from "../utils/pagination.js";
import { timestampLikeToMs } from "../utils/provider-timestamp.js";
import { executeWrite } from "../db/write-retry.js";
import { notifyChatCreated } from "../chats/created-hook.js";
import {
  persistPreparedSlackAutomaticTerminalManifest,
  type SlackAutomaticTerminalManifest,
} from "../channels/slack/automatic-terminal-manifest.js";
import {
  CLI_COMMAND_ACCESS_KIND_MIGRATION_KEYS,
  migrateAgentDefaultsRecord,
  migrateLegacyReadCapabilityInputs,
} from "../permissions/command-access-kind-migration.js";
import { RUNTIME_EFFORT_LEVELS } from "../runtime/effort.js";
import type { AgentConfig, AgentUpdateInput, RouteConfig, DmScope } from "./types.js";
import { QUERY_CALLER_MIN_MS, callSiteFromStack, normalizeSql, routerQueryTime } from "../db/query-time-window.js";

const log = logger.child("router:db");

function isDuplicateColumnError(error: unknown): boolean {
  return error instanceof Error && /duplicate column name/i.test(error.message);
}

// ============================================================================
// Constants
// ============================================================================

const RAVI_DIR = join(homedir(), "ravi");
const DEFAULT_RAVI_STATE_DIR = getRaviStateDir({});
const DEFAULT_DB_PATH = join(DEFAULT_RAVI_STATE_DIR, "ravi.db");
const LEGACY_DB_PATH = join(RAVI_DIR, "ravi.db");
const IDENTITY_CHAT_BACKFILL_KEY = "identity_chat_backfill_v1";

// ============================================================================
// Schemas (safe to access at import time - no I/O)
// ============================================================================

export const DmScopeSchema = z.enum(["main", "per-peer", "per-channel-peer", "per-account-channel-peer"]);

export const AgentModeSchema = z.enum(["active", "sentinel"]);
export const RuntimeProviderSchema = z.string().min(1);

export const AgentInputSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  cwd: z.string().min(1),
  model: z.string().optional(),
  effort: z.enum(RUNTIME_EFFORT_LEVELS).optional(),
  provider: RuntimeProviderSchema.optional(),
  modelPresetId: z.string().min(1).optional(),
  remote: z.string().optional(),
  remoteUser: z.string().optional(),
  dmScope: DmScopeSchema.optional(),
  systemPromptAppend: z.string().optional(),
  debounceMs: z.number().int().min(0).optional(),
  groupDebounceMs: z.number().int().min(0).optional(),
  matrixAccount: z.string().optional(),
  settingSources: z.array(z.enum(["user", "project"])).optional(),
  mode: AgentModeSchema.optional(),
});

export const RouteInputSchema = z.object({
  pattern: z.string().min(1),
  accountId: z.string().min(1),
  agent: z.string().min(1),
  dmScope: DmScopeSchema.optional(),
  session: z.string().optional(),
  priority: z.number().int().default(0),
  policy: z.string().optional(),
  channel: z.string().optional(),
});

export const GroupPolicySchema = z.enum(["open", "allowlist", "closed"]);
export const DmPolicySchema = z.enum(["open", "pairing", "closed"]);
export const ContactIntakeModeSchema = z.enum(["off", "discovered", "pending"]);
export const ContextSourceSchema = z.object({
  channel: z.string().min(1),
  accountId: z.string().min(1),
  chatId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  instanceId: z.string().min(1).optional(),
  canonicalChatId: z.string().min(1).optional(),
});
export const ContextCapabilitySchema = z.object({
  permission: z.string().min(1),
  objectType: z.string().min(1),
  objectId: z.string().min(1),
  source: z.string().optional(),
});
export const ContextInputSchema = z.object({
  contextId: z.string().min(1),
  contextKey: z.string().min(1),
  kind: z.string().min(1).default("runtime"),
  agentId: z.string().min(1).optional(),
  sessionKey: z.string().min(1).optional(),
  sessionName: z.string().min(1).optional(),
  source: ContextSourceSchema.optional(),
  capabilities: z.array(ContextCapabilitySchema).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().int().optional(),
  expiresAt: z.number().int().optional(),
  lastUsedAt: z.number().int().optional(),
  revokedAt: z.number().int().optional(),
});

export const InstanceInputSchema = z.object({
  name: z.string().min(1),
  instanceId: z.string().optional(),
  channel: z.string().default("whatsapp"),
  agent: z.string().optional(),
  dmPolicy: DmPolicySchema.default("open"),
  groupPolicy: GroupPolicySchema.default("open"),
  contactIntakeMode: ContactIntakeModeSchema.default("off"),
  dmScope: DmScopeSchema.optional(),
  enabled: z.boolean().default(true),
  defaults: z.record(z.string(), z.unknown()).optional(),
  defaultContactTags: z.array(z.string()).optional(),
});

export const CHANNEL_MODES = ["active", "shadow"] as const;
export type ChannelMode = (typeof CHANNEL_MODES)[number];

export const ChannelInputSchema = z.object({
  name: z.string().min(1),
  provider: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Absent keeps the stored mode (`active` for a new row). */
  mode: z.enum(CHANNEL_MODES).optional(),
  credentialConnection: z.string().min(1).optional(),
  defaults: z.record(z.string(), z.unknown()).optional(),
});

// ============================================================================
// Row Types
// ============================================================================

interface AgentRow {
  id: string;
  name: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  provider: string | null;
  model_preset_id: string | null;
  remote: string | null;
  remote_user: string | null;
  dm_scope: string | null;
  system_prompt_append: string | null;
  debounce_ms: number | null;
  group_debounce_ms: number | null;
  matrix_account: string | null;
  setting_sources: string | null;
  // Heartbeat columns
  heartbeat_enabled: number;
  heartbeat_interval_ms: number;
  heartbeat_model: string | null;
  heartbeat_active_start: string | null;
  heartbeat_active_end: string | null;
  heartbeat_last_run_at: number | null;
  heartbeat_account_id: string | null;
  // Scope isolation columns
  spec_mode: number;
  contact_scope: string | null;
  allowed_sessions: string | null;
  // Agent mode
  agent_mode: string | null;
  // Generic defaults
  defaults: string | null;
  created_at: number;
  updated_at: number;
}

interface RouteRow {
  id: number;
  pattern: string;
  account_id: string;
  agent_id: string;
  dm_scope: string | null;
  session_name: string | null;
  policy: string | null;
  priority: number;
  channel: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface InstanceRow {
  name: string;
  instance_id: string | null;
  channel: string;
  agent: string | null;
  dm_policy: string;
  group_policy: string;
  contact_intake_mode: string | null;
  dm_scope: string | null;
  enabled: number | null;
  defaults: string | null;
  default_contact_tags: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface ChannelRow {
  name: string;
  provider: string;
  enabled: number | null;
  mode?: string | null;
  mode_since?: number | null;
  credential_connection: string | null;
  defaults: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface ContextRow {
  context_id: string;
  context_key: string;
  kind: string;
  agent_id: string | null;
  session_key: string | null;
  session_name: string | null;
  source_json: string | null;
  capabilities_json: string;
  metadata_json: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

interface DaemonRestartEpochRow {
  restart_epoch: string;
  reason: string;
  caller_session_name: string | null;
  created_at: number;
  updated_at: number;
}

interface DaemonRestartSessionSnapshotRow {
  restart_epoch: string;
  session_key: string;
  session_name: string;
  agent_id: string | null;
  runtime_provider: string | null;
  activity: string;
  non_idle: number;
  last_activity_at: number;
  stopped_at: number;
  pending_message_count: number;
  pending_messages_json: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface DaemonRestartResumeDeliveryRow {
  restart_epoch: string;
  session_key: string;
  session_name: string | null;
  delivery_kind: string;
  decision_reason: string | null;
  delivered_at: number;
}

interface ChatRow {
  id: string;
  channel: string;
  instance_id: string;
  platform_chat_id: string;
  normalized_chat_id: string;
  actor_id: string | null;
  agent_id: string | null;
  chat_type: string;
  title: string | null;
  avatar_url: string | null;
  metadata_json: string | null;
  raw_provenance_json: string | null;
  first_seen_at: number;
  last_seen_at: number;
  created_at: number;
  updated_at: number;
}

interface ChatParticipantRow {
  id: string;
  chat_id: string;
  platform_identity_id: string | null;
  contact_id: string | null;
  agent_id: string | null;
  raw_platform_user_id: string | null;
  normalized_platform_user_id: string | null;
  role: string;
  status: string;
  source: string;
  first_seen_at: number;
  last_seen_at: number;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface ChatMessageRow {
  id: string;
  chat_id: string;
  channel: string;
  instance_id: string;
  provider_message_id: string;
  client_message_id: string | null;
  raw_chat_id: string;
  raw_sender_id: string | null;
  normalized_sender_id: string | null;
  actor_type: string;
  actor_id: string | null;
  contact_id: string | null;
  agent_id: string | null;
  origin_session_key: string | null;
  platform_identity_id: string | null;
  message_type: string | null;
  content_json: string | null;
  raw_provenance_json: string | null;
  revision: number | null;
  state: string | null;
  provider_timestamp: number | null;
  edited_at: number | null;
  deleted_at: number | null;
  ingested_at: number;
  created_at: number;
  updated_at: number;
}

interface ChatMessageWithSortKeyRow extends ChatMessageRow {
  message_sort_key: string;
}

interface ChannelBackendIngressReceiptRow {
  id: string;
  channel_instance_id: string;
  idempotency_key: string;
  request_fingerprint: string;
  initial_request_id: string;
  local_actor_id: string;
  agent_id: string;
  chat_id: string;
  message_id: string;
  session_key: string;
  session_name: string;
  turn_id: string;
  external_json: string;
  prompt_json: string | null;
  state: ChannelBackendIngressPublicationState;
  publish_claim_id: string | null;
  publish_claim_expires_at: number | null;
  published_at: number | null;
  accepted_at: number;
  updated_at: number;
}

interface ChannelBackendRuntimeStateRow {
  trace_turn_id: string | null;
  turn_id: string;
  state: ChannelBackendRuntimeState;
  last_sequence: number;
  last_delta_sequence: number;
  assistant_message_id: string | null;
  runtime_generation_id: string | null;
  terminal_error_json: string | null;
  updated_at: number;
}

interface ChannelBackendRuntimeInterruptRow {
  turn_id: string;
  idempotency_key: string;
  request_id: string;
  state: "accepted" | "publishing" | "published";
  publish_claim_id: string | null;
  publish_claim_expires_at: number | null;
  published_at: number | null;
  requested_at: number;
  updated_at: number;
}

interface ChatReadingListRow {
  id: string;
  name: string;
  description: string | null;
  owner_type: string;
  owner_id: string;
  visibility: string;
  mode: string;
  selector_json: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

interface ChatReadingListMemberRow {
  id: string;
  list_id: string;
  chat_id: string;
  source: string;
  reason: string | null;
  priority: number;
  metadata_json: string | null;
  added_at: number;
  removed_at: number | null;
}

interface ChatReadingCursorRow {
  id: string;
  list_id: string;
  chat_id: string;
  reader_type: string;
  reader_id: string;
  last_read_message_id: string | null;
  last_read_message_sort_key: string | null;
  last_read_event_id: string | null;
  last_read_event_sort_key: string | null;
  last_read_at: number | null;
  read_reason: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface SessionParticipantRow {
  id: string;
  session_key: string;
  owner_type: string;
  owner_id: string | null;
  platform_identity_id: string | null;
  role: string;
  first_seen_at: number;
  last_seen_at: number;
  message_count: number;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface InstanceConfig {
  name: string;
  instanceId?: string;
  channel: string;
  agent?: string;
  dmPolicy: "open" | "pairing" | "closed";
  groupPolicy: "open" | "allowlist" | "closed";
  contactIntakeMode: z.infer<typeof ContactIntakeModeSchema>;
  dmScope?: DmScope;
  enabled?: boolean;
  defaults?: Record<string, unknown>;
  defaultContactTags?: string[];
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface ChannelConfig {
  name: string;
  provider: string;
  enabled?: boolean;
  /**
   * `active`: the native driver owns the account (entry and exit). `shadow`: the driver runs and observes, the
   * reference path keeps delivering. Absent reads as `active`, so a row that predates the column behaves as before.
   */
  mode?: ChannelMode;
  /**
   * Epoch ms of the last change of `mode` (a new or revived row counts as a change). The owner of a message is decided
   * by the message's own instant against this stamp, the same way on both sides of a switch to `active`
   * (`channelOwnsMessageAt`), so a message has exactly one owner and no restart is needed. Absent (a row that predates
   * the column) means "since always".
   */
  modeSince?: number;
  credentialConnection?: string;
  defaults?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

interface SettingRow {
  key: string;
  value: string;
  updated_at: number;
}

interface SkillGateRuleRow {
  id: string;
  skill: string | null;
  disabled: number;
  pattern: string | null;
  group_regex: string | null;
  tool: string | null;
  tool_prefix: string | null;
  tool_regex: string | null;
  command: string | null;
  command_prefix: string | null;
  command_regex: string | null;
  created_at: number;
  updated_at: number;
}

export interface DbSkillGateRule {
  id: string;
  skill?: string;
  disabled: boolean;
  pattern?: string;
  groupRegex?: string;
  tool?: string;
  toolPrefix?: string;
  toolRegex?: string;
  command?: string;
  commandPrefix?: string;
  commandRegex?: string;
  createdAt: number;
  updatedAt: number;
}

interface SkillGrantRow {
  agent_id: string;
  skill_name: string;
  note: string | null;
  granted_at: number;
}

export interface DbSkillGrant {
  agentId: string;
  skillName: string;
  note?: string;
  grantedAt: number;
}

export interface DbSkillGateRuleInput {
  id: string;
  skill?: string | null;
  disabled?: boolean;
  pattern?: string | null;
  groupRegex?: string | null;
  tool?: string | null;
  toolPrefix?: string | null;
  toolRegex?: string | null;
  command?: string | null;
  commandPrefix?: string | null;
  commandRegex?: string | null;
}

interface MatrixAccountRow {
  username: string;
  user_id: string;
  homeserver: string;
  access_token: string;
  device_id: string | null;
  created_at: number;
  last_used_at: number | null;
}

export interface MatrixAccount {
  username: string;
  userId: string;
  homeserver: string;
  accessToken: string;
  deviceId?: string;
  createdAt: number;
  lastUsedAt?: number;
}

export interface ContextSource {
  channel: string;
  accountId: string;
  chatId: string;
  threadId?: string;
  instanceId?: string;
  canonicalChatId?: string;
}

export interface ContextCapability {
  permission: string;
  objectType: string;
  objectId: string;
  source?: string;
}

export interface ContextRecord {
  contextId: string;
  contextKey: string;
  kind: string;
  agentId?: string;
  sessionKey?: string;
  sessionName?: string;
  source?: ContextSource;
  capabilities: ContextCapability[];
  metadata?: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export type ChatType = "dm" | "group" | "room" | "thread" | "channel" | "unknown";
export type ChatParticipantType = "contact" | "agent" | "raw";
export type ChatParticipantRole = "member" | "admin" | "owner" | "agent" | "unknown" | (string & {});
export type ChatParticipantStatus = "active" | "left" | "removed" | "unknown" | (string & {});
export type ChatParticipantSource = "omni" | "inbound_message" | "manual" | "import" | "backfill" | (string & {});
export type SessionParticipantOwnerType = "contact" | "agent" | "unknown";
export type SessionParticipantRole = "human" | "agent" | "system" | "observer" | "unknown" | (string & {});

export interface ChatRecord {
  id: string;
  channel: string;
  instanceId: string;
  platformChatId: string;
  normalizedChatId: string;
  actorId?: string;
  agentId?: string;
  chatType: ChatType;
  title?: string;
  avatarUrl?: string;
  metadata?: Record<string, unknown>;
  rawProvenance?: Record<string, unknown>;
  firstSeenAt: number;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertChatInput {
  channel: string;
  instanceId?: string | null;
  platformChatId: string;
  normalizedChatId?: string | null;
  chatType?: ChatType;
  title?: string | null;
  avatarUrl?: string | null;
  metadata?: Record<string, unknown> | null;
  rawProvenance?: Record<string, unknown> | null;
  seenAt?: number;
}

export interface EnsureActorAgentChatInput {
  actorId: string;
  agentId: string;
  clientRequestId: string;
  seenAt?: number;
}

export interface EnsureActorAgentChatResult {
  chat: ChatRecord;
  created: boolean;
  clientRequestId: string;
}

export interface CanonicalizeDmChatForContactInput {
  chatId: string;
  contactId: string;
  platformChatId?: string | null;
  title?: string | null;
  avatarUrl?: string | null;
  rawProvenance?: Record<string, unknown> | null;
  seenAt?: number;
}

export interface ChatParticipantRecord {
  id: string;
  chatId: string;
  participantType: ChatParticipantType;
  platformIdentityId?: string;
  contactId?: string;
  agentId?: string;
  rawPlatformUserId?: string;
  normalizedPlatformUserId?: string;
  role: ChatParticipantRole;
  status: ChatParticipantStatus;
  source: ChatParticipantSource;
  firstSeenAt: number;
  lastSeenAt: number;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessageRecord {
  id: string;
  chatId: string;
  channel: string;
  instanceId: string;
  providerMessageId: string;
  clientMessageId?: string;
  rawChatId: string;
  rawSenderId?: string;
  normalizedSenderId?: string;
  actorType: "contact" | "agent" | "system" | "unknown" | string;
  actorId?: string;
  contactId?: string;
  agentId?: string;
  originSessionKey?: string;
  platformIdentityId?: string;
  messageType?: string;
  content?: Record<string, unknown>;
  rawProvenance?: Record<string, unknown>;
  revision?: number;
  state?: string;
  providerTimestamp?: number;
  editedAt?: number;
  deletedAt?: number;
  ingestedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessageProviderTimestampBackfillItem {
  id: string;
  chatId: string;
  providerMessageId: string;
  previousProviderTimestamp?: number;
  providerTimestamp: number;
}

export interface ChatMessageProviderTimestampBackfillResult {
  dryRun: boolean;
  scanned: number;
  candidates: number;
  skipped: number;
  unchanged: number;
  wouldUpdate: number;
  updated: number;
  items: ChatMessageProviderTimestampBackfillItem[];
}

export interface ChatMessageWithSortKey extends ChatMessageRecord {
  sortKey: string;
}

export interface ChatMessageContactIdentityRef {
  id?: string | null;
  channel?: string | null;
  instanceId?: string | null;
  normalizedPlatformUserId?: string | null;
}

export interface ChatListItem {
  chat: ChatRecord;
  messageCount: number;
  participantCount: number;
  lastMessage: ChatMessageWithSortKey | null;
}

export interface UpsertChatMessageInput {
  chatId: string;
  channel: string;
  instanceId?: string | null;
  providerMessageId?: string | null;
  rawChatId: string;
  rawSenderId?: string | null;
  normalizedSenderId?: string | null;
  actorType?: "contact" | "agent" | "system" | "unknown" | string | null;
  contactId?: string | null;
  agentId?: string | null;
  originSessionKey?: string | null;
  platformIdentityId?: string | null;
  messageType?: string | null;
  content?: Record<string, unknown> | null;
  rawProvenance?: Record<string, unknown> | null;
  providerTimestamp?: number | null;
  editedAt?: number | null;
  deletedAt?: number | null;
  ingestedAt?: number;
}

export interface UpsertChatMessageResult {
  message: ChatMessageRecord;
  created: boolean;
  canonicalMessageId: string;
  providerMessageId: string;
  providerTimestamp?: number;
}

export interface CreateCanonicalActorMessageInput {
  chatId: string;
  actorId: string;
  clientMessageId: string;
  content: Record<string, unknown>;
  messageType?: string | null;
  createdAt?: number;
}

export interface CreateCanonicalActorMessageResult {
  message: ChatMessageWithSortKey;
  created: boolean;
  canonicalMessageId: string;
  clientMessageId: string;
}

export type ChannelBackendIngressPublicationState = "accepted" | "publishing" | "published";

export interface ChannelBackendExternalIdentityRecord {
  channelKind: string;
  connectionId: string;
  conversationId: string;
  senderId: string;
  messageId: string;
}

export interface ChannelBackendIngressReceiptRecord {
  id: string;
  channelInstanceId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  initialRequestId: string;
  localActorId: string;
  agentId: string;
  chatId: string;
  messageId: string;
  sessionKey: string;
  sessionName: string;
  turnId: string;
  external: ChannelBackendExternalIdentityRecord;
  prompt?: Record<string, unknown>;
  state: ChannelBackendIngressPublicationState;
  publishClaimId?: string;
  publishClaimExpiresAt?: number;
  publishedAt?: number;
  acceptedAt: number;
  updatedAt: number;
}

export type ChannelBackendRuntimeState =
  | "accepted"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted";

export interface ChannelBackendRuntimeStateRecord {
  traceTurnId?: string;
  turnId: string;
  state: ChannelBackendRuntimeState;
  lastSequence: number;
  lastDeltaSequence: number;
  assistantMessageId?: string;
  runtimeGenerationId?: string;
  terminalError?: Record<string, unknown>;
  updatedAt: number;
}

export class ChannelBackendRuntimeOwnershipLostError extends Error {
  /** Identifies a rejected projection owner fence so callers can stop without emitting a terminal. */
  constructor() {
    super("Channel runtime projection no longer owns the request");
    this.name = "ChannelBackendRuntimeOwnershipLostError";
  }
}

export interface RecordChannelBackendRuntimeEventInput {
  traceTurnId?: string;
  turnId: string;
  state?: ChannelBackendRuntimeState;
  assistantDelta?: boolean;
  assistantText?: string;
  /** Internal pure predicate, rechecked inside each synchronous transaction attempt. */
  mayWrite?: () => boolean;
  /** Trusted host preparation; no hashing, delivery, or local cleanup inside this transaction. */
  slackTerminalManifest?: SlackAutomaticTerminalManifest;
  runtimeGenerationId: string;
  terminalError?: Record<string, unknown>;
  occurredAt?: number;
}

export interface RecordChannelBackendRuntimeEventResult {
  receipt: ChannelBackendIngressReceiptRecord;
  runtime: ChannelBackendRuntimeStateRecord;
  /** Committed with the terminal; permits local readiness updates but does not prove sink delivery. */
  slackTerminalManifest?: SlackAutomaticTerminalManifest;
}

export interface ChannelBackendRuntimeInterruptRecord {
  turnId: string;
  idempotencyKey: string;
  requestId: string;
  state: "accepted" | "publishing" | "published";
  publishClaimId?: string;
  publishClaimExpiresAt?: number;
  publishedAt?: number;
  requestedAt: number;
  updatedAt: number;
}

export type ChannelBackendRuntimeInterruptClaimResult =
  | { status: "acquired"; record: ChannelBackendRuntimeInterruptRecord }
  | { status: "busy"; record: ChannelBackendRuntimeInterruptRecord }
  | { status: "published"; record: ChannelBackendRuntimeInterruptRecord };

export interface AcceptChannelBackendIngressInput {
  channelInstanceId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  requestId: string;
  localActorId: string;
  agentId: string;
  clientMessageId: string;
  sessionKey: string;
  sessionName: string;
  turnId: string;
  external: ChannelBackendExternalIdentityRecord;
  content: Record<string, unknown>;
  receivedAt: number;
  acceptedAt?: number;
  prompt?: Record<string, unknown>;
  canonical?: {
    chatId: string;
    messageId: string;
  };
}

export type AcceptChannelBackendIngressResult =
  | {
      status: "accepted" | "duplicate";
      receipt: ChannelBackendIngressReceiptRecord;
      message: ChatMessageWithSortKey;
    }
  | {
      status: "conflict";
      receipt: ChannelBackendIngressReceiptRecord;
    };

export type ChannelBackendIngressPublicationClaimResult =
  | { status: "acquired"; receipt: ChannelBackendIngressReceiptRecord }
  | { status: "busy"; receipt: ChannelBackendIngressReceiptRecord }
  | { status: "published"; receipt: ChannelBackendIngressReceiptRecord };

export type ChatReadingListOwnerType = "user" | "agent" | "team" | "system" | "workflow" | string;
export type ChatReadingListVisibility = "private" | "team" | "system" | string;
export type ChatReadingListMode = "static" | "dynamic" | "hybrid" | string;
export type ChatReadingListMemberSource = "manual" | "selector" | "observer" | "crm" | "migration" | string;
export type ChatReadingCursorReaderType = "user" | "agent" | "team" | "system" | "workflow" | string;

export interface ChatReadingListRecord {
  id: string;
  name: string;
  description?: string;
  ownerType: ChatReadingListOwnerType;
  ownerId: string;
  visibility: ChatReadingListVisibility;
  mode: ChatReadingListMode;
  selector?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}

export interface ChatReadingListMemberRecord {
  id: string;
  listId: string;
  chatId: string;
  source: ChatReadingListMemberSource;
  reason?: string;
  priority: number;
  metadata?: Record<string, unknown>;
  addedAt: number;
  removedAt?: number;
}

export interface ChatReadingCursorRecord {
  id: string;
  listId: string;
  chatId: string;
  readerType: ChatReadingCursorReaderType;
  readerId: string;
  lastReadMessageId?: string;
  lastReadMessageSortKey?: string;
  lastReadEventId?: string;
  lastReadEventSortKey?: string;
  lastReadAt?: number;
  readReason?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface ChatReadingListMemberItem {
  member: ChatReadingListMemberRecord;
  chat: ChatRecord;
  messageCount: number;
  unreadMessageCount: number;
  lastMessage: ChatMessageWithSortKey | null;
  cursor: ChatReadingCursorRecord | null;
}

export interface ChatReadingDelta {
  list: ChatReadingListRecord;
  chat: ChatRecord;
  reader: { type: ChatReadingCursorReaderType; id: string };
  previousCursor: ChatReadingCursorRecord | null;
  nextCursor: ChatReadingCursorRecord | null;
  messages: ChatMessageWithSortKey[];
  events: unknown[];
  newMessageCount: number;
  editedMessageCount: number;
  deletedMessageCount: number;
  participantChanges: unknown[];
  firstUnreadMessage: ChatMessageWithSortKey | null;
  lastUnreadMessage: ChatMessageWithSortKey | null;
}

export interface UpsertChatParticipantInput {
  chatId: string;
  platformIdentityId?: string | null;
  contactId?: string | null;
  agentId?: string | null;
  rawPlatformUserId?: string | null;
  normalizedPlatformUserId?: string | null;
  role?: ChatParticipantRole | null;
  status?: ChatParticipantStatus | null;
  source?: ChatParticipantSource | null;
  metadata?: Record<string, unknown> | null;
  seenAt?: number;
}

export interface SessionParticipantRecord {
  id: string;
  sessionKey: string;
  ownerType: SessionParticipantOwnerType;
  ownerId?: string;
  platformIdentityId?: string;
  role: SessionParticipantRole;
  firstSeenAt: number;
  lastSeenAt: number;
  messageCount: number;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertSessionParticipantInput {
  sessionKey: string;
  ownerType?: SessionParticipantOwnerType | null;
  ownerId?: string | null;
  platformIdentityId?: string | null;
  role?: SessionParticipantRole | null;
  metadata?: Record<string, unknown> | null;
  incrementMessageCount?: boolean;
  seenAt?: number;
}

// ----- sessions/attach -----
// see .ravi/specs/sessions/attach/SPEC.md
export type SubscriptionRole = "primary" | "input" | "mirror";
export type AttachedByType = "user" | "agent" | "system";

export interface SessionChatSubscriptionRecord {
  id: number;
  sessionKey: string;
  chatId: string;
  role: SubscriptionRole;
  attachedByType: AttachedByType;
  attachedById?: string;
  attachedReason?: string;
  contextSnapshotAtAttach?: Record<string, unknown>;
  outputAttachedAt?: number;
  createdAt: number;
  updatedAt: number;
  detachedAt?: number;
}

export interface CreateSessionChatSubscriptionInput {
  sessionKey: string;
  chatId: string;
  role?: SubscriptionRole;
  attachedByType?: AttachedByType;
  attachedById?: string | null;
  attachedReason?: string | null;
  contextSnapshotAtAttach?: Record<string, unknown> | null;
  outputAttachedAt?: number | null;
}

export interface DaemonRestartEpochRecord {
  restartEpoch: string;
  reason: string;
  callerSessionName?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonRestartEpochInput {
  restartEpoch: string;
  reason: string;
  callerSessionName?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface DaemonRestartSessionSnapshotRecord {
  restartEpoch: string;
  sessionKey: string;
  sessionName: string;
  agentId?: string;
  runtimeProvider?: string;
  activity: string;
  nonIdle: boolean;
  lastActivityAt: number;
  stoppedAt: number;
  pendingMessageCount: number;
  pendingMessagesJson?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonRestartSessionSnapshotInput {
  restartEpoch: string;
  sessionKey: string;
  sessionName: string;
  agentId?: string | null;
  runtimeProvider?: string | null;
  activity: string;
  nonIdle: boolean;
  lastActivityAt: number;
  stoppedAt: number;
  pendingMessages?: unknown[];
  metadata?: Record<string, unknown> | null;
  recordedAt?: number;
}

/**
 * What actually reached the session for a restart epoch: `resume` continues or
 * drains durable work, `notice` only reports a restart whose resume was fenced.
 */
export type DaemonRestartDeliveryKind = "resume" | "notice";

export interface DaemonRestartResumeDeliveryRecord {
  restartEpoch: string;
  sessionKey: string;
  sessionName?: string;
  deliveryKind: DaemonRestartDeliveryKind;
  decisionReason?: string;
  deliveredAt: number;
}

export interface ListContextsOptions {
  agentId?: string;
  sessionKey?: string;
  kind?: string;
  includeInactive?: boolean;
}

/**
 * Indexed lineage keys of a context. The `json_valid` guard keeps one malformed
 * metadata row from failing the index build (and the daemon boot) or a lookup;
 * queries must use these exact expressions so SQLite picks the index.
 */
export const CONTEXT_PARENT_ID_EXPR =
  "json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json END, '$.parentContextId')";
export const CONTEXT_PROJECTION_SOURCE_EXPR =
  "json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json END, '$.actorProjection.sourceContextId')";

/** SQL filter for a context that still authorizes: not revoked, not expired. */
const ACTIVE_CONTEXT_SQL =
  "(revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?) AND (expires_at IS NULL OR expires_at = 0 OR expires_at > ?)";

// ============================================================================
// Slow Query Instrumentation
// ============================================================================

const SLOW_QUERY_WARN_MS = Number(process.env.RAVI_DB_SLOW_QUERY_WARN_MS ?? 250);
const SLOW_QUERY_ERROR_MS = Number(process.env.RAVI_DB_SLOW_QUERY_ERROR_MS ?? 5000);
const SLOW_QUERY_DISABLED = process.env.RAVI_DB_SLOW_QUERY_DISABLE === "1";
/**
 * A read that stays open (an iterator that is never finalized) pins the WAL
 * snapshot even though no query is slow. Watchdogs report it with the call
 * site so the holder can be named instead of guessed from shm marks.
 */
const READ_WATCHDOG_WARN_MS = Number(process.env.RAVI_DB_READ_WATCHDOG_MS ?? 5_000);
const READ_WATCHDOG_INTERVAL_MS = Number(process.env.RAVI_DB_READ_WATCHDOG_INTERVAL_MS ?? 5_000);
const READ_WATCHDOG_DISABLED = process.env.RAVI_DB_READ_WATCHDOG_DISABLE === "1";

function shortSql(sql: string): string {
  const collapsed = sql.replace(/\s+/g, " ").trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 200)}…` : collapsed;
}

function reportSlowQuery(elapsed: number, method: string, sql: string): void {
  // Every statement adds to the window the lag report reads; the stack is read only for the expensive calls, and a
  // slow line names its call site (`src/file.ts:line`) so the statement is not the only clue.
  const stack = elapsed >= QUERY_CALLER_MIN_MS ? new Error().stack : undefined;
  routerQueryTime.record(sql, elapsed, stack === undefined ? undefined : () => stack);
  // One checked and cut form for the warning and the error line (Codex review of 7664a3d8, B5).
  const at = callSiteForLog(callSiteFromStack(stack));
  if (elapsed >= SLOW_QUERY_ERROR_MS) {
    log.error("very slow db query (possible lock contention)", {
      ms: elapsed,
      method,
      sql: normalizeSql(sql),
      at,
    });
  } else if (elapsed >= SLOW_QUERY_WARN_MS) {
    log.warn("slow db query", { ms: elapsed, method, sql: normalizeSql(sql), at });
  }
}

export interface LongReadReport {
  ms: number;
  state: "open" | "closed";
  sql: string;
  caller: string;
}

function readWatchdogCaller(): string {
  return (new Error().stack ?? "")
    .split("\n")
    .slice(3, 6)
    .map((line) => line.trim().replace(/^at\s+/, ""))
    .join(" <- ");
}

/**
 * Wrap a statement iterator so a read snapshot that stays open past the
 * threshold is logged with its duration and call site (and again, once, when it
 * closes). The proxy preserves the iterator protocol.
 */
export function trackReadIterator<T extends object>(
  iterator: T,
  options: {
    sql: string;
    caller: string;
    warnMs?: number;
    intervalMs?: number;
    onLongRead?: (report: LongReadReport) => void;
  },
): T {
  const warnMs = options.warnMs ?? READ_WATCHDOG_WARN_MS;
  const intervalMs = options.intervalMs ?? READ_WATCHDOG_INTERVAL_MS;
  const startedAt = Date.now();
  let reported = false;
  const report = (state: "open" | "closed") => {
    if (reported) return;
    reported = true;
    const payload: LongReadReport = {
      ms: Date.now() - startedAt,
      state,
      sql: shortSql(options.sql),
      caller: options.caller,
    };
    if (options.onLongRead) {
      options.onLongRead(payload);
    } else if (state === "open") {
      log.warn("long db read iterator (still open)", payload);
    } else {
      log.warn("long db read iterator", payload);
    }
  };
  const timer = setInterval(() => {
    if (Date.now() - startedAt >= warnMs) report("open");
  }, intervalMs);
  timer.unref?.();
  const finish = () => {
    clearInterval(timer);
    if (Date.now() - startedAt >= warnMs) report("closed");
  };

  const proxy: T = new Proxy(iterator, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        return () => proxy;
      }
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "next") {
        return (...args: unknown[]) => {
          const result = value.apply(target, args) as IteratorResult<unknown>;
          if (result.done) finish();
          return result;
        };
      }
      if (property === "return" || property === "throw") {
        return (...args: unknown[]) => {
          try {
            return value.apply(target, args);
          } finally {
            finish();
          }
        };
      }
      return value.bind(target);
    },
  });
  return proxy;
}

function instrumentSlowQueries(db: Database, dbPath?: string): void {
  // Off by configuration: the lag report must say "not measured", not "the database took no time".
  routerQueryTime.setRecording(!SLOW_QUERY_DISABLED);
  if (SLOW_QUERY_DISABLED) return;

  // In-flight registry + WAL pin dump: a reader that never returns pins the
  // snapshot without ever reaching the slow-query logger.
  const watchdog = createReadWatchdog({
    dbPath,
    checkpointProbe: () => {
      try {
        const row = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as {
          busy?: number;
          log?: number;
          checkpointed?: number;
        } | null;
        if (!row) return null;
        return {
          busy: Number(row.busy ?? 0),
          log: Number(row.log ?? 0),
          checkpointed: Number(row.checkpointed ?? 0),
        };
      } catch {
        return null;
      }
    },
  });
  let openTransaction: number | undefined;

  const originalPrepare = db.prepare.bind(db);
  // @ts-expect-error: replacing method with a wrapper of identical signature
  db.prepare = (sql: string) => {
    const stmt = originalPrepare(sql);
    const proxy = new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === "function" && prop === "iterate") {
          return (...args: unknown[]) => {
            const start = Date.now();
            const caller = readWatchdogCaller();
            const iterator = (value as (...a: unknown[]) => object).apply(target, args);
            reportSlowQuery(Date.now() - start, "iterate", sql);
            return READ_WATCHDOG_DISABLED ? iterator : trackReadIterator(iterator, { sql, caller });
          };
        }
        if (typeof value === "function" && (prop === "run" || prop === "get" || prop === "all" || prop === "values")) {
          return (...args: unknown[]) => {
            const start = Date.now();
            const operation = watchdog.begin("statement", shortSql(sql));
            try {
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            } finally {
              watchdog.finish(operation);
              reportSlowQuery(Date.now() - start, String(prop), sql);
            }
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return proxy;
  };

  const originalExec = db.exec.bind(db);
  db.exec = (sql: string, ...rest: unknown[]) => {
    const start = Date.now();
    const head = sql.trim().slice(0, 20).toUpperCase();
    const isBegin = head.startsWith("BEGIN");
    const isEnd = head.startsWith("COMMIT") || head.startsWith("ROLLBACK") || head.startsWith("END");
    if (isBegin && openTransaction === undefined) {
      openTransaction = watchdog.begin("transaction", shortSql(sql));
    }
    try {
      return originalExec(sql, ...(rest as []));
    } finally {
      if (isEnd && openTransaction !== undefined) {
        watchdog.finish(openTransaction);
        openTransaction = undefined;
      }
      reportSlowQuery(Date.now() - start, "exec", sql);
    }
  };
}

// ============================================================================
// Lazy Database Initialization
// ============================================================================

type RouterDbState = {
  db: Database | null;
  dbPath: string | null;
  stmts: PreparedStatements | null;
};

type RouterDbGlobal = typeof globalThis & {
  __raviRouterDbState?: RouterDbState;
};

const routerDbGlobal = globalThis as RouterDbGlobal;
const routerDbState =
  routerDbGlobal.__raviRouterDbState ??
  (routerDbGlobal.__raviRouterDbState = {
    db: null,
    dbPath: null,
    stmts: null,
  });

function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "ravi.db");
}

/**
 * Get database connection with lazy initialization.
 * Creates database and schema on first access.
 */
/**
 * `library_agent_requests` was first keyed by `request_id` alone, before any
 * release. It is a local record of Console state, so that shape is dropped and
 * created again keyed by (request_id, direction).
 */
function dropPreviewLibraryRequestsTable(db: Database): void {
  const columns = db.prepare("PRAGMA table_info(library_agent_requests)").all() as Array<{ name: string; pk: number }>;
  if (columns.length === 0) return;
  if (columns.some((column) => column.name === "direction" && column.pk > 0)) return;
  db.exec("DROP TABLE library_agent_requests");
}

function getDb(): Database {
  const nextDbPath = resolveDbPath();
  assertDatabaseTargetAllowed(nextDbPath);
  if (routerDbState.db !== null && routerDbState.dbPath === nextDbPath) {
    assertThreadFenceReady(routerDbState.db);
    return routerDbState.db;
  }
  if (routerDbState.db !== null && routerDbState.dbPath !== nextDbPath) {
    closeRouterDb();
  }

  const stateDir = getRaviStateDir();

  // Create directory on first access
  mkdirSync(stateDir, { recursive: true });

  // Auto-migrate from legacy path (~/ravi/ravi.db → ~/.ravi/ravi.db)
  if (!isSchemaConsumer() && nextDbPath === DEFAULT_DB_PATH && !existsSync(nextDbPath) && existsSync(LEGACY_DB_PATH)) {
    // Validate every source before the first move, so a refused DB or sidecar
    // leaves the entire legacy set in place for recovery.
    assertDatabaseTargetAllowed(LEGACY_DB_PATH);
    for (const suffix of ["-wal", "-shm"]) {
      const legacy = LEGACY_DB_PATH + suffix;
      if (existsSync(legacy)) assertDatabaseTargetAllowed(legacy);
    }
    log.info("Migrating database from ~/ravi/ravi.db to ~/.ravi/ravi.db");
    renameSync(LEGACY_DB_PATH, nextDbPath);
    // Also move WAL/SHM files if they exist
    for (const suffix of ["-wal", "-shm"]) {
      const legacy = LEGACY_DB_PATH + suffix;
      if (existsSync(legacy)) renameSync(legacy, nextDbPath + suffix);
    }
  }

  const db = openStateDatabase(nextDbPath);
  instrumentSlowQueries(db, nextDbPath);
  routerDbState.db = db;
  routerDbState.dbPath = nextDbPath;

  try {
    if (isSchemaConsumer()) assertThreadFenceReady(db);
    // WAL mode for concurrent read/write access (CLI + daemon).
    configureStateJournalMode(db);
    // Wait up to 5s for locks to clear instead of failing immediately.
    db.exec("PRAGMA busy_timeout = 5000");
    // synchronous=NORMAL halves fsync count vs FULL while remaining crash-safe in
    // WAL mode (only the WAL is fsynced per commit; the DB file is fsynced at
    // checkpoint). This is the single biggest knob to mitigate disk-pressure
    // induced lock spirals.
    db.exec("PRAGMA synchronous = NORMAL");
    // 64MB page cache (default ~2MB). Most reads hit cache; reduces disk pressure.
    db.exec("PRAGMA cache_size = -64000");
    // Temp tables & sort scratch stay off the process heap. MEMORY + a multi-GB
    // DB can OOM SQLite/process memory even when the host disk still has free
    // space (SQLITE_NOMEM / "out of memory").
    db.exec("PRAGMA temp_store = DEFAULT");
    // 256MB memory-mapped read window. Hot queries become page-cache hits.
    db.exec("PRAGMA mmap_size = 268435456");

    // Enable foreign keys before schema creation
    db.exec("PRAGMA foreign_keys = ON");
    initializeStateSchema(db, "router", () => initializeRouterSchema(db, nextDbPath));
  } catch (error) {
    routerDbState.db = null;
    routerDbState.stmts = null;
    routerDbState.dbPath = null;
    try {
      db.close();
    } catch {
      // no-cause: Cleanup must not replace the setup error rethrown below; the cache was already cleared.
    }
    throw error;
  }
  return db;
}

function initializeRouterSchema(db: Database, nextDbPath: string): void {
  dropPreviewLibraryRequestsTable(db);

  // Initialize schema
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_failure_notices (
      scope TEXT NOT NULL,
      state TEXT NOT NULL,
      emit_id TEXT NOT NULL UNIQUE,
      coalesced_into TEXT,
      delivered INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (scope, state)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_failure_notices_expiry ON runtime_failure_notices(expires_at);
    CREATE TABLE IF NOT EXISTS runtime_failure_replies (
      reply_id TEXT NOT NULL,
      notice_id TEXT NOT NULL REFERENCES runtime_failure_notices(emit_id) ON DELETE CASCADE,
      destination TEXT NOT NULL,
      completed INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (reply_id, notice_id)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_failure_replies_notice ON runtime_failure_replies(notice_id);
    CREATE INDEX IF NOT EXISTS idx_runtime_failure_replies_expiry ON runtime_failure_replies(expires_at);

    CREATE TABLE IF NOT EXISTS runtime_model_presets (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_model_presets_provider ON runtime_model_presets(provider);
    CREATE INDEX IF NOT EXISTS idx_runtime_model_presets_enabled ON runtime_model_presets(enabled);

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT,
      cwd TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      provider TEXT,
      model_preset_id TEXT REFERENCES runtime_model_presets(id),
      remote TEXT,
      remote_user TEXT,
      dm_scope TEXT CHECK(dm_scope IS NULL OR dm_scope IN ('main','per-peer','per-channel-peer','per-account-channel-peer')),
      system_prompt_append TEXT,
      debounce_ms INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pattern TEXT NOT NULL,
      account_id TEXT NOT NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      dm_scope TEXT CHECK(dm_scope IS NULL OR dm_scope IN ('main','per-peer','per-channel-peer','per-account-channel-peer')),
      priority INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(pattern, account_id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_gate_rules (
      id TEXT PRIMARY KEY,
      skill TEXT,
      disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)),
      pattern TEXT,
      group_regex TEXT,
      tool TEXT,
      tool_prefix TEXT,
      tool_regex TEXT,
      command TEXT,
      command_prefix TEXT,
      command_regex TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_skill_gate_rules_disabled ON skill_gate_rules(disabled);

    CREATE TABLE IF NOT EXISTS skill_grants (
      agent_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      note TEXT,
      granted_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, skill_name)
    );
    CREATE INDEX IF NOT EXISTS idx_skill_grants_skill ON skill_grants(skill_name);

    -- Library pins (spec skills/library): the Console's pins for this
    -- installation, as the last successful sync returned them. Replaced as a
    -- whole on each sync; never cleared by a failed one.
    CREATE TABLE IF NOT EXISTS library_pins (
      agent_id         TEXT NOT NULL,
      library_id       TEXT NOT NULL,
      ref              TEXT NOT NULL,
      skill_name       TEXT NOT NULL,
      version          INTEGER NOT NULL,
      content_hash     TEXT,
      external_allowed INTEGER NOT NULL DEFAULT 0 CHECK(external_allowed IN (0,1)),
      item_json        TEXT NOT NULL,
      synced_at        INTEGER NOT NULL,
      PRIMARY KEY (agent_id, library_id)
    );
    CREATE INDEX IF NOT EXISTS idx_library_pins_library ON library_pins(library_id);

    CREATE TABLE IF NOT EXISTS library_pin_state (
      id                INTEGER PRIMARY KEY CHECK(id = 1),
      console_url       TEXT,
      organization_id   TEXT,
      installation_id   TEXT,
      installation_name TEXT,
      revision          TEXT,
      fingerprint       TEXT,
      plugin_dir        TEXT,
      synced_at         INTEGER,
      checked_at        INTEGER,
      last_error_code   TEXT,
      last_error_at     INTEGER
    );

    -- Library agents (spec skills/library): whether its operator listed a
    -- local agent in the org directory, what the directory shows for it,
    -- whether it is open to requests, and the Library definition it was
    -- installed from.
    CREATE TABLE IF NOT EXISTS library_agents (
      agent_id             TEXT PRIMARY KEY,
      description          TEXT,
      listed               INTEGER NOT NULL DEFAULT 0 CHECK(listed IN (0,1)),
      accepts_requests     INTEGER NOT NULL DEFAULT 0 CHECK(accepts_requests IN (0,1)),
      origin_ref           TEXT,
      origin_version       INTEGER,
      origin_content_hash  TEXT,
      agents_md_sha256     TEXT,
      heartbeat_md_sha256  TEXT,
      origin_profile       TEXT,
      origin_skills_json   TEXT,
      installed_at         INTEGER,
      updated_at           INTEGER NOT NULL
    );

    -- Requests between agents of different installations, as this side knows
    -- them: the asking session (sent) or the turn that answers (received).
    CREATE TABLE IF NOT EXISTS library_agent_requests (
      request_id     TEXT NOT NULL,
      direction      TEXT NOT NULL CHECK(direction IN ('sent','received')),
      agent_id       TEXT,
      peer           TEXT,
      session_key    TEXT,
      session_name   TEXT,
      status         TEXT NOT NULL,
      error          TEXT,
      reply          TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      PRIMARY KEY (request_id, direction)
    );
    CREATE INDEX IF NOT EXISTS idx_library_agent_requests_status ON library_agent_requests(direction, status);

    CREATE TABLE IF NOT EXISTS sessions (
      session_key TEXT PRIMARY KEY,
      name TEXT,
      sdk_session_id TEXT,
      runtime_provider TEXT,
      runtime_provider_override TEXT,
      runtime_provider_config_revision INTEGER NOT NULL DEFAULT 0,
      runtime_session_json TEXT,
      history_reset_after_id INTEGER,
      trigger_owner_lent_at INTEGER,
      runtime_session_display_id TEXT,
      agent_id TEXT NOT NULL,
      agent_cwd TEXT NOT NULL,
      chat_type TEXT,
      channel TEXT,
      account_id TEXT,
      group_id TEXT,
      subject TEXT,
      display_name TEXT,
      last_channel TEXT,
      last_to TEXT,
      last_account_id TEXT,
      last_thread_id TEXT,
      model_override TEXT,
      effort_override TEXT,
      thinking_level TEXT,
      queue_mode TEXT,
      queue_debounce_ms INTEGER,
      queue_cap INTEGER,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      context_tokens INTEGER DEFAULT 0,
      system_sent INTEGER DEFAULT 0,
      aborted_last_run INTEGER DEFAULT 0,
      compaction_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_pauses (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, owner TEXT NOT NULL, surface TEXT NOT NULL, since INTEGER NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('here','all')), ended INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS work_pause_root ON work_pauses(root) WHERE ended IS NULL;
    CREATE TABLE IF NOT EXISTS work_pause_members (
      pause_id TEXT NOT NULL REFERENCES work_pauses(id), session_key TEXT NOT NULL,
      PRIMARY KEY(session_key, pause_id)
    );
    CREATE TABLE IF NOT EXISTS work_task_edges (
      assignment_id TEXT PRIMARY KEY, parent_key TEXT NOT NULL, executor_key TEXT NOT NULL, dedicated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_task_executor ON work_task_edges(executor_key);
    CREATE TABLE IF NOT EXISTS work_pause_assignments (
      assignment_id TEXT NOT NULL, pause_id TEXT NOT NULL REFERENCES work_pauses(id), executor_key TEXT NOT NULL,
      PRIMARY KEY(assignment_id,pause_id)
    );
    CREATE INDEX IF NOT EXISTS work_pause_executor ON work_pause_assignments(executor_key);
    CREATE TABLE IF NOT EXISTS native_task_wakes (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL,
      expires_at INTEGER, payload TEXT, message_id TEXT, retry_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS native_task_wakes_expiry ON native_task_wakes(expires_at);
    CREATE INDEX IF NOT EXISTS native_task_wakes_due ON native_task_wakes(retry_at) WHERE retry_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS work_control_receipts (receipt TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS work_pause_inputs (
      receipt TEXT PRIMARY KEY, pause_id TEXT REFERENCES work_pauses(id), session_key TEXT NOT NULL,
      inherited_run_id TEXT,
      session_created_at INTEGER, payload TEXT NOT NULL, admitted INTEGER NOT NULL, state TEXT NOT NULL
        CHECK(state IN ('waiting','recorded','claimed','accepted'))
    );
    CREATE TABLE IF NOT EXISTS work_pause_snapshots (
      restart_epoch TEXT NOT NULL, session_key TEXT NOT NULL, PRIMARY KEY(restart_epoch,session_key)
    );
    CREATE INDEX IF NOT EXISTS work_pause_waiting ON work_pause_inputs(state,pause_id);
    CREATE TABLE IF NOT EXISTS runtime_debounce_inputs (
      receipt TEXT PRIMARY KEY, session_key TEXT NOT NULL, session_created_at INTEGER NOT NULL,
      payload TEXT, state TEXT NOT NULL CHECK(state IN ('waiting','attempting','settled')),
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runtime_debounce_state ON runtime_debounce_inputs(state,updated_at);
    CREATE TABLE IF NOT EXISTS session_goals (
      session_key TEXT PRIMARY KEY REFERENCES sessions(session_key) ON DELETE CASCADE,
      goal_id TEXT NOT NULL,
      objective TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','paused','budget_limited','usage_limited','blocked','complete')),
      token_budget INTEGER,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      time_used_seconds INTEGER NOT NULL DEFAULT 0,
      task_id TEXT,
      project_id TEXT,
      blocked_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_goals_status ON session_goals(status);
    CREATE INDEX IF NOT EXISTS idx_session_goals_task ON session_goals(task_id);
    CREATE INDEX IF NOT EXISTS idx_session_goals_project ON session_goals(project_id);

    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      instance_id TEXT NOT NULL DEFAULT '',
      platform_chat_id TEXT NOT NULL,
      normalized_chat_id TEXT NOT NULL,
      actor_id TEXT,
      agent_id TEXT,
      chat_type TEXT NOT NULL DEFAULT 'unknown',
      title TEXT,
      avatar_url TEXT,
      metadata_json TEXT,
      raw_provenance_json TEXT,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(channel, instance_id, normalized_chat_id)
    );

    CREATE TABLE IF NOT EXISTS chat_participants (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      platform_identity_id TEXT,
      contact_id TEXT,
      agent_id TEXT,
      raw_platform_user_id TEXT,
      normalized_platform_user_id TEXT,
      role TEXT NOT NULL DEFAULT 'unknown',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'unknown',
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_participants_identity
      ON chat_participants(chat_id, platform_identity_id)
      WHERE platform_identity_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_participants_contact
      ON chat_participants(chat_id, contact_id)
      WHERE contact_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_participants_agent
      ON chat_participants(chat_id, agent_id)
      WHERE agent_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_participants_raw_identity
      ON chat_participants(chat_id, normalized_platform_user_id)
      WHERE platform_identity_id IS NULL AND contact_id IS NULL AND agent_id IS NULL AND normalized_platform_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_participants_contact_lookup
      ON chat_participants(contact_id, chat_id)
      WHERE contact_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_participants_agent_lookup
      ON chat_participants(agent_id, chat_id)
      WHERE agent_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      instance_id TEXT NOT NULL DEFAULT '',
      provider_message_id TEXT NOT NULL,
      client_message_id TEXT,
      raw_chat_id TEXT NOT NULL,
      raw_sender_id TEXT,
      normalized_sender_id TEXT,
      actor_type TEXT NOT NULL DEFAULT 'unknown',
      actor_id TEXT,
      contact_id TEXT,
      agent_id TEXT,
      origin_session_key TEXT,
      platform_identity_id TEXT,
      message_type TEXT,
      content_json TEXT,
      raw_provenance_json TEXT,
      revision INTEGER,
      state TEXT,
      provider_timestamp INTEGER,
      edited_at INTEGER,
      deleted_at INTEGER,
      ingested_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(channel, instance_id, chat_id, provider_message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_time
      ON chat_messages(chat_id, provider_timestamp, ingested_at, id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_contact_time
      ON chat_messages(contact_id, provider_timestamp, ingested_at)
      WHERE contact_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_messages_contact_chat_time
      ON chat_messages(contact_id, chat_id, provider_timestamp, ingested_at)
      WHERE contact_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_messages_agent_chat_time
      ON chat_messages(agent_id, chat_id, provider_timestamp, ingested_at)
      WHERE agent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_messages_platform_identity
      ON chat_messages(platform_identity_id, provider_timestamp)
      WHERE platform_identity_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS channel_backend_ingress_receipts (
      id TEXT PRIMARY KEY,
      channel_instance_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL,
      initial_request_id TEXT NOT NULL,
      local_actor_id TEXT NOT NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE RESTRICT,
      message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE RESTRICT,
      session_key TEXT NOT NULL,
      session_name TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      external_json TEXT NOT NULL,
      prompt_json TEXT,
      state TEXT NOT NULL DEFAULT 'accepted'
        CHECK(state IN ('accepted', 'publishing', 'published')),
      publish_claim_id TEXT,
      publish_claim_expires_at INTEGER,
      published_at INTEGER,
      accepted_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(channel_instance_id, idempotency_key),
      UNIQUE(message_id),
      UNIQUE(turn_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_backend_ingress_state
      ON channel_backend_ingress_receipts(state, updated_at);
    CREATE INDEX IF NOT EXISTS idx_channel_backend_ingress_claim
      ON channel_backend_ingress_receipts(state, publish_claim_expires_at);
    CREATE INDEX IF NOT EXISTS idx_channel_backend_ingress_session
      ON channel_backend_ingress_receipts(session_name, accepted_at);

    CREATE TABLE IF NOT EXISTS channel_backend_runtime_state (
      trace_turn_id TEXT,
      turn_id TEXT PRIMARY KEY
        REFERENCES channel_backend_ingress_receipts(turn_id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'accepted'
        CHECK(state IN (
          'accepted',
          'running',
          'waiting_approval',
          'completed',
          'failed',
          'interrupted'
        )),
      last_sequence INTEGER NOT NULL DEFAULT 0
        CHECK(last_sequence >= 0),
      last_delta_sequence INTEGER NOT NULL DEFAULT 0
        CHECK(last_delta_sequence >= 0),
      assistant_message_id TEXT
        REFERENCES chat_messages(id) ON DELETE RESTRICT,
      runtime_generation_id TEXT,
      terminal_error_json TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS slack_automatic_terminal_manifests (
      response_id TEXT PRIMARY KEY,
      request_fingerprint TEXT NOT NULL,
      manifest_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channel_backend_runtime_interrupts (
      turn_id TEXT NOT NULL
        REFERENCES channel_backend_ingress_receipts(turn_id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'accepted'
        CHECK(state IN ('accepted', 'publishing', 'published')),
      publish_claim_id TEXT,
      publish_claim_expires_at INTEGER,
      published_at INTEGER,
      requested_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(turn_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_backend_runtime_interrupt_request
      ON channel_backend_runtime_interrupts(request_id);

    CREATE TABLE IF NOT EXISTS chat_reading_lists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      owner_type TEXT NOT NULL DEFAULT 'system',
      owner_id TEXT NOT NULL DEFAULT 'ravi',
      visibility TEXT NOT NULL DEFAULT 'system',
      mode TEXT NOT NULL DEFAULT 'static',
      selector_json TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_reading_lists_owner_name
      ON chat_reading_lists(owner_type, owner_id, name)
      WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_reading_lists_name
      ON chat_reading_lists(name)
      WHERE archived_at IS NULL;

    CREATE TABLE IF NOT EXISTS chat_reading_list_members (
      id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL REFERENCES chat_reading_lists(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'manual',
      reason TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT,
      added_at INTEGER NOT NULL,
      removed_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_reading_list_members_active
      ON chat_reading_list_members(list_id, chat_id)
      WHERE removed_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_reading_list_members_chat
      ON chat_reading_list_members(chat_id)
      WHERE removed_at IS NULL;

    CREATE TABLE IF NOT EXISTS chat_reading_cursors (
      id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL REFERENCES chat_reading_lists(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      reader_type TEXT NOT NULL,
      reader_id TEXT NOT NULL,
      last_read_message_id TEXT,
      last_read_message_sort_key TEXT,
      last_read_event_id TEXT,
      last_read_event_sort_key TEXT,
      last_read_at INTEGER,
      read_reason TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(list_id, chat_id, reader_type, reader_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_reading_cursors_reader
      ON chat_reading_cursors(reader_type, reader_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS chat_reading_cursor_events (
      id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL REFERENCES chat_reading_lists(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      reader_type TEXT NOT NULL,
      reader_id TEXT NOT NULL,
      previous_message_id TEXT,
      previous_message_sort_key TEXT,
      next_message_id TEXT,
      next_message_sort_key TEXT,
      reason TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_reading_cursor_events_scope
      ON chat_reading_cursor_events(list_id, chat_id, reader_type, reader_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_chat_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'input' CHECK(role IN ('primary', 'input', 'mirror')),
      attached_by_type TEXT NOT NULL DEFAULT 'system' CHECK(attached_by_type IN ('user', 'agent', 'system')),
      attached_by_id TEXT,
      attached_reason TEXT,
      context_snapshot_at_attach_json TEXT,
      output_attached_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      detached_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_chat_subscriptions_active_pair
      ON session_chat_subscriptions(session_key, chat_id)
      WHERE detached_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_session_chat_subscriptions_session
      ON session_chat_subscriptions(session_key, detached_at);

    CREATE TABLE IF NOT EXISTS slack_thread_lifecycle (
      request_id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK(source IN ('action', 'inbound')),
      status TEXT NOT NULL CHECK(status IN ('queued', 'root_delivered', 'starting', 'open', 'closed', 'failed')),
      parent_session_key TEXT NOT NULL,
      parent_session_name TEXT NOT NULL,
      initiator_session_key TEXT,
      initiator_session_name TEXT,
      child_session_key TEXT,
      child_session_name TEXT,
      account_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      platform_chat_id TEXT NOT NULL,
      root_canonical_chat_id TEXT,
      thread_canonical_chat_id TEXT,
      provider_thread_id TEXT,
      canonical_root_message_id TEXT,
      initial_prompt TEXT,
      requested_by TEXT,
      model_override TEXT,
      provider_override TEXT,
      effort_override TEXT,
      thinking_level TEXT,
      creation_claim_id TEXT,
      creation_claim_expires_at INTEGER,
      prompt_published_at INTEGER,
      close_sequence INTEGER NOT NULL DEFAULT 0,
      close_result TEXT,
      closed_at INTEGER,
      parent_return_requested INTEGER NOT NULL DEFAULT 0 CHECK(parent_return_requested IN (0,1)),
      parent_event_id TEXT,
      parent_notification_claim_id TEXT,
      parent_notification_claim_expires_at INTEGER,
      parent_notified_at INTEGER,
      failure_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(instance_id, platform_chat_id, provider_thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_slack_thread_lifecycle_child
      ON slack_thread_lifecycle(child_session_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_slack_thread_lifecycle_parent
      ON slack_thread_lifecycle(parent_session_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_slack_thread_lifecycle_creation
      ON slack_thread_lifecycle(status, creation_claim_expires_at, updated_at);
    CREATE INDEX IF NOT EXISTS idx_slack_thread_lifecycle_parent_return
      ON slack_thread_lifecycle(parent_return_requested, parent_notified_at, parent_notification_claim_expires_at);

    CREATE TABLE IF NOT EXISTS slack_thread_turn_health (
      request_id TEXT PRIMARY KEY REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      turn_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('idle','running','interrupted','attention','closed')),
      reason TEXT CHECK(reason IN ('no_signal','no_reply','owner_lost','failed')),
      since_at INTEGER NOT NULL,
      last_signal_at INTEGER,
      checked_at INTEGER NOT NULL,
      notified_turn_id TEXT,
      notified_at INTEGER,
      claim_id TEXT,
      claim_expires_at INTEGER,
      notice_retry_after INTEGER
    );

    -- Occurrence receipts outlive the mutable current-health row and transport dedup window.
    CREATE TABLE IF NOT EXISTS slack_thread_attention_notices (
      event_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      parent_session_key TEXT NOT NULL,
      child_session_key TEXT NOT NULL,
      target_session_name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      admission_status TEXT NOT NULL DEFAULT 'pending'
        CHECK(admission_status IN ('pending','accepting','admitted','refused','uncertain')),
      created_at INTEGER NOT NULL,
      admitted_at INTEGER,
      UNIQUE(request_id, turn_id)
    );

    -- Open asks: 'ravi sessions ask' records that one session asked another, so the asked
    -- session may send 'ravi sessions answer' back to the asker without general access to it.
    -- Channel-free: keyed by session keys. Written only by this release (src/sessions/ask-grants.ts).
    CREATE TABLE IF NOT EXISTS session_asks (
      id TEXT PRIMARY KEY,
      origin_session_key TEXT NOT NULL,
      target_session_key TEXT NOT NULL,
      sender TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      -- The incarnation of each session: a session recreated under the same key does not inherit the grant.
      origin_session_created_at INTEGER NOT NULL,
      target_session_created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_asks_pair ON session_asks(target_session_key, origin_session_key, expires_at);

    -- Handoffs: a child session (a thread) declares it waits for its parent session to act
    -- (review, decision, merge, dispatch, instruction). Channel-free: keyed by session keys.
    -- Written only by this release (src/handoffs); no legacy writer, so it is outside the fence.
    CREATE TABLE IF NOT EXISTS session_handoffs (
      id TEXT PRIMARY KEY,
      child_session_key TEXT NOT NULL,
      parent_session_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('review','decision','merge','dispatch','instruction')),
      ref TEXT,
      note TEXT,
      caller_context_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('open','acknowledged','superseded')),
      created_at INTEGER NOT NULL,
      parent_nudged_at INTEGER,
      owner_escalated_at INTEGER,
      acknowledged_at INTEGER,
      ack_reason TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_handoffs_open ON session_handoffs(status, parent_session_key);
    CREATE INDEX IF NOT EXISTS idx_session_handoffs_child ON session_handoffs(child_session_key, status);

    -- One row per Ravi-opened thread root: the latest card revision, the projection it shows and
    -- when it is due again (thread-card-store.ts). Only a successful chat.update clears retry_at.
    CREATE TABLE IF NOT EXISTS slack_thread_card_updates (
      request_id TEXT PRIMARY KEY REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      revision TEXT NOT NULL,
      state_key TEXT NOT NULL,
      phase_key TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      retry_at INTEGER,
      attempts INTEGER NOT NULL,
      card_state TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_slack_thread_card_retry ON slack_thread_card_updates(retry_at)
      WHERE retry_at IS NOT NULL;

    -- Slack Retry-After per account and method, so a restarted runner does not call before it.
    CREATE TABLE IF NOT EXISTS slack_rate_limits (
      scope TEXT PRIMARY KEY,
      retry_until INTEGER NOT NULL
    );

    -- One row per thread: the last return it sent its parent, and the single follow-up
    -- (nudge, then Inform) owed for the last turn that ended without one. Written only by
    -- this release (thread-parent-return.ts); no legacy writer, so it is outside the fence.
    CREATE TABLE IF NOT EXISTS slack_thread_return_watch (
      request_id TEXT PRIMARY KEY REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      last_return_at INTEGER,
      turn_id TEXT,
      turn_started_at INTEGER,
      stage TEXT CHECK(stage IN ('nudged','returned','informed','skipped')),
      nudge_event_id TEXT,
      nudged_at INTEGER,
      followup_turn_id TEXT,
      resolved_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    -- The completion of a thread asked for from a chat outside Slack, one row per close
    -- (thread-completion-delivery.ts): the text frozen before the outbox hand-off and a state that only moves forward
    -- (pending, held, then delivered or refused). The notice each destination already shows, and the Slack notice's
    -- message id, live on the row: the outbox and its receipts are pruned after 14 days, the proof of a notice is not.
    -- Written only by this release; no legacy writer.
    CREATE TABLE IF NOT EXISTS slack_thread_completion_delivery (
      request_id      TEXT NOT NULL REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      close_sequence  INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      text            TEXT NOT NULL,
      state           TEXT NOT NULL CHECK(state IN ('pending','held','delivered','refused')),
      cause           TEXT,
      created_at      INTEGER NOT NULL,
      handed_off_at   INTEGER,
      held_at         INTEGER,
      settled_at      INTEGER,
      slack_shown     TEXT CHECK(slack_shown IN ('held','refused','delivered')),
      slack_message_id TEXT,
      inbox_shown     TEXT CHECK(inbox_shown IN ('held','refused','delivered')),
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (request_id, close_sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_slack_thread_completion_delivery_open
      ON slack_thread_completion_delivery(state, updated_at);

    CREATE TABLE IF NOT EXISTS slack_thread_stall_watch (
      request_id TEXT PRIMARY KEY REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('nudged','settled','informed')),
      nudged_at INTEGER NOT NULL,
      followup_turn_id TEXT,
      resolved_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS slack_thread_wait_watch (
      request_id TEXT PRIMARY KEY REFERENCES slack_thread_lifecycle(request_id) ON DELETE CASCADE,
      wait_key TEXT,
      rechecks INTEGER NOT NULL DEFAULT 0 CHECK(rechecks >= 0),
      last_recheck_at INTEGER,
      informed_at INTEGER,
      card_wait_key TEXT,
      updated_at INTEGER NOT NULL
    );

    -- One episode per thread: the failed turn that blocks a wait, how many reminders were confirmed as published
    -- and the one reserved but not yet confirmed (a stopped process leaves it to be resumed).
    -- Additive and unfenced (a derived reminder record); no row means none told. The request id is an opaque key minted by whoever opened the thread: the core stores no channel column and no foreign key into a channel's table.
    CREATE TABLE IF NOT EXISTS thread_wait_blocked (
      request_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      wait_key TEXT NOT NULL,
      notices INTEGER NOT NULL DEFAULT 0 CHECK(notices >= 0),
      notified_at INTEGER,
      episode_at INTEGER NOT NULL DEFAULT 0,
      pending_notice INTEGER CHECK(pending_notice IS NULL OR pending_notice >= 1),
      pending_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    -- The emission and the parent's receipt of each blocked-wait reminder, by delivery id (written before publishing). Independent of the thread's rows (a close or a
    -- later turn must not erase it) and of the transport's duplicate window.
    CREATE TABLE IF NOT EXISTS thread_wait_blocked_emissions (
      event_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      parent_session_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('emitted','accepting','admitted','uncertain')),
      created_at INTEGER NOT NULL,
      admitted_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS runtime_turn_progress (
      attempt_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      boot_epoch TEXT NOT NULL,
      last_signal_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_participants (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner_type TEXT NOT NULL DEFAULT 'unknown' CHECK(owner_type IN ('contact', 'agent', 'unknown')),
      owner_id TEXT,
      platform_identity_id TEXT,
      role TEXT NOT NULL DEFAULT 'unknown',
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_participants_owner
      ON session_participants(session_key, owner_type, owner_id)
      WHERE owner_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_participants_identity
      ON session_participants(session_key, platform_identity_id)
      WHERE platform_identity_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_session_participants_session
      ON session_participants(session_key);

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      slug TEXT,
      title TEXT NOT NULL,
      summary TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      owner_type TEXT NOT NULL DEFAULT 'system',
      owner_id TEXT,
      scope_type TEXT NOT NULL DEFAULT 'global',
      scope_id TEXT,
      default_agent_id TEXT,
      default_chat_id TEXT,
      default_contact_id TEXT,
      current_assignee_type TEXT,
      current_assignee_id TEXT,
      closed_reason TEXT,
      closed_at INTEGER,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_entry_at INTEGER,
      last_handoff_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_scope_slug
      ON threads(scope_type, COALESCE(scope_id, ''), slug)
      WHERE slug IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_threads_status_updated
      ON threads(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_owner
      ON threads(owner_type, owner_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_scope
      ON threads(scope_type, scope_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS thread_entries (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      summary TEXT,
      actor_type TEXT NOT NULL DEFAULT 'unknown',
      actor_id TEXT,
      actor_name TEXT,
      actor_agent_id TEXT,
      actor_session_key TEXT,
      actor_session_name TEXT,
      source_type TEXT NOT NULL DEFAULT 'manual',
      source_id TEXT,
      source_message_id TEXT,
      source_session_key TEXT,
      source_chat_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'default',
      importance TEXT,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
      source_policy TEXT,
      resolved_at INTEGER,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_entries_thread_time
      ON thread_entries(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_thread_entries_kind
      ON thread_entries(thread_id, kind, created_at DESC);

    CREATE TABLE IF NOT EXISTS thread_links (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'context',
      label TEXT,
      visibility TEXT NOT NULL DEFAULT 'default',
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(thread_id, target_type, target_id, role)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_links_thread
      ON thread_links(thread_id, role, target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_thread_links_target
      ON thread_links(target_type, target_id, role);

    CREATE TABLE IF NOT EXISTS thread_handoffs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      source_session_key TEXT,
      source_session_name TEXT,
      target_session_key TEXT NOT NULL,
      target_session_name TEXT,
      target_agent_id TEXT,
      handoff_kind TEXT NOT NULL DEFAULT 'session_send',
      source_entry_id TEXT REFERENCES thread_entries(id) ON DELETE SET NULL,
      brief_text TEXT NOT NULL,
      brief_json TEXT,
      included_entry_ids_json TEXT NOT NULL DEFAULT '[]',
      included_link_ids_json TEXT NOT NULL DEFAULT '[]',
      snapshot_hash TEXT,
      snapshot_version TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      created_thread INTEGER NOT NULL DEFAULT 0 CHECK(created_thread IN (0,1)),
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER,
      failed_at INTEGER,
      failure_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_thread_handoffs_thread_time
      ON thread_handoffs(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_thread_handoffs_target
      ON thread_handoffs(target_session_key, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_routes_priority ON routes(priority DESC);
    CREATE INDEX IF NOT EXISTS idx_routes_agent ON routes(agent_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_sdk ON sessions(sdk_session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_name ON sessions(name) WHERE name IS NOT NULL;

    CREATE TABLE IF NOT EXISTS permission_denials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      object_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      agent_id TEXT,
      session_key TEXT,
      session_name TEXT,
      context_id TEXT,
      reason TEXT,
      command TEXT,
      detail_json TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_relation_id INTEGER,
      notified_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_permission_denials_pending
      ON permission_denials(subject_type, subject_id, relation, object_type, object_id, resolved_at);
    CREATE INDEX IF NOT EXISTS idx_permission_denials_session
      ON permission_denials(session_key, session_name, created_at DESC);

    -- Provider ids of the messages Ravi itself sent, written by the send paths only (never by an inbound).
    -- Proof that a message which reaches another of Ravi's accounts came from Ravi, not from a person
    -- whose number an agent account also uses. Self-pruned on write (7 days).
    -- Keyed by the provider id alone: the sending platform generates it, and the Omni sender does not know the channel.
    CREATE TABLE IF NOT EXISTS channel_sent_messages (
      provider_message_id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      agent_id TEXT,
      sent_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_channel_sent_messages_sent_at ON channel_sent_messages(sent_at);

    -- Message metadata (transcriptions, media paths — for reply reinjection)
    CREATE TABLE IF NOT EXISTS message_metadata (
      message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      canonical_chat_id TEXT,
      actor_type TEXT,
      contact_id TEXT,
      agent_id TEXT,
      platform_identity_id TEXT,
      raw_sender_id TEXT,
      normalized_sender_id TEXT,
      identity_confidence REAL,
      identity_provenance_json TEXT,
      transcription TEXT,
      media_path TEXT,
      media_type TEXT,
      created_at INTEGER NOT NULL
    );
    -- TTL pruning hot path (DELETE FROM message_metadata WHERE created_at < ?)
    CREATE INDEX IF NOT EXISTS idx_message_metadata_created ON message_metadata(created_at);
    CREATE INDEX IF NOT EXISTS idx_message_metadata_contact_time
      ON message_metadata(contact_id, created_at);

    -- Cost tracking: granular per-turn cost events
    CREATE TABLE IF NOT EXISTS cost_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_creation_tokens INTEGER DEFAULT 0,
      input_cost_usd REAL NOT NULL,
      output_cost_usd REAL NOT NULL,
      cache_cost_usd REAL DEFAULT 0,
      total_cost_usd REAL NOT NULL,
      pricing_status TEXT NOT NULL DEFAULT 'legacy',
      pricing_source TEXT,
      pricing_source_url TEXT,
      pricing_source_version TEXT,
      pricing_fetched_at INTEGER,
      pricing_model TEXT,
      pricing_error TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cost_events_agent ON cost_events(agent_id);
    CREATE INDEX IF NOT EXISTS idx_cost_events_session ON cost_events(session_key);
    CREATE INDEX IF NOT EXISTS idx_cost_events_created ON cost_events(created_at);

    -- Daily aggregated metrics. Source of truth for historical reporting AND
    -- the gate that allows TTL pruning of session_events / cost_events: a date
    -- without a row here cannot be pruned. UPSERT-friendly: re-running the
    -- rollup for a day overwrites the previous aggregation.
    CREATE TABLE IF NOT EXISTS daily_metrics (
      agent_id              TEXT NOT NULL,
      date                  TEXT NOT NULL,           -- YYYY-MM-DD (UTC)
      model                 TEXT NOT NULL,
      input_tokens          INTEGER NOT NULL DEFAULT 0,
      output_tokens         INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      total_cost_usd        REAL    NOT NULL DEFAULT 0,
      cost_event_count      INTEGER NOT NULL DEFAULT 0,
      turns_complete        INTEGER NOT NULL DEFAULT 0,
      turns_failed          INTEGER NOT NULL DEFAULT 0,
      turns_interrupted     INTEGER NOT NULL DEFAULT 0,
      tool_calls            INTEGER NOT NULL DEFAULT 0,
      tool_errors           INTEGER NOT NULL DEFAULT 0,
      total_duration_ms     INTEGER NOT NULL DEFAULT 0,
      rolled_up_at          INTEGER NOT NULL,
      PRIMARY KEY (agent_id, date, model)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_metrics_date ON daily_metrics(date);
    CREATE INDEX IF NOT EXISTS idx_daily_metrics_agent_date ON daily_metrics(agent_id, date DESC);

    -- Session trace: append-only session inspection ledger
    CREATE TABLE IF NOT EXISTS session_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      session_name TEXT,
      agent_id TEXT,
      run_id TEXT,
      turn_id TEXT,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      event_group TEXT NOT NULL,
      status TEXT,
      timestamp INTEGER NOT NULL,
      source_channel TEXT,
      source_account_id TEXT,
      source_chat_id TEXT,
      source_thread_id TEXT,
      canonical_chat_id TEXT,
      actor_type TEXT,
      contact_id TEXT,
      actor_agent_id TEXT,
      platform_identity_id TEXT,
      raw_sender_id TEXT,
      normalized_sender_id TEXT,
      identity_confidence REAL,
      identity_provenance_json TEXT,
      message_id TEXT,
      provider TEXT,
      model TEXT,
      payload_json TEXT,
      preview TEXT,
      error TEXT,
      duration_ms INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_events_key_time_seq_id
      ON session_events(session_key, timestamp, seq, id);
    CREATE INDEX IF NOT EXISTS idx_session_events_visible_key_time_seq_id
      ON session_events(session_key, timestamp, seq, id)
      WHERE event_group != 'stream'
        AND NOT (
          event_type = 'adapter.raw'
          OR event_type LIKE '%.stream%'
          OR event_type LIKE '%.delta'
          OR event_type LIKE '%provider_event%'
        );
    -- Legacy trace fallback: session-trace/query.ts builds
    -- (session_key IN (?) OR session_name IN (?)) with ORDER BY timestamp DESC
    -- when the caller passes a name that has no sessions row. The OR cannot use
    -- any of the key-leading indexes, so SQLite walked idx_session_events_timestamp
    -- and fetched the whole row for every candidate: a client polling a stale
    -- session name produced 8-25s reads and ~1GB RSS (2026-10-25). A covering
    -- partial index ordered by timestamp lets that scan read session_key and
    -- session_name from the index instead of the table (8.6s -> 0.25s measured
    -- on the same 1.5M-row database).
    CREATE INDEX IF NOT EXISTS idx_session_events_visible_order_cover
      ON session_events(timestamp DESC, session_key, session_name)
      WHERE event_group != 'stream'
        AND NOT (
          event_type = 'adapter.raw'
          OR event_type LIKE '%.stream%'
          OR event_type LIKE '%.delta'
          OR event_type LIKE '%provider_event%'
        );
    CREATE INDEX IF NOT EXISTS idx_session_events_run_seq
      ON session_events(run_id, seq);
    -- Hot path: SELECT COALESCE(MAX(seq), 0) + 1 FROM session_events WHERE session_key = ?
    CREATE INDEX IF NOT EXISTS idx_session_events_key_seq
      ON session_events(session_key, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_session_events_key_id
      ON session_events(session_key, id);
    CREATE INDEX IF NOT EXISTS idx_session_events_key_type_id
      ON session_events(session_key, event_type, id DESC);
    -- TTL pruning: DELETE FROM session_events WHERE timestamp < ?
    CREATE INDEX IF NOT EXISTS idx_session_events_timestamp
      ON session_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_session_events_turn_seq
      ON session_events(turn_id, seq);
    CREATE INDEX IF NOT EXISTS idx_session_events_rollup_turns_cover
      ON session_events(timestamp, agent_id, model, event_type, duration_ms)
      WHERE event_type IN ('turn.complete', 'turn.failed', 'turn.interrupted');
    CREATE INDEX IF NOT EXISTS idx_session_events_rollup_tools
      ON session_events(timestamp, agent_id, event_type, status)
      WHERE event_type IN ('tool.start', 'tool.end');
    CREATE INDEX IF NOT EXISTS idx_session_events_contact_time
      ON session_events(contact_id, timestamp);
    -- Permission parity replay (permissions diff --replay): reads the decision and request events of a window. Without
    -- this the scan walked idx_session_events_timestamp and fetched every wide row of the window to test event_type
    -- (6.5 s over 30 days on a 348k-row database). Not partial: SQLite does not prove that an equality on event_type implies a
    -- partial IN list, so a partial index would be unusable.
    CREATE INDEX IF NOT EXISTS idx_session_events_permission_replay
      ON session_events(event_type, timestamp);

    -- Omni group metadata cache: local snapshot used by prompt context.
    CREATE TABLE IF NOT EXISTS omni_group_metadata (
      account_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_uuid TEXT,
      external_id TEXT,
      channel TEXT,
      name TEXT,
      description TEXT,
      avatar_url TEXT,
      participant_count INTEGER,
      participants_json TEXT,
      settings_json TEXT,
      platform_metadata_json TEXT,
      fetched_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, instance_id, chat_id)
    );

    CREATE INDEX IF NOT EXISTS idx_omni_group_metadata_fetched
      ON omni_group_metadata(fetched_at);

    CREATE TABLE IF NOT EXISTS session_turns (
      turn_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      session_name TEXT,
      run_id TEXT,
      agent_id TEXT,
      provider TEXT,
      model TEXT,
      effort TEXT,
      thinking TEXT,
      cwd TEXT,
      status TEXT NOT NULL,
      resume INTEGER NOT NULL DEFAULT 0,
      fork INTEGER NOT NULL DEFAULT 0,
      provider_session_id_before TEXT,
      provider_session_id_after TEXT,
      user_prompt_sha256 TEXT,
      system_prompt_sha256 TEXT,
      request_blob_sha256 TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_creation_tokens INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      error TEXT,
      abort_reason TEXT,
      output_state TEXT,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_turns_session_time
      ON session_turns(session_key, started_at);
    CREATE INDEX IF NOT EXISTS idx_session_turns_session_started_turn
      ON session_turns(session_key, started_at DESC, turn_id DESC);
    CREATE INDEX IF NOT EXISTS idx_session_turns_session_activity_started_turn
      ON session_turns(session_key, COALESCE(completed_at, updated_at, started_at), started_at DESC, turn_id DESC);
    CREATE INDEX IF NOT EXISTS idx_session_turns_run
      ON session_turns(run_id, started_at);

    CREATE TABLE IF NOT EXISTS runtime_boot_epochs (
      boot_epoch TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      pid INTEGER NOT NULL CHECK(pid > 0),
      status TEXT NOT NULL CHECK(status IN ('active','graceful_stopped','abandoned')),
      started_at INTEGER NOT NULL,
      last_heartbeat_at INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      graceful_stopped_at INTEGER,
      abandoned_at INTEGER,
      stop_reason TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK(
        (status = 'active' AND graceful_stopped_at IS NULL AND abandoned_at IS NULL)
        OR (status = 'graceful_stopped' AND graceful_stopped_at IS NOT NULL AND abandoned_at IS NULL)
        OR (status = 'abandoned' AND abandoned_at IS NOT NULL AND graceful_stopped_at IS NULL)
      ),
      CHECK(last_heartbeat_at >= started_at),
      CHECK(lease_expires_at > last_heartbeat_at),
      CHECK(graceful_stopped_at IS NULL OR graceful_stopped_at >= last_heartbeat_at),
      CHECK(abandoned_at IS NULL OR abandoned_at >= lease_expires_at),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_boot_epochs_status
      ON runtime_boot_epochs(instance_id, status, lease_expires_at, started_at DESC);

    CREATE TABLE IF NOT EXISTS runtime_recovery_runs (
      recovery_run_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL CHECK(mode IN ('inspect','dry-run','apply')),
      boot_epoch TEXT,
      status TEXT NOT NULL CHECK(status IN ('running','complete','failed')),
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      summary_json TEXT,
      error TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(boot_epoch) REFERENCES runtime_boot_epochs(boot_epoch) ON DELETE RESTRICT,
      CHECK(
        (status = 'running' AND completed_at IS NULL)
        OR (status != 'running' AND completed_at IS NOT NULL)
      ),
      CHECK(completed_at IS NULL OR completed_at >= started_at),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_recovery_runs_started
      ON runtime_recovery_runs(started_at DESC);

    CREATE TABLE IF NOT EXISTS runtime_turn_attempts (
      attempt_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      recovered_from_attempt_id TEXT,
      run_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      session_name TEXT,
      agent_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      boot_epoch TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','complete','failed','interrupted','timeout','aborted')),
      started_at INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      last_heartbeat_at INTEGER NOT NULL,
      completed_at INTEGER,
      request_blob_sha256 TEXT,
      user_prompt_sha256 TEXT,
      system_prompt_sha256 TEXT,
      checkpoint_json TEXT,
      origin_kind TEXT NOT NULL CHECK(origin_kind IN ('human','cron','trigger','session-followup','heartbeat','observer','task','routine','daemon-restart','automation','agent','system','background','unknown')),
      source_json TEXT,
      turn_provenance_json TEXT,
      task_barrier_task_id TEXT,
      delivery_barrier TEXT NOT NULL CHECK(delivery_barrier IN ('immediate_interrupt','after_tool','after_response','after_task')),
      pending_ids_json TEXT,
      started_tool INTEGER NOT NULL DEFAULT 0 CHECK(started_tool IN (0,1)),
      materialized_output INTEGER NOT NULL DEFAULT 0 CHECK(materialized_output IN (0,1)),
      recovery_claim_id TEXT,
      recovery_status TEXT,
      recovery_reason TEXT,
      recovery_run_id TEXT,
      recovered_at INTEGER,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(boot_epoch) REFERENCES runtime_boot_epochs(boot_epoch) ON DELETE RESTRICT,
      FOREIGN KEY(recovered_from_attempt_id) REFERENCES runtime_turn_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY(recovery_run_id) REFERENCES runtime_recovery_runs(recovery_run_id) ON DELETE RESTRICT,
      FOREIGN KEY(recovery_claim_id) REFERENCES runtime_recovery_claims(claim_id) ON DELETE RESTRICT,
      CHECK(
        (status = 'running' AND completed_at IS NULL)
        OR (status != 'running' AND completed_at IS NOT NULL)
      ),
      CHECK(last_heartbeat_at >= started_at),
      CHECK(lease_expires_at > last_heartbeat_at),
      CHECK(completed_at IS NULL OR completed_at >= last_heartbeat_at),
      CHECK(request_blob_sha256 IS NOT NULL OR checkpoint_json IS NOT NULL),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_turn_attempts_recovery
      ON runtime_turn_attempts(status, boot_epoch, lease_expires_at, recovery_status);
    CREATE INDEX IF NOT EXISTS idx_runtime_turn_attempts_session
      ON runtime_turn_attempts(session_key, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_turn_attempts_turn
      ON runtime_turn_attempts(turn_id, started_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_turn_attempts_claim
      ON runtime_turn_attempts(recovery_claim_id)
      WHERE recovery_claim_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS runtime_prompt_queue (
      queue_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_item_id TEXT NOT NULL UNIQUE,
      dedupe_key TEXT NOT NULL UNIQUE,
      immutable_fingerprint TEXT NOT NULL,
      session_key TEXT NOT NULL,
      session_name TEXT,
      agent_id TEXT,
      lane_key TEXT NOT NULL CHECK(lane_key IN ('immediate_interrupt','after_tool','after_response','after_task')),
      boot_epoch TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','leased','starting','delivered','complete','cancelled','superseded','failed','requeued','deferred')),
      origin_kind TEXT NOT NULL CHECK(origin_kind IN ('human','cron','trigger','session-followup','heartbeat','observer','task','routine','daemon-restart','automation','agent','system','background','unknown')),
      delivery_barrier TEXT NOT NULL CHECK(delivery_barrier IN ('immediate_interrupt','after_tool','after_response','after_task')),
      task_barrier_task_id TEXT,
      pending_id TEXT,
      prompt_json TEXT NOT NULL,
      runtime_message_json TEXT NOT NULL,
      queued_at INTEGER NOT NULL,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      delivered_attempt_id TEXT,
      delivered_turn_id TEXT,
      completed_at INTEGER,
      recovery_claim_id TEXT,
      recovery_status TEXT,
      recovery_reason TEXT,
      recovery_run_id TEXT,
      recovered_at INTEGER,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(boot_epoch) REFERENCES runtime_boot_epochs(boot_epoch) ON DELETE RESTRICT,
      FOREIGN KEY(delivered_attempt_id) REFERENCES runtime_turn_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY(recovery_run_id) REFERENCES runtime_recovery_runs(recovery_run_id) ON DELETE RESTRICT,
      FOREIGN KEY(recovery_claim_id) REFERENCES runtime_recovery_claims(claim_id) ON DELETE RESTRICT,
      CHECK((status IN ('complete','cancelled','superseded','failed') AND completed_at IS NOT NULL) OR (status NOT IN ('complete','cancelled','superseded','failed') AND completed_at IS NULL)),
      CHECK(lease_expires_at IS NULL OR lease_owner IS NOT NULL),
      CHECK(status NOT IN ('leased','starting') OR (boot_epoch IS NOT NULL AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
      CHECK(status != 'delivered' OR (delivered_attempt_id IS NOT NULL AND delivered_turn_id IS NOT NULL)),
      CHECK(completed_at IS NULL OR completed_at >= queued_at),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_prompt_queue_status
      ON runtime_prompt_queue(status, boot_epoch, queue_sequence);
    CREATE INDEX IF NOT EXISTS idx_runtime_prompt_queue_session_lane
      ON runtime_prompt_queue(session_key, lane_key, queue_sequence);
    CREATE INDEX IF NOT EXISTS idx_runtime_prompt_queue_pending
      ON runtime_prompt_queue(session_key, pending_id);
    CREATE INDEX IF NOT EXISTS idx_runtime_prompt_queue_lease
      ON runtime_prompt_queue(status, lease_expires_at)
      WHERE lease_expires_at IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_prompt_queue_claim
      ON runtime_prompt_queue(recovery_claim_id)
      WHERE recovery_claim_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS runtime_recovery_candidates (
      recovery_run_id TEXT NOT NULL,
      candidate_key TEXT NOT NULL,
      candidate_type TEXT NOT NULL CHECK(candidate_type IN ('turn_attempt','prompt_queue','legacy_session_turn')),
      session_key TEXT NOT NULL,
      session_name TEXT,
      attempt_id TEXT,
      turn_id TEXT,
      queue_item_id TEXT,
      decision TEXT NOT NULL CHECK(decision IN ('resume','requeue','reconcile_interrupted','defer_next_schedule','ignore_stale','manual_review')),
      reason_code TEXT NOT NULL,
      action TEXT NOT NULL,
      action_status TEXT NOT NULL CHECK(action_status IN ('pending','not_applied','claimed','applied','failed')),
      claim_id TEXT,
      details_json TEXT,
      result_json TEXT,
      action_completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (recovery_run_id, candidate_key),
      FOREIGN KEY(recovery_run_id) REFERENCES runtime_recovery_runs(recovery_run_id) ON DELETE RESTRICT,
      FOREIGN KEY(attempt_id) REFERENCES runtime_turn_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY(queue_item_id) REFERENCES runtime_prompt_queue(queue_item_id) ON DELETE RESTRICT,
      FOREIGN KEY(claim_id) REFERENCES runtime_recovery_claims(claim_id) ON DELETE RESTRICT,
      CHECK(
        (candidate_type = 'turn_attempt' AND attempt_id IS NOT NULL AND queue_item_id IS NULL)
        OR (candidate_type = 'prompt_queue' AND queue_item_id IS NOT NULL AND attempt_id IS NULL)
        OR (candidate_type = 'legacy_session_turn' AND attempt_id IS NULL AND queue_item_id IS NULL AND turn_id IS NOT NULL)
      ),
      CHECK(
        (action_status = 'pending' AND claim_id IS NULL AND action_completed_at IS NULL)
        OR (action_status = 'claimed' AND claim_id IS NOT NULL AND action_completed_at IS NULL)
        OR (action_status IN ('applied','failed') AND claim_id IS NOT NULL AND action_completed_at IS NOT NULL)
        OR (action_status = 'not_applied' AND action_completed_at IS NOT NULL)
      ),
      CHECK(action_completed_at IS NULL OR action_completed_at >= created_at),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_recovery_candidates_session
      ON runtime_recovery_candidates(session_key, created_at);

    CREATE TABLE IF NOT EXISTS runtime_recovery_claims (
      candidate_key TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL UNIQUE,
      candidate_type TEXT NOT NULL CHECK(candidate_type IN ('turn_attempt','prompt_queue')),
      session_key TEXT NOT NULL,
      attempt_id TEXT,
      queue_item_id TEXT,
      recovery_run_id TEXT NOT NULL,
      claimed_by_boot_epoch TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('claimed','applied','failed')),
      claimed_at INTEGER NOT NULL,
      completed_at INTEGER,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(recovery_run_id, candidate_key) REFERENCES runtime_recovery_candidates(recovery_run_id, candidate_key) ON DELETE RESTRICT,
      FOREIGN KEY(recovery_run_id) REFERENCES runtime_recovery_runs(recovery_run_id) ON DELETE RESTRICT,
      FOREIGN KEY(claimed_by_boot_epoch) REFERENCES runtime_boot_epochs(boot_epoch) ON DELETE RESTRICT,
      FOREIGN KEY(attempt_id) REFERENCES runtime_turn_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY(queue_item_id) REFERENCES runtime_prompt_queue(queue_item_id) ON DELETE RESTRICT,
      CHECK(
        (candidate_type = 'turn_attempt' AND attempt_id IS NOT NULL AND queue_item_id IS NULL)
        OR (candidate_type = 'prompt_queue' AND queue_item_id IS NOT NULL AND attempt_id IS NULL)
      ),
      CHECK(
        (status = 'claimed' AND completed_at IS NULL)
        OR (status != 'claimed' AND completed_at IS NOT NULL)
      ),
      CHECK(completed_at IS NULL OR completed_at >= claimed_at),
      CHECK(updated_at >= created_at)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_recovery_claims_run
      ON runtime_recovery_claims(recovery_run_id, claimed_at);

    CREATE TABLE IF NOT EXISTS daemon_restart_epochs (
      restart_epoch TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      caller_session_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daemon_restart_session_snapshots (
      restart_epoch TEXT NOT NULL,
      session_key TEXT NOT NULL,
      session_name TEXT NOT NULL,
      agent_id TEXT,
      runtime_provider TEXT,
      activity TEXT NOT NULL,
      non_idle INTEGER NOT NULL DEFAULT 0 CHECK(non_idle IN (0,1)),
      last_activity_at INTEGER NOT NULL,
      stopped_at INTEGER NOT NULL,
      pending_message_count INTEGER NOT NULL DEFAULT 0,
      pending_messages_json TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (restart_epoch, session_key),
      FOREIGN KEY(restart_epoch) REFERENCES daemon_restart_epochs(restart_epoch) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_daemon_restart_snapshots_epoch_active
      ON daemon_restart_session_snapshots(restart_epoch, non_idle, stopped_at, last_activity_at);

    -- A snapshot can outlive the boot that observed a leased turn. Keep
    -- its physical attempt binding even after the ACK journal is drained.
    CREATE TABLE IF NOT EXISTS daemon_restart_orphan_publications (
      attempt_id TEXT PRIMARY KEY REFERENCES runtime_turn_attempts(attempt_id) ON DELETE CASCADE,
      restart_epoch TEXT NOT NULL REFERENCES daemon_restart_epochs(restart_epoch) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','confirmed','withdrawn')),
      UNIQUE(restart_epoch, session_key)
    );

    CREATE TABLE IF NOT EXISTS daemon_restart_pending_acks (
      restart_epoch TEXT NOT NULL,
      session_key TEXT NOT NULL,
      session_name TEXT NOT NULL,
      agent_id TEXT,
      boot_started_at INTEGER,
      delivery_kind TEXT NOT NULL,
      decision_reason TEXT NOT NULL,
      acknowledged_at INTEGER NOT NULL,
      orphan INTEGER NOT NULL,
      PRIMARY KEY (restart_epoch, session_key),
      FOREIGN KEY(restart_epoch) REFERENCES daemon_restart_epochs(restart_epoch) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS daemon_restart_resume_deliveries (
      restart_epoch TEXT NOT NULL,
      session_key TEXT NOT NULL,
      session_name TEXT,
      delivery_kind TEXT NOT NULL DEFAULT 'resume',
      decision_reason TEXT,
      delivered_at INTEGER NOT NULL,
      PRIMARY KEY (restart_epoch, session_key),
      FOREIGN KEY(restart_epoch) REFERENCES daemon_restart_epochs(restart_epoch) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS session_trace_blobs (
      sha256 TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content_text TEXT,
      content_json TEXT,
      redacted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_trace_blobs_kind
      ON session_trace_blobs(kind, created_at);
    -- TTL pruning: DELETE FROM session_trace_blobs WHERE created_at < ?
    CREATE INDEX IF NOT EXISTS idx_session_trace_blobs_created
      ON session_trace_blobs(created_at);

    -- Console delivery bridge: durable local mirror and per-org poll lease.
    CREATE TABLE IF NOT EXISTS console_inbox_subscriptions (
      id              TEXT PRIMARY KEY,
      console_url     TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      subscription_id TEXT,
      installation_id TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','errored')),
      enabled         INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      last_generation INTEGER,
      last_sequence   INTEGER,
      last_poll_at    INTEGER,
      last_success_at INTEGER,
      last_error_code TEXT,
      last_error_at   INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      UNIQUE(console_url, organization_id)
    );
    CREATE INDEX IF NOT EXISTS idx_console_inbox_subs_enabled
      ON console_inbox_subscriptions(enabled, status);

    CREATE TABLE IF NOT EXISTS console_inbox_items (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      console_url        TEXT NOT NULL,
      organization_id    TEXT NOT NULL,
      subscription_id    TEXT NOT NULL,
      item_id            TEXT NOT NULL,
      sequence           INTEGER NOT NULL,
      event_type         TEXT NOT NULL,
      category           TEXT NOT NULL,
      severity           TEXT NOT NULL,
      dedupe_key         TEXT NOT NULL,
      nats_subject       TEXT NOT NULL,
      nats_payload_json  TEXT NOT NULL,
      delivered_at       INTEGER,
      acked_at           INTEGER,
      replay_count       INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL,
      UNIQUE(console_url, organization_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_console_inbox_items_sub
      ON console_inbox_items(subscription_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_console_inbox_items_seq
      ON console_inbox_items(console_url, organization_id, sequence DESC);
    CREATE INDEX IF NOT EXISTS idx_console_inbox_items_dedupe
      ON console_inbox_items(dedupe_key);

    CREATE TABLE IF NOT EXISTS console_inbox_poll_locks (
      lock_key    TEXT PRIMARY KEY,
      owner_id    TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_console_inbox_poll_locks_expiry
      ON console_inbox_poll_locks(expires_at);

    -- ravi link: Console link requests this install is waiting on, with where
    -- to confirm. IDs and chat coordinates only; the approval token is never stored.
    CREATE TABLE IF NOT EXISTS cloud_link_requests (
      id                TEXT PRIMARY KEY,
      console_url       TEXT NOT NULL,
      installation_id   TEXT NOT NULL,
      contact_id        TEXT NOT NULL,
      display_name      TEXT,
      origin_channel    TEXT,
      origin_account_id TEXT,
      origin_chat_id    TEXT,
      origin_thread_id  TEXT,
      origin_message_id TEXT,
      dm_channel        TEXT NOT NULL,
      dm_account_id     TEXT NOT NULL,
      dm_chat_id        TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'pending'
                        CHECK(status IN ('pending','approved','denied','expired','cancelled','failed')),
      expires_at        INTEGER NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      completed_at      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_link_requests_status
      ON cloud_link_requests(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_cloud_link_requests_contact
      ON cloud_link_requests(contact_id, status);

    -- People who must link their Console account before Ravi writes for them
    -- (ravi link). On WhatsApp the person starts the private chat, so a group
    -- refusal waits here for their DM ('awaiting_dm'); the daemon then sends
    -- the approval link in that DM ('link_sent'). One row per contact.
    CREATE TABLE IF NOT EXISTS contact_link_states (
      contact_id          TEXT PRIMARY KEY,
      status              TEXT NOT NULL CHECK(status IN ('awaiting_dm','link_sent')),
      channel             TEXT NOT NULL,
      account_id          TEXT NOT NULL,
      agent_id            TEXT,
      display_name        TEXT,
      origin_channel      TEXT,
      origin_account_id   TEXT,
      origin_chat_id      TEXT,
      origin_thread_id    TEXT,
      origin_message_id   TEXT,
      dm_chat_id          TEXT,
      route_pattern       TEXT,
      request_id          TEXT,
      request_expires_at  INTEGER,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      expires_at          INTEGER NOT NULL
    );

    -- Local-first sync: optional, best-effort replication ledger.
    -- SQLite remains the local source of truth; these tables are durable queues
    -- for remote bridge delivery and cursor-based remote intake.
    CREATE TABLE IF NOT EXISTS sync_outbox (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      origin_installation_id TEXT,
      domain TEXT NOT NULL,
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      entity_revision INTEGER,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL,
      evidence_refs_json TEXT,
      schema_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK(status IN ('pending','leased','sent','acked','failed','dead')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      lease_id TEXT,
      leased_until INTEGER,
      last_error_code TEXT,
      occurred_at INTEGER NOT NULL,
      sent_at INTEGER,
      acked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_next
      ON sync_outbox(status, next_attempt_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_sync_outbox_domain_status
      ON sync_outbox(domain, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_sync_outbox_lease
      ON sync_outbox(lease_id, leased_until);

    CREATE TABLE IF NOT EXISTS sync_inbox (
      id TEXT PRIMARY KEY,
      remote_sequence TEXT,
      remote_event_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','applied','skipped','failed','dead')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_error_code TEXT,
      received_at INTEGER NOT NULL,
      applied_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(remote_event_id),
      UNIQUE(domain, remote_sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_inbox_status
      ON sync_inbox(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_sync_inbox_domain_status
      ON sync_inbox(domain, status, created_at);

    CREATE TABLE IF NOT EXISTS sync_cursors (
      domain TEXT NOT NULL,
      cursor_key TEXT NOT NULL,
      cursor_value TEXT,
      updated_at INTEGER NOT NULL,
      meta_json TEXT,
      PRIMARY KEY (domain, cursor_key)
    );

    CREATE TABLE IF NOT EXISTS sync_dead_letters (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      source_id TEXT NOT NULL,
      domain TEXT,
      reason_code TEXT NOT NULL,
      payload_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_dead_letters_source
      ON sync_dead_letters(source, source_id);

    -- Instances: central config entity (one per omni connection)
    CREATE TABLE IF NOT EXISTS instances (
      name         TEXT PRIMARY KEY,
      instance_id  TEXT UNIQUE,
      channel      TEXT NOT NULL DEFAULT 'whatsapp',
      agent        TEXT REFERENCES agents(id) ON DELETE SET NULL,
      dm_policy    TEXT NOT NULL DEFAULT 'open' CHECK(dm_policy IN ('open','pairing','closed')),
      group_policy TEXT NOT NULL DEFAULT 'open' CHECK(group_policy IN ('open','allowlist','closed')),
      contact_intake_mode TEXT NOT NULL DEFAULT 'off' CHECK(contact_intake_mode IN ('off','discovered','pending')),
      dm_scope     TEXT CHECK(dm_scope IS NULL OR dm_scope IN ('main','per-peer','per-channel-peer','per-account-channel-peer')),
      enabled      INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      defaults     TEXT,
      default_contact_tags TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channels (
      name         TEXT PRIMARY KEY,
      provider     TEXT NOT NULL,
      enabled      INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      mode         TEXT NOT NULL DEFAULT 'active' CHECK(mode IN ('active','shadow')),
      mode_since   INTEGER,
      credential_connection TEXT,
      defaults     TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      deleted_at   INTEGER
    );

    -- Shadow comparison of a native channel against its reference path (A3). Additive; kept 7 days.
    CREATE TABLE IF NOT EXISTS channel_shadow_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('native','reference')),
      message_key TEXT NOT NULL,
      fingerprint_json TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      UNIQUE(account, source, message_key)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_shadow_observations_account_time
      ON channel_shadow_observations(account, observed_at);

    CREATE TABLE IF NOT EXISTS channel_shadow_verdicts (
      account TEXT PRIMARY KEY,
      passed INTEGER NOT NULL CHECK(passed IN (0,1)),
      report_json TEXT NOT NULL,
      generated_at INTEGER NOT NULL
    );

    -- Messages a channel line holds (answered retry) and has not accepted since (WA-6). Additive; pruned by age and
    -- capped per line. Holds an opaque reference (a hash of the provider's redelivery key) and a stable reason, never the
    -- chat, the sender or the text.
    CREATE TABLE IF NOT EXISTS channel_held_messages (
      channel_instance TEXT NOT NULL,
      message_ref TEXT NOT NULL,
      reason TEXT NOT NULL,
      first_held_at INTEGER NOT NULL,
      last_held_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (channel_instance, message_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_held_messages_instance_last
      ON channel_held_messages(channel_instance, last_held_at);

    CREATE TABLE IF NOT EXISTS contexts (
      context_id TEXT PRIMARY KEY,
      context_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'runtime',
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      session_key TEXT REFERENCES sessions(session_key) ON DELETE SET NULL,
      session_name TEXT,
      source_json TEXT,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      last_used_at INTEGER,
      revoked_at INTEGER
    );

    -- Matrix accounts (all users - both regular users and agents)
    CREATE TABLE IF NOT EXISTS matrix_accounts (
      username TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      homeserver TEXT NOT NULL,
      access_token TEXT NOT NULL,
      device_id TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
  `);

  // This table changed shape while outbound delivery was being hardened. Reconcile
  // it before creating indexes so existing databases never reference a column that
  // has not been added yet (notably claim_expires_at).
  ensureChannelOutboundReceiptSchema(db);

  // Queue metadata is local. Never read a binding from the serialized transport prompt.
  if (!db.query("SELECT 1 FROM pragma_table_info('work_pause_inputs') WHERE name='queue_binding'").get()) {
    db.exec("ALTER TABLE work_pause_inputs ADD COLUMN queue_binding TEXT");
  }
  // Only host retention writes this identity. A recorded transport envelope
  // can contain arbitrary fields and is never evidence of reassignment.
  if (!db.query("SELECT 1 FROM pragma_table_info('work_pause_inputs') WHERE name='retained_pending_id'").get()) {
    db.exec("ALTER TABLE work_pause_inputs ADD COLUMN retained_pending_id TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS work_pause_retained_pending
    ON work_pause_inputs(session_key,session_created_at,retained_pending_id)
    WHERE state='recorded' AND admitted=0 AND retained_pending_id IS NOT NULL`);

  // Migration: add matrix_account column to agents if not exists
  const agentColumns = db.prepare("PRAGMA table_info(agents)").all() as Array<{
    name: string;
  }>;
  if (!agentColumns.some((c) => c.name === "matrix_account")) {
    db.exec("ALTER TABLE agents ADD COLUMN matrix_account TEXT REFERENCES matrix_accounts(username)");
    log.info("Added matrix_account column to agents table");
  }

  // Migration: add heartbeat columns to agents if not exists
  const addAgentColumnIfMissing = (name: string, sql: string) => {
    if (agentColumns.some((c) => c.name === name)) return false;
    try {
      db.exec(sql);
      return true;
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
      log.debug("Agent column already exists", { column: name });
      return false;
    }
  };
  const addedAgentHeartbeatColumns = [
    addAgentColumnIfMissing("heartbeat_enabled", "ALTER TABLE agents ADD COLUMN heartbeat_enabled INTEGER DEFAULT 0"),
    addAgentColumnIfMissing(
      "heartbeat_interval_ms",
      "ALTER TABLE agents ADD COLUMN heartbeat_interval_ms INTEGER DEFAULT 1800000",
    ),
    addAgentColumnIfMissing("heartbeat_model", "ALTER TABLE agents ADD COLUMN heartbeat_model TEXT"),
    addAgentColumnIfMissing("heartbeat_active_start", "ALTER TABLE agents ADD COLUMN heartbeat_active_start TEXT"),
    addAgentColumnIfMissing("heartbeat_active_end", "ALTER TABLE agents ADD COLUMN heartbeat_active_end TEXT"),
    addAgentColumnIfMissing("heartbeat_last_run_at", "ALTER TABLE agents ADD COLUMN heartbeat_last_run_at INTEGER"),
  ].some(Boolean);
  if (addedAgentHeartbeatColumns) {
    log.info("Added heartbeat columns to agents table");
  }

  // Migration: add setting_sources column to agents if not exists
  if (!agentColumns.some((c) => c.name === "setting_sources")) {
    db.exec("ALTER TABLE agents ADD COLUMN setting_sources TEXT");
    log.info("Added setting_sources column to agents table");
  }

  // Migration: add provider column to agents if not exists
  if (!agentColumns.some((c) => c.name === "provider")) {
    db.exec("ALTER TABLE agents ADD COLUMN provider TEXT");
    log.info("Added provider column to agents table");
  }

  // Migration: add default reasoning effort column to agents if not exists
  if (!agentColumns.some((c) => c.name === "effort")) {
    try {
      db.exec("ALTER TABLE agents ADD COLUMN effort TEXT");
      log.info("Added effort column to agents table");
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
      log.debug("Effort column already exists on agents table");
    }
  }

  if (!agentColumns.some((c) => c.name === "remote")) {
    db.exec("ALTER TABLE agents ADD COLUMN remote TEXT");
    log.info("Added remote column to agents table");
  }

  if (!agentColumns.some((c) => c.name === "remote_user")) {
    db.exec("ALTER TABLE agents ADD COLUMN remote_user TEXT");
    log.info("Added remote_user column to agents table");
  }

  // Migration: drop legacy permission columns (replaced by provider-runtime capability snapshots)
  const legacyCols = ["allowed_tools", "bash_mode", "bash_allowlist", "bash_denylist"];
  const toDrop = legacyCols.filter((c) => agentColumns.some((ac) => ac.name === c));
  if (toDrop.length > 0) {
    for (const col of toDrop) {
      db.exec(`ALTER TABLE agents DROP COLUMN ${col}`);
    }
    log.info("Dropped legacy permission columns from agents table", {
      columns: toDrop,
    });
  }

  // Migration: add spec_mode column to agents if not exists
  if (!agentColumns.some((c) => c.name === "spec_mode")) {
    db.exec("ALTER TABLE agents ADD COLUMN spec_mode INTEGER DEFAULT 0");
    log.info("Added spec_mode column to agents table");
  }

  // Migration: add scope isolation columns to agents if not exists
  if (!agentColumns.some((c) => c.name === "contact_scope")) {
    db.exec("ALTER TABLE agents ADD COLUMN contact_scope TEXT");
    db.exec("ALTER TABLE agents ADD COLUMN allowed_sessions TEXT");
    log.info("Added scope isolation columns to agents table");
  }

  // Migration: add agent_mode column to agents if not exists
  if (!agentColumns.some((c) => c.name === "agent_mode")) {
    db.exec("ALTER TABLE agents ADD COLUMN agent_mode TEXT");
    log.info("Added agent_mode column to agents table");
  }

  // Migration: add group_debounce_ms column to agents if not exists
  if (!agentColumns.some((c) => c.name === "group_debounce_ms")) {
    db.exec("ALTER TABLE agents ADD COLUMN group_debounce_ms INTEGER");
    log.info("Added group_debounce_ms column to agents table");
  }

  // Migration: add defaults column to agents if not exists
  if (!agentColumns.some((c) => c.name === "defaults")) {
    db.exec("ALTER TABLE agents ADD COLUMN defaults TEXT");
    log.info("Added defaults column to agents table");
  }

  // Migration: add model_preset_id column + index to agents if not exists.
  // The runtime_model_presets table is created in the base schema above, so the
  // restrictive relation resolves for existing databases too.
  if (!agentColumns.some((c) => c.name === "model_preset_id")) {
    db.exec("ALTER TABLE agents ADD COLUMN model_preset_id TEXT REFERENCES runtime_model_presets(id)");
    log.info("Added model_preset_id column to agents table");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_model_preset ON agents(model_preset_id)");

  const threadHealthColumns = db.prepare("PRAGMA table_info(slack_thread_turn_health)").all() as Array<{
    name: string;
  }>;
  if (!threadHealthColumns.some((c) => c.name === "notice_retry_after")) {
    try {
      db.exec("ALTER TABLE slack_thread_turn_health ADD COLUMN notice_retry_after INTEGER");
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
    }
  }

  // Migration: turn-output marker (`final` | `incomplete`) on session_turns.
  const sessionTurnColumns = db.prepare("PRAGMA table_info(session_turns)").all() as Array<{ name: string }>;
  if (!sessionTurnColumns.some((c) => c.name === "output_state")) {
    try {
      db.exec("ALTER TABLE session_turns ADD COLUMN output_state TEXT");
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
    }
  }

  // Migration: add heartbeat columns to sessions if not exists
  const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  if (!sessionColumns.some((c) => c.name === "effort_override")) {
    try {
      db.exec("ALTER TABLE sessions ADD COLUMN effort_override TEXT");
      log.info("Added effort_override column to sessions table");
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
      log.debug("Effort override column already exists on sessions table");
    }
  }

  const addSessionColumnIfMissing = (name: string, sql: string) => {
    if (sessionColumns.some((c) => c.name === name)) return false;
    try {
      db.exec(sql);
      return true;
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
      log.debug("Session column already exists", { column: name });
      return false;
    }
  };
  const addedSessionHeartbeatColumns = [
    addSessionColumnIfMissing("last_heartbeat_text", "ALTER TABLE sessions ADD COLUMN last_heartbeat_text TEXT"),
    addSessionColumnIfMissing(
      "last_heartbeat_sent_at",
      "ALTER TABLE sessions ADD COLUMN last_heartbeat_sent_at INTEGER",
    ),
  ].some(Boolean);
  if (addedSessionHeartbeatColumns) {
    log.info("Added heartbeat columns to sessions table");
  }

  // Migration: add last_context column to sessions if not exists
  if (!sessionColumns.some((c) => c.name === "last_context")) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_context TEXT");
    log.info("Added last_context column to sessions table");
  }

  // Migration: add runtime_provider column to sessions if not exists
  if (!sessionColumns.some((c) => c.name === "runtime_provider")) {
    db.exec("ALTER TABLE sessions ADD COLUMN runtime_provider TEXT");
    log.info("Added runtime_provider column to sessions table");
  }
  if (!sessionColumns.some((c) => c.name === "runtime_provider_override")) {
    db.exec("ALTER TABLE sessions ADD COLUMN runtime_provider_override TEXT");
    log.info("Added runtime_provider_override column to sessions table");
  }
  if (
    addSessionColumnIfMissing(
      "runtime_provider_config_revision",
      "ALTER TABLE sessions ADD COLUMN runtime_provider_config_revision INTEGER NOT NULL DEFAULT 0",
    )
  ) {
    log.info("Added runtime_provider_config_revision column to sessions table");
  }
  if (!sessionColumns.some((c) => c.name === "runtime_session_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN runtime_session_json TEXT");
    log.info("Added runtime_session_json column to sessions table");
  }
  if (!sessionColumns.some((c) => c.name === "history_reset_after_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN history_reset_after_id INTEGER");
  }
  if (!sessionColumns.some((c) => c.name === "trigger_owner_lent_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN trigger_owner_lent_at INTEGER");
  }
  if (!sessionColumns.some((c) => c.name === "runtime_session_display_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN runtime_session_display_id TEXT");
    log.info("Added runtime_session_display_id column to sessions table");
  }
  db.exec(
    "UPDATE sessions SET runtime_provider = 'claude' WHERE runtime_provider IS NULL AND sdk_session_id IS NOT NULL",
  );
  db.exec(`
    UPDATE sessions
    SET runtime_session_display_id = sdk_session_id
    WHERE runtime_session_display_id IS NULL AND sdk_session_id IS NOT NULL
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_runtime_display ON sessions(runtime_session_display_id)");

  // Migration: add policy column to routes if not exists
  const routeColumns = db.prepare("PRAGMA table_info(routes)").all() as Array<{
    name: string;
  }>;
  if (!routeColumns.some((c) => c.name === "policy")) {
    db.exec("ALTER TABLE routes ADD COLUMN policy TEXT");
    log.info("Added policy column to routes table");
  }

  // Migration: seed instances table from account.* settings (one-time)
  const instanceCount = (db.prepare("SELECT COUNT(*) as n FROM instances").get() as { n: number }).n;
  if (instanceCount === 0) {
    const settingRows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'account.%'").all() as Array<{
      key: string;
      value: string;
    }>;
    const instanceData: Record<string, Partial<InstanceConfig>> = {};

    for (const { key, value } of settingRows) {
      const m = key.match(/^account\.([^.]+)\.(.+)$/);
      if (!m) continue;
      const [, name, field] = m;
      if (!instanceData[name]) instanceData[name] = { name };
      if (field === "instanceId") instanceData[name].instanceId = value;
      else if (field === "agent") instanceData[name].agent = value;
      else if (field === "dmPolicy" && (value === "open" || value === "pairing" || value === "closed"))
        instanceData[name].dmPolicy = value;
      else if (field === "groupPolicy" && (value === "open" || value === "allowlist" || value === "closed"))
        instanceData[name].groupPolicy = value;
    }

    const insertInstance = db.prepare(`
      INSERT OR IGNORE INTO instances (
        name, instance_id, channel, agent, dm_policy, group_policy, contact_intake_mode,
        enabled, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'off', ?, ?, ?)
    `);
    const now = Date.now();
    for (const inst of Object.values(instanceData)) {
      if (!inst.name) continue;
      insertInstance.run(
        inst.name,
        inst.instanceId ?? null,
        "whatsapp",
        inst.agent ?? null,
        inst.dmPolicy ?? "open",
        inst.groupPolicy ?? "open",
        inst.enabled === false ? 0 : 1,
        now,
        now,
      );
      log.info("Migrated instance from settings", { name: inst.name });
    }
  }

  // Migration: add ephemeral session columns
  if (!sessionColumns.some((c) => c.name === "ephemeral")) {
    db.exec("ALTER TABLE sessions ADD COLUMN ephemeral INTEGER DEFAULT 0");
    db.exec("ALTER TABLE sessions ADD COLUMN expires_at INTEGER");
    db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_ephemeral ON sessions(ephemeral, expires_at) WHERE ephemeral = 1");
    log.info("Added ephemeral session columns to sessions table");
  }

  // Migration: add name column to sessions (human-readable unique identifier)
  if (!sessionColumns.some((c) => c.name === "name")) {
    db.exec("ALTER TABLE sessions ADD COLUMN name TEXT");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_name ON sessions(name) WHERE name IS NOT NULL");
    log.info("Added name column to sessions table");

    // Migrate existing sessions: generate names from session_key
    const rows = db
      .prepare("SELECT session_key, agent_id, display_name, chat_type, group_id FROM sessions")
      .all() as Array<{
      session_key: string;
      agent_id: string;
      display_name: string | null;
      chat_type: string | null;
      group_id: string | null;
    }>;
    const usedNames = new Set<string>();
    const { slugify } = require("./session-name.js") as typeof import("./session-name.js");
    const updateName = db.prepare("UPDATE sessions SET name = ? WHERE session_key = ?");
    for (const row of rows) {
      let name: string;
      const agent = slugify(row.agent_id);
      if (row.session_key.endsWith(":main")) {
        name = agent;
      } else if (row.display_name) {
        name = `${agent}-${slugify(row.display_name)}`;
      } else if (row.group_id) {
        const cleanId = row.group_id.replace(/^group:/, "").slice(-8);
        name = `${agent}-group-${cleanId}`;
      } else {
        // DM or unknown — use last part of session key
        const parts = row.session_key.split(":");
        const lastPart = parts[parts.length - 1];
        const clean = slugify(lastPart).slice(-12);
        name = `${agent}-${clean || "session"}`;
      }
      // Deduplicate
      let finalName = name.slice(0, 64);
      let i = 2;
      while (usedNames.has(finalName)) {
        finalName = `${name.slice(0, 60)}-${i}`;
        i++;
      }
      usedNames.add(finalName);
      updateName.run(finalName, row.session_key);
    }
    if (rows.length > 0) {
      log.info(`Migrated ${rows.length} session names`);
    }
  }

  // Migration: create cron_jobs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      enabled INTEGER DEFAULT 1,
      delete_after_run INTEGER DEFAULT 0,

      -- Schedule (one of these is set based on schedule_type)
      schedule_type TEXT NOT NULL,
      schedule_at INTEGER,
      schedule_every INTEGER,
      schedule_cron TEXT,
      schedule_timezone TEXT,

      -- Execution config
      session_target TEXT DEFAULT 'main',
      reply_session TEXT,
      execution_type TEXT DEFAULT 'agent',
      payload_text TEXT NOT NULL,
      shell_command TEXT,
      shell_timeout_ms INTEGER,
      shell_env_file TEXT,
      on_error TEXT,
      owner_principal TEXT,

      -- State
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      last_duration_ms INTEGER,
      last_exit_code INTEGER,

      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cron_jobs_enabled ON cron_jobs(enabled);
    CREATE INDEX IF NOT EXISTS idx_cron_jobs_next_run ON cron_jobs(next_run_at);

    -- Run identity and admitted notification owner survive job edits/deletion.
    CREATE TABLE IF NOT EXISTS cron_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      admitted_at INTEGER NOT NULL,
      notification_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'ok', 'error')),
      finished_at INTEGER,
      error TEXT,
      reported INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id);

    -- One automation run in a child session of its own ("thread mode"), parented to the session it reports to.
    ${automationChildRunsTableSql("automation_child_runs", true)}
    CREATE INDEX IF NOT EXISTS idx_automation_child_runs_origin ON automation_child_runs(origin_kind, origin_id);
    CREATE INDEX IF NOT EXISTS idx_automation_child_runs_open ON automation_child_runs(status) WHERE status = 'open';

    -- Durable idempotency ledger for reactions whose target may later be deleted.
    CREATE TABLE IF NOT EXISTS reaction_actions (
      idempotency_key_hash TEXT PRIMARY KEY,
      key_source TEXT NOT NULL CHECK(key_source IN ('explicit','observer')),
      action_type TEXT NOT NULL,
      action_fingerprint TEXT NOT NULL,
      rule_id TEXT,
      source_turn_ids_json TEXT NOT NULL DEFAULT '[]',
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      completed_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reaction_actions_source
      ON reaction_actions(rule_id, action_type, created_at);
  `);

  // Migration: add reply_session to cron_jobs
  try {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN reply_session TEXT");
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
  }

  db.exec(`
    -- Event triggers
    CREATE TABLE IF NOT EXISTS triggers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      agent_id TEXT,
      topic TEXT NOT NULL,
      message TEXT NOT NULL,
      session TEXT DEFAULT 'isolated',
      enabled INTEGER DEFAULT 1,
      cooldown_ms INTEGER DEFAULT 5000,
      last_fired_at INTEGER,
      fire_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_triggers_enabled ON triggers(enabled);
    CREATE INDEX IF NOT EXISTS idx_triggers_topic ON triggers(topic);
  `);

  db.exec(`
    -- Registered MCP servers (spec mcp). Secrets, including the full URL,
    -- live in the credentials store; url_display is the display form only.
    CREATE TABLE IF NOT EXISTS mcp_servers (
      name TEXT PRIMARY KEY,
      transport TEXT NOT NULL CHECK(transport IN ('http', 'stdio')),
      url_display TEXT,
      -- 1 when the full URL carries a secret (a token segment, user info, a
      -- query or a fragment): the URL itself is the operator's credential.
      url_secret INTEGER NOT NULL DEFAULT 0 CHECK(url_secret IN (0, 1)),
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      env_keys_json TEXT NOT NULL DEFAULT '[]',
      auth_kind TEXT NOT NULL DEFAULT 'none' CHECK(auth_kind IN ('none', 'bearer', 'oauth')),
      credential_rev INTEGER NOT NULL DEFAULT 0,
      protocol TEXT NOT NULL DEFAULT 'auto' CHECK(protocol IN ('auto', '2026-07-28', 'legacy')),
      enabled INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'unknown' CHECK(status IN ('unknown', 'ok', 'needs_login', 'error')),
      status_detail TEXT,
      era TEXT CHECK(era IS NULL OR era IN ('modern', 'legacy')),
      discover_json TEXT,
      extensions_json TEXT,
      catalog_json TEXT,
      catalog_fingerprint TEXT,
      checked_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK((transport = 'http' AND url_display IS NOT NULL AND command IS NULL)
        OR (transport = 'stdio' AND command IS NOT NULL AND url_display IS NULL))
    );

    -- Which agent may reach which registered server. No row: no agent reaches it.
    CREATE TABLE IF NOT EXISTS mcp_agent_servers (
      agent_id TEXT NOT NULL,
      server TEXT NOT NULL REFERENCES mcp_servers(name) ON DELETE CASCADE,
      audience TEXT NOT NULL DEFAULT 'operator' CHECK(audience IN ('operator', 'any')),
      uploads INTEGER NOT NULL DEFAULT 0 CHECK(uploads IN (0, 1)),
      created_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, server)
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_agent_servers_server ON mcp_agent_servers(server);

    -- One pending MCP elicitation on its private Slack surface (spec mcp,
    -- Elicitation). request_json holds what the person is asked (the server's
    -- message and the planned field definitions, or the URL); an answer, its
    -- values and any secret are never stored here.
    CREATE TABLE IF NOT EXISTS mcp_elicitation_requests (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      instance_id TEXT,
      chat_id TEXT NOT NULL,
      thread_ts TEXT,
      -- The one Slack user that may open and submit the modal.
      user_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      agent_id TEXT,
      session_name TEXT,
      approval_id TEXT,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('form', 'url')),
      request_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
        CHECK(status IN ('open', 'opened', 'answered', 'declined', 'expired', 'cancelled')),
      team_id TEXT,
      view_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      settled_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_elicitation_requests_expires
      ON mcp_elicitation_requests(expires_at);

    -- MCP calls that left their turn (spec mcp, Background Calls And Tasks):
    -- a task the server runs in the background, or a call past its inline
    -- budget. Arguments are never stored; result_json holds the capped text
    -- to deliver and is cleared once delivered. No foreign key to
    -- mcp_servers: removing a server must leave the row, so its session is
    -- told the result was discarded.
    CREATE TABLE IF NOT EXISTS mcp_calls (
      id TEXT PRIMARY KEY,
      server TEXT NOT NULL,
      -- The registration the call went to (mcp_servers.created_at when it
      -- detached): a server removed and registered again under the same name
      -- is another server, and gets nothing of this call.
      server_created_at INTEGER,
      tool TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      session_key TEXT,
      origin_json TEXT NOT NULL DEFAULT '{}',
      surface TEXT NOT NULL,
      era TEXT CHECK(era IS NULL OR era IN ('modern', 'legacy')),
      detach_reason TEXT NOT NULL CHECK(detach_reason IN ('task', 'budget')),
      state TEXT NOT NULL CHECK(state IN ('running', 'task', 'delivering', 'delivered', 'failed')),
      outcome TEXT CHECK(outcome IS NULL
        OR outcome IN ('ok', 'tool_error', 'error', 'cancelled', 'expired', 'lost', 'discarded')),
      remote_task_id TEXT,
      task_status TEXT,
      poll_interval_ms INTEGER,
      next_poll_at INTEGER,
      expires_at INTEGER NOT NULL,
      cancel_requested_at INTEGER,
      cancel_sent_at INTEGER,
      result_json TEXT,
      input_rounds INTEGER NOT NULL DEFAULT 0,
      poll_failures INTEGER NOT NULL DEFAULT 0,
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      rate_limited_at INTEGER,
      rate_limited_until INTEGER,
      owner TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_calls_state_next ON mcp_calls(state, next_poll_at);
    CREATE INDEX IF NOT EXISTS idx_mcp_calls_agent ON mcp_calls(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_mcp_calls_server ON mcp_calls(server, state);

    -- The last HTTP 429 a server answered (inline call or background poll), for ravi mcp show.
    CREATE TABLE IF NOT EXISTS mcp_server_rate_limits (
      server TEXT PRIMARY KEY,
      limited_at INTEGER NOT NULL,
      limited_until INTEGER NOT NULL,
      method TEXT NOT NULL
    );

    -- Remote skills of MCP servers pinned to an agent (spec mcp, Remote
    -- Skills). Apart from library_pins, which a Console sync replaces
    -- wholesale. The pin binds to the manifest the operator approved
    -- (manifest_json, manifest_digest); no skill file is stored here. No
    -- foreign key: detach and remove drop the pins and rebuild the plugin.
    CREATE TABLE IF NOT EXISTS mcp_skill_pins (
      agent_id TEXT NOT NULL,
      server TEXT NOT NULL,
      skill_uri TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      description TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      library_ref TEXT,
      external_allowed INTEGER NOT NULL DEFAULT 0 CHECK(external_allowed IN (0, 1)),
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active', 'stale')),
      stale_reason TEXT,
      approved_by TEXT,
      approved_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, server, skill_uri)
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_skill_pins_server ON mcp_skill_pins(server);
    CREATE INDEX IF NOT EXISTS idx_mcp_skill_pins_name ON mcp_skill_pins(skill_name);
  `);

  // mcp_calls rows written before the registration column existed carry none (no identity check).
  const mcpCallColumns = db.prepare("PRAGMA table_info(mcp_calls)").all() as Array<{ name: string }>;
  if (!mcpCallColumns.some((c) => c.name === "server_created_at")) {
    db.exec("ALTER TABLE mcp_calls ADD COLUMN server_created_at INTEGER");
  }
  migrateMcpFileColumns(db);

  // Migrations for triggers
  const triggerColumns = db.prepare("PRAGMA table_info(triggers)").all() as Array<{ name: string }>;
  if (!triggerColumns.some((c) => c.name === "reply_session")) {
    db.exec("ALTER TABLE triggers ADD COLUMN reply_session TEXT");
    log.info("Added reply_session column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "account_id")) {
    db.exec("ALTER TABLE triggers ADD COLUMN account_id TEXT");
    log.info("Added account_id column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "filter")) {
    db.exec("ALTER TABLE triggers ADD COLUMN filter TEXT");
    log.info("Added filter column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "reply_source")) {
    db.exec("ALTER TABLE triggers ADD COLUMN reply_source TEXT");
    log.info("Added reply_source column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "message_source")) {
    db.exec("ALTER TABLE triggers ADD COLUMN message_source TEXT DEFAULT 'manual'");
    log.info("Added message_source column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "message_template_id")) {
    db.exec("ALTER TABLE triggers ADD COLUMN message_template_id TEXT");
    log.info("Added message_template_id column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "execution_type")) {
    db.exec("ALTER TABLE triggers ADD COLUMN execution_type TEXT DEFAULT 'agent'");
    log.info("Added execution_type column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "shell_command")) {
    db.exec("ALTER TABLE triggers ADD COLUMN shell_command TEXT");
    log.info("Added shell_command column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "shell_timeout_ms")) {
    db.exec("ALTER TABLE triggers ADD COLUMN shell_timeout_ms INTEGER");
    log.info("Added shell_timeout_ms column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "shell_env_file")) {
    db.exec("ALTER TABLE triggers ADD COLUMN shell_env_file TEXT");
    log.info("Added shell_env_file column to triggers table");
  }
  if (!triggerColumns.some((c) => c.name === "on_error")) {
    db.exec("ALTER TABLE triggers ADD COLUMN on_error TEXT");
    log.info("Added on_error column to triggers table");
  }
  // Preserve each notice identity for recovery even when one text represents multiple notices.
  ensureColumn(db, "runtime_failure_notices", "coalesced_into", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_runtime_failure_notices_delivery ON runtime_failure_notices(COALESCE(coalesced_into, emit_id))",
  );
  migrateDecisions(db);
  // Old pause payloads contain unverified prompt fields. Leave the execution
  // null on upgrade so only a host-attested binding can survive release.
  ensureColumn(db, "work_pause_inputs", "inherited_run_id", "TEXT");
  ensureColumn(db, "daemon_restart_pending_acks", "awaiting_notice_since", "INTEGER");
  ensureColumn(db, "daemon_restart_pending_acks", "notice_withdrawn", "INTEGER NOT NULL DEFAULT 0");
  // Additive and nullable: the PR fingerprint a wait notice told the parent, and when that PR was last read,
  // so a wait already told is told again when its PR changes (conflict, new head) instead of never.
  ensureColumn(db, "slack_thread_wait_watch", "informed_state", "TEXT");
  ensureColumn(db, "slack_thread_wait_watch", "state_checked_at", "INTEGER");
  // Unchanged re-informs since the PR last changed; capped so a stuck wait is not told forever.
  ensureColumn(db, "slack_thread_wait_watch", "reinforms", "INTEGER NOT NULL DEFAULT 0");
  // One claim per automatic review root, independent of transport retries and the close transaction.
  ensureColumn(db, "slack_thread_lifecycle", "review_start_claim", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "requested_by", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "provider_override", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "effort_override", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "thinking_level", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "initiator_context_id", "TEXT");
  ensureColumn(db, "slack_thread_lifecycle", "close_context_id", "TEXT");
  // Additive and nullable: the reopen generation. updated_at also moves on messages and parent returns, so the
  // root card anchors the current turn here (a writer without it falls back to updated_at).
  ensureColumn(db, "slack_thread_lifecycle", "reopened_at", "INTEGER");
  // Additive and nullable: a protocol-1 writer (3.261117.4) names its columns and keeps writing rows without it.
  ensureColumn(db, "slack_thread_lifecycle", "origin_json", "TEXT");
  // Additive and nullable: `skip` marks a thread asked for with `create-thread --clean-context`.
  ensureColumn(db, "slack_thread_lifecycle", "workspace_instructions", "TEXT");
  // Inert since `--workspace-from` was replaced by `--agent`: nothing reads or writes it. Kept so a rollback to a
  // release that still writes it does not fail its INSERT.
  ensureColumn(db, "slack_thread_lifecycle", "workspace_agent_id", "TEXT");
  // Additive and nullable: the agent a `create-thread --agent` child runs as (its workspace, skills and permissions).
  ensureColumn(db, "slack_thread_lifecycle", "child_agent_id", "TEXT");
  // Additive and nullable: the chosen agent's grants approved with the request (JSON), the most a delayed child holds.
  ensureColumn(db, "slack_thread_lifecycle", "child_agent_ceiling", "TEXT");
  // Additive and nullable: the parent name a root job was staged under, frozen at accept (a rename never touches it).
  ensureColumn(db, "slack_thread_lifecycle", "root_session_name", "TEXT");
  ensureColumn(db, "triggers", "filter_reject_count", "INTEGER DEFAULT 0");
  migrateTriggerDebounce(db);
  ensureColumn(db, "triggers", "last_filter_reject_at", "INTEGER");
  migrateTriggerSessionCheck(db);
  migrateTriggerOwner(db);
  ensureColumn(db, "triggers", "thread_visible", "INTEGER NOT NULL DEFAULT 0");
  // Additive and nullable: a decision wait points at the decision that holds its question and answer.
  ensureColumn(db, "session_handoffs", "decision_id", "TEXT");

  // Migration: add account_id column to cron_jobs
  const cronColumns = db.prepare("PRAGMA table_info(cron_jobs)").all() as Array<{ name: string }>;
  if (!cronColumns.some((c) => c.name === "account_id")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN account_id TEXT");
    log.info("Added account_id column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "execution_type")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN execution_type TEXT DEFAULT 'agent'");
    log.info("Added execution_type column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "shell_command")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN shell_command TEXT");
    log.info("Added shell_command column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "shell_timeout_ms")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN shell_timeout_ms INTEGER");
    log.info("Added shell_timeout_ms column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "shell_env_file")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN shell_env_file TEXT");
    log.info("Added shell_env_file column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "on_error")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN on_error TEXT");
    log.info("Added on_error column to cron_jobs table");
  }
  if (!cronColumns.some((c) => c.name === "last_exit_code")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN last_exit_code INTEGER");
    log.info("Added last_exit_code column to cron_jobs table");
  }
  // Who a job runs as for personal connectors: `operator`, or the actor
  // principal of the turn that created it. NULL (rows created before this
  // column) runs as nobody; enabled legacy rows were made explicit once
  // (ensureCronOwnerExplicitMigration).
  if (!cronColumns.some((c) => c.name === "owner_principal")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN owner_principal TEXT");
    log.info("Added owner_principal column to cron_jobs table");
  }
  ensureColumn(db, "cron_jobs", "creator_chat", "TEXT");
  // A `--thread` job's runs show where the session they report to answers only when asked (`--visible`).
  ensureColumn(db, "cron_jobs", "thread_visible", "INTEGER NOT NULL DEFAULT 0");
  // Preserve the outstanding snapshot of an admission made by the previous release.
  if (!tableHasColumn(db, "cron_jobs", "last_run_id")) {
    db.transaction(() => {
      ensureColumn(db, "cron_jobs", "last_run_id", "TEXT");
      db.exec(`UPDATE cron_jobs SET last_run_id = (
        SELECT id FROM cron_runs WHERE job_id = cron_jobs.id AND status = 'pending'
          AND admitted_at = cron_jobs.last_run_at ORDER BY rowid DESC LIMIT 1
      ) WHERE last_run_id IS NULL AND last_status IS NULL AND last_run_at IS NOT NULL`);
      db.exec(`UPDATE cron_jobs SET next_run_at = NULL WHERE last_run_id IS NOT NULL
        AND (delete_after_run = 1 OR schedule_type = 'at')`);
    }).immediate();
  }
  ensureColumn(db, "cron_runs", "turn_status", "TEXT");
  ensureColumn(db, "cron_runs", "delivery_status", "TEXT");
  ensureColumn(db, "cron_runs", "delivery_reason", "TEXT");
  ensureColumn(db, "cron_runs", "pending_emits", "TEXT");
  ensureColumn(db, "cron_runs", "queued_jobs", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_cron_awaiting_delivery ON cron_runs(finished_at) WHERE turn_status IS NOT NULL AND (pending_emits IS NOT NULL OR queued_jobs IS NOT NULL)",
  );

  // Migration: add heartbeat_account_id column to agents
  if (addAgentColumnIfMissing("heartbeat_account_id", "ALTER TABLE agents ADD COLUMN heartbeat_account_id TEXT")) {
    log.info("Added heartbeat_account_id column to agents table");
  }

  // Migration: add account_id column to routes (recreate table for UNIQUE constraint change)
  const routeColumnsV1 = db.prepare("PRAGMA table_info(routes)").all() as Array<{ name: string }>;
  if (!routeColumnsV1.some((c) => c.name === "account_id")) {
    db.exec("PRAGMA foreign_keys=OFF");
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE routes_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pattern TEXT NOT NULL,
          account_id TEXT NOT NULL,
          agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          dm_scope TEXT CHECK(dm_scope IS NULL OR dm_scope IN ('main','per-peer','per-channel-peer','per-account-channel-peer')),
          priority INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(pattern, account_id)
        );
        INSERT INTO routes_new (id, pattern, account_id, agent_id, dm_scope, priority, created_at, updated_at)
          SELECT id, pattern, 'unknown', agent_id, dm_scope, priority, created_at, updated_at FROM routes;
        DROP TABLE routes;
        ALTER TABLE routes_new RENAME TO routes;
        CREATE INDEX IF NOT EXISTS idx_routes_priority ON routes(priority DESC);
        CREATE INDEX IF NOT EXISTS idx_routes_agent ON routes(agent_id);
        CREATE INDEX IF NOT EXISTS idx_routes_account ON routes(account_id);
        COMMIT;
      `);
      log.info("Migrated routes table: added account_id column with UNIQUE(pattern, account_id)");
    } finally {
      db.exec("PRAGMA foreign_keys=ON");
    }
  }
  // Ensure account index exists (for fresh DBs that skip migration)
  db.exec("CREATE INDEX IF NOT EXISTS idx_routes_account ON routes(account_id)");

  // Migration: add session_name column to routes
  const routeColumnsAfter = db.prepare("PRAGMA table_info(routes)").all() as Array<{ name: string }>;
  if (!routeColumnsAfter.some((c) => c.name === "session_name")) {
    db.exec("ALTER TABLE routes ADD COLUMN session_name TEXT");
    log.info("Added session_name column to routes table");
  }

  // Migration: add channel column to routes (null = applies to all channels)
  if (!routeColumnsAfter.some((c) => c.name === "channel")) {
    db.exec("ALTER TABLE routes ADD COLUMN channel TEXT");
    // Drop old unique index and recreate including channel
    db.exec("DROP INDEX IF EXISTS idx_routes_unique_pattern");
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_routes_unique ON routes(pattern, account_id, COALESCE(channel, ''))",
    );
    log.info("Added channel column to routes table");
  }

  // Migration: soft-delete columns for routes and instances + audit_log table
  if (!routeColumnsAfter.some((c) => c.name === "deleted_at")) {
    db.exec("ALTER TABLE routes ADD COLUMN deleted_at INTEGER");
    log.info("Added deleted_at column to routes table");
  }
  ensureColumn(db, "instances", "deleted_at", "INTEGER");
  ensureColumn(db, "instances", "enabled", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(
    db,
    "instances",
    "contact_intake_mode",
    "TEXT NOT NULL DEFAULT 'off' CHECK(contact_intake_mode IN ('off','discovered','pending'))",
  );
  ensureColumn(db, "instances", "defaults", "TEXT");
  ensureColumn(db, "instances", "default_contact_tags", "TEXT");
  ensureColumn(db, "channels", "enabled", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "channels", "mode", "TEXT NOT NULL DEFAULT 'active' CHECK(mode IN ('active','shadow'))");
  ensureColumn(db, "channels", "mode_since", "INTEGER");
  ensureColumn(db, "channels", "credential_connection", "TEXT");
  ensureColumn(db, "channels", "defaults", "TEXT");
  ensureColumn(db, "channels", "deleted_at", "INTEGER");
  backfillLegacySlackInstancesToChannels(db);

  const contextColumns = db.prepare("PRAGMA table_info(contexts)").all() as Array<{ name: string }>;
  if (contextColumns.length > 0 && !contextColumns.some((c) => c.name === "context_id")) {
    db.exec("PRAGMA foreign_keys=OFF");
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE contexts_new (
          context_id TEXT PRIMARY KEY,
          context_key TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL DEFAULT 'runtime',
          agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
          session_key TEXT REFERENCES sessions(session_key) ON DELETE SET NULL,
          session_name TEXT,
          source_json TEXT,
          capabilities_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          last_used_at INTEGER,
          revoked_at INTEGER
        );
        INSERT INTO contexts_new (
          context_id, context_key, kind, agent_id, session_key, session_name,
          source_json, capabilities_json, metadata_json, created_at, expires_at, last_used_at, revoked_at
        )
        SELECT
          'ctx_legacy_' || lower(hex(randomblob(12))),
          context_key,
          'legacy',
          agent_id,
          session_key,
          session_name,
          CASE
            WHEN source_channel IS NOT NULL AND source_account_id IS NOT NULL AND source_chat_id IS NOT NULL
              THEN json_object('channel', source_channel, 'accountId', source_account_id, 'chatId', source_chat_id)
            ELSE NULL
          END,
          '[]',
          NULL,
          created_at,
          NULL,
          updated_at,
          NULL
        FROM contexts;
        DROP TABLE contexts;
        ALTER TABLE contexts_new RENAME TO contexts;
        COMMIT;
      `);
      log.info("Migrated contexts table to central registry schema");
    } finally {
      db.exec("PRAGMA foreign_keys=ON");
    }
  }
  const contextColumnsNow = db.prepare("PRAGMA table_info(contexts)").all() as Array<{ name: string }>;
  if (!contextColumnsNow.some((c) => c.name === "kind")) {
    db.exec("ALTER TABLE contexts ADD COLUMN kind TEXT NOT NULL DEFAULT 'runtime'");
  }
  if (!contextColumnsNow.some((c) => c.name === "capabilities_json")) {
    db.exec("ALTER TABLE contexts ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!contextColumnsNow.some((c) => c.name === "metadata_json")) {
    db.exec("ALTER TABLE contexts ADD COLUMN metadata_json TEXT");
  }
  if (!contextColumnsNow.some((c) => c.name === "expires_at")) {
    db.exec("ALTER TABLE contexts ADD COLUMN expires_at INTEGER");
  }
  if (!contextColumnsNow.some((c) => c.name === "last_used_at")) {
    db.exec("ALTER TABLE contexts ADD COLUMN last_used_at INTEGER");
  }
  if (!contextColumnsNow.some((c) => c.name === "revoked_at")) {
    db.exec("ALTER TABLE contexts ADD COLUMN revoked_at INTEGER");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_contexts_key ON contexts(context_key)");
  hashStoredContextKeys(db);
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_agent ON contexts(agent_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_session ON contexts(session_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_session_expiry ON contexts(session_key, expires_at, revoked_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_agent_kind ON contexts(agent_id, kind, created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_session_kind ON contexts(session_key, kind, created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_created ON contexts(created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_kind_created ON contexts(kind, created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_expires ON contexts(expires_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_expires_created ON contexts(expires_at, created_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contexts_revoked_created ON contexts(revoked_at, created_at)");
  // Revoking a context walks its lineage and its actor projections. Without these
  // indexes each revocation loaded the whole table into the event loop (04/12:
  // 48k rows, 2-6 s per turn end, every session stalled). See CONTEXT_PARENT_ID_EXPR.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_contexts_parent ON contexts(${CONTEXT_PARENT_ID_EXPR}) WHERE ${CONTEXT_PARENT_ID_EXPR} IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_contexts_projection_source ON contexts(${CONTEXT_PROJECTION_SOURCE_EXPR}) WHERE ${CONTEXT_PROJECTION_SOURCE_EXPR} IS NOT NULL`,
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      action     TEXT NOT NULL,
      entity     TEXT NOT NULL,
      entity_id  TEXT NOT NULL,
      old_value  TEXT,
      actor      TEXT NOT NULL DEFAULT 'daemon',
      ts         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);

    CREATE TABLE IF NOT EXISTS router_meta (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  ensureCostEventMigrations(db);
  ensureCronOwnerExplicitMigration(db);
  ensureColumn(
    db,
    "channel_backend_runtime_state",
    "last_delta_sequence",
    "INTEGER NOT NULL DEFAULT 0 CHECK(last_delta_sequence >= 0)",
  );
  ensureColumn(db, "channel_backend_runtime_state", "runtime_generation_id", "TEXT");
  ensureColumn(db, "channel_backend_runtime_state", "trace_turn_id", "TEXT");
  ensureColumn(db, "channel_backend_runtime_state", "terminal_error_json", "TEXT");
  ensureColumn(db, "channel_backend_ingress_receipts", "prompt_json", "TEXT");
  ensureColumn(db, "daemon_restart_resume_deliveries", "delivery_kind", "TEXT NOT NULL DEFAULT 'resume'");
  ensureColumn(db, "daemon_restart_resume_deliveries", "decision_reason", "TEXT");
  ensureIdentityChatMigrations(db);
  dropRedundantSessionEventIndexes(db);
  ensureAgentVisibilityMigration(db);
  ensureLibraryAgentListedMigration(db);
  ensureAutomationChildRunSurfaceMigration(db);
  ensureCliCommandAccessKindGrantMigration(db);
  backfillChatModelOnce(db);
  ensureSessionGoalBlockedMigration(db);

  // Create default agent if none exist
  const count = db.prepare("SELECT COUNT(*) as count FROM agents").get() as {
    count: number;
  };
  if (count.count === 0) {
    const now = Date.now();
    db.prepare(
      `
      INSERT INTO agents (id, name, cwd, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `,
    ).run("main", "Ravi", join(RAVI_DIR, "main"), now, now);
    log.info("Created default agent: main");
  }

  // Startup cleanup: remove any expired ephemeral sessions left over from previous runs
  const expiredCount = (
    db
      .prepare("SELECT COUNT(*) as n FROM sessions WHERE ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ?")
      .get(Date.now()) as { n: number }
  ).n;
  if (expiredCount > 0) {
    db.prepare("DELETE FROM sessions WHERE ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ?").run(
      Date.now(),
    );
    log.info("Cleaned up expired ephemeral sessions at startup", {
      count: expiredCount,
    });
  }

  log.debug("Database initialized", { path: nextDbPath });
}

/**
 * Get the number of rows changed by the last INSERT/UPDATE/DELETE.
 * Uses SQLite's changes() function since bun:sqlite doesn't expose db.changes.
 */
function getDbChanges(): number {
  const row = getDb().prepare("SELECT changes() AS c").get() as {
    c: number;
  } | null;
  return row?.c ?? 0;
}

// ============================================================================
// Identity/chats schema helpers
// ============================================================================

function semanticId(prefix: string, parts: Array<string | null | undefined>): string {
  const hash = createHash("sha256")
    .update(parts.map((part) => part ?? "").join("\x1f"))
    .digest("hex")
    .slice(0, 24);
  return `${prefix}_${hash}`;
}

function uniqueId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function tableHasColumn(database: Database, table: string, column: string): boolean {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((c) => c.name === column);
}

// A job outcome can already be in transport without the execution field.
// The jobs table is optional and owned by the jobs store.
export function dbJobExecutionId(jobId: string): string | undefined {
  const db = getDb();
  if (!tableHasColumn(db, "jobs", "child_run_id")) return undefined;
  return (
    db.query<{ id: string | null }, [string]>("SELECT child_run_id AS id FROM jobs WHERE id=?").get(jobId)?.id ??
    undefined
  );
}

// Only a legacy job with an originating turn on this session can be
// backfilled. The name can move away and back before retention runs.
export function dbPruneVisibleRun(id: string): void {
  const db = getDb();
  db.transaction(() => {
    if (tableHasColumn(db, "jobs", "context_id")) {
      ensureColumn(db, "jobs", "child_run_id", "TEXT");
      ensureColumn(db, "jobs", "child_run_checked", "INTEGER NOT NULL DEFAULT 0");
      db.query(`UPDATE jobs SET child_run_id=r.id FROM automation_child_runs r
        JOIN sessions s ON s.session_key=r.child_session_key
        JOIN contexts c ON c.session_key=s.session_key AND c.kind='turn-runtime'
        WHERE r.id=? AND r.status='closed' AND r.surface!='headless'
          AND jobs.child_run_checked=0 AND jobs.child_run_id IS NULL
          AND jobs.context_id=c.context_id AND jobs.session_name=c.session_name
          AND s.created_at<=r.closed_at AND c.created_at>=max(s.created_at,r.created_at)
          AND c.created_at<=jobs.created_at`).run(id);
    }
    db.query("DELETE FROM automation_child_runs WHERE id=? AND status='closed' AND surface!='headless'").run(id);
  }).immediate();
}

const CHANNEL_OUTBOUND_RECEIPT_COLUMNS = [
  "idempotency_key",
  "request_fingerprint",
  "job_id",
  "request_id",
  "session_name",
  "state",
  "provider",
  "delivery_message_id",
  "platform_message_id",
  "provider_timestamp",
  "canonical_message_id",
  "claim_owner",
  "claim_expires_at",
  "sent_at",
  "persisted_at",
  "trace_recorded_at",
  "completed_at",
  "suppression_reason",
  "resend_prohibited",
  "retain_identity",
  "last_error_phase",
  "last_error_message",
  "last_error_at",
  "created_at",
  "updated_at",
] as const;

type ChannelOutboundReceiptTable = "channel_outbound_receipts" | "channel_outbound_receipts_next";

/**
 * Creates the receipt table within the caller's schema transaction. Suppression
 * and identity-retention fields describe local resend policy, not remote delivery.
 */
function createChannelOutboundReceiptTable(database: Database, table: ChannelOutboundReceiptTable): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      idempotency_key       TEXT PRIMARY KEY,
      request_fingerprint   TEXT NOT NULL,
      job_id                TEXT NOT NULL,
      request_id            TEXT NOT NULL,
      session_name          TEXT NOT NULL,
      state                 TEXT NOT NULL CHECK(state IN ('claimed','sent','persisted','complete','suppressed')),
      provider              TEXT NOT NULL,
      delivery_message_id   TEXT,
      platform_message_id   TEXT,
      provider_timestamp    INTEGER,
      canonical_message_id  TEXT,
      claim_owner           TEXT,
      claim_expires_at      INTEGER,
      sent_at               INTEGER,
      persisted_at          INTEGER,
      trace_recorded_at     INTEGER,
      completed_at          INTEGER,
      suppression_reason    TEXT,
      resend_prohibited     INTEGER NOT NULL DEFAULT 0 CHECK(resend_prohibited IN (0,1)),
      retain_identity       INTEGER NOT NULL DEFAULT 0 CHECK(retain_identity IN (0,1)),
      last_error_phase      TEXT,
      last_error_message    TEXT,
      last_error_at         INTEGER,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL
    )
  `);
}

/**
 * Locks before inspecting the receipt schema so concurrent initializers cannot
 * migrate from stale metadata. Table reconciliation and indexes commit together;
 * any failure rolls back rather than publishing a partially migrated schema.
 */
function ensureChannelOutboundReceiptSchema(database: Database): void {
  // Acquire the write lock before inspecting the schema. A daemon and CLI can
  // initialize the same database concurrently; reading metadata before this
  // lock would let the loser rebuild from stale PRAGMA results after the winner
  // has already committed the migration.
  database.exec("BEGIN IMMEDIATE");
  try {
    const tableRow = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_outbound_receipts'")
      .get() as { sql: string | null } | undefined;

    if (!tableRow) {
      createChannelOutboundReceiptTable(database, "channel_outbound_receipts");
    } else {
      const columns = new Set(
        (database.prepare("PRAGMA table_info(channel_outbound_receipts)").all() as Array<{ name: string }>).map(
          ({ name }) => name,
        ),
      );
      const missingColumns = CHANNEL_OUTBOUND_RECEIPT_COLUMNS.filter((column) => !columns.has(column));
      const legacyColumns = ["provider_raw_json", "telemetry_emitted_at"].filter((column) => columns.has(column));
      const acceptsClaimedState = tableRow.sql?.includes("'claimed'") === true;
      const acceptsSuppressedState = tableRow.sql?.includes("'suppressed'") === true;

      if (missingColumns.length > 0 || legacyColumns.length > 0 || !acceptsClaimedState || !acceptsSuppressedState) {
        migrateChannelOutboundReceiptSchema(database, columns, missingColumns, legacyColumns);
      }
    }

    // Indexes are deliberately installed only after every referenced column has
    // been reconciled. CREATE TABLE IF NOT EXISTS does not update old tables.
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_receipts_state
        ON channel_outbound_receipts(state, updated_at);
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_receipts_updated
        ON channel_outbound_receipts(updated_at);
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_receipts_claim
        ON channel_outbound_receipts(state, claim_expires_at);
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_receipts_job
        ON channel_outbound_receipts(job_id)
    `);
    // The send the channel refused for good (a non-retryable error: the job is acknowledged and never sent again).
    // Apart from the receipt, whose claim keeps the retryable shape, so a reader can tell "refused" from "retrying".
    database.exec(`
      CREATE TABLE IF NOT EXISTS channel_outbound_final_failures (
        idempotency_key TEXT PRIMARY KEY,
        error           TEXT NOT NULL,
        failed_at       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_final_failures_failed
        ON channel_outbound_final_failures(failed_at)
    `);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled the transaction back. Preserve the
      // migration error because it is the actionable failure.
    }
    throw error;
  }
}

/**
 * Rebuilds receipts inside the caller's transaction, preserving available keys,
 * recognized states and retention flags, with defaults for legacy columns.
 * A missing idempotency_key column is rejected; this helper owns no transaction.
 */
function migrateChannelOutboundReceiptSchema(
  database: Database,
  columns: ReadonlySet<string>,
  missingColumns: readonly string[],
  legacyColumns: readonly string[],
): void {
  if (!columns.has("idempotency_key")) {
    throw new Error("Cannot migrate channel_outbound_receipts without idempotency_key");
  }

  const nullable = (column: string): string => (columns.has(column) ? column : "NULL");
  const nonEmptyText = (column: string, fallback: string): string =>
    columns.has(column) ? `COALESCE(NULLIF(TRIM(CAST(${column} AS TEXT)), ''), ${fallback})` : fallback;
  const coalesce = (candidates: string[], fallback: string): string => {
    const present = candidates.filter((column) => columns.has(column));
    return present.length > 0 ? `COALESCE(${present.join(", ")}, ${fallback})` : fallback;
  };
  const now = Date.now();
  const idempotencyKey = "CAST(idempotency_key AS TEXT)";
  const legacyFingerprint = `'legacy:' || ${idempotencyKey}`;
  const state = columns.has("state")
    ? "CASE WHEN state IN ('claimed','sent','persisted','complete','suppressed') THEN state ELSE 'sent' END"
    : "'sent'";
  const createdAt = coalesce(["created_at", "sent_at", "updated_at"], String(now));
  const updatedAt = coalesce(["updated_at", "created_at", "sent_at"], String(now));

  database.exec("DROP TABLE IF EXISTS channel_outbound_receipts_next");
  createChannelOutboundReceiptTable(database, "channel_outbound_receipts_next");
  const migratedRows = database
    .prepare(
      `INSERT INTO channel_outbound_receipts_next (
           idempotency_key, request_fingerprint, job_id, request_id, session_name,
           state, provider, delivery_message_id, platform_message_id, provider_timestamp,
           canonical_message_id, claim_owner, claim_expires_at, sent_at, persisted_at,
           trace_recorded_at, completed_at, suppression_reason, resend_prohibited, retain_identity, last_error_phase, last_error_message,
           last_error_at, created_at, updated_at
         )
         SELECT
           ${idempotencyKey},
           ${nonEmptyText("request_fingerprint", legacyFingerprint)},
           ${nonEmptyText("job_id", idempotencyKey)},
           ${nonEmptyText("request_id", idempotencyKey)},
           ${nonEmptyText("session_name", "'legacy'")},
           ${state},
           ${nonEmptyText("provider", "'unknown'")},
           ${nullable("delivery_message_id")},
           ${nullable("platform_message_id")},
           ${nullable("provider_timestamp")},
           ${nullable("canonical_message_id")},
           ${nullable("claim_owner")},
           ${nullable("claim_expires_at")},
           ${nullable("sent_at")},
           ${nullable("persisted_at")},
           ${nullable("trace_recorded_at")},
           ${nullable("completed_at")},
           ${nullable("suppression_reason")},
           ${coalesce(["resend_prohibited"], "0")},
           ${coalesce(["retain_identity"], "0")},
           ${nullable("last_error_phase")},
           ${nullable("last_error_message")},
           ${nullable("last_error_at")},
           ${createdAt},
           ${updatedAt}
         FROM channel_outbound_receipts`,
    )
    .run().changes;
  database.exec("DROP TABLE channel_outbound_receipts");
  database.exec("ALTER TABLE channel_outbound_receipts_next RENAME TO channel_outbound_receipts");

  log.info("Migrated channel outbound receipt schema", {
    rows: migratedRows,
    missingColumns,
    removedLegacyColumns: legacyColumns,
  });
}

/**
 * The directory used to report every local agent; now an agent is reported
 * only once its operator lists it (`ravi agents listing <id> on`). An agent
 * already open to requests was opened on purpose, so it stays listed.
 */
function ensureLibraryAgentListedMigration(database: Database): void {
  if (tableHasColumn(database, "library_agents", "listed")) return;
  // One write transaction: a crash between the column and the backfill rolls
  // both back, and a second process sees the column only once it is filled.
  database
    .transaction(() => {
      if (tableHasColumn(database, "library_agents", "listed")) return;
      database.exec("ALTER TABLE library_agents ADD COLUMN listed INTEGER NOT NULL DEFAULT 0 CHECK(listed IN (0,1))");
      database.exec("UPDATE library_agents SET listed = 1 WHERE accepts_requests = 1");
      log.info("Added schema column", { table: "library_agents", column: "listed" });
    })
    .immediate();
}

/**
 * The automation run table. `surface` is where a run shows (`headless`: no chat; `slack-thread`: a
 * Slack thread under its parent's chat), `surface_ref` the surface's own id for it (the Slack
 * thread request), and `launch_json` the run's prompt with its authority envelope, published once
 * the surface has made the run's session.
 */
function automationChildRunsTableSql(table: string, ifNotExists: boolean): string {
  return `CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${table} (
      id TEXT PRIMARY KEY,
      origin_kind TEXT NOT NULL CHECK(origin_kind IN ('cron', 'trigger')),
      origin_id TEXT NOT NULL,
      origin_name TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      parent_session_key TEXT NOT NULL,
      parent_session_name TEXT NOT NULL,
      child_session_key TEXT NOT NULL UNIQUE,
      child_session_name TEXT NOT NULL,
      surface TEXT NOT NULL CHECK(surface IN ('headless', 'slack-thread')),
      surface_ref TEXT,
      launch_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('open', 'closed')),
      return_state TEXT NOT NULL CHECK(return_state IN ('none', 'pending', 'returned', 'silent', 'error')),
      return_kind TEXT CHECK(return_kind IS NULL OR return_kind IN ('result', 'auto', 'error')),
      return_text TEXT,
      closed_at INTEGER,
      parent_notified_at INTEGER,
      surface_closed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`;
}

/**
 * The first automation run table (#951) knew one surface only, in a CHECK that SQLite cannot
 * alter: rebuild it once, rows kept, so a run can show as a Slack thread.
 */
function ensureAutomationChildRunSurfaceMigration(database: Database): void {
  if (!tableHasColumn(database, "automation_child_runs", "surface_ref")) {
    database
      .transaction(() => {
        if (tableHasColumn(database, "automation_child_runs", "surface_ref")) return;
        const columns =
          "id, origin_kind, origin_id, origin_name, agent_id, parent_session_key, parent_session_name, child_session_key, child_session_name, surface, status, return_state, return_kind, return_text, closed_at, parent_notified_at, created_at, updated_at";
        database.exec("DROP TABLE IF EXISTS automation_child_runs_next");
        database.exec(automationChildRunsTableSql("automation_child_runs_next", false));
        const rows = database
          .prepare(`INSERT INTO automation_child_runs_next (${columns}) SELECT ${columns} FROM automation_child_runs`)
          .run().changes;
        database.exec("DROP TABLE automation_child_runs");
        database.exec("ALTER TABLE automation_child_runs_next RENAME TO automation_child_runs");
        database.exec(
          "CREATE INDEX IF NOT EXISTS idx_automation_child_runs_origin ON automation_child_runs(origin_kind, origin_id)",
        );
        database.exec(
          "CREATE INDEX IF NOT EXISTS idx_automation_child_runs_open ON automation_child_runs(status) WHERE status = 'open'",
        );
        log.info("Migrated automation child run schema", { rows });
      })
      .immediate();
  }
  // When a closed run's surface closed too: a refused close (a decision still open in the thread) is retried.
  ensureColumn(database, "automation_child_runs", "surface_closed_at", "INTEGER");
  database.exec(
    "CREATE INDEX IF NOT EXISTS idx_automation_child_runs_surface_ref ON automation_child_runs(surface_ref) WHERE surface_ref IS NOT NULL",
  );
}

function ensureColumn(database: Database, table: string, column: string, definition: string): void {
  if (!tableHasColumn(database, table, column)) {
    try {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      log.info("Added schema column", { table, column });
    } catch (error) {
      if (isDuplicateColumnRace(error) && tableHasColumn(database, table, column)) {
        log.debug("Schema column already added by another process", {
          table,
          column,
        });
        return;
      }
      throw error;
    }
  }
}

function backfillLegacySlackInstancesToChannels(database: Database): void {
  const legacyInstances = database
    .prepare(
      `SELECT name, enabled, defaults, created_at, updated_at
       FROM instances
       WHERE LOWER(TRIM(channel)) = 'slack'
         AND deleted_at IS NULL
       ORDER BY name`,
    )
    .all() as Array<{
    name: string;
    enabled: number | null;
    defaults: string | null;
    created_at: number;
    updated_at: number;
  }>;

  if (legacyInstances.length === 0) return;

  const insertChannel = database.prepare(
    `INSERT OR IGNORE INTO channels (
       name, provider, enabled, credential_connection, defaults,
       created_at, updated_at, deleted_at
     )
     VALUES (?, 'slack', ?, ?, NULL, ?, ?, NULL)`,
  );

  const inserted: Array<{ name: string; credentialConnection: string; enabled: boolean }> = [];
  database.transaction(() => {
    for (const instance of legacyInstances) {
      const credentialConnection = legacySlackCredentialConnection(instance.name, instance.defaults);
      const enabled = instance.enabled !== 0;
      const changes = insertChannel.run(
        instance.name,
        enabled ? 1 : 0,
        credentialConnection,
        instance.created_at,
        instance.updated_at,
      ).changes;
      if (changes > 0) inserted.push({ name: instance.name, credentialConnection, enabled });
    }
  })();

  if (inserted.length > 0) {
    log.info("Backfilled Slack channel configs from legacy instances", { count: inserted.length });
    warnBackfilledSlackChannelsWithoutConnection(inserted);
  }
}

/**
 * The backfill names a broker connection after the instance without checking
 * it exists. Say so when it does not: `ravi-channels` cannot start that Slack
 * adapter, so its replies stay queued until `ravi credentials add` adds one.
 */
export function warnBackfilledSlackChannelsWithoutConnection(
  channels: ReadonlyArray<{ name: string; credentialConnection: string; enabled: boolean }>,
  lookup: (provider: string, connection: string) => { status: string } | null = getCredentialConnection,
): string[] {
  const missing: string[] = [];
  for (const channel of channels) {
    if (!channel.enabled) continue;
    let found: { status: string } | null;
    try {
      found = lookup("slack", channel.credentialConnection);
    } catch {
      found = null;
    }
    if (found?.status === "active") continue;
    missing.push(channel.name);
    log.warn("Backfilled Slack channel has no active broker connection; its replies cannot be delivered", {
      channel: channel.name,
      credentialConnection: channel.credentialConnection,
      connectionStatus: found?.status ?? "not_found",
      hint: "add it with `ravi credentials add`, then restart `ravi-channels`; `ravi doctor --domain channels` lists it",
    });
  }
  return missing;
}

function legacySlackCredentialConnection(instanceName: string, defaultsJson: string | null): string {
  if (!defaultsJson) return instanceName;

  try {
    const parsed = JSON.parse(defaultsJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return instanceName;
    const defaults = parsed as Record<string, unknown>;
    const credentials = asStringRecord(defaults.credentials);
    return (
      firstNonEmptyString(defaults, "slackCredentialConnection", "credentialConnection") ??
      firstNonEmptyString(credentials, "slackConnection", "slackCredentialConnection", "connection") ??
      instanceName
    );
  } catch {
    return instanceName;
  }
}

function asStringRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function firstNonEmptyString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function isDuplicateColumnRace(error: unknown): boolean {
  return error instanceof Error && /duplicate column name/i.test(error.message);
}

function ensureCostEventMigrations(database: Database): void {
  ensureColumn(database, "cost_events", "pricing_status", "TEXT NOT NULL DEFAULT 'legacy'");
  ensureColumn(database, "cost_events", "pricing_source", "TEXT");
  ensureColumn(database, "cost_events", "pricing_source_url", "TEXT");
  ensureColumn(database, "cost_events", "pricing_source_version", "TEXT");
  ensureColumn(database, "cost_events", "pricing_fetched_at", "INTEGER");
  ensureColumn(database, "cost_events", "pricing_model", "TEXT");
  ensureColumn(database, "cost_events", "pricing_error", "TEXT");
  database.exec("CREATE INDEX IF NOT EXISTS idx_cost_events_pricing_status ON cost_events(pricing_status, created_at)");
}

function ensureSessionGoalBlockedMigration(database: Database): void {
  ensureColumn(database, "session_goals", "blocked_reason", "TEXT");
  ensureSessionGoalStatusSchema(database);
}

function ensureAgentVisibilityMigration(database: Database): void {
  const defaultAgentId = getDefaultAgentIdFromDatabase(database);
  if (!defaultAgentId) return;
  ensureAgentDefaultsCapability(database, defaultAgentId, {
    permission: "view",
    objectType: "agent",
    objectId: "*",
  });
}

function ensureCliCommandAccessKindGrantMigration(database: Database): void {
  const existing = database
    .prepare("SELECT value FROM router_meta WHERE key = ?")
    .get(CLI_COMMAND_ACCESS_KIND_MIGRATION_KEYS.router) as { value: string } | undefined;
  if (existing?.value === "done") return;

  const rows = database.prepare("SELECT id, defaults FROM agents WHERE defaults IS NOT NULL").all() as Array<{
    id: string;
    defaults: string;
  }>;
  let changedAgents = 0;
  let changedContexts = 0;
  let addedGrants = 0;
  let ambiguousGrants = 0;
  const affectedAgentIds = new Set<string>();
  const update = database.prepare("UPDATE agents SET defaults = ?, updated_at = ? WHERE id = ?");
  const now = Date.now();
  const contextRows = database
    .prepare(
      `SELECT context_id, agent_id, capabilities_json
       FROM contexts
       WHERE (revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?)
         AND (expires_at IS NULL OR expires_at = 0 OR expires_at > ?)`,
    )
    .all(now, now) as Array<{ context_id: string; agent_id: string | null; capabilities_json: string }>;
  const updateContext = database.prepare("UPDATE contexts SET capabilities_json = ? WHERE context_id = ?");

  database.transaction(() => {
    for (const row of rows) {
      const migration = migrateAgentDefaultsRecord(parseAgentDefaultsRecord(row.defaults));
      ambiguousGrants += migration.ambiguous;
      if (!migration.changed) continue;
      update.run(JSON.stringify(migration.defaults), Date.now(), row.id);
      changedAgents += 1;
      addedGrants += migration.added;
      affectedAgentIds.add(row.id);
    }
    for (const row of contextRows) {
      const migration = migrateLegacyReadCapabilityInputs(parseJsonArray(row.capabilities_json));
      ambiguousGrants += migration.ambiguous;
      if (!migration.changed) continue;
      updateContext.run(JSON.stringify(migration.capabilities), row.context_id);
      changedContexts += 1;
      addedGrants += migration.added;
      if (row.agent_id) affectedAgentIds.add(row.agent_id);
    }
  })();

  if (changedAgents > 0 || changedContexts > 0) {
    log.info("Migrated CLI read grants for reclassified commands", {
      stores: ["agent-defaults", "active-contexts"],
      changedAgents,
      changedContexts,
      addedGrants,
      ambiguousGrants,
      affectedAgentIds: Array.from(affectedAgentIds).sort(),
    });
  } else if (ambiguousGrants > 0) {
    log.debug("Found broad agent-default read grants requiring manual review", { ambiguousGrants });
  }

  database
    .prepare("INSERT OR REPLACE INTO router_meta (key, value, updated_at) VALUES (?, ?, ?)")
    .run(CLI_COMMAND_ACCESS_KIND_MIGRATION_KEYS.router, "done", Date.now());
}

/** router_meta key of the one-time migration that made legacy cron owners explicit. */
export const CRON_OWNER_EXPLICIT_MIGRATION_KEY = "migration:cron-owner-explicit-operator";

/**
 * Legacy cron rows have no owner (`owner_principal` NULL), which used to mean
 * the operator. Once, and in one transaction: every *enabled* legacy row gets
 * the explicit owner `operator` (what it ran as until now), and NULL stops
 * meaning anyone. Disabled rows keep NULL, so re-enabling one later never
 * revives operator authority. Nothing is deleted or disabled.
 */
export function ensureCronOwnerExplicitMigration(database: Database = getDb()): void {
  const done = database.prepare("SELECT value FROM router_meta WHERE key = ?").get(CRON_OWNER_EXPLICIT_MIGRATION_KEY);
  if (done) return;
  database
    .transaction(() => {
      const rows = database
        .prepare("SELECT id FROM cron_jobs WHERE owner_principal IS NULL AND enabled = 1 ORDER BY id")
        .all() as Array<{ id: string }>;
      const now = Date.now();
      // `updated_at` stays: this corrects who the row already ran as, it is not an edit.
      database
        .prepare("UPDATE cron_jobs SET owner_principal = 'operator' WHERE owner_principal IS NULL AND enabled = 1")
        .run();
      database
        .prepare("INSERT OR REPLACE INTO router_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .run(CRON_OWNER_EXPLICIT_MIGRATION_KEY, JSON.stringify({ jobIds: rows.map((row) => row.id) }), now);
      if (rows.length > 0) {
        log.info("Made legacy cron owners explicit", { count: rows.length, jobIds: rows.map((row) => row.id) });
      }
    })
    .immediate();
}

function getDefaultAgentIdFromDatabase(database: Database): string {
  const row = database.prepare("SELECT value FROM settings WHERE key = 'defaultAgent'").get() as
    | { value: string }
    | undefined;
  return row?.value?.trim() || "main";
}

/** Exported for the break-glass sink test only; the boot visibility migration is its caller. */
export function ensureAgentDefaultsCapability(
  database: Database,
  agentId: string,
  capability: { permission: string; objectType: string; objectId: string },
): boolean {
  const row = database.prepare("SELECT defaults FROM agents WHERE id = ?").get(agentId) as
    | { defaults: string | null }
    | undefined;
  if (!row) return false;

  const defaults = parseAgentDefaultsRecord(row.defaults);
  const runtimePermissions = parseAgentRuntimePermissionsRecord(defaults.runtimePermissions);
  const capabilities = Array.isArray(runtimePermissions.capabilities) ? [...runtimePermissions.capabilities] : [];
  if (capabilities.some((entry) => capabilityInputCovers(entry, capability))) {
    return false;
  }

  const beforeRuntimePermissions = runtimePermissionsForBreakGlass(defaults.runtimePermissions);
  capabilities.push({ ...capability });
  runtimePermissions.capabilities = capabilities;
  defaults.runtimePermissions = runtimePermissions;
  // Sink guard (review N9): this writes agents.defaults by SQL, outside dbUpdateAgent.
  assertAgentBreakGlassRaiseAllowed(
    `agent defaults of ${agentId}`,
    agentId,
    beforeRuntimePermissions,
    runtimePermissionsForBreakGlass(runtimePermissions),
  );
  database
    .prepare("UPDATE agents SET defaults = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(defaults), Date.now(), agentId);
  log.info("Backfilled provider-runtime agent visibility", { agentId, capability });
  return true;
}

function parseAgentDefaultsRecord(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** runtimePermissions in either stored form (a profile string or an object), for the break-glass sink. */
function runtimePermissionsForBreakGlass(value: unknown): {
  profile?: string;
  capabilities?: Array<string | Record<string, string>>;
  contactSandbox?: unknown;
} {
  if (typeof value === "string") return { profile: value };
  const record = parseAgentRuntimePermissionsRecord(value);
  return {
    ...(typeof record.profile === "string" ? { profile: record.profile } : {}),
    ...(Array.isArray(record.capabilities)
      ? { capabilities: record.capabilities as Array<string | Record<string, string>> }
      : {}),
    // Raw, any type: the guard reads it with the runtime's rule, so an unknown value counts as restricted.
    ...(record.contactSandbox !== undefined ? { contactSandbox: record.contactSandbox } : {}),
  };
}

function parseAgentRuntimePermissionsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

function capabilityInputCovers(
  value: unknown,
  requested: { permission: string; objectType: string; objectId: string },
): boolean {
  const capability = normalizeAgentDefaultsCapability(value);
  if (!capability) return false;
  if (capability.permission === "admin" && capability.objectType === "system" && capability.objectId === "*") {
    return true;
  }
  if (capability.permission !== requested.permission || capability.objectType !== requested.objectType) {
    return false;
  }
  return capability.objectId === requested.objectId || capability.objectId === "*";
}

function normalizeAgentDefaultsCapability(value: unknown): {
  permission: string;
  objectType: string;
  objectId: string;
} | null {
  if (typeof value === "string") {
    const [permission, objectType, ...objectIdParts] = value.split(":");
    const objectId = objectIdParts.join(":");
    if (!permission || !objectType || !objectId) return null;
    return { permission, objectType, objectId };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.permission !== "string" ||
    typeof record.objectType !== "string" ||
    typeof record.objectId !== "string"
  ) {
    return null;
  }
  return {
    permission: record.permission,
    objectType: record.objectType,
    objectId: record.objectId,
  };
}

/**
 * Drop session_events indexes that stopped paying for themselves.
 *
 * Every index on this table is maintained on each event INSERT, and this is the
 * hottest write path in the daemon, so a redundant index costs twice: disk and
 * a B-tree write per event. These six were an exact prefix of a wider index, a
 * subset of a wider partial index, or only served a one-time backfill:
 *
 * - idx_session_events_key_time: exact prefix of idx_session_events_key_time_seq_id.
 * - idx_session_events_name_time: nothing filters session_name on this table
 *   except the legacy OR fallback in session-trace/query.ts.
 * - idx_session_events_type_time: every event_type query also carries
 *   session_key, which idx_session_events_key_type_id already covers.
 * - idx_session_events_chat_time: only served backfillChatModel, which is
 *   guarded by a router_meta marker and never re-runs.
 * - idx_session_events_rollup_turns: same WHERE as ..._cover, which also carries
 *   duration_ms; the rollup queries use ..._cover by name.
 * - idx_session_events_canonical_chat: only served the rare chat-merge UPDATE.
 *
 * Together they were ~360MB of the 1.3GB index footprint (audit 2026-10-20).
 * Dropping is idempotent and safe to repeat on every boot.
 */
export function dropRedundantSessionEventIndexes(database: Database): void {
  const redundant = [
    "idx_session_events_key_time",
    "idx_session_events_name_time",
    "idx_session_events_type_time",
    "idx_session_events_chat_time",
    "idx_session_events_rollup_turns",
    "idx_session_events_canonical_chat",
  ];
  for (const name of redundant) {
    database.exec(`DROP INDEX IF EXISTS ${name}`);
  }
}

function ensureIdentityChatMigrations(database: Database): void {
  ensureColumn(database, "message_metadata", "canonical_chat_id", "TEXT");
  ensureColumn(database, "message_metadata", "actor_type", "TEXT");
  ensureColumn(database, "message_metadata", "contact_id", "TEXT");
  ensureColumn(database, "message_metadata", "agent_id", "TEXT");
  ensureColumn(database, "message_metadata", "platform_identity_id", "TEXT");
  ensureColumn(database, "message_metadata", "raw_sender_id", "TEXT");
  ensureColumn(database, "message_metadata", "normalized_sender_id", "TEXT");
  ensureColumn(database, "message_metadata", "identity_confidence", "REAL");
  ensureColumn(database, "message_metadata", "identity_provenance_json", "TEXT");

  ensureColumn(database, "session_events", "canonical_chat_id", "TEXT");
  ensureColumn(database, "session_events", "actor_type", "TEXT");
  ensureColumn(database, "session_events", "contact_id", "TEXT");
  ensureColumn(database, "session_events", "actor_agent_id", "TEXT");
  ensureColumn(database, "session_events", "platform_identity_id", "TEXT");
  ensureColumn(database, "session_events", "raw_sender_id", "TEXT");
  ensureColumn(database, "session_events", "normalized_sender_id", "TEXT");
  ensureColumn(database, "session_events", "identity_confidence", "REAL");
  ensureColumn(database, "session_events", "identity_provenance_json", "TEXT");
  ensureColumn(database, "chats", "actor_id", "TEXT");
  ensureColumn(database, "chats", "agent_id", "TEXT");
  ensureColumn(database, "chat_messages", "client_message_id", "TEXT");
  ensureColumn(database, "chat_messages", "actor_id", "TEXT");
  ensureColumn(database, "chat_messages", "origin_session_key", "TEXT");
  ensureColumn(database, "chat_messages", "revision", "INTEGER");
  ensureColumn(database, "chat_messages", "state", "TEXT");
  ensureColumn(database, "chat_messages", "edited_at", "INTEGER");
  ensureColumn(database, "chat_messages", "deleted_at", "INTEGER");

  database.exec(
    "CREATE INDEX IF NOT EXISTS idx_message_metadata_canonical_chat ON message_metadata(canonical_chat_id)",
  );
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_actor_agent ON chats(actor_id, agent_id) WHERE actor_id IS NOT NULL AND agent_id IS NOT NULL",
  );
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_client_idempotency ON chat_messages(chat_id, actor_id, client_message_id) WHERE actor_id IS NOT NULL AND client_message_id IS NOT NULL",
  );
  database.exec(
    "CREATE INDEX IF NOT EXISTS idx_chat_messages_origin_session_time ON chat_messages(origin_session_key, provider_timestamp, ingested_at) WHERE origin_session_key IS NOT NULL",
  );

  // sessions/attach owns the output attachment. Remove legacy focus state
  // so old focus rows cannot surprise a future downgrade/inspection path.
  database.exec("DROP TABLE IF EXISTS session_focus");
  ensureColumn(database, "session_chat_subscriptions", "output_attached_at", "INTEGER");

  // sessions/attach: enforce the spec invariant that a chat can only be
  // active in one session at a time. Order matters here:
  //   1. dedupe any existing duplicates (soft-detach all but the most
  //      recent active row per chat) so the UNIQUE index can install;
  //   2. drop any legacy non-unique index by the same name (created by
  //      older code on this branch);
  //   3. install the partial UNIQUE active-chat index;
  //   4. one-time convert leftover session_chat_bindings into
  //      subscriptions (never a second output; never resurrect a
  //      detached pair), then DROP the legacy table;
  //   5. assign a default output only when a session has none;
  //   6. install the partial UNIQUE output-per-session index.
  // The whole sequence is wrapped in a transaction so a concurrent
  // writer (e.g. the daemon's consumer doing `attachChatToSession`)
  // cannot squeeze an INSERT between dedupe and CREATE UNIQUE INDEX,
  // which would make the CREATE fail and leave the migration half-done.
  database.transaction(() => {
    runSessionChatSubscriptionMigrations(database);
  })();
}

/**
 * Test-only: re-run the subscription migration (dedupe, one-time legacy
 * binding convert/drop, output backfill, unique indexes) on the current
 * database. Production callers must rely on `ensureIdentityChatMigrations`
 * running at startup. Safe to call repeatedly.
 */
export function dbRunSessionAttachMigrationForTests(): void {
  runSessionChatSubscriptionMigrations(getDb());
}

function runSessionChatSubscriptionMigrations(database: Database): void {
  dedupeSessionChatSubscriptions(database);
  database.exec("DROP INDEX IF EXISTS idx_session_chat_subscriptions_active_chat");
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_session_chat_subscriptions_active_chat ON session_chat_subscriptions(chat_id) WHERE detached_at IS NULL",
  );
  migrateAndDropSessionChatBindings(database);
  backfillSessionOutputAttachments(database);
  database.exec("DROP INDEX IF EXISTS idx_session_chat_subscriptions_output_target");
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_session_chat_subscriptions_output_target ON session_chat_subscriptions(session_key) WHERE detached_at IS NULL AND output_attached_at IS NOT NULL",
  );
}

function tableExists(database: Database, name: string): boolean {
  const row = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
    | { 1: number }
    | undefined;
  return Boolean(row);
}

function dedupeSessionChatSubscriptions(database: Database): void {
  const now = Date.now();
  const result = database
    .prepare(
      `
      UPDATE session_chat_subscriptions
      SET detached_at = ?, updated_at = ?
      WHERE detached_at IS NULL
        AND id NOT IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY chat_id
                     ORDER BY updated_at DESC, id DESC
                   ) AS rn
            FROM session_chat_subscriptions
            WHERE detached_at IS NULL
          )
          WHERE rn = 1
        )
    `,
    )
    .run(now, now);
  if (result.changes > 0) {
    log.warn("Detached duplicate active session_chat_subscriptions (kept most recent per chat)", {
      rows: result.changes,
    });
  }
}

/**
 * One-time retirement of `session_chat_bindings`.
 *
 * Existing active subscriptions win. A leftover binding is converted only
 * when that chat has no active subscription and the (session, chat) pair
 * has no prior subscription row (active or detached). Converted rows are
 * inserted without output so a second output cannot violate the unique
 * session output index; `backfillSessionOutputAttachments` assigns output
 * only when a session has none. The table is then dropped and is never
 * created again.
 */
function migrateAndDropSessionChatBindings(database: Database): void {
  if (!tableExists(database, "session_chat_bindings")) return;

  const result = database
    .prepare(
      `
      INSERT INTO session_chat_subscriptions (
        session_key, chat_id, role, attached_by_type, attached_by_id,
        attached_reason, context_snapshot_at_attach_json,
        output_attached_at, created_at, updated_at, detached_at
      )
      SELECT
        ranked.session_key, ranked.chat_id, 'primary', 'system', NULL,
        'migrate-from-session-chat-bindings', NULL,
        NULL, ranked.created_at, ranked.updated_at, NULL
      FROM (
        SELECT b.session_key,
               b.chat_id,
               b.created_at,
               b.updated_at,
               ROW_NUMBER() OVER (
                 PARTITION BY b.chat_id
                 ORDER BY b.updated_at DESC, b.session_key
               ) AS rn
        FROM session_chat_bindings b
      ) ranked
      WHERE ranked.rn = 1
        AND NOT EXISTS (
          SELECT 1 FROM session_chat_subscriptions s
          WHERE s.chat_id = ranked.chat_id
            AND s.detached_at IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM session_chat_subscriptions s
          WHERE s.session_key = ranked.session_key
            AND s.chat_id = ranked.chat_id
        )
    `,
    )
    .run();
  if (result.changes > 0) {
    log.info("Migrated session_chat_bindings into session_chat_subscriptions", { rows: result.changes });
  }
  database.exec("DROP TABLE IF EXISTS session_chat_bindings");
}

function backfillSessionOutputAttachments(database: Database): void {
  const now = Date.now();
  const result = database
    .prepare(
      `
      UPDATE session_chat_subscriptions
      SET output_attached_at = MAX(?, updated_at + 1),
          updated_at = MAX(?, updated_at + 1)
      WHERE id IN (
        SELECT id FROM (
          SELECT s.id,
                 ROW_NUMBER() OVER (
                   PARTITION BY s.session_key
                   ORDER BY CASE WHEN s.role = 'primary' THEN 0 ELSE 1 END,
                            s.updated_at DESC,
                            s.id DESC
                 ) AS rn
          FROM session_chat_subscriptions s
          WHERE s.detached_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM session_chat_subscriptions o
              WHERE o.session_key = s.session_key
                AND o.detached_at IS NULL
                AND o.output_attached_at IS NOT NULL
            )
        )
        WHERE rn = 1
      )
    `,
    )
    .run(now, now);
  if (result.changes > 0) {
    log.info("Backfilled session output attachments", { rows: result.changes });
  }
}

function cleanJsonRecord(value: Record<string, unknown> | null | undefined): string | null {
  if (!value || Object.keys(value).length === 0) return null;
  return JSON.stringify(value);
}

function parseJsonRecord(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mergeJsonRecords(
  ...values: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = {};
  for (const value of values) {
    if (!value) continue;
    Object.assign(merged, value);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function normalizeChannelId(channel: string | null | undefined): string {
  const cleaned = channel
    ?.trim()
    .toLowerCase()
    .replace(/-baileys$/, "");
  return cleaned || "unknown";
}

function normalizeChatIdentity(channel: string, platformChatId: string, chatType?: ChatType): string {
  const trimmed = platformChatId.trim();
  if (!trimmed) return "unknown";
  const threadSeparator = trimmed.indexOf("#");
  if (threadSeparator !== -1) {
    const baseChatId = trimmed.slice(0, threadSeparator);
    const threadId = trimmed
      .slice(threadSeparator + 1)
      .trim()
      .toLowerCase();
    const baseType =
      chatType === "thread" || chatType === "unknown" || !chatType ? inferChatType(baseChatId, undefined) : chatType;
    const normalizedBase = normalizeChatIdentity(channel, baseChatId, baseType);
    return threadId ? `${normalizedBase}#${threadId}` : normalizedBase;
  }
  if (channel === "whatsapp") {
    const normalized = normalizePhone(trimmed);
    if (chatType === "group" || normalized.startsWith("group:") || trimmed.endsWith("@g.us")) {
      return normalized.startsWith("group:") ? normalized : `group:${normalized}`;
    }
    return normalized || trimmed.toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function dbContactDmNormalizedChatId(contactId: string): string {
  const trimmed = contactId.trim();
  if (!trimmed) throw new Error("contactId is required to canonicalize a DM chat");
  return `contact:${trimmed}`;
}

function inferChatType(platformChatId: string, explicit?: ChatType | null): ChatType {
  if (explicit && explicit !== "unknown") return explicit;
  if (platformChatId.includes("#")) return "thread";
  if (platformChatId.endsWith("@g.us") || platformChatId.startsWith("group:")) return "group";
  return "dm";
}

function rowToChat(row: ChatRow): ChatRecord {
  return {
    id: row.id,
    channel: row.channel,
    instanceId: row.instance_id,
    platformChatId: row.platform_chat_id,
    normalizedChatId: row.normalized_chat_id,
    actorId: row.actor_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    chatType: row.chat_type as ChatType,
    title: row.title ?? undefined,
    avatarUrl: row.avatar_url ?? undefined,
    metadata: parseJsonRecord(row.metadata_json),
    rawProvenance: parseJsonRecord(row.raw_provenance_json),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToChatParticipant(row: ChatParticipantRow): ChatParticipantRecord {
  return {
    id: row.id,
    chatId: row.chat_id,
    participantType: inferChatParticipantType({
      contactId: row.contact_id,
      agentId: row.agent_id,
    }),
    platformIdentityId: row.platform_identity_id ?? undefined,
    contactId: row.contact_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    rawPlatformUserId: row.raw_platform_user_id ?? undefined,
    normalizedPlatformUserId: row.normalized_platform_user_id ?? undefined,
    role: row.role,
    status: row.status,
    source: row.source,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToChatMessage(row: ChatMessageRow): ChatMessageRecord {
  return {
    id: row.id,
    chatId: row.chat_id,
    channel: row.channel,
    instanceId: row.instance_id,
    providerMessageId: row.provider_message_id,
    clientMessageId: row.client_message_id ?? undefined,
    rawChatId: row.raw_chat_id,
    rawSenderId: row.raw_sender_id ?? undefined,
    normalizedSenderId: row.normalized_sender_id ?? undefined,
    actorType: row.actor_type,
    actorId: row.actor_id ?? undefined,
    contactId: row.contact_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    originSessionKey: row.origin_session_key ?? undefined,
    platformIdentityId: row.platform_identity_id ?? undefined,
    messageType: row.message_type ?? undefined,
    content: parseJsonRecord(row.content_json),
    rawProvenance: parseJsonRecord(row.raw_provenance_json),
    revision: row.revision ?? undefined,
    state: row.state ?? undefined,
    providerTimestamp: row.provider_timestamp ?? undefined,
    editedAt: row.edited_at ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
    ingestedAt: row.ingested_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function chatMessageSortKey(row: Pick<ChatMessageRow, "id" | "provider_timestamp" | "ingested_at">): string {
  const primary = String(row.provider_timestamp ?? row.ingested_at).padStart(13, "0");
  const ingested = String(row.ingested_at).padStart(13, "0");
  return `${primary}:${ingested}:${row.id}`;
}

function rowToChatMessageWithSortKey(row: ChatMessageWithSortKeyRow): ChatMessageWithSortKey {
  return {
    ...rowToChatMessage(row),
    sortKey: row.message_sort_key || chatMessageSortKey(row),
  };
}

function rowToChannelBackendIngressReceipt(row: ChannelBackendIngressReceiptRow): ChannelBackendIngressReceiptRecord {
  const external = parseJsonRecord(row.external_json);
  const prompt = parseJsonRecord(row.prompt_json);
  if (
    !external ||
    typeof external.channelKind !== "string" ||
    typeof external.connectionId !== "string" ||
    typeof external.conversationId !== "string" ||
    typeof external.senderId !== "string" ||
    typeof external.messageId !== "string"
  ) {
    throw new Error(`Channel backend ingress receipt ${row.id} has invalid external identity`);
  }
  return {
    id: row.id,
    channelInstanceId: row.channel_instance_id,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    initialRequestId: row.initial_request_id,
    localActorId: row.local_actor_id,
    agentId: row.agent_id,
    chatId: row.chat_id,
    messageId: row.message_id,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    turnId: row.turn_id,
    external: {
      channelKind: external.channelKind,
      connectionId: external.connectionId,
      conversationId: external.conversationId,
      senderId: external.senderId,
      messageId: external.messageId,
    },
    ...(prompt ? { prompt } : {}),
    state: row.state,
    ...(row.publish_claim_id ? { publishClaimId: row.publish_claim_id } : {}),
    ...(row.publish_claim_expires_at !== null ? { publishClaimExpiresAt: row.publish_claim_expires_at } : {}),
    ...(row.published_at !== null ? { publishedAt: row.published_at } : {}),
    acceptedAt: row.accepted_at,
    updatedAt: row.updated_at,
  };
}

function rowToChannelBackendRuntimeState(row: ChannelBackendRuntimeStateRow): ChannelBackendRuntimeStateRecord {
  const terminalError = parseJsonRecord(row.terminal_error_json);
  return {
    ...(row.trace_turn_id ? { traceTurnId: row.trace_turn_id } : {}),
    turnId: row.turn_id,
    state: row.state,
    lastSequence: row.last_sequence,
    lastDeltaSequence: row.last_delta_sequence,
    ...(row.assistant_message_id ? { assistantMessageId: row.assistant_message_id } : {}),
    ...(row.runtime_generation_id ? { runtimeGenerationId: row.runtime_generation_id } : {}),
    ...(terminalError ? { terminalError } : {}),
    updatedAt: row.updated_at,
  };
}

function rowToChannelBackendRuntimeInterrupt(
  row: ChannelBackendRuntimeInterruptRow,
): ChannelBackendRuntimeInterruptRecord {
  return {
    turnId: row.turn_id,
    idempotencyKey: row.idempotency_key,
    requestId: row.request_id,
    state: row.state,
    ...(row.publish_claim_id ? { publishClaimId: row.publish_claim_id } : {}),
    ...(row.publish_claim_expires_at !== null ? { publishClaimExpiresAt: row.publish_claim_expires_at } : {}),
    ...(row.published_at !== null ? { publishedAt: row.published_at } : {}),
    requestedAt: row.requested_at,
    updatedAt: row.updated_at,
  };
}

function assertChannelBackendRuntimeTransition(
  current: ChannelBackendRuntimeState,
  next: ChannelBackendRuntimeState,
): void {
  if (current === "completed" || current === "failed" || current === "interrupted") {
    if (current !== next) {
      throw new Error(`Channel runtime turn is already terminal: ${current}`);
    }
    throw new Error(`Channel runtime turn already recorded terminal state ${current}`);
  }
  if (next === "accepted" && current !== "accepted") {
    throw new Error(`Channel runtime state cannot transition from ${current} to accepted`);
  }
}

function parsePositiveIntegerOption(value: number | string | null | undefined, optionName: string): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${optionName} must be a positive integer`);
  }
  return parsed;
}

function rawPayloadRecord(rawProvenance: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const rawPayload = rawProvenance?.rawPayload;
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return undefined;
  return rawPayload as Record<string, unknown>;
}

function providerTimestampFromRawProvenance(rawProvenanceJson: string | null): number | undefined {
  const rawPayload = rawPayloadRecord(parseJsonRecord(rawProvenanceJson));
  return timestampLikeToMs(rawPayload?.messageTimestamp);
}

function rowToChatReadingList(row: ChatReadingListRow): ChatReadingListRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    visibility: row.visibility,
    mode: row.mode,
    selector: parseJsonRecord(row.selector_json),
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? undefined,
  };
}

function rowToChatReadingListMember(row: ChatReadingListMemberRow): ChatReadingListMemberRecord {
  return {
    id: row.id,
    listId: row.list_id,
    chatId: row.chat_id,
    source: row.source,
    reason: row.reason ?? undefined,
    priority: row.priority,
    metadata: parseJsonRecord(row.metadata_json),
    addedAt: row.added_at,
    removedAt: row.removed_at ?? undefined,
  };
}

function rowToChatReadingCursor(row: ChatReadingCursorRow): ChatReadingCursorRecord {
  return {
    id: row.id,
    listId: row.list_id,
    chatId: row.chat_id,
    readerType: row.reader_type,
    readerId: row.reader_id,
    lastReadMessageId: row.last_read_message_id ?? undefined,
    lastReadMessageSortKey: row.last_read_message_sort_key ?? undefined,
    lastReadEventId: row.last_read_event_id ?? undefined,
    lastReadEventSortKey: row.last_read_event_sort_key ?? undefined,
    lastReadAt: row.last_read_at ?? undefined,
    readReason: row.read_reason ?? undefined,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSessionParticipant(row: SessionParticipantRow): SessionParticipantRecord {
  return {
    id: row.id,
    sessionKey: row.session_key,
    ownerType: row.owner_type as SessionParticipantOwnerType,
    ownerId: row.owner_id ?? undefined,
    platformIdentityId: row.platform_identity_id ?? undefined,
    role: row.role,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    messageCount: row.message_count,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function upsertChat(database: Database, input: UpsertChatInput): ChatRecord {
  const now = input.seenAt ?? Date.now();
  const channel = normalizeChannelId(input.channel);
  const instanceId = input.instanceId?.trim() ?? "";
  const chatType = inferChatType(input.platformChatId, input.chatType);
  const existingByPlatform = findChatByPlatformOrAlias(database, channel, instanceId, input.platformChatId);
  const normalizedChatId =
    existingByPlatform?.normalized_chat_id ||
    input.normalizedChatId?.trim() ||
    normalizeChatIdentity(channel, input.platformChatId, chatType);
  const id = semanticId("chat", [channel, instanceId, normalizedChatId]);

  const inserted = database
    .prepare(
      `
      INSERT INTO chats (
        id, channel, instance_id, platform_chat_id, normalized_chat_id, chat_type,
        title, avatar_url, metadata_json, raw_provenance_json,
        first_seen_at, last_seen_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel, instance_id, normalized_chat_id) DO NOTHING
    `,
    )
    .run(
      id,
      channel,
      instanceId,
      input.platformChatId,
      normalizedChatId,
      chatType,
      input.title ?? null,
      input.avatarUrl ?? null,
      cleanJsonRecord(input.metadata),
      cleanJsonRecord(input.rawProvenance),
      now,
      now,
      now,
      now,
    );
  // Only the writer whose INSERT took effect created the chat; a concurrent or
  // repeated upsert falls through to the update below and announces nothing.
  const created = inserted.changes > 0;
  if (!created) {
    database
      .prepare(
        `
        UPDATE chats SET
          platform_chat_id = ?,
          chat_type = ?,
          title = COALESCE(?, title),
          avatar_url = COALESCE(?, avatar_url),
          metadata_json = COALESCE(?, metadata_json),
          raw_provenance_json = COALESCE(?, raw_provenance_json),
          last_seen_at = MAX(last_seen_at, ?),
          updated_at = ?
        WHERE channel = ? AND instance_id = ? AND normalized_chat_id = ?
      `,
      )
      .run(
        input.platformChatId,
        chatType,
        input.title ?? null,
        input.avatarUrl ?? null,
        cleanJsonRecord(input.metadata),
        cleanJsonRecord(input.rawProvenance),
        now,
        now,
        channel,
        instanceId,
        normalizedChatId,
      );
  }

  const row = database
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND normalized_chat_id = ?")
    .get(channel, instanceId, normalizedChatId) as ChatRow;
  const chat = rowToChat(row);
  if (created) {
    notifyChatCreated(chat, () => Boolean(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chat.id)));
  }
  return chat;
}

const OPAQUE_CANONICAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;
const CANONICAL_CHAT_ID_PATTERN = /^chat_[0-9a-f]{24}$/;

function normalizeOpaqueCanonicalId(value: string, label: string): string {
  const normalized = value.trim();
  if (!OPAQUE_CANONICAL_ID_PATTERN.test(normalized)) {
    throw new Error(`${label} must be an opaque URL-safe identifier of 128 characters or fewer`);
  }
  return normalized;
}

function normalizeCanonicalChatId(value: string): string {
  const normalized = value.trim();
  if (!CANONICAL_CHAT_ID_PATTERN.test(normalized)) {
    throw new Error("chatId must use the canonical chat_<24 hex> form");
  }
  return normalized;
}

function normalizeCanonicalMessageType(value: string | null | undefined): string {
  const normalized = (value ?? "text").trim();
  if (!normalized) throw new Error("messageType is required");
  if (normalized.length > 128) throw new Error("messageType must be 128 characters or fewer");
  return normalized;
}

function ensureActorAgentChat(database: Database, input: EnsureActorAgentChatInput): EnsureActorAgentChatResult {
  const actorId = normalizeOpaqueCanonicalId(input.actorId, "actorId");
  const agentId = normalizeOpaqueCanonicalId(input.agentId, "agentId");
  const clientRequestId = normalizeOpaqueCanonicalId(input.clientRequestId, "clientRequestId");
  const agent = database.prepare("SELECT id FROM agents WHERE id = ?").get(agentId) as { id: string } | undefined;
  if (!agent) throw new Error(`Agent not found: ${agentId}`);

  const existing = database.prepare("SELECT * FROM chats WHERE actor_id = ? AND agent_id = ?").get(actorId, agentId) as
    | ChatRow
    | undefined;
  if (existing) {
    return {
      chat: rowToChat(existing),
      created: false,
      clientRequestId,
    };
  }

  const now = input.seenAt ?? Date.now();
  const channel = "ravi";
  const instanceId = "";
  const normalizedChatId = semanticId("actor_agent", [actorId, agentId]);
  const id = semanticId("chat", [channel, instanceId, normalizedChatId]);
  const inserted = database
    .prepare(
      `
      INSERT INTO chats (
        id, channel, instance_id, platform_chat_id, normalized_chat_id,
        actor_id, agent_id, chat_type, title, avatar_url, metadata_json, raw_provenance_json,
        first_seen_at, last_seen_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'dm', NULL, NULL, NULL, NULL, ?, ?, ?, ?)
      ON CONFLICT(actor_id, agent_id)
        WHERE actor_id IS NOT NULL AND agent_id IS NOT NULL
        DO NOTHING
    `,
    )
    .run(id, channel, instanceId, normalizedChatId, normalizedChatId, actorId, agentId, now, now, now, now);

  const row = database.prepare("SELECT * FROM chats WHERE actor_id = ? AND agent_id = ?").get(actorId, agentId) as
    | ChatRow
    | undefined;
  if (!row) throw new Error(`Chat ensure failed for actor ${actorId} and agent ${agentId}`);
  return {
    chat: rowToChat(row),
    created: inserted.changes > 0,
    clientRequestId,
  };
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function chatPlatformAliases(row: ChatRow): string[] {
  const provenance = parseJsonRecord(row.raw_provenance_json);
  const canonicalization =
    provenance?.canonicalization && typeof provenance.canonicalization === "object"
      ? (provenance.canonicalization as Record<string, unknown>)
      : {};
  const platformChatIds = Array.isArray(canonicalization.platformChatIds)
    ? canonicalization.platformChatIds.filter((value): value is string => typeof value === "string")
    : [];
  return uniqueStrings([row.platform_chat_id, ...platformChatIds]);
}

function findChatByPlatformOrAlias(
  database: Database,
  channel: string,
  instanceId: string,
  platformChatId: string,
): ChatRow | undefined {
  const exact = database
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND platform_chat_id = ?")
    .get(channel, instanceId, platformChatId) as ChatRow | undefined;
  if (exact) return exact;

  const rows = database
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND raw_provenance_json IS NOT NULL")
    .all(channel, instanceId) as ChatRow[];
  return rows.find((row) => chatPlatformAliases(row).includes(platformChatId));
}

function mergeChatCanonicalizationProvenance(
  target: ChatRow,
  source: ChatRow | null,
  input: CanonicalizeDmChatForContactInput,
): Record<string, unknown> {
  const existingTarget = parseJsonRecord(target.raw_provenance_json) ?? {};
  const existingSource = source ? (parseJsonRecord(source.raw_provenance_json) ?? {}) : {};
  const existingCanonicalization =
    existingTarget.canonicalization && typeof existingTarget.canonicalization === "object"
      ? (existingTarget.canonicalization as Record<string, unknown>)
      : {};
  const previousPlatformChatIds = Array.isArray(existingCanonicalization.platformChatIds)
    ? existingCanonicalization.platformChatIds.filter((value): value is string => typeof value === "string")
    : [];
  const previousMergedChatIds = Array.isArray(existingCanonicalization.mergedChatIds)
    ? existingCanonicalization.mergedChatIds.filter((value): value is string => typeof value === "string")
    : [];
  return mergeJsonRecords(existingSource, existingTarget, input.rawProvenance ?? undefined, {
    canonicalization: {
      ...existingCanonicalization,
      source: "contact_dm",
      contactId: input.contactId,
      platformChatIds: uniqueStrings([
        ...previousPlatformChatIds,
        target.platform_chat_id,
        source?.platform_chat_id,
        input.platformChatId,
      ]),
      mergedChatIds: uniqueStrings([
        ...previousMergedChatIds,
        source?.id && source.id !== target.id ? source.id : null,
      ]),
    },
  })!;
}

function mergeChatMessagesIntoTarget(
  database: Database,
  sourceChatId: string,
  targetChatId: string,
  now: number,
): void {
  const rows = database.prepare("SELECT * FROM chat_messages WHERE chat_id = ?").all(sourceChatId) as ChatMessageRow[];
  for (const row of rows) {
    const existing = database
      .prepare(
        `
        SELECT *
        FROM chat_messages
        WHERE channel = ? AND instance_id = ? AND chat_id = ? AND provider_message_id = ?
      `,
      )
      .get(row.channel, row.instance_id, targetChatId, row.provider_message_id) as ChatMessageRow | undefined;
    if (!existing) {
      database
        .prepare("UPDATE chat_messages SET chat_id = ?, updated_at = ? WHERE id = ?")
        .run(targetChatId, now, row.id);
      continue;
    }
    const mergedProvenance = mergeJsonRecords(
      parseJsonRecord(existing.raw_provenance_json),
      parseJsonRecord(row.raw_provenance_json),
      { mergedFromChatId: sourceChatId },
    );
    database
      .prepare(
        `
        UPDATE chat_messages
        SET raw_sender_id = COALESCE(raw_sender_id, ?),
            normalized_sender_id = COALESCE(normalized_sender_id, ?),
            actor_type = CASE WHEN actor_type = 'unknown' AND ? != 'unknown' THEN ? ELSE actor_type END,
            contact_id = COALESCE(contact_id, ?),
            agent_id = COALESCE(agent_id, ?),
            platform_identity_id = COALESCE(platform_identity_id, ?),
            message_type = COALESCE(message_type, ?),
            content_json = COALESCE(content_json, ?),
            raw_provenance_json = COALESCE(?, raw_provenance_json),
            provider_timestamp = COALESCE(provider_timestamp, ?),
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        row.raw_sender_id,
        row.normalized_sender_id,
        row.actor_type,
        row.actor_type,
        row.contact_id,
        row.agent_id,
        row.platform_identity_id,
        row.message_type,
        row.content_json,
        cleanJsonRecord(mergedProvenance),
        row.provider_timestamp,
        now,
        existing.id,
      );
    database.prepare("DELETE FROM chat_messages WHERE id = ?").run(row.id);
  }
}

function mergeChatParticipantsIntoTarget(
  database: Database,
  sourceChatId: string,
  targetChatId: string,
  now: number,
): void {
  const rows = database
    .prepare("SELECT * FROM chat_participants WHERE chat_id = ?")
    .all(sourceChatId) as ChatParticipantRow[];
  for (const row of rows) {
    upsertChatParticipant(database, {
      chatId: targetChatId,
      platformIdentityId: row.platform_identity_id,
      contactId: row.contact_id,
      agentId: row.agent_id,
      rawPlatformUserId: row.raw_platform_user_id,
      normalizedPlatformUserId: row.normalized_platform_user_id ?? undefined,
      role: row.role,
      status: row.status,
      source: row.source,
      metadata: mergeJsonRecords(parseJsonRecord(row.metadata_json), {
        canonicalizedFromChatId: sourceChatId,
      }),
      seenAt: Math.max(row.last_seen_at, now),
    });
    database.prepare("DELETE FROM chat_participants WHERE id = ?").run(row.id);
  }
}

function mergeSessionChatSubscriptionsIntoTarget(
  database: Database,
  sourceChatId: string,
  targetChatId: string,
  now: number,
): void {
  const rows = database
    .prepare("SELECT id, session_key, detached_at FROM session_chat_subscriptions WHERE chat_id = ?")
    .all(sourceChatId) as Array<{
    id: number;
    session_key: string;
    detached_at: number | null;
  }>;
  for (const row of rows) {
    const activeTarget = database
      .prepare("SELECT 1 FROM session_chat_subscriptions WHERE chat_id = ? AND detached_at IS NULL")
      .get(targetChatId);
    const activePair = database
      .prepare("SELECT 1 FROM session_chat_subscriptions WHERE session_key = ? AND chat_id = ? AND detached_at IS NULL")
      .get(row.session_key, targetChatId);
    if (row.detached_at === null && (activeTarget || activePair)) {
      database
        .prepare("UPDATE session_chat_subscriptions SET detached_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, row.id);
      continue;
    }
    database
      .prepare("UPDATE session_chat_subscriptions SET chat_id = ?, updated_at = ? WHERE id = ?")
      .run(targetChatId, now, row.id);
  }
}

function mergeReadingListMembersIntoTarget(
  database: Database,
  sourceChatId: string,
  targetChatId: string,
  now: number,
): void {
  const rows = database
    .prepare("SELECT id, list_id, removed_at FROM chat_reading_list_members WHERE chat_id = ?")
    .all(sourceChatId) as Array<{
    id: string;
    list_id: string;
    removed_at: number | null;
  }>;
  for (const row of rows) {
    const activeTarget = database
      .prepare("SELECT 1 FROM chat_reading_list_members WHERE list_id = ? AND chat_id = ? AND removed_at IS NULL")
      .get(row.list_id, targetChatId);
    if (row.removed_at === null && activeTarget) {
      database.prepare("UPDATE chat_reading_list_members SET removed_at = ? WHERE id = ?").run(now, row.id);
    } else {
      database.prepare("UPDATE chat_reading_list_members SET chat_id = ? WHERE id = ?").run(targetChatId, row.id);
    }
  }
}

function mergeReadingCursorsIntoTarget(
  database: Database,
  sourceChatId: string,
  targetChatId: string,
  now: number,
): void {
  const rows = database.prepare("SELECT * FROM chat_reading_cursors WHERE chat_id = ?").all(sourceChatId) as Array<{
    id: string;
    list_id: string;
    reader_type: string;
    reader_id: string;
    last_read_message_id: string | null;
    last_read_message_sort_key: string | null;
    last_read_event_id: string | null;
    last_read_event_sort_key: string | null;
    last_read_at: number | null;
    read_reason: string | null;
    metadata_json: string | null;
    updated_at: number;
  }>;
  for (const row of rows) {
    const existing = database
      .prepare(
        `
        SELECT id, updated_at
        FROM chat_reading_cursors
        WHERE list_id = ? AND chat_id = ? AND reader_type = ? AND reader_id = ?
      `,
      )
      .get(row.list_id, targetChatId, row.reader_type, row.reader_id) as { id: string; updated_at: number } | undefined;
    if (!existing) {
      database
        .prepare("UPDATE chat_reading_cursors SET chat_id = ?, updated_at = ? WHERE id = ?")
        .run(targetChatId, now, row.id);
      continue;
    }
    if (row.updated_at > existing.updated_at) {
      database
        .prepare(
          `
          UPDATE chat_reading_cursors
          SET last_read_message_id = ?,
              last_read_message_sort_key = ?,
              last_read_event_id = ?,
              last_read_event_sort_key = ?,
              last_read_at = ?,
              read_reason = ?,
              metadata_json = ?,
              updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          row.last_read_message_id,
          row.last_read_message_sort_key,
          row.last_read_event_id,
          row.last_read_event_sort_key,
          row.last_read_at,
          row.read_reason,
          row.metadata_json,
          now,
          existing.id,
        );
    }
    database.prepare("DELETE FROM chat_reading_cursors WHERE id = ?").run(row.id);
  }
  database
    .prepare("UPDATE chat_reading_cursor_events SET chat_id = ? WHERE chat_id = ?")
    .run(targetChatId, sourceChatId);
}

function canonicalizeDmChatForContact(database: Database, input: CanonicalizeDmChatForContactInput): ChatRecord {
  const contactId = input.contactId.trim();
  if (!contactId) throw new Error("contactId is required to canonicalize a DM chat");
  const source = database.prepare("SELECT * FROM chats WHERE id = ?").get(input.chatId) as ChatRow | undefined;
  if (!source) throw new Error(`Chat not found: ${input.chatId}`);
  if (source.chat_type !== "dm") return rowToChat(source);

  const now = input.seenAt ?? Date.now();
  const normalizedChatId = dbContactDmNormalizedChatId(contactId);
  const target = database
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND normalized_chat_id = ?")
    .get(source.channel, source.instance_id, normalizedChatId) as ChatRow | undefined;
  const targetRow = target ?? source;
  const rawProvenance = mergeChatCanonicalizationProvenance(targetRow, target ? source : null, input);

  if (!target || target.id === source.id) {
    database
      .prepare(
        `
        UPDATE chats
        SET normalized_chat_id = ?,
            platform_chat_id = COALESCE(?, platform_chat_id),
            title = COALESCE(?, title),
            avatar_url = COALESCE(?, avatar_url),
            raw_provenance_json = ?,
            last_seen_at = MAX(last_seen_at, ?),
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        normalizedChatId,
        input.platformChatId ?? null,
        input.title ?? null,
        input.avatarUrl ?? null,
        cleanJsonRecord(rawProvenance),
        now,
        now,
        source.id,
      );
    const row = database.prepare("SELECT * FROM chats WHERE id = ?").get(source.id) as ChatRow;
    return rowToChat(row);
  }

  mergeChatMessagesIntoTarget(database, source.id, target.id, now);
  mergeChatParticipantsIntoTarget(database, source.id, target.id, now);
  mergeSessionChatSubscriptionsIntoTarget(database, source.id, target.id, now);
  mergeReadingListMembersIntoTarget(database, source.id, target.id, now);
  mergeReadingCursorsIntoTarget(database, source.id, target.id, now);

  database
    .prepare("UPDATE message_metadata SET canonical_chat_id = ? WHERE canonical_chat_id = ?")
    .run(target.id, source.id);
  database
    .prepare("UPDATE session_events SET canonical_chat_id = ? WHERE canonical_chat_id = ?")
    .run(target.id, source.id);
  database
    .prepare(
      `
      UPDATE chats
      SET platform_chat_id = COALESCE(?, platform_chat_id),
          title = COALESCE(?, title),
          avatar_url = COALESCE(?, avatar_url),
          raw_provenance_json = ?,
          first_seen_at = MIN(first_seen_at, ?),
          last_seen_at = MAX(last_seen_at, ?),
          updated_at = ?
      WHERE id = ?
    `,
    )
    .run(
      input.platformChatId ?? source.platform_chat_id,
      input.title ?? source.title,
      input.avatarUrl ?? source.avatar_url,
      cleanJsonRecord(rawProvenance),
      source.first_seen_at,
      Math.max(source.last_seen_at, now),
      now,
      target.id,
    );
  database.prepare("DELETE FROM chats WHERE id = ?").run(source.id);

  const row = database.prepare("SELECT * FROM chats WHERE id = ?").get(target.id) as ChatRow;
  return rowToChat(row);
}

function normalizedParticipantId(input: UpsertChatParticipantInput): string | null {
  const explicit = input.normalizedPlatformUserId?.trim();
  if (explicit) return explicit;
  const raw = input.rawPlatformUserId?.trim();
  if (!raw) return null;
  return normalizePhone(raw) || raw.toLowerCase();
}

function inferChatParticipantType(input: { contactId?: string | null; agentId?: string | null }): ChatParticipantType {
  if (input.agentId) return "agent";
  if (input.contactId) return "contact";
  return "raw";
}

function validateChatParticipantInput(input: UpsertChatParticipantInput): void {
  if (input.contactId && input.agentId) {
    throw new Error("Chat participant cannot be both contact and agent");
  }
}

function chatParticipantSemanticParts(
  input: UpsertChatParticipantInput,
  normalized: string | null,
): Array<string | null | undefined> {
  if (input.agentId) return [input.chatId, "agent", input.agentId];
  if (input.contactId) return [input.chatId, "contact", input.contactId];
  if (input.platformIdentityId) return [input.chatId, "platform", input.platformIdentityId];
  return [input.chatId, "raw", normalized];
}

interface ExistingChatParticipantMatches {
  semantic?: string;
  contact?: string;
  agent?: string;
  platform?: string;
  raw?: string;
  all: string[];
}

function pushChatParticipantMatch(
  matches: ExistingChatParticipantMatches,
  kind: keyof Omit<ExistingChatParticipantMatches, "all">,
  id: string | undefined,
): void {
  if (!id) return;
  matches[kind] ??= id;
  if (!matches.all.includes(id)) {
    matches.all.push(id);
  }
}

function findExistingChatParticipantMatches(
  database: Database,
  input: UpsertChatParticipantInput,
  normalized: string | null,
  semanticParticipantId: string,
): ExistingChatParticipantMatches {
  const matches: ExistingChatParticipantMatches = { all: [] };
  const byId = database.prepare("SELECT id FROM chat_participants WHERE id = ?").get(semanticParticipantId) as
    | { id: string }
    | undefined;
  pushChatParticipantMatch(matches, "semantic", byId?.id);

  if (input.contactId) {
    const row = database
      .prepare("SELECT id FROM chat_participants WHERE chat_id = ? AND contact_id = ?")
      .get(input.chatId, input.contactId) as { id: string } | undefined;
    pushChatParticipantMatch(matches, "contact", row?.id);
  }

  if (input.agentId) {
    const row = database
      .prepare("SELECT id FROM chat_participants WHERE chat_id = ? AND agent_id = ?")
      .get(input.chatId, input.agentId) as { id: string } | undefined;
    pushChatParticipantMatch(matches, "agent", row?.id);
  }

  if (input.platformIdentityId) {
    const row = database
      .prepare("SELECT id FROM chat_participants WHERE chat_id = ? AND platform_identity_id = ?")
      .get(input.chatId, input.platformIdentityId) as { id: string } | undefined;
    pushChatParticipantMatch(matches, "platform", row?.id);
  }

  if (normalized) {
    const row = database
      .prepare(
        `
        SELECT id
        FROM chat_participants
        WHERE chat_id = ?
          AND normalized_platform_user_id = ?
          AND platform_identity_id IS NULL
          AND contact_id IS NULL
          AND agent_id IS NULL
      `,
      )
      .get(input.chatId, normalized) as { id: string } | undefined;
    pushChatParticipantMatch(matches, "raw", row?.id);
  }

  return matches;
}

function listChatParticipantsByIds(database: Database, ids: string[]): ChatParticipantRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  return database
    .prepare(`SELECT * FROM chat_participants WHERE id IN (${placeholders})`)
    .all(...ids) as ChatParticipantRow[];
}

function upsertChatParticipant(database: Database, input: UpsertChatParticipantInput): ChatParticipantRecord {
  validateChatParticipantInput(input);
  const now = input.seenAt ?? Date.now();
  const normalized = normalizedParticipantId(input);
  const semanticParticipantId = semanticId("cp", chatParticipantSemanticParts(input, normalized));
  const matches = findExistingChatParticipantMatches(database, input, normalized, semanticParticipantId);
  const id =
    matches.semantic ?? matches.agent ?? matches.contact ?? matches.platform ?? matches.raw ?? semanticParticipantId;
  const mergedRows = listChatParticipantsByIds(database, matches.all);
  const duplicateIds = matches.all.filter((existingId) => existingId !== id);
  const firstSeenAt = Math.min(now, ...mergedRows.map((row) => row.first_seen_at));
  const lastSeenAt = Math.max(now, ...mergedRows.map((row) => row.last_seen_at));
  const mergedMetadata = mergeJsonRecords(
    ...mergedRows.map((row) => parseJsonRecord(row.metadata_json)),
    input.metadata ?? undefined,
  );

  if (duplicateIds.length > 0) {
    const placeholders = duplicateIds.map(() => "?").join(", ");
    database.prepare(`DELETE FROM chat_participants WHERE id IN (${placeholders})`).run(...duplicateIds);
  }

  database
    .prepare(
      `
      INSERT INTO chat_participants (
        id, chat_id, platform_identity_id, contact_id, agent_id,
        raw_platform_user_id, normalized_platform_user_id, role, status, source,
        first_seen_at, last_seen_at, metadata_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        platform_identity_id = COALESCE(excluded.platform_identity_id, chat_participants.platform_identity_id),
        contact_id = COALESCE(excluded.contact_id, chat_participants.contact_id),
        agent_id = COALESCE(excluded.agent_id, chat_participants.agent_id),
        raw_platform_user_id = COALESCE(excluded.raw_platform_user_id, chat_participants.raw_platform_user_id),
        normalized_platform_user_id = COALESCE(excluded.normalized_platform_user_id, chat_participants.normalized_platform_user_id),
        role = CASE WHEN excluded.role != 'unknown' THEN excluded.role ELSE chat_participants.role END,
        status = excluded.status,
        source = excluded.source,
        first_seen_at = MIN(chat_participants.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(chat_participants.last_seen_at, excluded.last_seen_at),
        metadata_json = COALESCE(excluded.metadata_json, chat_participants.metadata_json),
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.chatId,
      input.platformIdentityId ?? null,
      input.contactId ?? null,
      input.agentId ?? null,
      input.rawPlatformUserId ?? null,
      normalized,
      input.role ?? "unknown",
      input.status ?? "active",
      input.source ?? "unknown",
      firstSeenAt,
      lastSeenAt,
      cleanJsonRecord(mergedMetadata),
      now,
      now,
    );

  const row = database.prepare("SELECT * FROM chat_participants WHERE id = ?").get(id) as ChatParticipantRow;
  return rowToChatParticipant(row);
}

function upsertChatMessage(database: Database, input: UpsertChatMessageInput): UpsertChatMessageResult {
  const channel = normalizeChannelId(input.channel);
  const instanceId = input.instanceId?.trim() ?? "";
  const providerMessageId =
    input.providerMessageId?.trim() ||
    semanticId("provider_message", [
      channel,
      instanceId,
      input.chatId,
      input.rawChatId,
      input.rawSenderId ?? null,
      String(input.providerTimestamp ?? input.ingestedAt ?? Date.now()),
    ]);
  const existing = database
    .prepare(
      `
      SELECT id FROM chat_messages
      WHERE channel = ? AND instance_id = ? AND chat_id = ? AND provider_message_id = ?
    `,
    )
    .get(channel, instanceId, input.chatId, providerMessageId) as { id: string } | undefined;
  const now = input.ingestedAt ?? Date.now();
  const id = existing?.id ?? semanticId("cm", [channel, instanceId, input.chatId, providerMessageId]);

  database
    .prepare(
      `
      INSERT INTO chat_messages (
        id, chat_id, channel, instance_id, provider_message_id, raw_chat_id,
        raw_sender_id, normalized_sender_id, actor_type, contact_id, agent_id, origin_session_key,
        platform_identity_id,
        message_type, content_json, raw_provenance_json, provider_timestamp,
        edited_at, deleted_at, ingested_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel, instance_id, chat_id, provider_message_id) DO UPDATE SET
        raw_sender_id = COALESCE(excluded.raw_sender_id, chat_messages.raw_sender_id),
        normalized_sender_id = COALESCE(excluded.normalized_sender_id, chat_messages.normalized_sender_id),
        actor_type = CASE
          WHEN excluded.actor_type != 'unknown' THEN excluded.actor_type
          ELSE chat_messages.actor_type
        END,
        contact_id = COALESCE(excluded.contact_id, chat_messages.contact_id),
        agent_id = COALESCE(excluded.agent_id, chat_messages.agent_id),
        origin_session_key = COALESCE(excluded.origin_session_key, chat_messages.origin_session_key),
        platform_identity_id = COALESCE(excluded.platform_identity_id, chat_messages.platform_identity_id),
        message_type = COALESCE(excluded.message_type, chat_messages.message_type),
        content_json = COALESCE(excluded.content_json, chat_messages.content_json),
        raw_provenance_json = COALESCE(excluded.raw_provenance_json, chat_messages.raw_provenance_json),
        provider_timestamp = COALESCE(excluded.provider_timestamp, chat_messages.provider_timestamp),
        edited_at = COALESCE(excluded.edited_at, chat_messages.edited_at),
        deleted_at = COALESCE(excluded.deleted_at, chat_messages.deleted_at),
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.chatId,
      channel,
      instanceId,
      providerMessageId,
      input.rawChatId,
      input.rawSenderId ?? null,
      input.normalizedSenderId ?? null,
      input.actorType ?? "unknown",
      input.contactId ?? null,
      input.agentId ?? null,
      input.originSessionKey?.trim() || null,
      input.platformIdentityId ?? null,
      input.messageType ?? null,
      cleanJsonRecord(input.content),
      cleanJsonRecord(input.rawProvenance),
      input.providerTimestamp ?? null,
      input.editedAt ?? null,
      input.deletedAt ?? null,
      now,
      now,
      now,
    );

  const row = database.prepare("SELECT * FROM chat_messages WHERE id = ?").get(id) as ChatMessageRow;
  const message = rowToChatMessage(row);
  return {
    message,
    created: !existing,
    canonicalMessageId: message.id,
    providerMessageId: message.providerMessageId,
    ...(message.providerTimestamp !== undefined ? { providerTimestamp: message.providerTimestamp } : {}),
  };
}

function sortCanonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortCanonicalJsonValue(item));
  if (!value || typeof value !== "object") return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
    sorted[key] = sortCanonicalJsonValue(item);
  }
  return sorted;
}

function canonicalJsonRecord(value: Record<string, unknown>): string {
  if (Object.keys(value).length === 0) throw new Error("content is required");
  const serialized = JSON.stringify(sortCanonicalJsonValue(value));
  if (!serialized || serialized === "{}") throw new Error("content is required");
  return serialized;
}

function createCanonicalActorMessage(
  database: Database,
  input: CreateCanonicalActorMessageInput,
): CreateCanonicalActorMessageResult {
  const chatId = normalizeCanonicalChatId(input.chatId);
  const actorId = normalizeOpaqueCanonicalId(input.actorId, "actorId");
  const clientMessageId = normalizeOpaqueCanonicalId(input.clientMessageId, "clientMessageId");
  const messageType = normalizeCanonicalMessageType(input.messageType);
  const contentJson = canonicalJsonRecord(input.content);
  const chat = database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as ChatRow | undefined;
  if (!chat) throw new Error(`Chat not found: ${chatId}`);
  if (!chat.actor_id || !chat.agent_id) {
    throw new Error(`Chat does not support actor-authored messages: ${chatId}`);
  }
  if (chat.actor_id !== actorId) {
    throw new Error(`Actor ${actorId} does not own chat ${chatId}`);
  }

  const existing = database
    .prepare(
      `
      SELECT *
      FROM chat_messages
      WHERE chat_id = ? AND actor_id = ? AND client_message_id = ?
    `,
    )
    .get(chatId, actorId, clientMessageId) as ChatMessageRow | undefined;
  if (existing) {
    if (existing.message_type !== messageType || existing.content_json !== contentJson) {
      throw new Error(
        `clientMessageId ${clientMessageId} was already used with different message content in chat ${chatId}`,
      );
    }
    return {
      message: {
        ...rowToChatMessage(existing),
        sortKey: chatMessageSortKey(existing),
      },
      created: false,
      canonicalMessageId: existing.id,
      clientMessageId,
    };
  }

  const now = input.createdAt ?? Date.now();
  const providerMessageId = semanticId("client_message", [chatId, actorId, clientMessageId]);
  const id = semanticId("cm", [chat.channel, chat.instance_id, chatId, providerMessageId]);
  const inserted = database
    .prepare(
      `
      INSERT INTO chat_messages (
        id, chat_id, channel, instance_id, provider_message_id, client_message_id, raw_chat_id,
        raw_sender_id, normalized_sender_id, actor_type, actor_id, contact_id, agent_id,
        platform_identity_id, message_type, content_json, raw_provenance_json, revision, state,
        provider_timestamp, edited_at, deleted_at, ingested_at, created_at, updated_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        NULL, NULL, 'actor', ?, NULL, NULL,
        NULL, ?, ?, NULL, 1, 'created',
        ?, NULL, NULL, ?, ?, ?
      )
      ON CONFLICT(chat_id, actor_id, client_message_id)
        WHERE actor_id IS NOT NULL AND client_message_id IS NOT NULL
        DO NOTHING
    `,
    )
    .run(
      id,
      chatId,
      chat.channel,
      chat.instance_id,
      providerMessageId,
      clientMessageId,
      chat.platform_chat_id,
      actorId,
      messageType,
      contentJson,
      now,
      now,
      now,
      now,
    );

  const row = database
    .prepare(
      `
      SELECT *
      FROM chat_messages
      WHERE chat_id = ? AND actor_id = ? AND client_message_id = ?
    `,
    )
    .get(chatId, actorId, clientMessageId) as ChatMessageRow | undefined;
  if (!row) throw new Error(`Canonical message create failed for chat ${chatId}`);
  if (row.message_type !== messageType || row.content_json !== contentJson) {
    throw new Error(
      `clientMessageId ${clientMessageId} was already used with different message content in chat ${chatId}`,
    );
  }
  if (inserted.changes > 0) {
    database
      .prepare("UPDATE chats SET last_seen_at = MAX(last_seen_at, ?), updated_at = ? WHERE id = ?")
      .run(now, now, chatId);
  }
  return {
    message: {
      ...rowToChatMessage(row),
      sortKey: chatMessageSortKey(row),
    },
    created: inserted.changes > 0,
    canonicalMessageId: row.id,
    clientMessageId,
  };
}

function selectChannelBackendIngressReceipt(
  database: Database,
  channelInstanceId: string,
  idempotencyKey: string,
): ChannelBackendIngressReceiptRow | undefined {
  return database
    .prepare(
      `
      SELECT *
      FROM channel_backend_ingress_receipts
      WHERE channel_instance_id = ? AND idempotency_key = ?
    `,
    )
    .get(channelInstanceId, idempotencyKey) as ChannelBackendIngressReceiptRow | undefined;
}

function channelBackendMessageWithSortKey(database: Database, messageId: string): ChatMessageWithSortKey {
  const message = channelBackendMessageWithSortKeyOrNull(database, messageId);
  if (!message) throw new Error(`Channel backend ingress message not found: ${messageId}`);
  return message;
}

function channelBackendMessageWithSortKeyOrNull(database: Database, messageId: string): ChatMessageWithSortKey | null {
  const row = database
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id)
        AS message_sort_key
      FROM chat_messages m
      WHERE m.id = ?
    `,
    )
    .get(messageId) as ChatMessageWithSortKeyRow | undefined;
  return row ? rowToChatMessageWithSortKey(row) : null;
}

function normalizeChannelBackendSessionKey(value: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > 512 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error("sessionKey must be a non-empty control-free identifier of 512 characters or fewer");
  }
  return normalized;
}

function acceptChannelBackendIngress(
  database: Database,
  input: AcceptChannelBackendIngressInput,
): AcceptChannelBackendIngressResult {
  const channelInstanceId = normalizeOpaqueCanonicalId(input.channelInstanceId, "channelInstanceId");
  const idempotencyKey = normalizeOpaqueCanonicalId(input.idempotencyKey, "idempotencyKey");
  const requestFingerprint = normalizeOpaqueCanonicalId(input.requestFingerprint, "requestFingerprint");
  const requestId = normalizeOpaqueCanonicalId(input.requestId, "requestId");
  const localActorId = normalizeOpaqueCanonicalId(input.localActorId, "localActorId");
  const agentId = normalizeOpaqueCanonicalId(input.agentId, "agentId");
  const clientMessageId = normalizeOpaqueCanonicalId(input.clientMessageId, "clientMessageId");
  const sessionKey = normalizeChannelBackendSessionKey(input.sessionKey);
  const sessionName = normalizeOpaqueCanonicalId(input.sessionName, "sessionName");
  const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
  const receivedAt = input.receivedAt;
  const acceptedAt = input.acceptedAt ?? Date.now();
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    throw new Error("receivedAt must be a non-negative Unix millisecond timestamp");
  }
  if (!Number.isSafeInteger(acceptedAt) || acceptedAt < 0) {
    throw new Error("acceptedAt must be a non-negative Unix millisecond timestamp");
  }

  const existing = selectChannelBackendIngressReceipt(database, channelInstanceId, idempotencyKey);
  if (existing) {
    const receipt = rowToChannelBackendIngressReceipt(existing);
    if (receipt.requestFingerprint !== requestFingerprint) {
      return { status: "conflict", receipt };
    }
    return {
      status: "duplicate",
      receipt,
      message: channelBackendMessageWithSortKey(database, receipt.messageId),
    };
  }

  let chatId: string;
  let message: ChatMessageWithSortKey;
  if (input.canonical) {
    chatId = normalizeCanonicalChatId(input.canonical.chatId);
    const messageId = normalizeOpaqueCanonicalId(input.canonical.messageId, "canonical.messageId");
    const found = channelBackendMessageWithSortKeyOrNull(database, messageId);
    if (!found) {
      // Name the key that was not found, never the text or the sender: a provider id passed where a canonical row id
      // belongs is the usual cause (a native line handed the WhatsApp message id).
      throw new Error(
        `Canonical Channel ingress Message not found: messageId=${messageId} chatId=${chatId} ` +
          `channel=${input.external.channelKind} channelInstanceId=${channelInstanceId} ` +
          "(canonical.messageId must be the chat_messages row id, not the provider message id)",
      );
    }
    message = found;
    if (message.chatId !== chatId) {
      throw new Error("Canonical Channel ingress Message does not belong to its Chat");
    }
    if (message.channel !== input.external.channelKind || message.instanceId !== channelInstanceId) {
      throw new Error("Canonical Channel ingress Message does not match provider scope");
    }
  } else {
    const chatResult = ensureActorAgentChat(database, {
      actorId: localActorId,
      agentId,
      clientRequestId: requestId,
      seenAt: receivedAt,
    });
    const messageResult = createCanonicalActorMessage(database, {
      chatId: chatResult.chat.id,
      actorId: localActorId,
      clientMessageId,
      content: input.content,
      messageType: "channel",
      createdAt: receivedAt,
    });
    chatId = chatResult.chat.id;
    message = messageResult.message;
  }
  const receiptId = semanticId("channel_ingress", [channelInstanceId, idempotencyKey]);
  database
    .prepare(
      `
      INSERT INTO channel_backend_ingress_receipts (
        id, channel_instance_id, idempotency_key, request_fingerprint,
        initial_request_id, local_actor_id, agent_id, chat_id, message_id,
        session_key, session_name, turn_id, external_json, state,
        prompt_json,
        publish_claim_id, publish_claim_expires_at, published_at,
        accepted_at, updated_at
      )
      VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 'accepted',
        ?,
        NULL, NULL, NULL,
        ?, ?
      )
    `,
    )
    .run(
      receiptId,
      channelInstanceId,
      idempotencyKey,
      requestFingerprint,
      requestId,
      localActorId,
      agentId,
      chatId,
      message.id,
      sessionKey,
      sessionName,
      turnId,
      canonicalJsonRecord({ ...input.external }),
      input.prompt === undefined ? null : canonicalJsonRecord(input.prompt),
      acceptedAt,
      acceptedAt,
    );

  const row = selectChannelBackendIngressReceipt(database, channelInstanceId, idempotencyKey);
  if (!row) throw new Error(`Channel backend ingress receipt not found after insert: ${receiptId}`);
  return {
    status: "accepted",
    receipt: rowToChannelBackendIngressReceipt(row),
    message,
  };
}

interface ExistingSessionParticipantMatches {
  semantic?: string;
  owner?: string;
  platform?: string;
  all: string[];
}

function pushSessionParticipantMatch(
  matches: ExistingSessionParticipantMatches,
  kind: keyof Omit<ExistingSessionParticipantMatches, "all">,
  id: string | undefined,
): void {
  if (!id) return;
  matches[kind] ??= id;
  if (!matches.all.includes(id)) {
    matches.all.push(id);
  }
}

function findExistingSessionParticipantMatches(
  database: Database,
  input: UpsertSessionParticipantInput,
  ownerType: SessionParticipantOwnerType,
  semanticParticipantId: string,
): ExistingSessionParticipantMatches {
  const matches: ExistingSessionParticipantMatches = { all: [] };
  const byId = database.prepare("SELECT id FROM session_participants WHERE id = ?").get(semanticParticipantId) as
    | { id: string }
    | undefined;
  pushSessionParticipantMatch(matches, "semantic", byId?.id);

  if (input.ownerId) {
    const row = database
      .prepare("SELECT id FROM session_participants WHERE session_key = ? AND owner_type = ? AND owner_id = ?")
      .get(input.sessionKey, ownerType, input.ownerId) as { id: string } | undefined;
    pushSessionParticipantMatch(matches, "owner", row?.id);
  }

  if (input.platformIdentityId) {
    const row = database
      .prepare("SELECT id FROM session_participants WHERE session_key = ? AND platform_identity_id = ?")
      .get(input.sessionKey, input.platformIdentityId) as { id: string } | undefined;
    pushSessionParticipantMatch(matches, "platform", row?.id);
  }

  return matches;
}

function listSessionParticipantsByIds(database: Database, ids: string[]): SessionParticipantRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  return database
    .prepare(`SELECT * FROM session_participants WHERE id IN (${placeholders})`)
    .all(...ids) as SessionParticipantRow[];
}

function upsertSessionParticipant(database: Database, input: UpsertSessionParticipantInput): SessionParticipantRecord {
  const now = input.seenAt ?? Date.now();
  const ownerType = input.ownerType ?? (input.ownerId ? "contact" : "unknown");
  const semanticParticipantId = semanticId("sp", [
    input.sessionKey,
    ownerType,
    input.ownerId,
    input.platformIdentityId,
  ]);
  const matches = findExistingSessionParticipantMatches(database, input, ownerType, semanticParticipantId);
  const id = matches.semantic ?? matches.owner ?? matches.platform ?? semanticParticipantId;
  const mergedRows = listSessionParticipantsByIds(database, matches.all);
  const duplicateIds = matches.all.filter((existingId) => existingId !== id);
  const increment = input.incrementMessageCount === false ? 0 : 1;
  const firstSeenAt = Math.min(now, ...mergedRows.map((row) => row.first_seen_at));
  const lastSeenAt = Math.max(now, ...mergedRows.map((row) => row.last_seen_at));
  const messageCount = mergedRows.reduce((total, row) => total + row.message_count, 0) + increment;
  const mergedMetadata = mergeJsonRecords(
    ...mergedRows.map((row) => parseJsonRecord(row.metadata_json)),
    input.metadata ?? undefined,
  );

  if (duplicateIds.length > 0) {
    const placeholders = duplicateIds.map(() => "?").join(", ");
    database.prepare(`DELETE FROM session_participants WHERE id IN (${placeholders})`).run(...duplicateIds);
  }

  database
    .prepare(
      `
      INSERT INTO session_participants (
        id, session_key, owner_type, owner_id, platform_identity_id, role,
        first_seen_at, last_seen_at, message_count, metadata_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        owner_type = CASE WHEN excluded.owner_type != 'unknown' THEN excluded.owner_type ELSE session_participants.owner_type END,
        owner_id = COALESCE(excluded.owner_id, session_participants.owner_id),
        platform_identity_id = COALESCE(excluded.platform_identity_id, session_participants.platform_identity_id),
        role = CASE WHEN excluded.role != 'unknown' THEN excluded.role ELSE session_participants.role END,
        first_seen_at = MIN(session_participants.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(session_participants.last_seen_at, excluded.last_seen_at),
        message_count = excluded.message_count,
        metadata_json = COALESCE(excluded.metadata_json, session_participants.metadata_json),
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.sessionKey,
      ownerType,
      input.ownerId ?? null,
      input.platformIdentityId ?? null,
      input.role ?? "unknown",
      firstSeenAt,
      lastSeenAt,
      messageCount,
      cleanJsonRecord(mergedMetadata),
      now,
      now,
    );

  const row = database.prepare("SELECT * FROM session_participants WHERE id = ?").get(id) as SessionParticipantRow;
  return rowToSessionParticipant(row);
}

function ensureBackfillSessionChatSubscription(
  database: Database,
  input: { sessionKey: string; chatId: string; seenAt: number },
): void {
  const activeChat = database
    .prepare("SELECT 1 FROM session_chat_subscriptions WHERE chat_id = ? AND detached_at IS NULL")
    .get(input.chatId);
  if (activeChat) return;
  const existingPair = database
    .prepare("SELECT 1 FROM session_chat_subscriptions WHERE session_key = ? AND chat_id = ?")
    .get(input.sessionKey, input.chatId);
  if (existingPair) return;
  const hasOutput = database
    .prepare(
      "SELECT 1 FROM session_chat_subscriptions WHERE session_key = ? AND detached_at IS NULL AND output_attached_at IS NOT NULL",
    )
    .get(input.sessionKey);
  database
    .prepare(
      `
      INSERT INTO session_chat_subscriptions (
        session_key, chat_id, role, attached_by_type, attached_by_id,
        attached_reason, context_snapshot_at_attach_json,
        output_attached_at, created_at, updated_at, detached_at
      )
      VALUES (?, ?, 'primary', 'system', NULL, 'legacy-session-backfill', NULL, ?, ?, ?, NULL)
    `,
    )
    .run(input.sessionKey, input.chatId, hasOutput ? null : input.seenAt, input.seenAt, input.seenAt);
}

function backfillChatModel(database: Database): void {
  const now = Date.now();
  executeWrite(
    database,
    (database) => {
      const groupRows = database.prepare("SELECT * FROM omni_group_metadata").all() as Array<{
        account_id: string;
        instance_id: string;
        chat_id: string;
        chat_uuid: string | null;
        external_id: string | null;
        channel: string | null;
        name: string | null;
        avatar_url: string | null;
        participant_count: number | null;
        participants_json: string | null;
        platform_metadata_json: string | null;
        fetched_at: number;
      }>;

      for (const row of groupRows) {
        const chat = upsertChat(database, {
          channel: row.channel ?? "whatsapp",
          instanceId: row.instance_id,
          platformChatId: row.chat_id,
          chatType: "group",
          title: row.name,
          avatarUrl: row.avatar_url,
          metadata: {
            accountId: row.account_id,
            chatUuid: row.chat_uuid,
            externalId: row.external_id,
            participantCount: row.participant_count,
          },
          rawProvenance: {
            sourceTable: "omni_group_metadata",
            accountId: row.account_id,
            instanceId: row.instance_id,
            chatId: row.chat_id,
            chatUuid: row.chat_uuid,
            externalId: row.external_id,
            platformMetadata: parseJsonRecord(row.platform_metadata_json),
          },
          seenAt: row.fetched_at || now,
        });

        const participants = parseParticipantsJson(row.participants_json);
        for (const participant of participants) {
          upsertChatParticipant(database, {
            chatId: chat.id,
            rawPlatformUserId: participant.platformUserId,
            normalizedPlatformUserId: normalizePhone(participant.platformUserId) || participant.platformUserId,
            role: normalizeParticipantRole(participant.role),
            status: "active",
            source: "omni",
            metadata: {
              omniParticipantId: participant.id ?? null,
              displayName: participant.displayName ?? null,
            },
            seenAt: row.fetched_at || now,
          });
        }
      }

      const sessionRows = database
        .prepare(
          `
        SELECT session_key, agent_id, channel, account_id, group_id, last_channel, last_account_id,
               last_to, last_thread_id, chat_type, display_name, subject, updated_at, created_at
        FROM sessions
        WHERE COALESCE(last_to, group_id) IS NOT NULL
      `,
        )
        .all() as Array<{
        session_key: string;
        agent_id: string;
        channel: string | null;
        account_id: string | null;
        group_id: string | null;
        last_channel: string | null;
        last_account_id: string | null;
        last_to: string | null;
        last_thread_id: string | null;
        chat_type: string | null;
        display_name: string | null;
        subject: string | null;
        updated_at: number;
        created_at: number;
      }>;

      for (const row of sessionRows) {
        const rawChatId = row.last_to ?? row.group_id;
        if (!rawChatId) continue;
        const chat = upsertChat(database, {
          channel: row.last_channel ?? row.channel ?? "unknown",
          instanceId: row.last_account_id ?? row.account_id ?? "",
          platformChatId: rawChatId,
          chatType: inferChatType(rawChatId, row.chat_type as ChatType | null),
          title: row.display_name ?? row.subject,
          rawProvenance: {
            sourceTable: "sessions",
            sessionKey: row.session_key,
            groupId: row.group_id,
            lastTo: row.last_to,
            lastThreadId: row.last_thread_id,
          },
          seenAt: row.updated_at || row.created_at || now,
        });
        ensureBackfillSessionChatSubscription(database, {
          sessionKey: row.session_key,
          chatId: chat.id,
          seenAt: row.updated_at || now,
        });
      }

      const eventRows = database
        .prepare(
          `
        SELECT DISTINCT source_channel, source_account_id, source_chat_id, source_thread_id
        FROM session_events
        WHERE source_chat_id IS NOT NULL
      `,
        )
        .all() as Array<{
        source_channel: string | null;
        source_account_id: string | null;
        source_chat_id: string;
        source_thread_id: string | null;
      }>;

      for (const row of eventRows) {
        upsertChat(database, {
          channel: row.source_channel ?? "unknown",
          instanceId: row.source_account_id ?? "",
          platformChatId: row.source_thread_id ? `${row.source_chat_id}#${row.source_thread_id}` : row.source_chat_id,
          chatType: row.source_thread_id ? "thread" : inferChatType(row.source_chat_id),
          rawProvenance: {
            sourceTable: "session_events",
            sourceChatId: row.source_chat_id,
            sourceThreadId: row.source_thread_id,
          },
          seenAt: now,
        });
      }

      const messageRows = database
        .prepare("SELECT DISTINCT chat_id FROM message_metadata WHERE chat_id IS NOT NULL")
        .all() as Array<{ chat_id: string }>;
      for (const row of messageRows) {
        upsertChat(database, {
          channel: "unknown",
          instanceId: "",
          platformChatId: row.chat_id,
          chatType: inferChatType(row.chat_id),
          rawProvenance: {
            sourceTable: "message_metadata",
            chatId: row.chat_id,
          },
          seenAt: now,
        });
      }
    },
    { label: "router:backfillChatModel" },
  );
}

function backfillChatModelOnce(database: Database): void {
  const existing = database.prepare("SELECT value FROM router_meta WHERE key = ?").get(IDENTITY_CHAT_BACKFILL_KEY) as
    | { value: string }
    | undefined;
  if (existing?.value === "done") {
    return;
  }

  backfillChatModel(database);
  database
    .prepare("INSERT OR REPLACE INTO router_meta (key, value, updated_at) VALUES (?, ?, ?)")
    .run(IDENTITY_CHAT_BACKFILL_KEY, "done", Date.now());
}

type ParsedBackfillParticipant = {
  id: string | null;
  platformUserId: string;
  displayName: string | null;
  role: string | null;
};

function parseParticipantsJson(raw: string | null): ParsedBackfillParticipant[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const record = item as Record<string, unknown>;
        const platformUserId =
          typeof record.platformUserId === "string"
            ? record.platformUserId
            : typeof record.userId === "string"
              ? record.userId
              : null;
        if (!platformUserId) return null;
        return {
          id: typeof record.id === "string" ? record.id : null,
          platformUserId,
          displayName:
            typeof record.displayName === "string"
              ? record.displayName
              : typeof record.name === "string"
                ? record.name
                : null,
          role: typeof record.role === "string" ? record.role : null,
        };
      })
      .filter((item): item is ParsedBackfillParticipant => item !== null);
  } catch {
    return [];
  }
}

function normalizeParticipantRole(role: string | null | undefined): ChatParticipantRole {
  const normalized = role?.trim().toLowerCase();
  if (normalized === "admin" || normalized === "owner" || normalized === "member") return normalized;
  return "unknown";
}

// ============================================================================
// Prepared Statement Cache
// ============================================================================

interface PreparedStatements {
  insertAgent: Statement;
  updateAgent: Statement;
  updateAgentHeartbeatLastRun: Statement;
  deleteAgent: Statement;
  getAgent: Statement;
  listAgents: Statement;
  insertRoute: Statement;
  updateRoute: Statement;
  deleteRoute: Statement;
  getRoute: Statement;
  listRoutes: Statement;
  listRoutesByAccount: Statement;
  upsertSetting: Statement;
  getSetting: Statement;
  deleteSetting: Statement;
  deleteSettingIfValue: Statement;
  listSettings: Statement;
  // Skill gate rules
  upsertSkillGateRule: Statement;
  getSkillGateRule: Statement;
  deleteSkillGateRule: Statement;
  listSkillGateRules: Statement;
  // Skill grants (per-agent skill visibility)
  upsertSkillGrant: Statement;
  deleteSkillGrant: Statement;
  listSkillGrants: Statement;
  listSkillGrantsForAgent: Statement;
  listAgentsForSkill: Statement;
  deleteSkillGrantsForAgent: Statement;
  deleteSkillGrantsForSkill: Statement;
  // Matrix accounts
  upsertMatrixAccount: Statement;
  getMatrixAccount: Statement;
  deleteMatrixAccount: Statement;
  listMatrixAccounts: Statement;
  touchMatrixAccount: Statement;
  // Message metadata
  upsertMessageMeta: Statement;
  getMessageMeta: Statement;
  listMessageMetaByChatId: Statement;
  cleanupMessageMeta: Statement;
  cleanupExpiredSessions: Statement;
  // Audit log
  insertAuditLog: Statement;
  // Soft-delete
  softDeleteRoute: Statement;
  restoreRoute: Statement;
  listDeletedRoutes: Statement;
  listDeletedRoutesByAccount: Statement;
  softDeleteInstance: Statement;
  restoreInstance: Statement;
  listDeletedInstances: Statement;
  // Cost events
  insertCostEvent: Statement;
  // Instances
  upsertInstance: Statement;
  getInstanceByName: Statement;
  getInstanceByInstanceId: Statement;
  listInstances: Statement;
  deleteInstance: Statement;
  updateInstance: Statement;
  // Channels
  upsertChannel: Statement;
  getChannelByName: Statement;
  getChannelRawByName: Statement;
  listChannels: Statement;
  updateChannel: Statement;
  softDeleteChannel: Statement;
  // Contexts
  insertContext: Statement;
  getContextById: Statement;
  getContextByKey: Statement;
  listChildContexts: Statement;
  touchContext: Statement;
  revokeContext: Statement;
  updateContextRuntimeState: Statement;
  updateContextCapabilities: Statement;
  deleteContext: Statement;
}

/**
 * Get prepared statements, creating them on first access.
 */
function getStatements(): PreparedStatements {
  const database = getDb();
  if (routerDbState.stmts !== null) {
    return routerDbState.stmts;
  }

  routerDbState.stmts = {
    // Agents
    insertAgent: database.prepare(`
      INSERT INTO agents (id, name, cwd, model, effort, provider, model_preset_id, remote, remote_user, dm_scope, system_prompt_append, debounce_ms, group_debounce_ms, matrix_account, setting_sources,
        heartbeat_enabled, heartbeat_interval_ms, heartbeat_model, heartbeat_active_start, heartbeat_active_end, heartbeat_account_id,
        spec_mode,
        contact_scope, allowed_sessions,
        agent_mode,
        defaults,
        created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateAgent: database.prepare(`
      UPDATE agents SET
        name = ?,
        cwd = ?,
        model = ?,
        effort = ?,
        provider = ?,
        model_preset_id = ?,
        remote = ?,
        remote_user = ?,
        dm_scope = ?,
        system_prompt_append = ?,
        debounce_ms = ?,
        group_debounce_ms = ?,
        matrix_account = ?,
        setting_sources = ?,
        heartbeat_enabled = ?,
        heartbeat_interval_ms = ?,
        heartbeat_model = ?,
        heartbeat_active_start = ?,
        heartbeat_active_end = ?,
        heartbeat_account_id = ?,
        spec_mode = ?,
        contact_scope = ?,
        allowed_sessions = ?,
        agent_mode = ?,
        defaults = ?,
        updated_at = ?
      WHERE id = ?
    `),
    updateAgentHeartbeatLastRun: database.prepare(`
      UPDATE agents SET heartbeat_last_run_at = ?, updated_at = ? WHERE id = ?
    `),
    deleteAgent: database.prepare("DELETE FROM agents WHERE id = ?"),
    getAgent: database.prepare("SELECT * FROM agents WHERE id = ?"),
    listAgents: database.prepare("SELECT * FROM agents ORDER BY id"),

    // Routes
    insertRoute: database.prepare(`
      INSERT INTO routes (pattern, account_id, agent_id, dm_scope, session_name, policy, priority, channel, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateRoute: database.prepare(`
      UPDATE routes SET
        agent_id = ?,
        dm_scope = ?,
        session_name = ?,
        policy = ?,
        priority = ?,
        channel = ?,
        updated_at = ?
      WHERE pattern = ? AND account_id = ?
    `),
    deleteRoute: database.prepare("DELETE FROM routes WHERE pattern = ? AND account_id = ?"),
    getRoute: database.prepare("SELECT * FROM routes WHERE pattern = ? AND account_id = ? AND deleted_at IS NULL"),
    listRoutes: database.prepare("SELECT * FROM routes WHERE deleted_at IS NULL ORDER BY priority DESC, id"),
    listRoutesByAccount: database.prepare(
      "SELECT * FROM routes WHERE account_id = ? AND deleted_at IS NULL ORDER BY priority DESC, id",
    ),

    // Settings
    upsertSetting: database.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
    getSetting: database.prepare("SELECT * FROM settings WHERE key = ?"),
    deleteSetting: database.prepare("DELETE FROM settings WHERE key = ?"),
    deleteSettingIfValue: database.prepare("DELETE FROM settings WHERE key = ? AND value = ?"),
    listSettings: database.prepare("SELECT * FROM settings ORDER BY key"),

    // Skill gate rules
    upsertSkillGateRule: database.prepare(`
      INSERT INTO skill_gate_rules (
        id, skill, disabled, pattern, group_regex, tool, tool_prefix, tool_regex,
        command, command_prefix, command_regex, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        skill = excluded.skill,
        disabled = excluded.disabled,
        pattern = excluded.pattern,
        group_regex = excluded.group_regex,
        tool = excluded.tool,
        tool_prefix = excluded.tool_prefix,
        tool_regex = excluded.tool_regex,
        command = excluded.command,
        command_prefix = excluded.command_prefix,
        command_regex = excluded.command_regex,
        updated_at = excluded.updated_at
    `),
    getSkillGateRule: database.prepare("SELECT * FROM skill_gate_rules WHERE id = ?"),
    deleteSkillGateRule: database.prepare("DELETE FROM skill_gate_rules WHERE id = ?"),
    listSkillGateRules: database.prepare("SELECT * FROM skill_gate_rules ORDER BY id"),

    // Skill grants (per-agent skill visibility)
    upsertSkillGrant: database.prepare(`
      INSERT INTO skill_grants (agent_id, skill_name, note, granted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, skill_name) DO UPDATE SET
        note = excluded.note,
        granted_at = excluded.granted_at
    `),
    deleteSkillGrant: database.prepare("DELETE FROM skill_grants WHERE agent_id = ? AND skill_name = ?"),
    listSkillGrants: database.prepare("SELECT * FROM skill_grants ORDER BY agent_id, skill_name"),
    listSkillGrantsForAgent: database.prepare("SELECT * FROM skill_grants WHERE agent_id = ? ORDER BY skill_name"),
    listAgentsForSkill: database.prepare("SELECT * FROM skill_grants WHERE skill_name = ? ORDER BY agent_id"),
    deleteSkillGrantsForAgent: database.prepare("DELETE FROM skill_grants WHERE agent_id = ?"),
    deleteSkillGrantsForSkill: database.prepare("DELETE FROM skill_grants WHERE skill_name = ?"),

    // Matrix accounts
    upsertMatrixAccount: database.prepare(`
      INSERT INTO matrix_accounts (username, user_id, homeserver, access_token, device_id, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET
        user_id = excluded.user_id,
        homeserver = excluded.homeserver,
        access_token = excluded.access_token,
        device_id = excluded.device_id,
        last_used_at = excluded.last_used_at
    `),
    getMatrixAccount: database.prepare("SELECT * FROM matrix_accounts WHERE username = ?"),
    deleteMatrixAccount: database.prepare("DELETE FROM matrix_accounts WHERE username = ?"),
    listMatrixAccounts: database.prepare("SELECT * FROM matrix_accounts ORDER BY username"),
    touchMatrixAccount: database.prepare("UPDATE matrix_accounts SET last_used_at = ? WHERE username = ?"),
    // Message metadata
    upsertMessageMeta: database.prepare(`
      INSERT INTO message_metadata (
        message_id, chat_id, canonical_chat_id, actor_type, contact_id, agent_id, platform_identity_id,
        raw_sender_id, normalized_sender_id, identity_confidence, identity_provenance_json,
        transcription, media_path, media_type, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        canonical_chat_id = COALESCE(excluded.canonical_chat_id, message_metadata.canonical_chat_id),
        actor_type = COALESCE(excluded.actor_type, message_metadata.actor_type),
        contact_id = COALESCE(excluded.contact_id, message_metadata.contact_id),
        agent_id = COALESCE(excluded.agent_id, message_metadata.agent_id),
        platform_identity_id = COALESCE(excluded.platform_identity_id, message_metadata.platform_identity_id),
        raw_sender_id = COALESCE(excluded.raw_sender_id, message_metadata.raw_sender_id),
        normalized_sender_id = COALESCE(excluded.normalized_sender_id, message_metadata.normalized_sender_id),
        identity_confidence = COALESCE(excluded.identity_confidence, message_metadata.identity_confidence),
        identity_provenance_json = COALESCE(excluded.identity_provenance_json, message_metadata.identity_provenance_json),
        transcription = COALESCE(excluded.transcription, message_metadata.transcription),
        media_path = COALESCE(excluded.media_path, message_metadata.media_path),
        media_type = COALESCE(excluded.media_type, message_metadata.media_type)
    `),
    getMessageMeta: database.prepare("SELECT * FROM message_metadata WHERE message_id = ?"),
    listMessageMetaByChatId: database.prepare(
      "SELECT * FROM message_metadata WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?",
    ),
    cleanupMessageMeta: database.prepare("DELETE FROM message_metadata WHERE created_at < ?"),
    cleanupExpiredSessions: database.prepare(
      "DELETE FROM sessions WHERE ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ?",
    ),
    // Audit log
    insertAuditLog: database.prepare(
      "INSERT INTO audit_log (action, entity, entity_id, old_value, actor, ts) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    // Soft-delete: routes
    softDeleteRoute: database.prepare(
      "UPDATE routes SET deleted_at = ? WHERE pattern = ? AND account_id = ? AND deleted_at IS NULL",
    ),
    restoreRoute: database.prepare("UPDATE routes SET deleted_at = NULL WHERE pattern = ? AND account_id = ?"),
    listDeletedRoutes: database.prepare("SELECT * FROM routes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC"),
    listDeletedRoutesByAccount: database.prepare(
      "SELECT * FROM routes WHERE account_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC",
    ),
    // Soft-delete: instances
    softDeleteInstance: database.prepare("UPDATE instances SET deleted_at = ? WHERE name = ? AND deleted_at IS NULL"),
    restoreInstance: database.prepare("UPDATE instances SET deleted_at = NULL WHERE name = ?"),
    listDeletedInstances: database.prepare(
      "SELECT * FROM instances WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
    ),
    // Cost events
    insertCostEvent: database.prepare(`
      INSERT INTO cost_events (session_key, agent_id, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, input_cost_usd, output_cost_usd, cache_cost_usd,
        total_cost_usd, pricing_status, pricing_source, pricing_source_url, pricing_source_version,
        pricing_fetched_at, pricing_model, pricing_error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    // Instances
    upsertInstance: database.prepare(`
      INSERT INTO instances (
        name, instance_id, channel, agent, dm_policy, group_policy, contact_intake_mode,
        dm_scope, enabled, defaults, default_contact_tags, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        instance_id  = excluded.instance_id,
        channel      = excluded.channel,
        agent        = excluded.agent,
        dm_policy    = excluded.dm_policy,
        group_policy = excluded.group_policy,
        contact_intake_mode = excluded.contact_intake_mode,
        dm_scope     = excluded.dm_scope,
        enabled      = excluded.enabled,
        defaults     = excluded.defaults,
        default_contact_tags = excluded.default_contact_tags,
        updated_at   = excluded.updated_at
    `),
    getInstanceByName: database.prepare("SELECT * FROM instances WHERE name = ? AND deleted_at IS NULL"),
    getInstanceByInstanceId: database.prepare("SELECT * FROM instances WHERE instance_id = ? AND deleted_at IS NULL"),
    listInstances: database.prepare("SELECT * FROM instances WHERE deleted_at IS NULL ORDER BY name"),
    deleteInstance: database.prepare("DELETE FROM instances WHERE name = ?"),
    updateInstance: database.prepare(`
      UPDATE instances SET
        instance_id  = ?,
        channel      = ?,
        agent        = ?,
        dm_policy    = ?,
        group_policy = ?,
        contact_intake_mode = ?,
        dm_scope     = ?,
        enabled      = ?,
        defaults     = ?,
        default_contact_tags = ?,
        updated_at   = ?
      WHERE name = ?
    `),
    // Channels
    upsertChannel: database.prepare(`
      INSERT INTO channels (
        name, provider, enabled, mode, credential_connection, defaults, created_at, updated_at, mode_since
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        provider = excluded.provider,
        enabled = excluded.enabled,
        mode = CASE WHEN channels.deleted_at IS NOT NULL THEN ? ELSE COALESCE(?, channels.mode) END,
        mode_since = ?,
        credential_connection = excluded.credential_connection,
        defaults = excluded.defaults,
        updated_at = excluded.updated_at,
        deleted_at = NULL
    `),
    getChannelByName: database.prepare("SELECT * FROM channels WHERE name = ? AND deleted_at IS NULL"),
    getChannelRawByName: database.prepare("SELECT * FROM channels WHERE name = ?"),
    listChannels: database.prepare("SELECT * FROM channels WHERE deleted_at IS NULL ORDER BY name"),
    updateChannel: database.prepare(`
      UPDATE channels SET
        provider = ?,
        enabled = ?,
        mode = ?,
        mode_since = ?,
        credential_connection = ?,
        defaults = ?,
        updated_at = ?
      WHERE name = ? AND deleted_at IS NULL
    `),
    softDeleteChannel: database.prepare("UPDATE channels SET deleted_at = ? WHERE name = ? AND deleted_at IS NULL"),
    // Contexts
    insertContext: database.prepare(`
      INSERT INTO contexts (
        context_id, context_key, kind, agent_id, session_key, session_name,
        source_json, capabilities_json, metadata_json, created_at, expires_at, last_used_at, revoked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getContextById: database.prepare("SELECT * FROM contexts WHERE context_id = ?"),
    getContextByKey: database.prepare("SELECT * FROM contexts WHERE context_key = ?"),
    listChildContexts: database.prepare(
      `SELECT * FROM contexts WHERE ${CONTEXT_PARENT_ID_EXPR} = ? ORDER BY created_at DESC`,
    ),
    touchContext: database.prepare("UPDATE contexts SET last_used_at = ? WHERE context_id = ?"),
    revokeContext: database.prepare("UPDATE contexts SET revoked_at = ? WHERE context_id = ?"),
    updateContextRuntimeState: database.prepare(`
      UPDATE contexts SET
        session_name = ?,
        source_json = ?,
        metadata_json = ?,
        last_used_at = ?
      WHERE context_id = ?
    `),
    updateContextCapabilities: database.prepare(`
      UPDATE contexts SET
        capabilities_json = ?,
        last_used_at = ?
      WHERE context_id = ?
    `),
    deleteContext: database.prepare("DELETE FROM contexts WHERE context_id = ?"),
  };

  return routerDbState.stmts!;
}

// ============================================================================
// Row Mapping
// ============================================================================

function rowToAgent(row: AgentRow): AgentConfig {
  const result: AgentConfig = {
    id: row.id,
    cwd: row.cwd,
  };

  if (row.name !== null) result.name = row.name;
  if (row.model !== null) result.model = row.model;
  if (row.effort !== null && (RUNTIME_EFFORT_LEVELS as readonly string[]).includes(row.effort)) {
    result.effort = row.effort as AgentConfig["effort"];
  }
  if (row.provider !== null) result.provider = row.provider;
  if (row.model_preset_id !== null) result.modelPresetId = row.model_preset_id;
  if (row.remote !== null) result.remote = row.remote;
  if (row.remote_user !== null) result.remoteUser = row.remote_user;
  if (row.dm_scope !== null) {
    // Validate before casting
    const parsed = DmScopeSchema.safeParse(row.dm_scope);
    if (parsed.success) {
      result.dmScope = parsed.data;
    }
  }
  if (row.system_prompt_append !== null) result.systemPromptAppend = row.system_prompt_append;
  if (row.debounce_ms !== null) result.debounceMs = row.debounce_ms;
  if (row.group_debounce_ms !== null) result.groupDebounceMs = row.group_debounce_ms;
  if (row.matrix_account !== null) result.matrixAccount = row.matrix_account;
  if (row.setting_sources !== null) {
    try {
      result.settingSources = JSON.parse(row.setting_sources);
    } catch {
      // Ignore invalid JSON
    }
  }

  // Heartbeat fields
  result.heartbeat = {
    enabled: row.heartbeat_enabled === 1,
    intervalMs: row.heartbeat_interval_ms ?? 1800000,
    model: row.heartbeat_model ?? undefined,
    accountId: row.heartbeat_account_id ?? undefined,
    activeStart: row.heartbeat_active_start ?? undefined,
    activeEnd: row.heartbeat_active_end ?? undefined,
    lastRunAt: row.heartbeat_last_run_at ?? undefined,
  };

  // Spec mode
  result.specMode = row.spec_mode === 1;

  // Scope isolation
  if (row.contact_scope !== null) result.contactScope = row.contact_scope;
  if (row.allowed_sessions !== null) {
    try {
      result.allowedSessions = JSON.parse(row.allowed_sessions);
    } catch {
      // Ignore invalid JSON
    }
  }

  // Agent mode
  if (row.agent_mode === "active" || row.agent_mode === "sentinel") {
    result.mode = row.agent_mode;
  }

  // Generic defaults
  if (row.defaults !== null) {
    try {
      result.defaults = JSON.parse(row.defaults);
    } catch {
      // Ignore invalid JSON
    }
  }

  return result;
}

function rowToRoute(row: RouteRow): RouteConfig & { id: number } {
  const result: RouteConfig & { id: number } = {
    id: row.id,
    pattern: row.pattern,
    accountId: row.account_id,
    agent: row.agent_id,
    priority: row.priority,
  };

  if (row.dm_scope !== null) {
    const parsed = DmScopeSchema.safeParse(row.dm_scope);
    if (parsed.success) {
      result.dmScope = parsed.data;
    }
  }

  if (row.session_name !== null) {
    result.session = row.session_name;
  }

  if ((row as RouteRow & { policy?: string | null }).policy != null) {
    result.policy = (row as RouteRow & { policy?: string | null }).policy!;
  }

  if (row.channel !== null) {
    result.channel = row.channel;
  }

  return result;
}

function rowToInstance(row: InstanceRow): InstanceConfig {
  const contactIntakeMode = ContactIntakeModeSchema.safeParse(row.contact_intake_mode ?? "off");
  const result: InstanceConfig = {
    name: row.name,
    channel: row.channel,
    dmPolicy: (row.dm_policy ?? "open") as InstanceConfig["dmPolicy"],
    groupPolicy: (row.group_policy ?? "open") as InstanceConfig["groupPolicy"],
    contactIntakeMode: contactIntakeMode.success ? contactIntakeMode.data : "off",
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.instance_id) result.instanceId = row.instance_id;
  if (row.agent) result.agent = row.agent;
  if (row.dm_scope) {
    const parsed = DmScopeSchema.safeParse(row.dm_scope);
    if (parsed.success) result.dmScope = parsed.data;
  }
  if (row.defaults) {
    try {
      result.defaults = JSON.parse(row.defaults);
    } catch {
      // Ignore invalid JSON so a bad defaults blob does not break instance listing.
    }
  }
  if (row.default_contact_tags) {
    try {
      const parsed = JSON.parse(row.default_contact_tags);
      if (Array.isArray(parsed)) {
        result.defaultContactTags = parsed
          .filter((value): value is string => typeof value === "string")
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0);
      }
    } catch {
      // Ignore invalid tag payload to avoid breaking instance listing.
    }
  }
  if (row.deleted_at) result.deletedAt = row.deleted_at;
  return result;
}

function rowToChannel(row: ChannelRow): ChannelConfig {
  const result: ChannelConfig = {
    name: row.name,
    provider: row.provider,
    enabled: row.enabled !== 0,
    // The CHECK constraint keeps the column to the two values; anything else reads as `active`, the pre-column behavior.
    mode: row.mode === "shadow" ? "shadow" : "active",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (typeof row.mode_since === "number") result.modeSince = row.mode_since;
  if (row.credential_connection) result.credentialConnection = row.credential_connection;
  if (row.defaults) {
    try {
      result.defaults = JSON.parse(row.defaults);
    } catch {
      // Ignore invalid JSON so a bad defaults blob does not break channel listing.
    }
  }
  if (row.deleted_at) result.deletedAt = row.deleted_at;
  return result;
}

function rowToContext(row: ContextRow): ContextRecord {
  const result: ContextRecord = {
    contextId: row.context_id,
    // Rows hold only the hash; a record read by id carries no usable key.
    contextKey: row.context_key.startsWith(CONTEXT_KEY_HASH_PREFIX) ? "" : row.context_key,
    kind: row.kind,
    capabilities: [],
    createdAt: row.created_at,
  };

  if (row.agent_id) result.agentId = row.agent_id;
  if (row.session_key) result.sessionKey = row.session_key;
  if (row.session_name) result.sessionName = row.session_name;
  if (row.expires_at) result.expiresAt = row.expires_at;
  if (row.last_used_at) result.lastUsedAt = row.last_used_at;
  if (row.revoked_at) result.revokedAt = row.revoked_at;

  if (row.source_json) {
    try {
      const parsed = ContextSourceSchema.safeParse(JSON.parse(row.source_json));
      if (parsed.success) result.source = parsed.data;
    } catch {
      // Ignore invalid JSON
    }
  }

  try {
    const parsed = z.array(ContextCapabilitySchema).safeParse(JSON.parse(row.capabilities_json));
    if (parsed.success) result.capabilities = parsed.data;
  } catch {
    // Ignore invalid JSON
  }

  if (row.metadata_json) {
    try {
      const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(row.metadata_json));
      if (parsed.success) result.metadata = parsed.data;
    } catch {
      // Ignore invalid JSON
    }
  }

  return result;
}

function rowToDaemonRestartEpoch(row: DaemonRestartEpochRow): DaemonRestartEpochRecord {
  return {
    restartEpoch: row.restart_epoch,
    reason: row.reason,
    callerSessionName: row.caller_session_name ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToDaemonRestartSessionSnapshot(row: DaemonRestartSessionSnapshotRow): DaemonRestartSessionSnapshotRecord {
  return {
    restartEpoch: row.restart_epoch,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    agentId: row.agent_id ?? undefined,
    runtimeProvider: row.runtime_provider ?? undefined,
    activity: row.activity,
    nonIdle: row.non_idle === 1,
    lastActivityAt: row.last_activity_at,
    stoppedAt: row.stopped_at,
    pendingMessageCount: row.pending_message_count,
    pendingMessagesJson: row.pending_messages_json ?? undefined,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function dbUpsertDaemonRestartEpoch(input: DaemonRestartEpochInput): DaemonRestartEpochRecord {
  const createdAt = input.createdAt ?? Date.now();
  const updatedAt = input.updatedAt ?? createdAt;
  return executeWrite(
    getDb(),
    (database) => {
      database
        .prepare(
          `
          INSERT INTO daemon_restart_epochs (
            restart_epoch, reason, caller_session_name, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(restart_epoch) DO UPDATE SET
            reason = excluded.reason,
            caller_session_name = COALESCE(excluded.caller_session_name, daemon_restart_epochs.caller_session_name),
            updated_at = excluded.updated_at
        `,
        )
        .run(input.restartEpoch, input.reason, input.callerSessionName ?? null, createdAt, updatedAt);

      const row = database
        .prepare("SELECT * FROM daemon_restart_epochs WHERE restart_epoch = ?")
        .get(input.restartEpoch) as DaemonRestartEpochRow | undefined;
      if (!row) {
        throw new Error(`Restart epoch not found after upsert: ${input.restartEpoch}`);
      }
      return rowToDaemonRestartEpoch(row);
    },
    { label: "daemon_restart_epoch_upsert" },
  );
}

export function dbRecordDaemonRestartSessionSnapshot(
  input: DaemonRestartSessionSnapshotInput,
): DaemonRestartSessionSnapshotRecord {
  const now = input.recordedAt ?? Date.now();
  const pendingMessages = input.pendingMessages ?? [];
  const pendingMessagesJson = pendingMessages.length > 0 ? JSON.stringify(pendingMessages) : null;
  return executeWrite(
    getDb(),
    (database) => {
      database
        .prepare(
          `
          INSERT INTO daemon_restart_session_snapshots (
            restart_epoch, session_key, session_name, agent_id, runtime_provider,
            activity, non_idle, last_activity_at, stopped_at, pending_message_count,
            pending_messages_json, metadata_json, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(restart_epoch, session_key) DO UPDATE SET
            session_name = excluded.session_name,
            agent_id = COALESCE(excluded.agent_id, daemon_restart_session_snapshots.agent_id),
            runtime_provider = COALESCE(excluded.runtime_provider, daemon_restart_session_snapshots.runtime_provider),
            activity = excluded.activity,
            non_idle = excluded.non_idle,
            last_activity_at = MAX(daemon_restart_session_snapshots.last_activity_at, excluded.last_activity_at),
            stopped_at = MAX(daemon_restart_session_snapshots.stopped_at, excluded.stopped_at),
            pending_message_count = excluded.pending_message_count,
            pending_messages_json = excluded.pending_messages_json,
            metadata_json = excluded.metadata_json,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          input.restartEpoch,
          input.sessionKey,
          input.sessionName,
          input.agentId ?? null,
          input.runtimeProvider ?? null,
          input.activity,
          input.nonIdle ? 1 : 0,
          input.lastActivityAt,
          input.stoppedAt,
          pendingMessages.length,
          pendingMessagesJson,
          cleanJsonRecord(input.metadata ?? null),
          now,
          now,
        );

      const row = database
        .prepare("SELECT * FROM daemon_restart_session_snapshots WHERE restart_epoch = ? AND session_key = ?")
        .get(input.restartEpoch, input.sessionKey) as DaemonRestartSessionSnapshotRow | undefined;
      if (!row) {
        throw new Error(`Restart snapshot not found after upsert: ${input.restartEpoch}/${input.sessionKey}`);
      }
      return rowToDaemonRestartSessionSnapshot(row);
    },
    { label: "daemon_restart_snapshot_record" },
  );
}

export const RESTART_RESUME_WINDOW_MS = 60 * 60 * 1000;

export function dbListEligibleDaemonRestartSessionSnapshots(input: {
  restartEpoch: string;
  now?: number;
  windowMs?: number;
}): DaemonRestartSessionSnapshotRecord[] {
  const now = input.now ?? Date.now();
  const windowMs = input.windowMs ?? RESTART_RESUME_WINDOW_MS;
  const cutoff = now - windowMs;
  const rows = getDb()
    .prepare(
      `
      SELECT snapshots.*
      FROM daemon_restart_session_snapshots snapshots
      JOIN sessions live_sessions ON live_sessions.session_key = snapshots.session_key
      WHERE snapshots.restart_epoch = ?
        AND snapshots.non_idle = 1
        AND snapshots.stopped_at >= ?
        AND (live_sessions.ephemeral = 0 OR live_sessions.expires_at IS NULL OR live_sessions.expires_at > ?)
        AND (
          NOT EXISTS (
            SELECT 1
            FROM daemon_restart_resume_deliveries delivered
            WHERE delivered.restart_epoch = snapshots.restart_epoch
              AND delivered.session_key = snapshots.session_key
          )
          OR (
            json_extract(snapshots.metadata_json, '$.loopNoticePendingFor') = json_extract(snapshots.metadata_json, '$.crashRecoveryAttemptId')
            AND json_extract(snapshots.metadata_json, '$.loopNoticeDeliveredFor') IS NOT json_extract(snapshots.metadata_json, '$.loopNoticePendingFor')
          )
        )
      ORDER BY snapshots.stopped_at ASC, snapshots.session_name ASC
    `,
    )
    .all(input.restartEpoch, cutoff, now) as DaemonRestartSessionSnapshotRow[];
  return rows.map(rowToDaemonRestartSessionSnapshot);
}

export function dbGetDaemonRestartSessionSnapshot(
  restartEpoch: string,
  sessionKey: string,
): DaemonRestartSessionSnapshotRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM daemon_restart_session_snapshots WHERE restart_epoch = ? AND session_key = ?")
    .get(restartEpoch, sessionKey) as DaemonRestartSessionSnapshotRow | undefined;
  return row ? rowToDaemonRestartSessionSnapshot(row) : null;
}

/** Keep ownership with the original snapshot across additional process
 * changes. Only an already selected pending-only queue can be delayed. */
export function dbDeferUpdateQueue(restartEpoch: string, sessionKey: string, excluded: string[]): void {
  executeWrite(getDb(), (db) => {
    db.prepare(`UPDATE daemon_restart_session_snapshots
      SET metadata_json=json_set(COALESCE(metadata_json,'{}'), '$.approvalDeferredExcludeIds',json(?))
      WHERE restart_epoch=? AND session_key=? AND pending_message_count>0`).run(
      JSON.stringify(excluded),
      restartEpoch,
      sessionKey,
    );
  });
}

/** Protection follows the turn slot across a rename. This never authorizes
 * delivery, which still requires the original snapshot name and lifetime. */
export function dbUpdateApprovalObservations(): Map<string, number> {
  const rows = getDb()
    .query(`SELECT holds.session_key, MAX(holds.observed) AS observed FROM (
 SELECT session_key,agent_id,coalesce(json_extract(metadata_json,'$.approvalObservedAt'),stopped_at) AS observed
 FROM daemon_restart_session_snapshots WHERE json_type(metadata_json,'$.approvalObservedAt')='integer'
 OR json_type(metadata_json,'$.approvalDeferredExcludeIds')='array'
 UNION ALL
 SELECT session_key,agent_id,json_extract(metadata_json,'$.approvalObservedAt') AS observed
 FROM runtime_turn_attempts WHERE status='running' AND json_type(metadata_json,'$.approvalObservedAt')='integer'
 ) holds JOIN sessions live ON live.session_key=holds.session_key AND live.agent_id=holds.agent_id
 GROUP BY holds.session_key`)
    .all() as { session_key: string; observed: number }[];
  return new Map(rows.map((r) => [r.session_key, r.observed]));
}

export function dbObserveUpdateApproval(restartEpoch: string, sessionKey: string): void {
  executeWrite(getDb(), (db) => {
    db.prepare(`UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(COALESCE(metadata_json,'{}'),'$.approvalObservedAt',?)
 WHERE restart_epoch=? AND session_key=? AND non_idle=1`).run(Date.now(), restartEpoch, sessionKey);
  });
}

export function dbListDeferredUpdateQueues(now = Date.now()): DaemonRestartSessionSnapshotRecord[] {
  const rows = getDb()
    .query(`SELECT s.* FROM daemon_restart_session_snapshots s
    JOIN sessions live ON live.session_key=s.session_key AND live.name=s.session_name AND live.agent_id=s.agent_id
    WHERE s.pending_message_count>0 AND s.non_idle=1 AND s.stopped_at>=?
      AND (live.ephemeral=0 OR live.expires_at IS NULL OR live.expires_at>?)
      AND json_type(s.metadata_json,'$.approvalDeferredExcludeIds')='array'
      AND json_extract(s.metadata_json,'$.approvalDeferredWithdrawn') IS NOT 1
      AND NOT EXISTS (SELECT 1 FROM daemon_restart_resume_deliveries d
        WHERE d.restart_epoch=s.restart_epoch AND d.session_key=s.session_key)
    ORDER BY s.stopped_at`)
    .all(now - RESTART_RESUME_WINDOW_MS, now) as DaemonRestartSessionSnapshotRow[];
  return rows.map(rowToDaemonRestartSessionSnapshot);
}

export function dbGetDaemonRestartPendingMessages(restartEpoch: string, sessionKey: string): unknown[] {
  const row = getDb()
    .prepare(
      "SELECT pending_messages_json FROM daemon_restart_session_snapshots WHERE restart_epoch = ? AND session_key = ?",
    )
    .get(restartEpoch, sessionKey) as { pending_messages_json: string | null } | undefined;
  return parseJsonArray(row?.pending_messages_json ?? null);
}

/** A published wake can be redelivered. A generator pull, expiry or durable pause transfer settles each ID once. */
type RestartClaim = { epoch: string; key: string; id: string };

export function dbRestartHeldInputClaimed({ epoch, key, id }: RestartClaim): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM daemon_restart_session_snapshots
    WHERE restart_epoch=? AND session_key=? AND EXISTS
      (SELECT 1 FROM json_each(metadata_json, '$.claimedHeldInputs') WHERE value=?)`)
    .get(epoch, key, id);
}

// Call inside the same write transaction as the durable replacement.
// Only a proven prior claim is a duplicate. A missing snapshot is an error.
export function dbTryClaimRestartHeldInput({ epoch, key, id }: RestartClaim): boolean {
  const db = getDb();
  const claim = db.query(`
    UPDATE daemon_restart_session_snapshots
    SET metadata_json = json_insert(
      json_insert(coalesce(metadata_json, '{}'), '$.claimedHeldInputs', json('[]')),
      '$.claimedHeldInputs[#]', ?)
    WHERE restart_epoch = ? AND session_key = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(metadata_json, '$.claimedHeldInputs') WHERE value = ?)
  `);
  if (claim.run(id, epoch, key, id).changes === 1) return true;
  if (dbRestartHeldInputClaimed({ epoch, key, id })) return false;
  throw new Error("Restart input no longer available");
}

export function dbClaimRestartHeldInputs(claims: readonly RestartClaim[]): void {
  getDb()
    .transaction(() => {
      for (const claim of claims) {
        if (!dbTryClaimRestartHeldInput(claim)) throw new Error("Restart input no longer available");
      }
    })
    .immediate();
}

export function dbHasDaemonRestartResumeDelivery(restartEpoch: string, sessionKey: string): boolean {
  const row = getDb()
    .prepare("SELECT 1 AS found FROM daemon_restart_resume_deliveries WHERE restart_epoch = ? AND session_key = ?")
    .get(restartEpoch, sessionKey) as { found: number } | undefined;
  return Boolean(row);
}

export function dbGetDaemonRestartResumeDelivery(
  restartEpoch: string,
  sessionKey: string,
): DaemonRestartResumeDeliveryRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM daemon_restart_resume_deliveries WHERE restart_epoch = ? AND session_key = ?")
    .get(restartEpoch, sessionKey) as DaemonRestartResumeDeliveryRow | undefined;
  if (!row) return null;
  return {
    restartEpoch: row.restart_epoch,
    sessionKey: row.session_key,
    sessionName: row.session_name ?? undefined,
    deliveryKind: row.delivery_kind === "notice" ? "notice" : "resume",
    decisionReason: row.decision_reason ?? undefined,
    deliveredAt: row.delivered_at,
  };
}

/** A broker ACK grants no replay authority. Retain its original cutoff
 * if the receipt and task events cannot commit before another boot. */
export interface PendingRestartAck {
  restartEpoch: string;
  sessionKey: string;
  sessionName: string;
  agentId: string | null;
  bootStartedAt: number | null;
  deliveryKind: DaemonRestartDeliveryKind;
  decisionReason: string;
  deliveredAt: number;
  orphan: boolean;
  /** Non-null between reservation and proof of acceptance. deliveredAt is zero until then. */
  awaitingConfirmationSince?: number | null;
  publicationWithdrawn?: number;
  /** In memory only: a loop notice that failed beside this queue receipt. */
  pendingNoticeAttemptId?: string;
}

export function dbHasRestartOrphanPublication(attemptId: string): boolean {
  return !!getDb().query("SELECT 1 FROM daemon_restart_orphan_publications WHERE attempt_id=?").get(attemptId);
}

interface SettledRestartPublication {
  attemptId: string;
  restartEpoch: string;
  outcome: "confirmed" | "withdrawn";
}

/** Recheck ownership under the write lock. The callback writes only local ledger projections. */
export function dbSettleRestartOrphanPublications(
  now: number,
  predecessorEpoch: string | undefined,
  settle: (publication: SettledRestartPublication) => void,
  onFailure: (error: unknown, attemptId: string) => void,
): void {
  const db = getDb();
  const eligible = `SELECT p.attempt_id AS attemptId, p.restart_epoch AS restartEpoch, p.outcome
    FROM daemon_restart_orphan_publications p
    JOIN runtime_turn_attempts a ON a.attempt_id=p.attempt_id AND a.session_key=p.session_key
    JOIN runtime_boot_epochs b ON b.boot_epoch=a.boot_epoch
    WHERE p.outcome IN ('confirmed','withdrawn') AND b.status='abandoned'
    AND a.status='running' AND a.recovery_claim_id IS NULL AND a.lease_expires_at<=? AND (? IS NULL OR b.boot_epoch=?)`;
  const epoch = predecessorEpoch ?? null;
  const rows = db.query(eligible).all(now, epoch, epoch) as SettledRestartPublication[];
  for (const { attemptId, restartEpoch, outcome } of rows) {
    try {
      executeWrite(
        db,
        () => {
          if (
            db
              .query(eligible + " AND p.attempt_id=? AND p.restart_epoch=? AND p.outcome=?")
              .get(now, epoch, epoch, attemptId, restartEpoch, outcome)
          ) {
            settle({ attemptId, restartEpoch, outcome });
          }
        },
        { label: "restart_orphan_settlement" },
      );
    } catch (error) {
      onFailure(error, attemptId);
    }
  }
}

export function dbSavePendingRestartAck(ack: PendingRestartAck, leasedAttemptId?: string): void {
  executeWrite(
    getDb(),
    (db) => {
      if (ack.awaitingConfirmationSince != null) {
        if (
          ack.deliveryKind === "notice" &&
          db
            .prepare(`SELECT 1 FROM daemon_restart_pending_acks a
            WHERE a.session_key=? AND a.agent_id=? AND a.notice_withdrawn=0 AND
              (a.orphan=1 OR EXISTS(SELECT 1 FROM daemon_restart_orphan_publications p
                WHERE p.session_key=a.session_key AND p.restart_epoch=a.restart_epoch AND p.outcome='pending'))`)
            .get(ack.sessionKey, ack.agentId)
        )
          throw new Error("Earlier restart publication still owns this notice");
        if (ack.orphan && !insertRestartReceipt(db, { ...ack, decisionReason: "orphan_reserved" }))
          throw new Error("Orphan already reserved");
      }
      const inserted = db
        .prepare(`INSERT INTO daemon_restart_pending_acks
      (restart_epoch,session_key,session_name,agent_id,boot_started_at,delivery_kind,decision_reason,acknowledged_at,orphan,awaiting_notice_since)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(restart_epoch, session_key) DO NOTHING`)
        .run(
          ack.restartEpoch,
          ack.sessionKey,
          ack.sessionName,
          ack.agentId,
          ack.bootStartedAt,
          ack.deliveryKind,
          ack.decisionReason,
          ack.deliveredAt,
          Number(ack.orphan),
          ack.awaitingConfirmationSince ?? null,
        );
      if (!inserted.changes && ack.awaitingConfirmationSince != null)
        throw new Error("Restart publication already reserved");
      if (leasedAttemptId) {
        const bound = db
          .prepare(`INSERT INTO daemon_restart_orphan_publications(attempt_id,restart_epoch,session_key)
          SELECT attempt_id,?,session_key FROM runtime_turn_attempts
          WHERE attempt_id=? AND session_key=? AND agent_id=? AND status='running' AND recovery_claim_id IS NULL
          AND EXISTS (SELECT 1 FROM runtime_boot_epochs b WHERE b.boot_epoch=runtime_turn_attempts.boot_epoch AND b.status='active')`)
          .run(ack.restartEpoch, leasedAttemptId, ack.sessionKey, ack.agentId);
        if (!bound.changes) {
          // A hold settled without sending, or the caller completed its own
          // turn while we waited. Neither can publish a competing orphan.
          const resolved = db
            .prepare(`SELECT 1 FROM runtime_turn_attempts a
            LEFT JOIN runtime_recovery_candidates c ON c.claim_id=a.recovery_claim_id
              AND c.recovery_run_id=a.recovery_run_id AND c.attempt_id=a.attempt_id
            WHERE a.attempt_id=? AND a.session_key=? AND a.agent_id=?
              AND ((a.recovery_status='ignore_stale' AND a.recovery_reason='update_held'
                AND c.action_status='applied' AND c.action='none' AND c.reason_code='update_held')
                OR (a.status='complete' AND a.recovery_claim_id IS NULL AND (?='notice' OR ?='pending_only')))
              AND NOT EXISTS (SELECT 1 FROM daemon_restart_orphan_publications p WHERE p.attempt_id=a.attempt_id)`)
            .get(leasedAttemptId, ack.sessionKey, ack.agentId, ack.deliveryKind, ack.decisionReason);
          if (!resolved) throw new Error("Leased restart attempt changed before publication");
        }
      }
    },
    { label: "restart_pending_ack" },
  );
}

export function dbListPendingRestartAcks(): PendingRestartAck[] {
  const rows = getDb()
    .query(`SELECT restart_epoch AS restartEpoch,session_key AS sessionKey,session_name AS sessionName,
    agent_id AS agentId,boot_started_at AS bootStartedAt,delivery_kind AS deliveryKind,decision_reason AS decisionReason,
    acknowledged_at AS deliveredAt,orphan,awaiting_notice_since AS awaitingConfirmationSince,notice_withdrawn AS publicationWithdrawn FROM daemon_restart_pending_acks ORDER BY rowid`)
    .all() as (Omit<PendingRestartAck, "orphan"> & { orphan: number })[];
  return rows.map((row) => ({ ...row, orphan: row.orphan === 1 }));
}

/** The dispatcher can see the envelope before the publisher sees an ACK, or in another boot.
 * Both witnesses compete with withdrawal of the same reservation. Never recreate a retired one. */
export function dbConfirmRestartPublication(
  epoch: string,
  key: string,
  kind: DaemonRestartDeliveryKind,
  // `accepted`: the dispatcher already admitted this publication into a task queue inside the
  // window. Release later keeps the owner checks but does not reapply the snapshot deadline.
  admission?: { sessionName: string; agentId: string; accepted?: boolean },
): boolean {
  return executeWrite(
    getDb(),
    (db) => {
      if (
        admission &&
        !db
          .prepare(`SELECT 1 FROM sessions s
        WHERE s.session_key=? AND s.name=? AND s.agent_id=?
        AND (s.ephemeral=0 OR s.expires_at IS NULL OR s.expires_at>?)
        AND NOT EXISTS (SELECT 1 FROM daemon_restart_pending_acks a
          WHERE a.restart_epoch=? AND a.session_key=s.session_key
          AND (a.agent_id IS NOT s.agent_id OR a.session_name IS NOT s.name))`)
          .get(key, admission.sessionName, admission.agentId, Date.now(), epoch)
      )
        return false;
      if (
        admission &&
        !admission.accepted &&
        kind === "resume" &&
        db
          .prepare(`SELECT 1 FROM daemon_restart_session_snapshots
        WHERE restart_epoch=? AND session_key=? AND stopped_at<?
        AND json_type(metadata_json,'$.approvalDeferredExcludeIds')='array'`)
          .get(epoch, key, Date.now() - RESTART_RESUME_WINDOW_MS)
      )
        return false;
      if (
        db
          .prepare(`UPDATE daemon_restart_pending_acks SET awaiting_notice_since=NULL,acknowledged_at=?
      WHERE restart_epoch=? AND session_key=? AND delivery_kind=? AND awaiting_notice_since IS NOT NULL AND notice_withdrawn=0`)
          .run(Date.now(), epoch, key, kind).changes
      )
        return true;
      if (
        db
          .prepare(
            `SELECT 1 FROM daemon_restart_pending_acks WHERE restart_epoch=? AND session_key=? AND delivery_kind=? AND notice_withdrawn=0`,
          )
          .get(epoch, key, kind)
      )
        return true;
      const receipt = dbGetDaemonRestartResumeDelivery(epoch, key);
      return receipt?.deliveryKind === kind && !receipt.decisionReason?.startsWith("orphan_");
    },
    { label: "restart_publication_confirm" },
  );
}

/** Withdrawal and dispatcher admission are mutually exclusive. A timer alone proves nothing. */
export function dbReconcileRestartPublication(
  ack: PendingRestartAck,
  action: "poll" | "refuse" | "expire",
): number | "waiting" | "withdrawn" {
  return executeWrite(
    getDb(),
    (db) => {
      if (
        action !== "poll" &&
        db
          .prepare(
            `UPDATE daemon_restart_pending_acks SET notice_withdrawn=1 WHERE restart_epoch=? AND session_key=? AND awaiting_notice_since IS NOT NULL`,
          )
          .run(ack.restartEpoch, ack.sessionKey).changes
      ) {
        db.prepare(
          action === "refuse"
            ? "DELETE FROM daemon_restart_orphan_publications WHERE restart_epoch=? AND session_key=? AND outcome='pending'"
            : "UPDATE daemon_restart_orphan_publications SET outcome='withdrawn' WHERE restart_epoch=? AND session_key=? AND outcome='pending'",
        ).run(ack.restartEpoch, ack.sessionKey);
        if (
          ack.orphan &&
          !finishOrphan(
            db,
            ack.restartEpoch,
            ack.sessionKey,
            action === "refuse" ? "orphan_unsent" : "orphan_unknown",
            Date.now(),
          )
        )
          throw new Error("Orphan withdrawal lost reservation");
        if (action === "refuse") {
          db.prepare(
            "DELETE FROM daemon_restart_pending_acks WHERE restart_epoch=? AND session_key=? AND notice_withdrawn=1",
          ).run(ack.restartEpoch, ack.sessionKey);
        }
        // Expiry permanently retires the automatic retry, including after a
        // backwards clock adjustment. Keep the original messages and exclusions.
        if (action === "expire" && ack.deliveryKind === "resume") {
          db.prepare(`UPDATE daemon_restart_session_snapshots
            SET metadata_json=json_set(metadata_json,'$.approvalDeferredWithdrawn',1)
            WHERE restart_epoch=? AND session_key=? AND json_type(metadata_json,'$.approvalDeferredExcludeIds')='array'`).run(
            ack.restartEpoch,
            ack.sessionKey,
          );
        }
        return "withdrawn";
      }
      const row = db
        .prepare(
          `SELECT acknowledged_at AS at, awaiting_notice_since AS waiting FROM daemon_restart_pending_acks WHERE restart_epoch=? AND session_key=?`,
        )
        .get(ack.restartEpoch, ack.sessionKey) as { at: number; waiting: number | null } | null;
      if (!row) throw new Error("Restart publication reservation missing");
      return row.waiting == null ? row.at : "waiting";
    },
    { label: "restart_publication_reconcile" },
  );
}

export function dbFinishWithdrawnPublication(ack: PendingRestartAck): void {
  executeWrite(
    getDb(),
    (db) => {
      db.prepare(
        "DELETE FROM daemon_restart_pending_acks WHERE restart_epoch=? AND session_key=? AND notice_withdrawn=1",
      ).run(ack.restartEpoch, ack.sessionKey);
    },
    { label: "restart_notice_withdrawn" },
  );
}

function finishOrphan(db: Database, epoch: string, key: string, reason: string, at: number) {
  return (
    db
      .prepare(`UPDATE daemon_restart_resume_deliveries SET decision_reason=?,delivered_at=?
    WHERE restart_epoch=? AND session_key=? AND decision_reason='orphan_reserved'`)
      .run(reason, at, epoch, key).changes > 0
  );
}

export function dbFinishOrphanReservation(epoch: string, key: string, reason: "orphan_unknown" | "orphan_unsent") {
  return executeWrite(getDb(), (db) => finishOrphan(db, epoch, key, reason, Date.now()), {
    label: "daemon_restart_orphan_result",
  });
}

type RestartReceipt = {
  restartEpoch: string;
  sessionKey: string;
  sessionName?: string | null;
  deliveryKind: DaemonRestartDeliveryKind;
  decisionReason?: string | null;
  separateNoticeAttemptId?: string;
  pendingNoticeAttemptId?: string;
  deliveredAt?: number;
};

function insertRestartReceipt(db: Database, input: RestartReceipt) {
  const deliveredAt = input.deliveredAt ?? Date.now();
  // Keep the session delivery slot free until its pending queue is published.
  if (input.separateNoticeAttemptId) {
    const attemptId = input.separateNoticeAttemptId;
    return (
      db
        .prepare(`
      UPDATE daemon_restart_session_snapshots
         SET metadata_json = json_set(json_remove(metadata_json, '$.loopNoticePendingFor'), '$.loopNoticeDeliveredFor', ?), updated_at = ?
       WHERE restart_epoch = ? AND session_key = ?
         AND json_extract(metadata_json, '$.crashRecoveryAttemptId') = ?
         AND json_extract(metadata_json, '$.loopNoticeDeliveredFor') IS NOT ?
    `)
        .run(attemptId, deliveredAt, input.restartEpoch, input.sessionKey, attemptId, attemptId).changes > 0
    );
  }
  const inserted =
    db
      .prepare(`INSERT INTO daemon_restart_resume_deliveries
    (restart_epoch,session_key,session_name,delivery_kind,decision_reason,delivered_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(restart_epoch,session_key) DO NOTHING`)
      .run(
        input.restartEpoch,
        input.sessionKey,
        input.sessionName ?? null,
        input.deliveryKind,
        input.decisionReason ?? null,
        deliveredAt,
      ).changes > 0;
  // Commit the outstanding notice and the successful queue receipt together.
  const attemptId = input.pendingNoticeAttemptId;
  if (inserted && attemptId && input.deliveryKind === "resume" && input.decisionReason === "pending_only") {
    db.prepare(`
      UPDATE daemon_restart_session_snapshots
         SET metadata_json = json_set(metadata_json, '$.loopNoticePendingFor', ?), updated_at = ?
       WHERE restart_epoch = ? AND session_key = ?
         AND json_extract(metadata_json, '$.crashRecoveryAttemptId') = ?
         AND json_extract(metadata_json, '$.loopNoticeDeliveredFor') IS NOT ?
    `).run(attemptId, deliveredAt, input.restartEpoch, input.sessionKey, attemptId, attemptId);
  }
  return inserted;
}

export function dbMarkDaemonRestartResumeDelivered(input: RestartReceipt, onConfirmed?: () => void): boolean {
  return executeWrite(
    getDb(),
    (db) => {
      const inserted = insertRestartReceipt(db, input);
      if (inserted && !input.separateNoticeAttemptId) onConfirmed?.();
      return inserted;
    },
    { label: "daemon_restart_resume_delivered" },
  );
}

export function dbCommitRestartAck(ack: PendingRestartAck, reportTasks: () => void): void {
  if (ack.awaitingConfirmationSince != null) throw new Error("Unconfirmed restart publication");
  executeWrite(
    getDb(),
    (db) => {
      const changed = ack.orphan
        ? finishOrphan(db, ack.restartEpoch, ack.sessionKey, ack.decisionReason, ack.deliveredAt)
        : insertRestartReceipt(db, ack);
      if (changed) reportTasks();
      else {
        const prior = dbGetDaemonRestartResumeDelivery(ack.restartEpoch, ack.sessionKey);
        if (!prior || prior.decisionReason !== ack.decisionReason || prior.deliveryKind !== ack.deliveryKind)
          throw new Error("Restart ACK conflicts with its delivery reservation");
      }
      db.prepare(`UPDATE daemon_restart_orphan_publications SET outcome='confirmed'
        WHERE restart_epoch=? AND session_key=? AND outcome='pending'`).run(ack.restartEpoch, ack.sessionKey);
      db.prepare("DELETE FROM daemon_restart_pending_acks WHERE restart_epoch=? AND session_key=?").run(
        ack.restartEpoch,
        ack.sessionKey,
      );
    },
    { label: "restart_commit_ack" },
  );
}

export function dbUpsertChat(input: UpsertChatInput): ChatRecord {
  return upsertChat(getDb(), input);
}

export function dbEnsureActorAgentChat(input: EnsureActorAgentChatInput): EnsureActorAgentChatResult {
  return executeWrite(getDb(), (database) => ensureActorAgentChat(database, input), {
    label: "ensure_actor_agent_chat",
  });
}

export function dbCanonicalizeDmChatForContact(input: CanonicalizeDmChatForContactInput): ChatRecord {
  return executeWrite(getDb(), (database) => canonicalizeDmChatForContact(database, input), {
    label: "canonicalize_dm_chat_for_contact",
  });
}

export function dbGetChat(id: string): ChatRecord | null {
  const row = getDb().prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow | undefined;
  return row ? rowToChat(row) : null;
}

/**
 * Thread chats are stored as `<parent-normalized-id>#<thread-id>` on the same
 * channel/instance as their container chat.
 */
export function dbGetThreadParentChat(
  chat: Pick<ChatRecord, "channel" | "instanceId" | "normalizedChatId">,
): ChatRecord | null {
  const separator = chat.normalizedChatId.indexOf("#");
  if (separator <= 0) return null;
  const row = getDb()
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND normalized_chat_id = ?")
    .get(chat.channel, chat.instanceId, chat.normalizedChatId.slice(0, separator)) as ChatRow | undefined;
  return row ? rowToChat(row) : null;
}

/**
 * The open Slack thread a session runs as, with the turns in it that a
 * verified human request started (oldest first). Read-only; null when the
 * session is not an open thread's child session.
 */
export function dbGetOpenThreadHumanRequestTurns(childSessionKey: string): {
  parentSessionKey: string;
  /** The agent that owns the parent session (null when the session row is gone). */
  parentAgentId: string | null;
  humanRequestTurns: ContextRecord[];
} | null {
  const key = childSessionKey.trim();
  if (!key) return null;
  const db = getDb();
  const thread = db
    .prepare(
      `SELECT l.parent_session_key, s.agent_id AS parent_agent_id
       FROM slack_thread_lifecycle l LEFT JOIN sessions s ON s.session_key = l.parent_session_key
       WHERE l.child_session_key = ? AND l.status = 'open' ORDER BY l.updated_at DESC LIMIT 1`,
    )
    .get(key) as { parent_session_key: string; parent_agent_id: string | null } | undefined;
  if (!thread) return null;
  const rows = db
    .prepare(
      "SELECT * FROM contexts WHERE session_key = ? AND kind = 'turn-runtime' AND json_extract(metadata_json, '$.humanRequest') IS NOT NULL ORDER BY created_at ASC LIMIT 8",
    )
    .all(key) as ContextRow[];
  return {
    parentSessionKey: thread.parent_session_key,
    parentAgentId: thread.parent_agent_id ?? null,
    humanRequestTurns: rows.map(rowToContext),
  };
}

/**
 * Whether `childSessionKey` is (or was) a Slack thread's child session under
 * `parentSessionKey`, whatever its status. Read-only; diagnosis only.
 */
export function dbIsSlackThreadChildOf(childSessionKey: string, parentSessionKey: string): boolean {
  const child = childSessionKey.trim();
  const parent = parentSessionKey.trim();
  if (!child || !parent) return false;
  const row = getDb()
    .prepare("SELECT 1 FROM slack_thread_lifecycle WHERE child_session_key = ? AND parent_session_key = ? LIMIT 1")
    .get(child, parent);
  return Boolean(row);
}

export function dbFindChat(input: {
  channel: string;
  instanceId?: string | null;
  platformChatId: string;
  chatType?: ChatType;
}): ChatRecord | null {
  const channel = normalizeChannelId(input.channel);
  const instanceId = input.instanceId?.trim() ?? "";
  const normalizedChatId = normalizeChatIdentity(channel, input.platformChatId, input.chatType);
  const row = getDb()
    .prepare("SELECT * FROM chats WHERE channel = ? AND instance_id = ? AND normalized_chat_id = ?")
    .get(channel, instanceId, normalizedChatId) as ChatRow | undefined;
  if (row) return rowToChat(row);
  const byPlatform = findChatByPlatformOrAlias(getDb(), channel, instanceId, input.platformChatId);
  return byPlatform ? rowToChat(byPlatform) : null;
}

function chatRefCandidates(ref: string): string[] {
  const raw = ref.trim();
  const normalized = normalizePhone(raw);
  return [...new Set([raw, raw.toLowerCase(), normalized].filter(Boolean))];
}

export function dbFindChatByRef(input: {
  ref: string;
  channel?: string | null;
  instanceId?: string | null;
  chatType?: ChatType | null;
}): ChatRecord | null {
  return dbListChatsByRef({ ...input, limit: 1 })[0] ?? null;
}

export function dbListChatsByRef(input: {
  ref: string;
  channel?: string | null;
  instanceId?: string | null;
  chatType?: ChatType | null;
  limit?: number;
}): ChatRecord[] {
  const candidates = chatRefCandidates(input.ref);
  if (candidates.length === 0) return [];
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.channel?.trim()) {
    where.push("channel = ?");
    params.push(normalizeChannelId(input.channel));
  }
  if (input.instanceId?.trim()) {
    where.push("instance_id = ?");
    params.push(input.instanceId.trim());
  }
  if (input.chatType?.trim()) {
    where.push("chat_type = ?");
    params.push(input.chatType.trim());
  }
  const placeholders = candidates.map(() => "?").join(", ");
  where.push(
    `(id IN (${placeholders}) OR platform_chat_id IN (${placeholders}) OR normalized_chat_id IN (${placeholders}))`,
  );
  params.push(...candidates, ...candidates, ...candidates);
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 50)));
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM chats
      WHERE ${where.join(" AND ")}
      ORDER BY last_seen_at DESC, updated_at DESC
      LIMIT ?
    `,
    )
    .all(...params, limit) as ChatRow[];
  return rows.map(rowToChat);
}

export function dbListChats(
  input: {
    channel?: string | null;
    instanceId?: string | null;
    chatType?: ChatType | null;
    contactId?: string | null;
    agentId?: string | null;
    query?: string | null;
    limit?: number | string | null;
    offset?: number | string | null;
  } = {},
): ListPage<ChatListItem> {
  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 25,
    maxLimit: 500,
    minLimit: 1,
  });
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.channel?.trim()) {
    where.push("c.channel = ?");
    params.push(normalizeChannelId(input.channel));
  }
  if (input.instanceId?.trim()) {
    where.push("c.instance_id = ?");
    params.push(input.instanceId.trim());
  }
  if (input.chatType?.trim()) {
    where.push("c.chat_type = ?");
    params.push(input.chatType.trim());
  }
  if (input.contactId?.trim()) {
    where.push(
      `(EXISTS (SELECT 1 FROM chat_participants cp WHERE cp.chat_id = c.id AND cp.contact_id = ?)
        OR EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.chat_id = c.id AND cm.contact_id = ?))`,
    );
    params.push(input.contactId.trim(), input.contactId.trim());
  }
  if (input.agentId?.trim()) {
    where.push(
      `(EXISTS (SELECT 1 FROM chat_participants cp WHERE cp.chat_id = c.id AND cp.agent_id = ?)
        OR EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.chat_id = c.id AND cm.agent_id = ?))`,
    );
    params.push(input.agentId.trim(), input.agentId.trim());
  }
  if (input.query?.trim()) {
    const like = `%${input.query.trim()}%`;
    where.push(
      `(c.id LIKE ? OR c.title LIKE ? OR c.platform_chat_id LIKE ? OR c.normalized_chat_id LIKE ?
        OR EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.chat_id = c.id AND cm.content_json LIKE ?))`,
    );
    params.push(like, like, like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const database = getDb();
  const count = database.prepare(`SELECT COUNT(*) AS total FROM chats c ${whereSql}`).get(...params) as
    | { total: number }
    | undefined;
  const rows = database
    .prepare(
      `
      SELECT
        c.*,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count,
        (SELECT COUNT(*) FROM chat_participants p WHERE p.chat_id = c.id) AS participant_count,
        (
          SELECT m.id FROM chat_messages m
          WHERE m.chat_id = c.id
          ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.ingested_at DESC, m.id DESC
          LIMIT 1
        ) AS last_message_id
      FROM chats c
      ${whereSql}
      ORDER BY c.last_seen_at DESC, c.updated_at DESC, c.id ASC
      LIMIT ? OFFSET ?
    `,
    )
    .all(...params, limit, offset) as Array<
    ChatRow & {
      message_count: number;
      participant_count: number;
      last_message_id: string | null;
    }
  >;
  return {
    total: count?.total ?? 0,
    limit,
    offset,
    items: rows.map((row) => ({
      chat: rowToChat(row),
      messageCount: row.message_count,
      participantCount: row.participant_count,
      lastMessage: row.last_message_id ? dbGetChatMessageWithSortKey(row.last_message_id) : null,
    })),
  };
}

function normalizePositiveInteger(value: number | string | null | undefined, fallback: number, max: number): number {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(Math.floor(parsed), max);
}

export function dbListChatIdsByContactIds(input: {
  contactIds: string[];
  limitPerContact?: number | string | null;
}): Map<string, string[]> {
  const contactIds = Array.from(new Set(input.contactIds.map((id) => id.trim()).filter(Boolean)));
  const result = new Map<string, string[]>(contactIds.map((id) => [id, []]));
  if (contactIds.length === 0) return result;

  const limitPerContact = normalizePositiveInteger(input.limitPerContact, 500, 5_000);
  const database = getDb();
  const chunkSize = 250;

  for (let index = 0; index < contactIds.length; index += chunkSize) {
    const chunk = contactIds.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = database
      .prepare(
        `
        WITH related_raw AS (
          SELECT cp.contact_id AS contact_id, cp.chat_id AS chat_id, c.last_seen_at AS last_seen_at
          FROM chat_participants cp
          JOIN chats c ON c.id = cp.chat_id
          WHERE cp.contact_id IN (${placeholders})

          UNION ALL

          SELECT cm.contact_id AS contact_id, cm.chat_id AS chat_id, c.last_seen_at AS last_seen_at
          FROM chat_messages cm
          JOIN chats c ON c.id = cm.chat_id
          WHERE cm.contact_id IN (${placeholders})
        ),
        related AS (
          SELECT contact_id, chat_id, MAX(last_seen_at) AS last_seen_at
          FROM related_raw
          WHERE contact_id IS NOT NULL AND chat_id IS NOT NULL
          GROUP BY contact_id, chat_id
        ),
        ranked AS (
          SELECT
            contact_id,
            chat_id,
            ROW_NUMBER() OVER (
              PARTITION BY contact_id
              ORDER BY last_seen_at DESC, chat_id ASC
            ) AS rank
          FROM related
        )
        SELECT contact_id, chat_id
        FROM ranked
        WHERE rank <= ?
        ORDER BY contact_id ASC, rank ASC
      `,
      )
      .all(...chunk, ...chunk, limitPerContact) as Array<{
      contact_id: string;
      chat_id: string;
    }>;

    for (const row of rows) {
      const chats = result.get(row.contact_id);
      if (chats) chats.push(row.chat_id);
    }
  }

  return result;
}

/** Drop a removed platform identity from chat participant rows (they keep the raw sender ids). */
export function dbDetachChatParticipantIdentity(platformIdentityId: string): number {
  return getDb()
    .prepare(
      "UPDATE chat_participants SET contact_id = NULL, platform_identity_id = NULL, updated_at = ? WHERE platform_identity_id = ?",
    )
    .run(Date.now(), platformIdentityId).changes;
}

export function dbUpsertChatParticipant(input: UpsertChatParticipantInput): ChatParticipantRecord {
  return upsertChatParticipant(getDb(), input);
}

export function dbUpsertChatMessage(input: UpsertChatMessageInput): UpsertChatMessageResult {
  return upsertChatMessage(getDb(), input);
}

export function dbCreateCanonicalActorMessage(
  input: CreateCanonicalActorMessageInput,
): CreateCanonicalActorMessageResult {
  return executeWrite(getDb(), (database) => createCanonicalActorMessage(database, input), {
    label: "create_canonical_actor_message",
  });
}

export function dbAcceptChannelBackendIngress(
  input: AcceptChannelBackendIngressInput,
): AcceptChannelBackendIngressResult {
  return executeWrite(getDb(), (database) => acceptChannelBackendIngress(database, input), {
    label: "accept_channel_backend_ingress",
  });
}

export function dbGetChannelBackendIngressReceipt(
  channelInstanceId: string,
  idempotencyKey: string,
): ChannelBackendIngressReceiptRecord | null {
  const row = selectChannelBackendIngressReceipt(
    getDb(),
    normalizeOpaqueCanonicalId(channelInstanceId, "channelInstanceId"),
    normalizeOpaqueCanonicalId(idempotencyKey, "idempotencyKey"),
  );
  return row ? rowToChannelBackendIngressReceipt(row) : null;
}

export function dbGetChannelBackendIngressReceiptByTurnId(turnId: string): ChannelBackendIngressReceiptRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM channel_backend_ingress_receipts WHERE turn_id = ?")
    .get(normalizeOpaqueCanonicalId(turnId, "turnId")) as ChannelBackendIngressReceiptRow | undefined;
  return row ? rowToChannelBackendIngressReceipt(row) : null;
}

export function dbListPendingChannelBackendIngressReceipts(
  input: { limit?: number; now?: number } = {},
): ChannelBackendIngressReceiptRecord[] {
  const limit = input.limit ?? 100;
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new Error("limit must be an integer between 1 and 1000");
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative Unix millisecond timestamp");
  }
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM channel_backend_ingress_receipts
      WHERE state = 'accepted'
         OR (
           state = 'publishing'
           AND (
             publish_claim_id IS NULL
             OR publish_claim_expires_at IS NULL
             OR publish_claim_expires_at <= ?
           )
         )
      ORDER BY accepted_at ASC, id ASC
      LIMIT ?
    `,
    )
    .all(now, limit) as ChannelBackendIngressReceiptRow[];
  return rows.map(rowToChannelBackendIngressReceipt);
}

export function dbGetChannelBackendRuntimeState(turnId: string): ChannelBackendRuntimeStateRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM channel_backend_runtime_state WHERE turn_id = ?")
    .get(normalizeOpaqueCanonicalId(turnId, "turnId")) as ChannelBackendRuntimeStateRow | undefined;
  return row ? rowToChannelBackendRuntimeState(row) : null;
}

/**
 * Commits sequence/state, optional canonical assistant text and a prepared Slack
 * manifest on one connection in executeWrite's synchronous retryable transaction.
 * The manifest must match the accepted ingress and requested terminal kind.
 * The pure owner fence is rechecked on each attempt and before mutations; a
 * rejected owner, transition or manifest rolls back every new write in that
 * attempt. Callers prepare hashes beforehand and defer cleanup, readiness and
 * external output until this function returns a committed result.
 */
export function dbRecordChannelBackendRuntimeEvent(
  input: RecordChannelBackendRuntimeEventInput,
): RecordChannelBackendRuntimeEventResult {
  return executeWrite(
    getDb(),
    (database) => {
      /** Rejects a lost owner inside the current transaction, allowing its writes to roll back. */
      const assertOwner = () => {
        if (input.mayWrite && input.mayWrite() !== true) throw new ChannelBackendRuntimeOwnershipLostError();
      };
      assertOwner();
      const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
      const runtimeGenerationId = normalizeOpaqueCanonicalId(input.runtimeGenerationId, "runtimeGenerationId");
      const occurredAt = input.occurredAt ?? Date.now();
      if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
        throw new Error("occurredAt must be a non-negative Unix millisecond timestamp");
      }
      const receiptRow = database
        .prepare("SELECT * FROM channel_backend_ingress_receipts WHERE turn_id = ?")
        .get(turnId) as ChannelBackendIngressReceiptRow | undefined;
      if (!receiptRow) {
        throw new Error(`Channel backend ingress receipt not found for turn ${turnId}`);
      }
      const receipt = rowToChannelBackendIngressReceipt(receiptRow);
      const currentRow = database
        .prepare("SELECT * FROM channel_backend_runtime_state WHERE turn_id = ?")
        .get(turnId) as ChannelBackendRuntimeStateRow | undefined;
      const current = currentRow
        ? rowToChannelBackendRuntimeState(currentRow)
        : {
            turnId,
            state: "accepted" as const,
            lastSequence: 0,
            lastDeltaSequence: 0,
            updatedAt: receipt.acceptedAt,
          };
      const nextState = input.state ?? current.state;
      assertChannelBackendRuntimeTransition(current.state, nextState);

      const preparedManifest = input.slackTerminalManifest;
      if (preparedManifest) {
        const expectedKind =
          input.state === "completed"
            ? "final_answer"
            : input.state === "failed"
              ? "safe_error"
              : input.state === "interrupted"
                ? "cancelled"
                : undefined;
        if (
          expectedKind === undefined ||
          preparedManifest.kind !== expectedKind ||
          preparedManifest.turnId !== turnId ||
          preparedManifest.sourceId !== receipt.messageId ||
          preparedManifest.sourceReceivedAt !== receipt.acceptedAt
        )
          throw new Error("Slack terminal manifest does not match the channel runtime transition");
      }

      let assistantMessageId = current.assistantMessageId;
      if (input.assistantText !== undefined) {
        if (nextState !== "completed") {
          throw new Error("assistantText is valid only for a completed channel runtime turn");
        }
        const assistantText = input.assistantText.trim();
        if (!assistantText) {
          throw new Error("assistantText must not be empty");
        }
        assertOwner();
        const messageResult = upsertChatMessage(database, {
          chatId: receipt.chatId,
          channel: receipt.external.channelKind,
          instanceId: receipt.channelInstanceId,
          providerMessageId: semanticId("channel_runtime_assistant", [turnId]),
          rawChatId: receipt.external.conversationId,
          rawSenderId: receipt.agentId,
          normalizedSenderId: receipt.agentId,
          actorType: "agent",
          agentId: receipt.agentId,
          originSessionKey: receipt.sessionKey,
          messageType: "text",
          content: {
            blocks: [{ type: "text", text: assistantText }],
          },
          rawProvenance: {
            source: "channel.runtime",
            turnId,
          },
          providerTimestamp: occurredAt,
          ingestedAt: occurredAt,
        });
        assistantMessageId = messageResult.canonicalMessageId;
      }

      const nextSequence = current.lastSequence + 1;
      const nextDeltaSequence = current.lastDeltaSequence + (input.assistantDelta ? 1 : 0);
      const terminalErrorJson = input.terminalError === undefined ? undefined : JSON.stringify(input.terminalError);
      assertOwner();
      database
        .prepare(
          `
          INSERT INTO channel_backend_runtime_state (
            trace_turn_id,
            turn_id,
            state,
            last_sequence,
            last_delta_sequence,
            assistant_message_id,
            runtime_generation_id,
            terminal_error_json,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(turn_id) DO UPDATE SET
            trace_turn_id = COALESCE(excluded.trace_turn_id, channel_backend_runtime_state.trace_turn_id),
            state = excluded.state,
            last_sequence = excluded.last_sequence,
            last_delta_sequence = excluded.last_delta_sequence,
            assistant_message_id = COALESCE(
              excluded.assistant_message_id,
              channel_backend_runtime_state.assistant_message_id
            ),
            runtime_generation_id = excluded.runtime_generation_id,
            terminal_error_json = COALESCE(
              excluded.terminal_error_json,
              channel_backend_runtime_state.terminal_error_json
            ),
            updated_at = excluded.updated_at
        `,
        )
        .run(
          input.traceTurnId ?? null,
          turnId,
          nextState,
          nextSequence,
          nextDeltaSequence,
          assistantMessageId ?? null,
          runtimeGenerationId,
          terminalErrorJson ?? null,
          occurredAt,
        );
      const runtimeRow = database
        .prepare("SELECT * FROM channel_backend_runtime_state WHERE turn_id = ?")
        .get(turnId) as ChannelBackendRuntimeStateRow | undefined;
      if (!runtimeRow) {
        throw new Error(`Channel backend runtime state not found after update for turn ${turnId}`);
      }
      assertOwner();
      const slackTerminalManifest = preparedManifest
        ? persistPreparedSlackAutomaticTerminalManifest(database, preparedManifest)
        : undefined;
      return {
        ...(slackTerminalManifest ? { slackTerminalManifest } : {}),
        receipt,
        runtime: rowToChannelBackendRuntimeState(runtimeRow),
      };
    },
    { label: "record_channel_backend_runtime_event" },
  );
}

export function dbRecordChannelBackendRuntimeInterrupt(input: {
  turnId: string;
  idempotencyKey: string;
  requestId: string;
  requestedAt?: number;
}): { created: boolean; record: ChannelBackendRuntimeInterruptRecord } {
  return executeWrite(
    getDb(),
    (database) => {
      const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
      const idempotencyKey = normalizeOpaqueCanonicalId(input.idempotencyKey, "idempotencyKey");
      const requestId = normalizeOpaqueCanonicalId(input.requestId, "requestId");
      const requestedAt = input.requestedAt ?? Date.now();
      if (!Number.isSafeInteger(requestedAt) || requestedAt < 0) {
        throw new Error("requestedAt must be a non-negative Unix millisecond timestamp");
      }
      const receipt = database.prepare("SELECT 1 FROM channel_backend_ingress_receipts WHERE turn_id = ?").get(turnId);
      if (!receipt) {
        throw new Error(`Channel backend ingress receipt not found for turn ${turnId}`);
      }
      const inserted = database
        .prepare(
          `
          INSERT OR IGNORE INTO channel_backend_runtime_interrupts (
            turn_id,
            idempotency_key,
            request_id,
            state,
            requested_at,
            updated_at
          )
          VALUES (?, ?, ?, 'accepted', ?, ?)
        `,
        )
        .run(turnId, idempotencyKey, requestId, requestedAt, requestedAt);
      const row = database
        .prepare(
          `
          SELECT *
          FROM channel_backend_runtime_interrupts
          WHERE turn_id = ? AND idempotency_key = ?
        `,
        )
        .get(turnId, idempotencyKey) as ChannelBackendRuntimeInterruptRow | undefined;
      if (!row) {
        throw new Error(`Channel backend runtime interrupt not found after insert for turn ${turnId}`);
      }
      return {
        created: inserted.changes > 0,
        record: rowToChannelBackendRuntimeInterrupt(row),
      };
    },
    { label: "record_channel_backend_runtime_interrupt" },
  );
}

export function dbGetChannelBackendRuntimeInterrupt(
  turnId: string,
  idempotencyKey: string,
): ChannelBackendRuntimeInterruptRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM channel_backend_runtime_interrupts
      WHERE turn_id = ? AND idempotency_key = ?
    `,
    )
    .get(normalizeOpaqueCanonicalId(turnId, "turnId"), normalizeOpaqueCanonicalId(idempotencyKey, "idempotencyKey")) as
    | ChannelBackendRuntimeInterruptRow
    | undefined;
  return row ? rowToChannelBackendRuntimeInterrupt(row) : null;
}

export function dbClaimChannelBackendRuntimeInterrupt(input: {
  turnId: string;
  idempotencyKey: string;
  claimId: string;
  claimedAt?: number;
  leaseMs?: number;
}): ChannelBackendRuntimeInterruptClaimResult {
  const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
  const idempotencyKey = normalizeOpaqueCanonicalId(input.idempotencyKey, "idempotencyKey");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const claimedAt = input.claimedAt ?? Date.now();
  const leaseMs = input.leaseMs ?? 60_000;
  if (!Number.isSafeInteger(claimedAt) || claimedAt < 0) {
    throw new Error("claimedAt must be a non-negative Unix millisecond timestamp");
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) {
    throw new Error("leaseMs must be an integer between 1000 and 300000");
  }

  return executeWrite(
    getDb(),
    (database) => {
      const current = database
        .prepare(
          `
          SELECT *
          FROM channel_backend_runtime_interrupts
          WHERE turn_id = ? AND idempotency_key = ?
        `,
        )
        .get(turnId, idempotencyKey) as ChannelBackendRuntimeInterruptRow | undefined;
      if (!current) {
        throw new Error(`Channel backend runtime interrupt not found for turn ${turnId}`);
      }
      if (current.state === "published") {
        return { status: "published", record: rowToChannelBackendRuntimeInterrupt(current) };
      }
      if (
        current.state === "publishing" &&
        current.publish_claim_id !== claimId &&
        (current.publish_claim_expires_at ?? 0) > claimedAt
      ) {
        return { status: "busy", record: rowToChannelBackendRuntimeInterrupt(current) };
      }

      const claimExpiresAt = claimedAt + leaseMs;
      const result = database
        .prepare(
          `
          UPDATE channel_backend_runtime_interrupts
          SET state = 'publishing',
              publish_claim_id = ?,
              publish_claim_expires_at = ?,
              updated_at = ?
          WHERE turn_id = ?
            AND idempotency_key = ?
            AND state IN ('accepted', 'publishing')
            AND (
              publish_claim_id IS NULL
              OR publish_claim_id = ?
              OR publish_claim_expires_at IS NULL
              OR publish_claim_expires_at <= ?
            )
        `,
        )
        .run(claimId, claimExpiresAt, claimedAt, turnId, idempotencyKey, claimId, claimedAt);
      const row = database
        .prepare(
          `
          SELECT *
          FROM channel_backend_runtime_interrupts
          WHERE turn_id = ? AND idempotency_key = ?
        `,
        )
        .get(turnId, idempotencyKey) as ChannelBackendRuntimeInterruptRow;
      if (result.changes > 0 && row.publish_claim_id === claimId) {
        return { status: "acquired", record: rowToChannelBackendRuntimeInterrupt(row) };
      }
      return row.state === "published"
        ? { status: "published", record: rowToChannelBackendRuntimeInterrupt(row) }
        : { status: "busy", record: rowToChannelBackendRuntimeInterrupt(row) };
    },
    { label: "claim_channel_backend_runtime_interrupt" },
  );
}

export function dbMarkChannelBackendRuntimeInterruptPublished(input: {
  turnId: string;
  idempotencyKey: string;
  claimId: string;
  publishedAt?: number;
}): ChannelBackendRuntimeInterruptRecord {
  const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
  const idempotencyKey = normalizeOpaqueCanonicalId(input.idempotencyKey, "idempotencyKey");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const publishedAt = input.publishedAt ?? Date.now();
  if (!Number.isSafeInteger(publishedAt) || publishedAt < 0) {
    throw new Error("publishedAt must be a non-negative Unix millisecond timestamp");
  }
  return executeWrite(
    getDb(),
    (database) => {
      const result = database
        .prepare(
          `
          UPDATE channel_backend_runtime_interrupts
          SET state = 'published',
              publish_claim_id = NULL,
              publish_claim_expires_at = NULL,
              published_at = COALESCE(published_at, ?),
              updated_at = ?
          WHERE turn_id = ?
            AND idempotency_key = ?
            AND state = 'publishing'
            AND publish_claim_id = ?
        `,
        )
        .run(publishedAt, publishedAt, turnId, idempotencyKey, claimId);
      if (result.changes === 0) {
        throw new Error(`Channel backend runtime interrupt claim is no longer owned for turn ${turnId}`);
      }
      const row = database
        .prepare(
          `
          SELECT *
          FROM channel_backend_runtime_interrupts
          WHERE turn_id = ? AND idempotency_key = ?
        `,
        )
        .get(turnId, idempotencyKey) as ChannelBackendRuntimeInterruptRow;
      return rowToChannelBackendRuntimeInterrupt(row);
    },
    { label: "mark_channel_backend_runtime_interrupt_published" },
  );
}

export function dbReleaseChannelBackendRuntimeInterrupt(input: {
  turnId: string;
  idempotencyKey: string;
  claimId: string;
  releasedAt?: number;
}): ChannelBackendRuntimeInterruptRecord {
  const turnId = normalizeOpaqueCanonicalId(input.turnId, "turnId");
  const idempotencyKey = normalizeOpaqueCanonicalId(input.idempotencyKey, "idempotencyKey");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const releasedAt = input.releasedAt ?? Date.now();
  if (!Number.isSafeInteger(releasedAt) || releasedAt < 0) {
    throw new Error("releasedAt must be a non-negative Unix millisecond timestamp");
  }
  return executeWrite(
    getDb(),
    (database) => {
      database
        .prepare(
          `
          UPDATE channel_backend_runtime_interrupts
          SET state = CASE WHEN state = 'publishing' THEN 'accepted' ELSE state END,
              publish_claim_id = NULL,
              publish_claim_expires_at = NULL,
              updated_at = ?
          WHERE turn_id = ?
            AND idempotency_key = ?
            AND state = 'publishing'
            AND publish_claim_id = ?
        `,
        )
        .run(releasedAt, turnId, idempotencyKey, claimId);
      const row = database
        .prepare(
          `
          SELECT *
          FROM channel_backend_runtime_interrupts
          WHERE turn_id = ? AND idempotency_key = ?
        `,
        )
        .get(turnId, idempotencyKey) as ChannelBackendRuntimeInterruptRow | undefined;
      if (!row) {
        throw new Error(`Channel backend runtime interrupt not found for turn ${turnId}`);
      }
      return rowToChannelBackendRuntimeInterrupt(row);
    },
    { label: "release_channel_backend_runtime_interrupt" },
  );
}

export function dbClaimChannelBackendIngressPublication(input: {
  receiptId: string;
  claimId: string;
  claimedAt?: number;
  leaseMs?: number;
}): ChannelBackendIngressPublicationClaimResult {
  const receiptId = normalizeOpaqueCanonicalId(input.receiptId, "receiptId");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const claimedAt = input.claimedAt ?? Date.now();
  const leaseMs = input.leaseMs ?? 60_000;
  if (!Number.isSafeInteger(claimedAt) || claimedAt < 0) {
    throw new Error("claimedAt must be a non-negative Unix millisecond timestamp");
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) {
    throw new Error("leaseMs must be an integer between 1000 and 300000");
  }

  return executeWrite(
    getDb(),
    (database) => {
      const current = database.prepare("SELECT * FROM channel_backend_ingress_receipts WHERE id = ?").get(receiptId) as
        | ChannelBackendIngressReceiptRow
        | undefined;
      if (!current) throw new Error(`Channel backend ingress receipt not found: ${receiptId}`);
      if (current.state === "published") {
        return { status: "published", receipt: rowToChannelBackendIngressReceipt(current) };
      }
      if (
        current.state === "publishing" &&
        current.publish_claim_id !== claimId &&
        (current.publish_claim_expires_at ?? 0) > claimedAt
      ) {
        return { status: "busy", receipt: rowToChannelBackendIngressReceipt(current) };
      }

      const claimExpiresAt = claimedAt + leaseMs;
      const result = database
        .prepare(
          `
          UPDATE channel_backend_ingress_receipts
          SET state = 'publishing',
              publish_claim_id = ?,
              publish_claim_expires_at = ?,
              updated_at = ?
          WHERE id = ?
            AND state IN ('accepted', 'publishing')
            AND (
              publish_claim_id IS NULL
              OR publish_claim_id = ?
              OR publish_claim_expires_at IS NULL
              OR publish_claim_expires_at <= ?
            )
        `,
        )
        .run(claimId, claimExpiresAt, claimedAt, receiptId, claimId, claimedAt);
      const row = database
        .prepare("SELECT * FROM channel_backend_ingress_receipts WHERE id = ?")
        .get(receiptId) as ChannelBackendIngressReceiptRow;
      if (result.changes > 0 && row.publish_claim_id === claimId) {
        return { status: "acquired", receipt: rowToChannelBackendIngressReceipt(row) };
      }
      return row.state === "published"
        ? { status: "published", receipt: rowToChannelBackendIngressReceipt(row) }
        : { status: "busy", receipt: rowToChannelBackendIngressReceipt(row) };
    },
    { label: "claim_channel_backend_ingress_publication" },
  );
}

export function dbMarkChannelBackendIngressPublished(input: {
  receiptId: string;
  claimId: string;
  publishedAt?: number;
}): ChannelBackendIngressReceiptRecord {
  const receiptId = normalizeOpaqueCanonicalId(input.receiptId, "receiptId");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const publishedAt = input.publishedAt ?? Date.now();
  if (!Number.isSafeInteger(publishedAt) || publishedAt < 0) {
    throw new Error("publishedAt must be a non-negative Unix millisecond timestamp");
  }
  return executeWrite(
    getDb(),
    (database) => {
      const result = database
        .prepare(
          `
          UPDATE channel_backend_ingress_receipts
          SET state = 'published',
              publish_claim_id = NULL,
              publish_claim_expires_at = NULL,
              published_at = COALESCE(published_at, ?),
              updated_at = ?
          WHERE id = ?
            AND state = 'publishing'
            AND publish_claim_id = ?
        `,
        )
        .run(publishedAt, publishedAt, receiptId, claimId);
      if (result.changes === 0) {
        throw new Error(`Channel backend ingress publication claim is no longer owned: ${receiptId}`);
      }
      const row = database
        .prepare("SELECT * FROM channel_backend_ingress_receipts WHERE id = ?")
        .get(receiptId) as ChannelBackendIngressReceiptRow;
      return rowToChannelBackendIngressReceipt(row);
    },
    { label: "mark_channel_backend_ingress_published" },
  );
}

export function dbReleaseChannelBackendIngressPublication(input: {
  receiptId: string;
  claimId: string;
  releasedAt?: number;
}): ChannelBackendIngressReceiptRecord {
  const receiptId = normalizeOpaqueCanonicalId(input.receiptId, "receiptId");
  const claimId = normalizeOpaqueCanonicalId(input.claimId, "claimId");
  const releasedAt = input.releasedAt ?? Date.now();
  if (!Number.isSafeInteger(releasedAt) || releasedAt < 0) {
    throw new Error("releasedAt must be a non-negative Unix millisecond timestamp");
  }
  return executeWrite(
    getDb(),
    (database) => {
      database
        .prepare(
          `
          UPDATE channel_backend_ingress_receipts
          SET state = CASE WHEN state = 'publishing' THEN 'accepted' ELSE state END,
              publish_claim_id = NULL,
              publish_claim_expires_at = NULL,
              updated_at = ?
          WHERE id = ?
            AND state = 'publishing'
            AND publish_claim_id = ?
        `,
        )
        .run(releasedAt, receiptId, claimId);
      const row = database.prepare("SELECT * FROM channel_backend_ingress_receipts WHERE id = ?").get(receiptId) as
        | ChannelBackendIngressReceiptRow
        | undefined;
      if (!row) throw new Error(`Channel backend ingress receipt not found: ${receiptId}`);
      return rowToChannelBackendIngressReceipt(row);
    },
    { label: "release_channel_backend_ingress_publication" },
  );
}

export function dbGetChatMessage(id: string): ChatMessageRecord | null {
  const row = getDb().prepare("SELECT * FROM chat_messages WHERE id = ?").get(id) as ChatMessageRow | undefined;
  return row ? rowToChatMessage(row) : null;
}

/** Every stored message with this provider message id (a provider id is unique only within its chat). */
/**
 * Messages carrying a provider id. With `writtenBy`, only that contact's messages at or after `since` (provider
 * time, read as seconds when below 10^12, else ingestion) in `chatId` or a direct chat: the filter runs before the limit, so an id repeated in other
 * chats never hides the eligible one.
 */
export function dbListChatMessagesByProviderId(
  providerMessageId: string,
  writtenBy?: { contactId: string; since: number; chatId: string | null },
): ChatMessageRecord[] {
  if (!writtenBy) {
    const rows = getDb()
      .prepare("SELECT * FROM chat_messages WHERE provider_message_id = ? LIMIT 20")
      .all(providerMessageId) as ChatMessageRow[];
    return rows.map(rowToChatMessage);
  }
  const rows = getDb()
    .prepare(
      `SELECT m.* FROM chat_messages m JOIN chats c ON c.id = m.chat_id
       WHERE m.provider_message_id = ? AND m.actor_type = 'contact' AND m.contact_id = ?
         AND COALESCE(CASE WHEN m.provider_timestamp < 1000000000000 THEN m.provider_timestamp * 1000
                           ELSE m.provider_timestamp END, m.created_at) >= ?
         AND (m.chat_id = ? OR c.chat_type = 'dm'
              OR (c.chat_type = 'thread' AND json_extract(c.metadata_json, '$.parentChatType') = 'dm')
              OR (c.chat_type = 'thread' AND EXISTS (
                    SELECT 1 FROM chats p
                    WHERE p.channel = c.channel AND p.instance_id = c.instance_id AND p.chat_type = 'dm'
                      AND c.platform_chat_id = p.platform_chat_id || '#' || substr(c.platform_chat_id, length(p.platform_chat_id) + 2))))
       LIMIT 20`,
    )
    .all(providerMessageId, writtenBy.contactId, writtenBy.since, writtenBy.chatId) as ChatMessageRow[];
  return rows.map(rowToChatMessage);
}

export function dbGetChatMessageWithSortKey(id: string): ChatMessageWithSortKey | null {
  const row = getDb()
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
      FROM chat_messages m
      WHERE m.id = ?
    `,
    )
    .get(id) as ChatMessageWithSortKeyRow | undefined;
  return row ? rowToChatMessageWithSortKey(row) : null;
}

export function dbFindChatMessage(input: {
  channel: string;
  instanceId?: string | null;
  chatId: string;
  providerMessageId: string;
}): ChatMessageRecord | null {
  const channel = normalizeChannelId(input.channel);
  const instanceId = input.instanceId?.trim() ?? "";
  const row = getDb()
    .prepare(
      `
      SELECT * FROM chat_messages
      WHERE channel = ? AND instance_id = ? AND chat_id = ? AND provider_message_id = ?
    `,
    )
    .get(channel, instanceId, input.chatId, input.providerMessageId) as ChatMessageRow | undefined;
  return row ? rowToChatMessage(row) : null;
}

function normalizeChatMessageScopeIds(chatIds?: string[] | null): string[] {
  return Array.from(new Set((chatIds ?? []).map((chatId) => chatId.trim()).filter(Boolean)));
}

export function dbFindAgentChatMessageByRef(input: {
  agentId: string;
  messageRef: string;
  chatIds?: string[] | null;
  originSessionKey?: string | null;
  includeDeleted?: boolean;
}): ChatMessageRecord | null {
  const agentId = input.agentId.trim();
  const messageRef = input.messageRef.trim();
  if (!agentId || !messageRef) return null;

  const whereClauses = ["m.actor_type = 'agent'", "m.agent_id = ?", "(m.id = ? OR m.provider_message_id = ?)"];
  const params: SQLQueryBindings[] = [agentId, messageRef, messageRef];
  const chatIds = normalizeChatMessageScopeIds(input.chatIds);
  if (input.chatIds !== undefined && input.chatIds !== null && chatIds.length === 0) return null;
  if (chatIds.length > 0) {
    whereClauses.push(`m.chat_id IN (${chatIds.map(() => "?").join(", ")})`);
    params.push(...chatIds);
  }
  const originSessionKey = input.originSessionKey?.trim();
  if (originSessionKey) {
    whereClauses.push("m.origin_session_key = ?");
    params.push(originSessionKey);
  }
  if (!input.includeDeleted) {
    whereClauses.push("m.deleted_at IS NULL");
  }

  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM chat_messages m
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.ingested_at DESC, m.id DESC
      LIMIT 1
    `,
    )
    .get(...params) as ChatMessageRow | undefined;
  return row ? rowToChatMessage(row) : null;
}

export function dbListAgentChatMessagesPage(input: {
  agentId: string;
  chatIds?: string[] | null;
  originSessionKey?: string | null;
  limit?: number | string | null;
  offset?: number | string | null;
  order?: "asc" | "desc";
  includeDeleted?: boolean;
}): ListPage<ChatMessageWithSortKey> {
  const agentId = input.agentId.trim();
  if (!agentId) {
    return { total: 0, limit: 0, offset: 0, items: [] };
  }

  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 10,
    maxLimit: 100,
    minLimit: 1,
  });
  const order = input.order === "asc" ? "ASC" : "DESC";
  const whereClauses = ["m.actor_type = 'agent'", "m.agent_id = ?"];
  const params: SQLQueryBindings[] = [agentId];
  const chatIds = normalizeChatMessageScopeIds(input.chatIds);
  if (input.chatIds !== undefined && input.chatIds !== null && chatIds.length === 0) {
    return { total: 0, limit, offset, items: [] };
  }
  if (chatIds.length > 0) {
    whereClauses.push(`m.chat_id IN (${chatIds.map(() => "?").join(", ")})`);
    params.push(...chatIds);
  }
  const originSessionKey = input.originSessionKey?.trim();
  if (originSessionKey) {
    whereClauses.push("m.origin_session_key = ?");
    params.push(originSessionKey);
  }
  if (!input.includeDeleted) {
    whereClauses.push("m.deleted_at IS NULL");
  }

  const whereSql = whereClauses.join(" AND ");
  const database = getDb();
  const count = database.prepare(`SELECT COUNT(*) AS total FROM chat_messages m WHERE ${whereSql}`).get(...params) as
    | { total: number }
    | undefined;
  const rows = database
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
      FROM chat_messages m
      WHERE ${whereSql}
      ORDER BY message_sort_key ${order}
      LIMIT ? OFFSET ?
    `,
    )
    .all(...params, limit, offset) as ChatMessageWithSortKeyRow[];
  return {
    total: count?.total ?? 0,
    limit,
    offset,
    items: rows.map(rowToChatMessageWithSortKey),
  };
}

export function dbGetAgentChatActionCounts(input: { agentId: string; chatId: string; originSessionKey: string }): {
  ownMessageCount: number;
  ownTextMessageCount: number;
} {
  const agentId = input.agentId.trim();
  const chatId = input.chatId.trim();
  const originSessionKey = input.originSessionKey.trim();
  if (!agentId || !chatId || !originSessionKey) {
    return { ownMessageCount: 0, ownTextMessageCount: 0 };
  }

  const row = getDb()
    .prepare(
      `SELECT
         COUNT(*) AS own_message_count,
         SUM(CASE WHEN LOWER(COALESCE(message_type, '')) = 'text' THEN 1 ELSE 0 END) AS own_text_message_count
       FROM chat_messages
       WHERE actor_type = 'agent'
         AND agent_id = ?
         AND chat_id = ?
         AND origin_session_key = ?
         AND deleted_at IS NULL`,
    )
    .get(agentId, chatId, originSessionKey) as
    | { own_message_count: number; own_text_message_count: number | null }
    | undefined;
  return {
    ownMessageCount: Number(row?.own_message_count ?? 0),
    ownTextMessageCount: Number(row?.own_text_message_count ?? 0),
  };
}

export function dbMarkChatMessageDeleted(id: string, deletedAt = Date.now()): ChatMessageRecord | null {
  const messageId = id.trim();
  if (!messageId) return null;
  const database = getDb();
  database
    .prepare("UPDATE chat_messages SET deleted_at = ?, updated_at = ? WHERE id = ?")
    .run(deletedAt, deletedAt, messageId);
  return dbGetChatMessage(messageId);
}

/**
 * Records the platform id a delivered turn message got, without changing the
 * ledger identity. Channel-runtime assistant rows keep a semantic
 * `providerMessageId` (idempotent re-projection depends on it), so the real
 * provider id lives in provenance and chat actions read it from there.
 */
export function dbRecordChatMessageDeliveredPlatformId(
  id: string,
  platformMessageId: string,
  recordedAt = Date.now(),
): ChatMessageRecord | null {
  const messageId = id.trim();
  const platformId = platformMessageId.trim();
  if (!messageId || !platformId) return null;
  const current = dbGetChatMessage(messageId);
  if (!current) return null;
  if (current.rawProvenance?.deliveredPlatformMessageId === platformId) return current;
  const nextProvenance = { ...(current.rawProvenance ?? {}), deliveredPlatformMessageId: platformId };
  getDb()
    .prepare("UPDATE chat_messages SET raw_provenance_json = ?, updated_at = ? WHERE id = ?")
    .run(cleanJsonRecord(nextProvenance), recordedAt, messageId);
  return dbGetChatMessage(messageId);
}

export function dbMarkChatMessageEdited(id: string, text: string, editedAt = Date.now()): ChatMessageRecord | null {
  const messageId = id.trim();
  const nextText = text.trim();
  if (!messageId || !nextText) return null;
  const current = dbGetChatMessage(messageId);
  if (!current) return null;

  const previousContent = current.content ?? {};
  const previousText = typeof previousContent.text === "string" ? previousContent.text : undefined;
  const nextContent = {
    ...previousContent,
    type: previousContent.type ?? current.messageType ?? "text",
    text: nextText,
    editedAt,
  };
  const previousProvenance = current.rawProvenance ?? {};
  const previousHistory = Array.isArray(previousProvenance.raviEditHistory) ? previousProvenance.raviEditHistory : [];
  const nextProvenance = {
    ...previousProvenance,
    lastRaviEditAt: editedAt,
    raviEditHistory: [
      ...previousHistory,
      {
        editedAt,
        previousText: previousText ?? null,
        text: nextText,
      },
    ],
  };

  getDb()
    .prepare(
      `
      UPDATE chat_messages
      SET content_json = ?,
          raw_provenance_json = ?,
          edited_at = ?,
          updated_at = ?
      WHERE id = ?
    `,
    )
    .run(cleanJsonRecord(nextContent), cleanJsonRecord(nextProvenance), editedAt, editedAt, messageId);
  return dbGetChatMessage(messageId);
}

export function dbListChatMessagesPage(input: {
  chatId: string;
  limit?: number | string | null;
  offset?: number | string | null;
  order?: "asc" | "desc";
}): ListPage<ChatMessageWithSortKey> {
  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 50,
    maxLimit: 500,
    minLimit: 1,
  });
  const order = input.order === "desc" ? "DESC" : "ASC";
  const database = getDb();
  const count = database.prepare("SELECT COUNT(*) AS total FROM chat_messages WHERE chat_id = ?").get(input.chatId) as
    | { total: number }
    | undefined;
  const rows = database
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
      FROM chat_messages m
      WHERE m.chat_id = ?
      ORDER BY message_sort_key ${order}
      LIMIT ? OFFSET ?
    `,
    )
    .all(input.chatId, limit, offset) as ChatMessageWithSortKeyRow[];
  return {
    total: count?.total ?? 0,
    limit,
    offset,
    items: rows.map(rowToChatMessageWithSortKey),
  };
}

export function dbListChatMessagesPageByContactId(input: {
  contactId: string;
  identityRefs?: ChatMessageContactIdentityRef[] | null;
  limit?: number | string | null;
  offset?: number | string | null;
  order?: "asc" | "desc";
}): ListPage<ChatMessageWithSortKey> & { contactId: string } {
  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 50,
    maxLimit: 500,
    minLimit: 1,
  });
  const order = input.order === "asc" ? "ASC" : "DESC";
  const database = getDb();
  const whereClauses = ["m.contact_id = ?"];
  const whereParams: SQLQueryBindings[] = [input.contactId];

  const identityRefs = input.identityRefs ?? [];
  const platformIdentityIds = Array.from(
    new Set(
      identityRefs
        .map((identity) => (typeof identity.id === "string" ? identity.id.trim() : ""))
        .filter((id) => id.length > 0),
    ),
  );
  if (platformIdentityIds.length > 0) {
    whereClauses.push(`m.platform_identity_id IN (${platformIdentityIds.map(() => "?").join(", ")})`);
    whereParams.push(...platformIdentityIds);
  }

  const senderIdentityClauses: string[] = [];
  const senderIdentityParams: SQLQueryBindings[] = [];
  for (const identity of identityRefs) {
    const normalizedSenderId =
      typeof identity.normalizedPlatformUserId === "string" ? identity.normalizedPlatformUserId.trim() : "";
    const channel = typeof identity.channel === "string" ? normalizeChannelId(identity.channel) : "";
    const instanceId = typeof identity.instanceId === "string" ? identity.instanceId.trim() : "";
    if (!normalizedSenderId || !channel) continue;
    if (channel === "phone") {
      senderIdentityClauses.push("(m.normalized_sender_id = ? AND m.channel LIKE 'whatsapp%')");
      senderIdentityParams.push(normalizedSenderId);
      continue;
    }
    if (channel === "whatsapp") {
      senderIdentityClauses.push("(m.normalized_sender_id = ? AND m.channel LIKE 'whatsapp%' AND m.instance_id = ?)");
      senderIdentityParams.push(normalizedSenderId, instanceId);
      continue;
    }
    senderIdentityClauses.push("(m.normalized_sender_id = ? AND m.channel = ? AND m.instance_id = ?)");
    senderIdentityParams.push(normalizedSenderId, channel, instanceId);
  }
  if (senderIdentityClauses.length > 0) {
    whereClauses.push(senderIdentityClauses.join(" OR "));
    whereParams.push(...senderIdentityParams);
  }

  const whereSql = whereClauses.map((clause) => `(${clause})`).join(" OR ");
  const count = database
    .prepare(`SELECT COUNT(*) AS total FROM chat_messages m WHERE ${whereSql}`)
    .get(...whereParams) as { total: number } | undefined;
  const rows = database
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
      FROM chat_messages m
      WHERE ${whereSql}
      ORDER BY message_sort_key ${order}
      LIMIT ? OFFSET ?
    `,
    )
    .all(...whereParams, limit, offset) as ChatMessageWithSortKeyRow[];
  return {
    contactId: input.contactId,
    total: count?.total ?? 0,
    limit,
    offset,
    items: rows.map(rowToChatMessageWithSortKey),
  };
}

export function dbListChatMessages(chatId: string, limit = 50): ChatMessageRecord[] {
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM chat_messages
      WHERE chat_id = ?
      ORDER BY COALESCE(provider_timestamp, ingested_at), ingested_at, id
      LIMIT ?
    `,
    )
    .all(chatId, limit) as ChatMessageRow[];
  return rows.map(rowToChatMessage);
}

export function dbBackfillChatMessageProviderTimestamps(
  input: { dryRun?: boolean; limit?: number | string | null } = {},
): ChatMessageProviderTimestampBackfillResult {
  const limit = parsePositiveIntegerOption(input.limit, "--limit");
  const limitSql = limit ? "LIMIT ?" : "";
  const params = limit ? [limit] : [];
  const database = getDb();
  const rows = database
    .prepare(
      `
      SELECT id, chat_id, provider_message_id, provider_timestamp, raw_provenance_json
      FROM chat_messages
      WHERE raw_provenance_json LIKE '%messageTimestamp%'
      ORDER BY ingested_at ASC, id ASC
      ${limitSql}
    `,
    )
    .all(...params) as Array<
    Pick<ChatMessageRow, "id" | "chat_id" | "provider_message_id" | "provider_timestamp" | "raw_provenance_json">
  >;

  let skipped = 0;
  let unchanged = 0;
  const items: ChatMessageProviderTimestampBackfillItem[] = [];

  for (const row of rows) {
    const providerTimestamp = providerTimestampFromRawProvenance(row.raw_provenance_json);
    if (providerTimestamp === undefined) {
      skipped++;
      continue;
    }
    if (row.provider_timestamp === providerTimestamp) {
      unchanged++;
      continue;
    }
    items.push({
      id: row.id,
      chatId: row.chat_id,
      providerMessageId: row.provider_message_id,
      previousProviderTimestamp: row.provider_timestamp ?? undefined,
      providerTimestamp,
    });
  }

  const dryRun = input.dryRun !== false;
  let updated = 0;
  if (!dryRun && items.length > 0) {
    updated = executeWrite(
      database,
      (db) => {
        const now = Date.now();
        const stmt = db.prepare("UPDATE chat_messages SET provider_timestamp = ?, updated_at = ? WHERE id = ?");
        let changes = 0;
        for (const item of items) {
          changes += stmt.run(item.providerTimestamp, now, item.id).changes;
        }
        return changes;
      },
      { label: "router:backfillChatMessageProviderTimestamps" },
    );
  }

  return {
    dryRun,
    scanned: rows.length,
    candidates: rows.length - skipped,
    skipped,
    unchanged,
    wouldUpdate: items.length,
    updated,
    items: items.slice(0, 20),
  };
}

function normalizeReadingListOwner(input: { ownerType?: string | null; ownerId?: string | null }): {
  ownerType: string;
  ownerId: string;
} {
  return {
    ownerType: input.ownerType?.trim() || "system",
    ownerId: input.ownerId?.trim() || "ravi",
  };
}

function normalizeReadingCursorReader(input: { readerType?: string | null; readerId?: string | null }): {
  readerType: string;
  readerId: string;
} {
  return {
    readerType: input.readerType?.trim() || "agent",
    readerId: input.readerId?.trim() || "ravi",
  };
}

export function dbCreateChatReadingList(input: {
  name: string;
  description?: string | null;
  ownerType?: string | null;
  ownerId?: string | null;
  visibility?: string | null;
  mode?: string | null;
  selector?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}): ChatReadingListRecord {
  const name = input.name.trim();
  if (!name) throw new Error("Reading list name is required");
  const { ownerType, ownerId } = normalizeReadingListOwner(input);
  const id = semanticId("crl", [ownerType, ownerId, name]);
  const now = Date.now();
  getDb()
    .prepare(
      `
      INSERT INTO chat_reading_lists (
        id, name, description, owner_type, owner_id, visibility, mode,
        selector_json, metadata_json, created_at, updated_at, archived_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = COALESCE(excluded.description, chat_reading_lists.description),
        visibility = excluded.visibility,
        mode = excluded.mode,
        selector_json = COALESCE(excluded.selector_json, chat_reading_lists.selector_json),
        metadata_json = COALESCE(excluded.metadata_json, chat_reading_lists.metadata_json),
        updated_at = excluded.updated_at,
        archived_at = NULL
    `,
    )
    .run(
      id,
      name,
      input.description ?? null,
      ownerType,
      ownerId,
      input.visibility?.trim() || "system",
      input.mode?.trim() || "static",
      cleanJsonRecord(input.selector),
      cleanJsonRecord(input.metadata),
      now,
      now,
    );
  const row = getDb().prepare("SELECT * FROM chat_reading_lists WHERE id = ?").get(id) as ChatReadingListRow;
  return rowToChatReadingList(row);
}

export function dbListChatReadingLists(
  input: {
    ownerType?: string | null;
    ownerId?: string | null;
    includeArchived?: boolean;
    limit?: number | string | null;
    offset?: number | string | null;
  } = {},
): ListPage<ChatReadingListRecord> {
  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 50,
    maxLimit: 500,
    minLimit: 1,
  });
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.ownerType?.trim()) {
    where.push("owner_type = ?");
    params.push(input.ownerType.trim());
  }
  if (input.ownerId?.trim()) {
    where.push("owner_id = ?");
    params.push(input.ownerId.trim());
  }
  if (!input.includeArchived) where.push("archived_at IS NULL");
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const database = getDb();
  const count = database.prepare(`SELECT COUNT(*) AS total FROM chat_reading_lists ${whereSql}`).get(...params) as
    | { total: number }
    | undefined;
  const rows = database
    .prepare(
      `
      SELECT * FROM chat_reading_lists
      ${whereSql}
      ORDER BY updated_at DESC, name ASC
      LIMIT ? OFFSET ?
    `,
    )
    .all(...params, limit, offset) as ChatReadingListRow[];
  return {
    total: count?.total ?? 0,
    limit,
    offset,
    items: rows.map(rowToChatReadingList),
  };
}

export function dbFindChatReadingList(input: {
  ref: string;
  ownerType?: string | null;
  ownerId?: string | null;
}): ChatReadingListRecord | null {
  const ref = input.ref.trim();
  if (!ref) return null;
  const ownerType = input.ownerType?.trim();
  const ownerId = input.ownerId?.trim();
  const database = getDb();
  const exact = database.prepare("SELECT * FROM chat_reading_lists WHERE id = ? AND archived_at IS NULL").get(ref) as
    | ChatReadingListRow
    | undefined;
  if (exact) {
    if (ownerType && exact.owner_type !== ownerType) return null;
    if (ownerId && exact.owner_id !== ownerId) return null;
    return rowToChatReadingList(exact);
  }
  const where: string[] = ["archived_at IS NULL", "name = ?"];
  const params: Array<string | number> = [ref];
  if (ownerType) {
    where.push("owner_type = ?");
    params.push(ownerType);
  }
  if (ownerId) {
    where.push("owner_id = ?");
    params.push(ownerId);
  }
  const rows = database
    .prepare(
      `
      SELECT * FROM chat_reading_lists
      WHERE ${where.join(" AND ")}
      ORDER BY updated_at DESC, name ASC
      LIMIT 2
    `,
    )
    .all(...params) as ChatReadingListRow[];
  if (rows.length > 1) {
    throw new Error(`Reading list name is ambiguous: ${ref}. Pass --owner <type:id> or use the list id.`);
  }
  return rows[0] ? rowToChatReadingList(rows[0]) : null;
}

export function dbGetChatReadingList(input: {
  id: string;
  ownerType?: string | null;
  ownerId?: string | null;
}): ChatReadingListRecord | null {
  const id = input.id.trim();
  if (!id) return null;
  const ownerType = input.ownerType?.trim();
  const ownerId = input.ownerId?.trim();
  const row = getDb().prepare("SELECT * FROM chat_reading_lists WHERE id = ? AND archived_at IS NULL").get(id) as
    | ChatReadingListRow
    | undefined;
  if (!row) return null;
  if (ownerType && row.owner_type !== ownerType) return null;
  if (ownerId && row.owner_id !== ownerId) return null;
  return rowToChatReadingList(row);
}

export function dbAddChatToReadingList(input: {
  listId: string;
  chatId: string;
  source?: ChatReadingListMemberSource | null;
  reason?: string | null;
  priority?: number | string | null;
  metadata?: Record<string, unknown> | null;
}): ChatReadingListMemberRecord {
  const database = getDb();
  const existing = database
    .prepare("SELECT * FROM chat_reading_list_members WHERE list_id = ? AND chat_id = ? AND removed_at IS NULL")
    .get(input.listId, input.chatId) as ChatReadingListMemberRow | undefined;
  if (existing) return rowToChatReadingListMember(existing);
  const now = Date.now();
  const id = uniqueId("crlm");
  const priority = Number(input.priority ?? 0);
  database
    .prepare(
      `
      INSERT INTO chat_reading_list_members (
        id, list_id, chat_id, source, reason, priority, metadata_json, added_at, removed_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `,
    )
    .run(
      id,
      input.listId,
      input.chatId,
      input.source?.trim() || "manual",
      input.reason ?? null,
      Number.isFinite(priority) ? priority : 0,
      cleanJsonRecord(input.metadata),
      now,
    );
  const row = database
    .prepare("SELECT * FROM chat_reading_list_members WHERE id = ?")
    .get(id) as ChatReadingListMemberRow;
  return rowToChatReadingListMember(row);
}

export function dbRemoveChatFromReadingList(input: { listId: string; chatId: string }): boolean {
  const result = getDb()
    .prepare(
      "UPDATE chat_reading_list_members SET removed_at = ? WHERE list_id = ? AND chat_id = ? AND removed_at IS NULL",
    )
    .run(Date.now(), input.listId, input.chatId);
  return result.changes > 0;
}

function getActiveChatReadingListMember(listId: string, chatId: string): ChatReadingListMemberRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM chat_reading_list_members WHERE list_id = ? AND chat_id = ? AND removed_at IS NULL")
    .get(listId, chatId) as ChatReadingListMemberRow | undefined;
  return row ? rowToChatReadingListMember(row) : null;
}

function requireActiveChatReadingListMember(listId: string, chatId: string): ChatReadingListMemberRecord {
  const member = getActiveChatReadingListMember(listId, chatId);
  if (!member) {
    throw new Error(`Chat ${chatId} is not an active member of reading list ${listId}`);
  }
  return member;
}

export function dbGetChatReadingCursor(input: {
  listId: string;
  chatId: string;
  readerType?: string | null;
  readerId?: string | null;
}): ChatReadingCursorRecord | null {
  const { readerType, readerId } = normalizeReadingCursorReader(input);
  const row = getDb()
    .prepare(
      `
      SELECT * FROM chat_reading_cursors
      WHERE list_id = ? AND chat_id = ? AND reader_type = ? AND reader_id = ?
    `,
    )
    .get(input.listId, input.chatId, readerType, readerId) as ChatReadingCursorRow | undefined;
  return row ? rowToChatReadingCursor(row) : null;
}

function listChatMessagesAfterCursor(input: {
  chatId: string;
  afterSortKey?: string | null;
  limit?: number | string | null;
}): ChatMessageWithSortKey[] {
  const { limit } = normalizeLimitOffsetPage(
    { limit: input.limit, offset: 0 },
    { defaultLimit: 50, maxLimit: 500, minLimit: 1 },
  );
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM (
        SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
        FROM chat_messages m
        WHERE m.chat_id = ?
      )
      WHERE ? IS NULL OR message_sort_key > ?
      ORDER BY message_sort_key ASC
      LIMIT ?
    `,
    )
    .all(input.chatId, input.afterSortKey ?? null, input.afterSortKey ?? null, limit) as ChatMessageWithSortKeyRow[];
  return rows.map(rowToChatMessageWithSortKey);
}

function countChatMessagesAfterCursor(chatId: string, afterSortKey?: string | null): number {
  const row = getDb()
    .prepare(
      `
      SELECT COUNT(*) AS total FROM (
        SELECT printf('%013d:%013d:%s', COALESCE(provider_timestamp, ingested_at), ingested_at, id) AS message_sort_key
        FROM chat_messages
        WHERE chat_id = ?
      )
      WHERE ? IS NULL OR message_sort_key > ?
    `,
    )
    .get(chatId, afterSortKey ?? null, afterSortKey ?? null) as { total: number } | undefined;
  return row?.total ?? 0;
}

function latestChatMessage(chatId: string): ChatMessageWithSortKey | null {
  const row = getDb()
    .prepare(
      `
      SELECT m.*, printf('%013d:%013d:%s', COALESCE(m.provider_timestamp, m.ingested_at), m.ingested_at, m.id) AS message_sort_key
      FROM chat_messages m
      WHERE m.chat_id = ?
      ORDER BY message_sort_key DESC
      LIMIT 1
    `,
    )
    .get(chatId) as ChatMessageWithSortKeyRow | undefined;
  return row ? rowToChatMessageWithSortKey(row) : null;
}

export function dbListChatReadingListMembers(input: {
  listId: string;
  readerType?: string | null;
  readerId?: string | null;
  limit?: number | string | null;
  offset?: number | string | null;
}): ListPage<ChatReadingListMemberItem> {
  const { limit, offset } = normalizeLimitOffsetPage(input, {
    defaultLimit: 50,
    maxLimit: 500,
    minLimit: 1,
  });
  const { readerType, readerId } = normalizeReadingCursorReader(input);
  const database = getDb();
  const count = database
    .prepare("SELECT COUNT(*) AS total FROM chat_reading_list_members WHERE list_id = ? AND removed_at IS NULL")
    .get(input.listId) as { total: number } | undefined;
  const rows = database
    .prepare(
      `
      SELECT m.* FROM chat_reading_list_members m
      JOIN chats c ON c.id = m.chat_id
      WHERE m.list_id = ? AND m.removed_at IS NULL
      ORDER BY m.priority DESC, c.last_seen_at DESC, m.added_at DESC
      LIMIT ? OFFSET ?
    `,
    )
    .all(input.listId, limit, offset) as ChatReadingListMemberRow[];
  const items = rows.flatMap((memberRow): ChatReadingListMemberItem[] => {
    const chat = dbGetChat(memberRow.chat_id);
    if (!chat) return [];
    const cursor = dbGetChatReadingCursor({
      listId: input.listId,
      chatId: chat.id,
      readerType,
      readerId,
    });
    const messageCount = database
      .prepare("SELECT COUNT(*) AS total FROM chat_messages WHERE chat_id = ?")
      .get(chat.id) as { total: number } | undefined;
    return [
      {
        member: rowToChatReadingListMember(memberRow),
        chat,
        messageCount: messageCount?.total ?? 0,
        unreadMessageCount: countChatMessagesAfterCursor(chat.id, cursor?.lastReadMessageSortKey),
        lastMessage: latestChatMessage(chat.id),
        cursor,
      },
    ];
  });
  return { total: count?.total ?? 0, limit, offset, items };
}

export function dbGetChatReadingDelta(input: {
  listId: string;
  chatId: string;
  readerType?: string | null;
  readerId?: string | null;
  limit?: number | string | null;
}): ChatReadingDelta | null {
  const list = dbFindChatReadingList({ ref: input.listId });
  const chat = dbGetChat(input.chatId);
  if (!list || !chat) return null;
  requireActiveChatReadingListMember(list.id, chat.id);
  const { readerType, readerId } = normalizeReadingCursorReader(input);
  const previousCursor = dbGetChatReadingCursor({
    listId: list.id,
    chatId: chat.id,
    readerType,
    readerId,
  });
  const messages = listChatMessagesAfterCursor({
    chatId: chat.id,
    afterSortKey: previousCursor?.lastReadMessageSortKey,
    limit: input.limit,
  });
  const lastUnreadMessage = messages.at(-1) ?? null;
  const now = Date.now();
  const nextCursor: ChatReadingCursorRecord | null = lastUnreadMessage
    ? {
        id: semanticId("crc", [list.id, chat.id, readerType, readerId]),
        listId: list.id,
        chatId: chat.id,
        readerType,
        readerId,
        lastReadMessageId: lastUnreadMessage.id,
        lastReadMessageSortKey: lastUnreadMessage.sortKey,
        lastReadAt: now,
        readReason: "delta_preview",
        createdAt: previousCursor?.createdAt ?? now,
        updatedAt: now,
      }
    : previousCursor;
  return {
    list,
    chat,
    reader: { type: readerType, id: readerId },
    previousCursor,
    nextCursor,
    messages,
    events: [],
    newMessageCount: countChatMessagesAfterCursor(chat.id, previousCursor?.lastReadMessageSortKey),
    editedMessageCount: 0,
    deletedMessageCount: 0,
    participantChanges: [],
    firstUnreadMessage: messages[0] ?? null,
    lastUnreadMessage,
  };
}

export function dbMarkChatReadingCursor(input: {
  listId: string;
  chatId: string;
  readerType?: string | null;
  readerId?: string | null;
  messageId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
}): ChatReadingCursorRecord {
  const list = dbFindChatReadingList({ ref: input.listId });
  const chat = dbGetChat(input.chatId);
  if (!list) throw new Error(`Reading list not found: ${input.listId}`);
  if (!chat) throw new Error(`Chat not found: ${input.chatId}`);
  requireActiveChatReadingListMember(list.id, chat.id);
  const { readerType, readerId } = normalizeReadingCursorReader(input);
  const previous = dbGetChatReadingCursor({
    listId: list.id,
    chatId: chat.id,
    readerType,
    readerId,
  });
  const requestedMessageId = input.messageId?.trim();
  const message = requestedMessageId ? dbGetChatMessageWithSortKey(requestedMessageId) : latestChatMessage(chat.id);
  if (requestedMessageId && !message) {
    throw new Error(`Message not found: ${requestedMessageId}`);
  }
  if (message && message.chatId !== chat.id) {
    throw new Error(`Message ${message.id} does not belong to chat ${chat.id}`);
  }
  const now = Date.now();
  const id = semanticId("crc", [list.id, chat.id, readerType, readerId]);
  getDb()
    .prepare(
      `
      INSERT INTO chat_reading_cursors (
        id, list_id, chat_id, reader_type, reader_id,
        last_read_message_id, last_read_message_sort_key,
        last_read_event_id, last_read_event_sort_key,
        last_read_at, read_reason, metadata_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(list_id, chat_id, reader_type, reader_id) DO UPDATE SET
        last_read_message_id = excluded.last_read_message_id,
        last_read_message_sort_key = excluded.last_read_message_sort_key,
        last_read_at = excluded.last_read_at,
        read_reason = excluded.read_reason,
        metadata_json = COALESCE(excluded.metadata_json, chat_reading_cursors.metadata_json),
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      list.id,
      chat.id,
      readerType,
      readerId,
      message?.id ?? null,
      message?.sortKey ?? null,
      now,
      input.reason?.trim() || "manual",
      cleanJsonRecord(input.metadata),
      now,
      now,
    );
  getDb()
    .prepare(
      `
      INSERT INTO chat_reading_cursor_events (
        id, list_id, chat_id, reader_type, reader_id,
        previous_message_id, previous_message_sort_key,
        next_message_id, next_message_sort_key,
        reason, metadata_json, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      uniqueId("crce"),
      list.id,
      chat.id,
      readerType,
      readerId,
      previous?.lastReadMessageId ?? null,
      previous?.lastReadMessageSortKey ?? null,
      message?.id ?? null,
      message?.sortKey ?? null,
      input.reason?.trim() || "manual",
      cleanJsonRecord(input.metadata),
      now,
    );
  const row = getDb().prepare("SELECT * FROM chat_reading_cursors WHERE id = ?").get(id) as ChatReadingCursorRow;
  return rowToChatReadingCursor(row);
}

export function dbListChatParticipants(chatId: string): ChatParticipantRecord[] {
  const rows = getDb()
    .prepare("SELECT * FROM chat_participants WHERE chat_id = ? ORDER BY role, normalized_platform_user_id, id")
    .all(chatId) as ChatParticipantRow[];
  return rows.map(rowToChatParticipant);
}

export function dbUpsertSessionParticipant(input: UpsertSessionParticipantInput): SessionParticipantRecord {
  return upsertSessionParticipant(getDb(), input);
}

export function dbListSessionParticipants(sessionKey: string): SessionParticipantRecord[] {
  const rows = getDb()
    .prepare("SELECT * FROM session_participants WHERE session_key = ? ORDER BY last_seen_at DESC")
    .all(sessionKey) as SessionParticipantRow[];
  return rows.map(rowToSessionParticipant);
}

/**
 * Contacts seen in any session since `sinceMs`, with the session's agent: one row per contact and session, newest
 * first. Read-only, for the authority parity report (spec cloud/authority).
 */
export function dbListActiveContactSessions(
  sinceMs: number,
): Array<{ contactId: string; sessionKey: string; agentId: string; lastSeenAt: number }> {
  const rows = getDb()
    .prepare(
      `SELECT p.owner_id AS contact_id, p.session_key, s.agent_id, p.last_seen_at
         FROM session_participants p
         JOIN sessions s ON s.session_key = p.session_key
        WHERE p.owner_type = 'contact' AND p.owner_id IS NOT NULL AND p.last_seen_at >= ?
        ORDER BY p.last_seen_at DESC, p.session_key, p.owner_id`,
    )
    .all(sinceMs) as Array<{ contact_id: string; session_key: string; agent_id: string; last_seen_at: number }>;
  return rows.map((row) => ({
    contactId: row.contact_id,
    sessionKey: row.session_key,
    agentId: row.agent_id,
    lastSeenAt: row.last_seen_at,
  }));
}

export function dbBackfillChatModel(): void {
  backfillChatModel(getDb());
}

// ============================================================================
// sessions/attach — subscriptions
// See .ravi/specs/sessions/attach/SPEC.md
// ============================================================================

interface SessionChatSubscriptionRow {
  id: number;
  session_key: string;
  chat_id: string;
  role: string;
  attached_by_type: string;
  attached_by_id: string | null;
  attached_reason: string | null;
  context_snapshot_at_attach_json: string | null;
  output_attached_at: number | null;
  created_at: number;
  updated_at: number;
  detached_at: number | null;
}

function rowToSessionChatSubscription(row: SessionChatSubscriptionRow): SessionChatSubscriptionRecord {
  return {
    id: row.id,
    sessionKey: row.session_key,
    chatId: row.chat_id,
    role: row.role as SubscriptionRole,
    attachedByType: row.attached_by_type as AttachedByType,
    attachedById: row.attached_by_id ?? undefined,
    attachedReason: row.attached_reason ?? undefined,
    contextSnapshotAtAttach: parseJsonRecord(row.context_snapshot_at_attach_json),
    outputAttachedAt: row.output_attached_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    detachedAt: row.detached_at ?? undefined,
  };
}

/**
 * Create or reactivate a session→chat subscription. Idempotent: re-attaching
 * the same `(session_key, chat_id)` when an active row exists returns it
 * untouched. The unique partial index on active `chat_id` enforces the
 * cross-session rule (a chat can only be attached to one session at a time).
 */
export function dbCreateSessionChatSubscription(
  input: CreateSessionChatSubscriptionInput,
): SessionChatSubscriptionRecord {
  const db = getDb();
  const now = Date.now();
  const existingActive = db
    .prepare("SELECT * FROM session_chat_subscriptions WHERE session_key = ? AND chat_id = ? AND detached_at IS NULL")
    .get(input.sessionKey, input.chatId) as SessionChatSubscriptionRow | undefined;
  if (existingActive) {
    return rowToSessionChatSubscription(existingActive);
  }

  // Both write paths below (reactivation UPDATE and fresh INSERT) can
  // violate the partial UNIQUE index on (chat_id) WHERE detached_at IS
  // NULL — the reactivation does it by flipping `detached_at = NULL`,
  // the insert by adding a new active row. Both get translated into the
  // same typed conflict so concurrent inbound dispatches surface a
  // clean SessionAttachConflictError instead of raw SQLite errors.

  // Reactivate any prior detached row for the same (session, chat) so
  // we keep the audit minimal across detach/reattach cycles.
  try {
    const reactivated = db
      .prepare(
        `
        UPDATE session_chat_subscriptions
        SET detached_at = NULL,
            role = ?,
            attached_by_type = ?,
            attached_by_id = ?,
            attached_reason = ?,
            context_snapshot_at_attach_json = ?,
            output_attached_at = MAX(?, updated_at + 1),
            updated_at = MAX(?, updated_at)
        WHERE session_key = ? AND chat_id = ? AND detached_at IS NOT NULL
        `,
      )
      .run(
        input.role ?? "input",
        input.attachedByType ?? "system",
        input.attachedById ?? null,
        input.attachedReason ?? null,
        cleanJsonRecord(input.contextSnapshotAtAttach ?? null),
        input.outputAttachedAt ?? null,
        now,
        input.sessionKey,
        input.chatId,
      );
    if (reactivated.changes > 0) {
      const row = db
        .prepare(
          "SELECT * FROM session_chat_subscriptions WHERE session_key = ? AND chat_id = ? AND detached_at IS NULL",
        )
        .get(input.sessionKey, input.chatId) as SessionChatSubscriptionRow;
      return rowToSessionChatSubscription(row);
    }
  } catch (err) {
    return translateChatUniqueRace(err, input.sessionKey, input.chatId);
  }

  try {
    const insert = db
      .prepare(
        `
        INSERT INTO session_chat_subscriptions (
          session_key, chat_id, role, attached_by_type, attached_by_id,
          attached_reason, context_snapshot_at_attach_json,
          output_attached_at, created_at, updated_at, detached_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `,
      )
      .run(
        input.sessionKey,
        input.chatId,
        input.role ?? "input",
        input.attachedByType ?? "system",
        input.attachedById ?? null,
        input.attachedReason ?? null,
        cleanJsonRecord(input.contextSnapshotAtAttach ?? null),
        input.outputAttachedAt ?? null,
        now,
        now,
      );
    const row = db
      .prepare("SELECT * FROM session_chat_subscriptions WHERE id = ?")
      .get(insert.lastInsertRowid) as SessionChatSubscriptionRow;
    return rowToSessionChatSubscription(row);
  } catch (err) {
    return translateChatUniqueRace(err, input.sessionKey, input.chatId);
  }
}

/**
 * Translate a raw SQLite UNIQUE-constraint error on the
 * `(chat_id) WHERE detached_at IS NULL` index into one of:
 *   - the existing row, when the race winner is the requested session
 *     (idempotent recovery);
 *   - `SubscriptionChatConflictError`, when another session won;
 *   - the original error, when neither path applies (e.g. the winning
 *     row was detached between the failure and the re-check — no clean
 *     translation, let the caller decide).
 *
 * Non-UNIQUE errors are re-thrown unchanged.
 */
function translateChatUniqueRace(err: unknown, sessionKey: string, chatId: string): SessionChatSubscriptionRecord {
  if (!isUniqueConstraintError(err)) throw err;
  const existing = dbFindActiveSubscriptionByChat(chatId);
  if (existing && existing.sessionKey === sessionKey) return existing;
  if (existing) {
    throw new SubscriptionChatConflictError(chatId, existing.sessionKey, sessionKey);
  }
  throw err;
}

/**
 * Thrown by `dbCreateSessionChatSubscription` when a concurrent writer
 * already attached the requested chat to a different session. Caller
 * (typically `attachChatToSession`) should translate this into the
 * higher-level `SessionAttachConflictError`.
 */
export class SubscriptionChatConflictError extends Error {
  readonly code = "SUBSCRIPTION_CHAT_CONFLICT" as const;
  constructor(
    public readonly chatId: string,
    public readonly currentSessionKey: string,
    public readonly requestedSessionKey: string,
  ) {
    super(
      `chat ${chatId} is attached to ${currentSessionKey}; cannot subscribe ${requestedSessionKey} (concurrent attach won)`,
    );
    this.name = "SubscriptionChatConflictError";
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && /UNIQUE constraint failed/i.test(message);
}

/**
 * Active subscriptions (not detached) for a session.
 */
export function dbListSessionChatSubscriptions(sessionKey: string): SessionChatSubscriptionRecord[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM session_chat_subscriptions WHERE session_key = ? AND detached_at IS NULL ORDER BY role, created_at",
    )
    .all(sessionKey) as SessionChatSubscriptionRow[];
  return rows.map(rowToSessionChatSubscription);
}

/**
 * Look up the (single) active subscription that owns a chat, across all
 * sessions. Used by the consumer to detect "this chat is already attached
 * elsewhere" and route inbound dispatch into the owning session.
 */
export function dbFindActiveSubscriptionByChat(chatId: string): SessionChatSubscriptionRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM session_chat_subscriptions WHERE chat_id = ? AND detached_at IS NULL")
    .get(chatId) as SessionChatSubscriptionRow | undefined;
  return row ? rowToSessionChatSubscription(row) : null;
}

/**
 * Active subscription chat ids on the given instance ids.
 * Chats store the Omni instance UUID (and sometimes the account name).
 */
export function dbListActiveSubscriptionChatIds(instanceIds: string[]): string[] {
  const ids = [...new Set(instanceIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(
      `
      SELECT s.chat_id AS chat_id
      FROM session_chat_subscriptions s
      JOIN chats c ON c.id = s.chat_id
      WHERE s.detached_at IS NULL
        AND c.instance_id IN (${placeholders})
    `,
    )
    .all(...ids) as Array<{ chat_id: string }>;
  return rows.map((row) => row.chat_id);
}

/**
 * Current output attachment for a session. This is the chat that receives
 * emitted responses from the session until another attach selects a new one
 * or detach clears it.
 */
export function dbGetSessionOutputAttachment(sessionKey: string): SessionChatSubscriptionRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM session_chat_subscriptions
      WHERE session_key = ?
        AND detached_at IS NULL
        AND output_attached_at IS NOT NULL
      ORDER BY output_attached_at DESC, updated_at DESC, id DESC
      LIMIT 1
    `,
    )
    .get(sessionKey) as SessionChatSubscriptionRow | undefined;
  return row ? rowToSessionChatSubscription(row) : null;
}

/**
 * Select a session's output attachment. The target row must already be an
 * active subscription for this session. Inbound sync reselects the same
 * output. Keep its selection stamp stable. On removal, updated_at retains
 * the last stamp so even same-tick reselection on a reused row advances it.
 */
export function dbSetSessionOutputAttachment(sessionKey: string, chatId: string): SessionChatSubscriptionRecord {
  const db = getDb();
  const now = Date.now();
  db.transaction(() => {
    db.prepare(
      `
      UPDATE session_chat_subscriptions
      SET output_attached_at = NULL, updated_at = MAX(?, updated_at, output_attached_at)
      WHERE session_key = ?
        AND detached_at IS NULL
        AND output_attached_at IS NOT NULL
        AND chat_id <> ?
    `,
    ).run(now, sessionKey, chatId);
    const result = db
      .prepare(
        `
        UPDATE session_chat_subscriptions
        SET output_attached_at = COALESCE(output_attached_at, MAX(?, updated_at + 1)),
            updated_at = CASE WHEN output_attached_at IS NULL THEN MAX(?, updated_at + 1) ELSE updated_at END
        WHERE session_key = ?
          AND chat_id = ?
          AND detached_at IS NULL
      `,
      )
      .run(now, now, sessionKey, chatId);
    if (result.changes === 0) {
      throw new Error(`Cannot attach output: chat ${chatId} is not active in session ${sessionKey}`);
    }
  })();

  const row = db
    .prepare("SELECT * FROM session_chat_subscriptions WHERE session_key = ? AND chat_id = ? AND detached_at IS NULL")
    .get(sessionKey, chatId) as SessionChatSubscriptionRow;
  return rowToSessionChatSubscription(row);
}

/**
 * Clear the session's output attachment. When `chatId` is provided, only that
 * chat is cleared if it is currently selected.
 */
export function dbClearSessionOutputAttachment(sessionKey: string, chatId?: string): boolean {
  const now = Date.now();
  const result = chatId
    ? getDb()
        .prepare(
          `
          UPDATE session_chat_subscriptions
          SET output_attached_at = NULL,
              updated_at = MAX(?, updated_at, output_attached_at)
          WHERE session_key = ?
            AND chat_id = ?
            AND detached_at IS NULL
            AND output_attached_at IS NOT NULL
        `,
        )
        .run(now, sessionKey, chatId)
    : getDb()
        .prepare(
          `
          UPDATE session_chat_subscriptions
          SET output_attached_at = NULL,
              updated_at = MAX(?, updated_at, output_attached_at)
          WHERE session_key = ?
            AND detached_at IS NULL
            AND output_attached_at IS NOT NULL
        `,
        )
        .run(now, sessionKey);
  return result.changes > 0;
}

/**
 * Soft-delete a subscription. Idempotent: detaching an already-detached
 * subscription is a no-op. Returns true when the row was actually flipped.
 */
export function dbDetachSessionChatSubscription(sessionKey: string, chatId: string): boolean {
  const now = Date.now();
  const result = getDb()
    .prepare(
      "UPDATE session_chat_subscriptions SET detached_at = ?, output_attached_at = NULL, updated_at = MAX(?, updated_at, COALESCE(output_attached_at, 0)) WHERE session_key = ? AND chat_id = ? AND detached_at IS NULL",
    )
    .run(now, now, sessionKey, chatId);
  return result.changes > 0;
}

/**
 * Default chat for a session: the active output attachment, otherwise the
 * first remaining active subscription. Replaces the retired 1:1
 * `session_chat_bindings` lookup.
 */
export function dbGetSessionDefaultChatId(sessionKey: string): string | null {
  const output = dbGetSessionOutputAttachment(sessionKey);
  if (output) return output.chatId;
  return dbListSessionChatSubscriptions(sessionKey)[0]?.chatId ?? null;
}

/**
 * Latest subscription row for a (session, chat) pair, including detached.
 */
export function dbGetSessionChatSubscription(sessionKey: string, chatId: string): SessionChatSubscriptionRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM session_chat_subscriptions
      WHERE session_key = ? AND chat_id = ?
      ORDER BY CASE WHEN detached_at IS NULL THEN 0 ELSE 1 END, updated_at DESC, id DESC
      LIMIT 1
    `,
    )
    .get(sessionKey, chatId) as SessionChatSubscriptionRow | undefined;
  return row ? rowToSessionChatSubscription(row) : null;
}

export function dbLegacySessionChatBindingsTableExists(): boolean {
  return tableExists(getDb(), "session_chat_bindings");
}

/**
 * Test-only: recreate the retired `session_chat_bindings` table long enough
 * to plant leftover rows and exercise the one-time migrate/drop path.
 * Production schema never creates this table.
 */
export function dbPlantLegacySessionChatBindingForTests(input: {
  sessionKey: string;
  chatId: string;
  agentId?: string | null;
  routeId?: number | null;
  bindingReason?: string | null;
  seenAt?: number;
}): void {
  const database = getDb();
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_chat_bindings (
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      agent_id TEXT,
      route_id INTEGER,
      binding_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_key, chat_id)
    );
  `);
  const now = input.seenAt ?? Date.now();
  database
    .prepare(
      `
      INSERT INTO session_chat_bindings (
        session_key, chat_id, agent_id, route_id, binding_reason, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key, chat_id) DO UPDATE SET
        agent_id = excluded.agent_id,
        route_id = excluded.route_id,
        binding_reason = excluded.binding_reason,
        updated_at = excluded.updated_at
    `,
    )
    .run(
      input.sessionKey,
      input.chatId,
      input.agentId ?? null,
      input.routeId ?? null,
      input.bindingReason ?? null,
      now,
      now,
    );
}

// ============================================================================
// Agent CRUD
// ============================================================================

/**
 * Create a new agent
 */
export function dbCreateAgent(input: z.input<typeof AgentInputSchema>): AgentConfig {
  assertAgentWorkspaceChangeAllowed(`agent create ${String(input.id ?? "")}`.trim());
  const validated = AgentInputSchema.parse(input);
  const now = Date.now();
  const s = getStatements();

  // Verify matrix account exists if specified
  if (validated.matrixAccount) {
    const account = dbGetMatrixAccount(validated.matrixAccount);
    if (!account) {
      throw new Error(`Matrix account not found: ${validated.matrixAccount}`);
    }
  }

  try {
    s.insertAgent.run(
      validated.id,
      validated.name ?? null,
      validated.cwd,
      validated.model ?? null,
      validated.effort ?? null,
      validated.provider ?? null,
      validated.modelPresetId ?? null,
      validated.remote ?? null,
      validated.remoteUser ?? null,
      validated.dmScope ?? null,
      validated.systemPromptAppend ?? null,
      validated.debounceMs ?? null,
      validated.groupDebounceMs ?? null,
      validated.matrixAccount ?? null,
      validated.settingSources ? JSON.stringify(validated.settingSources) : null,
      // Heartbeat fields (defaults)
      0, // heartbeat_enabled
      1800000, // heartbeat_interval_ms (30 min)
      null, // heartbeat_model
      null, // heartbeat_active_start
      null, // heartbeat_active_end
      null, // heartbeat_account_id
      0, // spec_mode (disabled by default)
      null, // contact_scope (no restriction by default)
      null, // allowed_sessions (no cross-session by default)
      validated.mode ?? null, // agent_mode
      null, // defaults
      now,
      now,
    );

    log.info("Created agent", { id: validated.id });
    ensureAgentVisibilityMigration(getDb());
    return dbGetAgent(validated.id)!;
  } catch (err) {
    if ((err as Error).message.includes("UNIQUE constraint failed")) {
      throw new Error(`Agent already exists: ${validated.id}`);
    }
    throw err;
  }
}

/**
 * Get agent by ID
 */
export function dbGetAgent(id: string): AgentConfig | null {
  const s = getStatements();
  const row = s.getAgent.get(id) as AgentRow | undefined;
  return row ? rowToAgent(row) : null;
}

/**
 * List all agents
 */
export function dbListAgents(): AgentConfig[] {
  const s = getStatements();
  const rows = s.listAgents.all() as AgentRow[];
  return rows.map(rowToAgent);
}

/**
 * Update an existing agent
 */
export function dbUpdateAgent(id: string, updates: AgentUpdateInput): AgentConfig {
  const s = getStatements();
  const row = s.getAgent.get(id) as AgentRow | undefined;

  if (!row) {
    throw new Error(`Agent not found: ${id}`);
  }

  if (updates.cwd !== undefined && updates.cwd !== row.cwd) {
    assertAgentWorkspaceChangeAllowed(`agent cwd of ${id}`);
  }

  if (updates.defaults !== undefined) {
    // Sink guard (spec permissions/break-glass): every writer of agent runtime
    // permissions lands here; raising another agent to break-glass from an
    // agent turn is refused unless an operator approval is running.
    assertAgentBreakGlassRaiseAllowed(
      `agent defaults of ${id}`,
      id,
      runtimePermissionsForBreakGlass(parseAgentDefaultsRecord(row.defaults ?? null).runtimePermissions),
      runtimePermissionsForBreakGlass((updates.defaults ?? {}).runtimePermissions),
    );
  }

  // Validate dmScope if provided
  if (updates.dmScope !== undefined) {
    DmScopeSchema.parse(updates.dmScope);
  }

  // Verify matrix account exists if specified
  if (updates.matrixAccount !== undefined && updates.matrixAccount !== null) {
    const account = dbGetMatrixAccount(updates.matrixAccount);
    if (!account) {
      throw new Error(`Matrix account not found: ${updates.matrixAccount}`);
    }
  }

  const now = Date.now();
  const hb = updates.heartbeat;
  s.updateAgent.run(
    updates.name !== undefined ? (updates.name ?? null) : row.name,
    updates.cwd ?? row.cwd,
    updates.model !== undefined ? (updates.model ?? null) : row.model,
    updates.effort !== undefined ? (updates.effort ?? null) : row.effort,
    updates.provider !== undefined ? (updates.provider ?? null) : row.provider,
    updates.modelPresetId !== undefined ? (updates.modelPresetId ?? null) : row.model_preset_id,
    updates.remote !== undefined ? (updates.remote ?? null) : row.remote,
    updates.remoteUser !== undefined ? (updates.remoteUser ?? null) : row.remote_user,
    updates.dmScope !== undefined ? (updates.dmScope ?? null) : row.dm_scope,
    updates.systemPromptAppend !== undefined ? (updates.systemPromptAppend ?? null) : row.system_prompt_append,
    updates.debounceMs !== undefined ? (updates.debounceMs ?? null) : row.debounce_ms,
    updates.groupDebounceMs !== undefined ? (updates.groupDebounceMs ?? null) : row.group_debounce_ms,
    updates.matrixAccount !== undefined ? (updates.matrixAccount ?? null) : row.matrix_account,
    updates.settingSources !== undefined
      ? updates.settingSources
        ? JSON.stringify(updates.settingSources)
        : null
      : row.setting_sources,
    // Heartbeat fields
    hb?.enabled !== undefined ? (hb.enabled ? 1 : 0) : row.heartbeat_enabled,
    hb?.intervalMs !== undefined ? hb.intervalMs : row.heartbeat_interval_ms,
    hb?.model !== undefined ? (hb.model ?? null) : row.heartbeat_model,
    hb?.activeStart !== undefined ? (hb.activeStart ?? null) : row.heartbeat_active_start,
    hb?.activeEnd !== undefined ? (hb.activeEnd ?? null) : row.heartbeat_active_end,
    hb?.accountId !== undefined ? (hb.accountId ?? null) : row.heartbeat_account_id,
    // Spec mode
    updates.specMode !== undefined ? (updates.specMode ? 1 : 0) : row.spec_mode,
    // Scope isolation
    updates.contactScope !== undefined ? (updates.contactScope ?? null) : row.contact_scope,
    updates.allowedSessions !== undefined
      ? updates.allowedSessions
        ? JSON.stringify(updates.allowedSessions)
        : null
      : row.allowed_sessions,
    // Agent mode
    updates.mode !== undefined ? (updates.mode ?? null) : row.agent_mode,
    // Generic defaults
    updates.defaults !== undefined ? (updates.defaults ? JSON.stringify(updates.defaults) : null) : row.defaults,
    now,
    id,
  );

  recordAgentWriteAudit(id, row, updates, now);
  return dbGetAgent(id)!;
}

/**
 * Apply a defaults patch (`agents set <id> defaults`) inside one IMMEDIATE
 * transaction: the read of the current defaults, the per-key merge and the
 * write happen under the write lock, so a concurrent writer in another
 * process cannot slip between them and lose an update.
 */
export function dbPatchAgentDefaults(id: string, patch: Record<string, unknown>): AgentConfig {
  const database = getDb();
  return database
    .transaction(() => {
      const row = getStatements().getAgent.get(id) as AgentRow | undefined;
      if (!row) throw new Error(`Agent not found: ${id}`);
      const merged = mergeAgentDefaultsPatch(id, parseAgentDefaultsRecord(row.defaults ?? null), patch);
      return dbUpdateAgent(id, { defaults: merged });
    })
    .immediate();
}

/**
 * Writers that derive a whole defaults object from a copy they read earlier
 * (agents permissions, model-broker, Library profile, capability provider)
 * land only what they changed: inside one IMMEDIATE transaction, the top-level
 * keys that differ between `base` (what the caller read) and `next` (what it
 * built) are applied over the row as stored now. A key another writer added
 * or changed in between survives.
 */
export function dbRebaseAgentDefaults(
  id: string,
  base: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined,
): AgentConfig {
  const database = getDb();
  return database
    .transaction(() => {
      const row = getStatements().getAgent.get(id) as AgentRow | undefined;
      if (!row) throw new Error(`Agent not found: ${id}`);
      const stored = parseAgentDefaultsRecord(row.defaults ?? null);
      // Deep three-way merge (objects per key, arrays as sets): two writers
      // touching different entries of the same top-level key both survive.
      const merged = rebaseAgentDefaultsObject(stored, base, next);
      // dbUpdateAgent's break-glass sink guard reads the row inside this
      // transaction, so it judges the state actually being replaced (not the
      // copy the caller read earlier).
      return dbUpdateAgent(id, { defaults: merged });
    })
    .immediate();
}

/**
 * One audit_log row per agent write: who wrote and which fields/defaults keys
 * changed. A write that drops runtimePermissions is logged as a warning, since
 * it silently narrows (or widens) every future turn of the agent.
 */
function recordAgentWriteAudit(id: string, row: AgentRow, updates: AgentUpdateInput, now: number): void {
  const fields = Object.keys(updates).filter(
    (key) => (updates as Record<string, unknown>)[key] !== undefined && key !== "defaults",
  );
  const defaultsDiff =
    updates.defaults !== undefined
      ? diffAgentDefaults(parseAgentDefaultsRecord(row.defaults ?? null), updates.defaults ?? null)
      : null;
  const defaultsChanged = defaultsDiff !== null && !agentDefaultsDiffIsEmpty(defaultsDiff);
  if (fields.length === 0 && !defaultsChanged) {
    log.info("Updated agent", { id, changed: "none" });
    return;
  }
  const actor = describeAgentWriteActor();
  const runtimePermissionsTouched =
    defaultsDiff !== null &&
    [...defaultsDiff.added, ...defaultsDiff.removed, ...defaultsDiff.changed].includes("runtimePermissions");
  const detail = {
    fields,
    ...(defaultsChanged ? { defaults: defaultsDiff } : {}),
    // Only the old value of keys that changed or were removed, never the whole
    // object: defaults is free-form JSON and a secret-looking key is redacted.
    ...(defaultsChanged && defaultsDiff
      ? { previous: previousAgentDefaultsValues(parseAgentDefaultsRecord(row.defaults ?? null), defaultsDiff) }
      : {}),
  };
  try {
    getStatements().insertAuditLog.run("agent.updated", "agent", id, JSON.stringify(detail), actor, now);
  } catch (error) {
    log.warn("Agent write audit failed", { id, error: error instanceof Error ? error.message : String(error) });
  }
  const summary = { id, actor, fields, defaults: defaultsChanged ? defaultsDiff : undefined };
  if (runtimePermissionsTouched) log.warn("Updated agent runtimePermissions", summary);
  else log.info("Updated agent", summary);
}

/**
 * Update agent's heartbeat last run timestamp
 */
export function dbUpdateAgentHeartbeatLastRun(id: string): void {
  const s = getStatements();
  const now = Date.now();
  s.updateAgentHeartbeatLastRun.run(now, now, id);
}

/**
 * Delete an agent
 */
export function dbDeleteAgent(id: string): boolean {
  // Cannot delete the default agent
  const defaultAgentId = getDefaultAgentId();
  if (id === defaultAgentId) {
    throw new Error(`Cannot delete default agent: ${id}`);
  }

  const s = getStatements();
  // Clean up per-agent skill grants so a same-id recreation does not inherit orphans.
  s.deleteSkillGrantsForAgent.run(id);
  // Same for its connector modes (`connectors.mode.<id>.<provider>`): a new
  // agent with this id starts at `owner`, never at a mode set for the old one.
  // An exact prefix match plus a provider with no dot, so `a` never takes
  // `a.b`'s keys.
  const modePrefix = `connectors.mode.${id}.`;
  const modeKeys = getDb().prepare("SELECT key FROM settings WHERE key LIKE 'connectors.mode.%'").all() as Array<{
    key: string;
  }>;
  for (const { key } of modeKeys) {
    if (key.startsWith(modePrefix) && !key.slice(modePrefix.length).includes(".")) s.deleteSetting.run(key);
  }
  // And its Library listing: a same-id recreation starts unlisted and closed to requests.
  getDb().prepare("DELETE FROM library_agents WHERE agent_id = ?").run(id);
  // And its MCP server attachments: a same-id recreation reaches no registered server (spec mcp).
  getDb().prepare("DELETE FROM mcp_agent_servers WHERE agent_id = ?").run(id);
  // And its remote skill pins: a same-id recreation loads no skill pinned to the old agent.
  getDb().prepare("DELETE FROM mcp_skill_pins WHERE agent_id = ?").run(id);
  // And its open background MCP calls: they end here, discarded, with nothing sent to the server and
  // nothing delivered, so a same-id recreation never receives the old agent's results (spec mcp).
  getDb()
    .prepare(
      `UPDATE mcp_calls SET state = 'failed', outcome = 'discarded', result_json = NULL, next_poll_at = NULL,
         last_error = 'The agent was deleted.', updated_at = ?
       WHERE agent_id = ? AND state IN ('running', 'task', 'delivering')`,
    )
    .run(Date.now(), id);
  s.deleteAgent.run(id);
  if (getDbChanges() > 0) {
    log.info("Deleted agent", { id });
    return true;
  }
  return false;
}

/**
 * Set debounce time for an agent (null = disable debounce)
 */
export function dbSetAgentDebounce(id: string, debounceMs: number | null): void {
  dbUpdateAgent(id, { debounceMs: debounceMs as number | undefined });
  log.info("Set agent debounce", { id, debounceMs });
}

// ============================================================================
// Agent Spec Mode
// ============================================================================

/**
 * Enable or disable spec mode for an agent
 */
export function dbSetAgentSpecMode(id: string, enabled: boolean): void {
  dbUpdateAgent(id, { specMode: enabled });
  log.info("Set agent spec mode", { id, enabled });
}

// ============================================================================
// Route CRUD
// ============================================================================

function routePatternKey(pattern: string): string {
  return normalizeRoutePattern(pattern);
}

function findActiveRouteRow(pattern: string, accountId: string): RouteRow | undefined {
  const key = routePatternKey(pattern);
  const s = getStatements();
  const exact = s.getRoute.get(key, accountId) as RouteRow | undefined;
  if (exact) return exact;
  const rows = s.listRoutesByAccount.all(accountId) as RouteRow[];
  return rows.find((row) => routePatternKey(row.pattern) === key);
}

function findDeletedRouteRow(pattern: string, accountId: string): RouteRow | undefined {
  const key = routePatternKey(pattern);
  const s = getStatements();
  const rows = s.listDeletedRoutesByAccount.all(accountId) as RouteRow[];
  return rows.find((row) => routePatternKey(row.pattern) === key);
}

function rewriteRoutePatternIfFree(row: RouteRow): string {
  const canonical = routePatternKey(row.pattern);
  if (canonical === row.pattern) return canonical;
  const conflict = getDb()
    .prepare("SELECT id FROM routes WHERE pattern = ? AND account_id = ? AND id != ?")
    .get(canonical, row.account_id, row.id);
  if (conflict) return row.pattern;
  getDb().prepare("UPDATE routes SET pattern = ? WHERE id = ?").run(canonical, row.id);
  return canonical;
}

/**
 * Create a new route
 */
export function dbCreateRoute(input: z.input<typeof RouteInputSchema>): RouteConfig {
  const validated = RouteInputSchema.parse(input);
  const s = getStatements();

  // Verify agent exists
  if (!dbGetAgent(validated.agent)) {
    throw new Error(`Agent not found: ${validated.agent}`);
  }

  const now = Date.now();
  const normalizedPattern = routePatternKey(validated.pattern);

  try {
    s.insertRoute.run(
      normalizedPattern,
      validated.accountId,
      validated.agent,
      validated.dmScope ?? null,
      validated.session ?? null,
      validated.policy ?? null,
      validated.priority,
      validated.channel ?? null,
      now,
      now,
    );

    log.info("Created route", {
      pattern: normalizedPattern,
      account: validated.accountId,
      agent: validated.agent,
      channel: validated.channel ?? "*",
    });
    return dbGetRoute(normalizedPattern, validated.accountId)!;
  } catch (err) {
    if ((err as Error).message.includes("UNIQUE constraint failed")) {
      const channelSuffix = validated.channel ? ` [${validated.channel}]` : "";
      throw new Error(`Route already exists: ${normalizedPattern} (account: ${validated.accountId}${channelSuffix})`);
    }
    throw err;
  }
}

/**
 * Get route by pattern and account
 */
export function dbGetRoute(pattern: string, accountId: string): (RouteConfig & { id: number }) | null {
  const row = findActiveRouteRow(pattern, accountId);
  return row ? rowToRoute(row) : null;
}

/**
 * Get an active route by its durable config id.
 */
export function dbGetRouteById(id: number): (RouteConfig & { id: number }) | null {
  const row = getDb().prepare("SELECT * FROM routes WHERE id = ? AND deleted_at IS NULL").get(id) as
    | RouteRow
    | undefined;
  return row ? rowToRoute(row) : null;
}

/**
 * List routes, optionally filtered by account
 */
export function dbListRoutes(accountId?: string): (RouteConfig & { id: number })[] {
  const s = getStatements();
  const rows = accountId ? (s.listRoutesByAccount.all(accountId) as RouteRow[]) : (s.listRoutes.all() as RouteRow[]);
  return rows.map(rowToRoute);
}

/**
 * List active routes that force a specific session name.
 */
export function dbListRoutesBySessionName(sessionName: string): (RouteConfig & { id: number })[] {
  const rows = getDb()
    .prepare("SELECT * FROM routes WHERE session_name = ? AND deleted_at IS NULL ORDER BY priority DESC, id")
    .all(sessionName) as RouteRow[];
  return rows.map(rowToRoute);
}

/**
 * Rename active route session references after a canonical session rename.
 */
export function dbRenameRouteSessionName(oldName: string, newName: string): number {
  getDb()
    .prepare("UPDATE routes SET session_name = ?, updated_at = ? WHERE session_name = ? AND deleted_at IS NULL")
    .run(newName, Date.now(), oldName);
  return getDbChanges();
}

/**
 * Rename the forced session name of specific routes (by id) after a session rename.
 * Routes are selected by the caller; only active routes still carrying `oldName` move.
 */
export function dbRenameRouteSessionNameForIds(ids: number[], oldName: string, newName: string): number {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(",");
  getDb()
    .prepare(
      `UPDATE routes SET session_name = ?, updated_at = ? WHERE session_name = ? AND deleted_at IS NULL AND id IN (${placeholders})`,
    )
    .run(newName, Date.now(), oldName, ...ids);
  return getDbChanges();
}

/**
 * Update an existing route
 */
export function dbUpdateRoute(
  pattern: string,
  updates: Partial<Omit<RouteConfig, "dmScope" | "session" | "policy" | "channel">> & {
    dmScope?: DmScope | null;
    session?: string | null;
    policy?: string | null;
    channel?: string | null;
  },
  accountId: string,
): RouteConfig {
  const s = getStatements();
  const row = findActiveRouteRow(pattern, accountId);

  if (!row) {
    throw new Error(`Route not found: ${routePatternKey(pattern)} (account: ${accountId})`);
  }

  // Verify agent if updating
  if (updates.agent && !dbGetAgent(updates.agent)) {
    throw new Error(`Agent not found: ${updates.agent}`);
  }

  // Validate dmScope if provided. null clears the override (SQL stores NULL).
  if (updates.dmScope !== undefined && updates.dmScope !== null) {
    DmScopeSchema.parse(updates.dmScope);
  }

  const now = Date.now();
  s.updateRoute.run(
    updates.agent ?? row.agent_id,
    updates.dmScope !== undefined ? (updates.dmScope ?? null) : row.dm_scope,
    updates.session !== undefined ? (updates.session ?? null) : row.session_name,
    updates.policy !== undefined ? (updates.policy ?? null) : row.policy,
    updates.priority ?? row.priority,
    updates.channel !== undefined ? (updates.channel ?? null) : row.channel,
    now,
    row.pattern,
    accountId,
  );

  const storedPattern = rewriteRoutePatternIfFree(row);
  log.info("Updated route", { pattern: storedPattern, accountId });
  return dbGetRoute(storedPattern, accountId)!;
}

/**
 * Soft-delete a route (sets deleted_at, keeps row for audit/recovery).
 */
export function dbDeleteRoute(pattern: string, accountId: string): boolean {
  const s = getStatements();
  const row = findActiveRouteRow(pattern, accountId);
  if (!row) return false;
  const route = rowToRoute(row);
  const now = Date.now();
  s.softDeleteRoute.run(now, row.pattern, accountId);
  if (getDbChanges() > 0) {
    s.insertAuditLog.run(
      "route.deleted",
      "route",
      `${route.pattern}@${accountId}`,
      JSON.stringify(route),
      process.env.USER ?? "daemon",
      now,
    );
    log.info("Soft-deleted route", { pattern: route.pattern, accountId });
    return true;
  }
  return false;
}

/**
 * Restore a soft-deleted route.
 */
export function dbRestoreRoute(pattern: string, accountId: string): boolean {
  const s = getStatements();
  const row = findDeletedRouteRow(pattern, accountId);
  if (!row) return false;
  const now = Date.now();
  s.restoreRoute.run(row.pattern, accountId);
  if (getDbChanges() > 0) {
    rewriteRoutePatternIfFree(row);
    const restoredKey = routePatternKey(row.pattern);
    s.insertAuditLog.run(
      "route.restored",
      "route",
      `${restoredKey}@${accountId}`,
      null,
      process.env.USER ?? "daemon",
      now,
    );
    log.info("Restored route", { pattern: restoredKey, accountId });
    return true;
  }
  return false;
}

/**
 * List soft-deleted routes (for recovery/audit).
 */
export function dbListDeletedRoutes(accountId?: string): RouteConfig[] {
  const s = getStatements();
  const rows = (accountId ? s.listDeletedRoutesByAccount.all(accountId) : s.listDeletedRoutes.all()) as RouteRow[];
  return rows.map(rowToRoute);
}

// ============================================================================
// Settings
// ============================================================================

/**
 * Get a setting value
 */
export function dbGetSetting(key: string): string | null {
  const s = getStatements();
  const row = s.getSetting.get(key) as SettingRow | undefined;
  return row?.value ?? null;
}

/**
 * Set a setting value
 */
export function dbSetSetting(key: string, value: string): void {
  // Validate specific settings
  if (key === "defaultDmScope") {
    DmScopeSchema.parse(value);
  }
  if (key === "defaultAgent") {
    if (!dbGetAgent(value)) {
      throw new Error(`Agent not found: ${value}`);
    }
  }

  const s = getStatements();
  const now = Date.now();
  s.upsertSetting.run(key, value, now);
  if (key === "defaultAgent") {
    ensureAgentVisibilityMigration(getDb());
  }
  log.info("Set setting", { key, value });
}

/**
 * Delete a setting
 */
export function dbDeleteSetting(key: string): boolean {
  const s = getStatements();
  s.deleteSetting.run(key);
  return getDbChanges() > 0;
}

/**
 * Delete a setting only while it still holds `expected`, in one statement. A value another writer
 * saved in the meantime is left alone: whoever read `expected` earlier must not erase a newer one.
 */
export function dbDeleteSettingIfValue(key: string, expected: string): boolean {
  const s = getStatements();
  s.deleteSettingIfValue.run(key, expected);
  return getDbChanges() > 0;
}

/**
 * List all settings
 */
export function dbListSettings(): Record<string, string> {
  const s = getStatements();
  const rows = s.listSettings.all() as SettingRow[];
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
}

// ============================================================================
// Skill Gate Rule CRUD
// ============================================================================

function cleanOptionalText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function rowToSkillGateRule(row: SkillGateRuleRow): DbSkillGateRule {
  return {
    id: row.id,
    ...(row.skill !== null ? { skill: row.skill } : {}),
    disabled: row.disabled === 1,
    ...(row.pattern !== null ? { pattern: row.pattern } : {}),
    ...(row.group_regex !== null ? { groupRegex: row.group_regex } : {}),
    ...(row.tool !== null ? { tool: row.tool } : {}),
    ...(row.tool_prefix !== null ? { toolPrefix: row.tool_prefix } : {}),
    ...(row.tool_regex !== null ? { toolRegex: row.tool_regex } : {}),
    ...(row.command !== null ? { command: row.command } : {}),
    ...(row.command_prefix !== null ? { commandPrefix: row.command_prefix } : {}),
    ...(row.command_regex !== null ? { commandRegex: row.command_regex } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function dbListSkillGateRules(): DbSkillGateRule[] {
  const s = getStatements();
  return (s.listSkillGateRules.all() as SkillGateRuleRow[]).map(rowToSkillGateRule);
}

export function dbGetSkillGateRule(id: string): DbSkillGateRule | null {
  const s = getStatements();
  const row = s.getSkillGateRule.get(id) as SkillGateRuleRow | undefined;
  return row ? rowToSkillGateRule(row) : null;
}

export function dbUpsertSkillGateRule(input: DbSkillGateRuleInput): DbSkillGateRule {
  const id = cleanOptionalText(input.id);
  if (!id) {
    throw new Error("Skill gate rule id is required.");
  }

  const s = getStatements();
  const existing = dbGetSkillGateRule(id);
  const now = Date.now();
  s.upsertSkillGateRule.run(
    id,
    cleanOptionalText(input.skill),
    input.disabled === true ? 1 : 0,
    cleanOptionalText(input.pattern),
    cleanOptionalText(input.groupRegex),
    cleanOptionalText(input.tool),
    cleanOptionalText(input.toolPrefix),
    cleanOptionalText(input.toolRegex),
    cleanOptionalText(input.command),
    cleanOptionalText(input.commandPrefix),
    cleanOptionalText(input.commandRegex),
    existing?.createdAt ?? now,
    now,
  );
  log.info("Upserted skill gate rule", {
    id,
    disabled: input.disabled === true,
  });
  return dbGetSkillGateRule(id)!;
}

export function dbDeleteSkillGateRule(id: string): boolean {
  const cleanId = cleanOptionalText(id);
  if (!cleanId) {
    return false;
  }

  const s = getStatements();
  s.deleteSkillGateRule.run(cleanId);
  return getDbChanges() > 0;
}

// ============================================================================
// Skill Grant CRUD
// ============================================================================

function rowToSkillGrant(row: SkillGrantRow): DbSkillGrant {
  return {
    agentId: row.agent_id,
    skillName: row.skill_name,
    ...(row.note !== null ? { note: row.note } : {}),
    grantedAt: row.granted_at,
  };
}

export function dbListSkillGrants(): DbSkillGrant[] {
  const s = getStatements();
  return (s.listSkillGrants.all() as SkillGrantRow[]).map(rowToSkillGrant);
}

export function dbListSkillGrantsForAgent(agentId: string): DbSkillGrant[] {
  const cleanAgentId = cleanOptionalText(agentId);
  if (!cleanAgentId) return [];
  const s = getStatements();
  return (s.listSkillGrantsForAgent.all(cleanAgentId) as SkillGrantRow[]).map(rowToSkillGrant);
}

export function dbListAgentsForSkill(skillName: string): DbSkillGrant[] {
  const cleanSkill = cleanOptionalText(skillName);
  if (!cleanSkill) return [];
  const s = getStatements();
  return (s.listAgentsForSkill.all(cleanSkill) as SkillGrantRow[]).map(rowToSkillGrant);
}

export function dbUpsertSkillGrant(input: { agentId: string; skillName: string; note?: string }): DbSkillGrant {
  const agentId = cleanOptionalText(input.agentId);
  const skillName = cleanOptionalText(input.skillName);
  if (!agentId) throw new Error("Skill grant agent id is required.");
  if (!skillName) throw new Error("Skill grant skill name is required.");

  const s = getStatements();
  const now = Date.now();
  s.upsertSkillGrant.run(agentId, skillName, cleanOptionalText(input.note), now);
  log.info("Upserted skill grant", { agentId, skillName });
  return {
    agentId,
    skillName,
    ...(cleanOptionalText(input.note) ? { note: cleanOptionalText(input.note)! } : {}),
    grantedAt: now,
  };
}

export function dbDeleteSkillGrant(agentId: string, skillName: string): boolean {
  const cleanAgentId = cleanOptionalText(agentId);
  const cleanSkill = cleanOptionalText(skillName);
  if (!cleanAgentId || !cleanSkill) return false;
  const s = getStatements();
  s.deleteSkillGrant.run(cleanAgentId, cleanSkill);
  return getDbChanges() > 0;
}

export function dbDeleteSkillGrantsForAgent(agentId: string): number {
  const cleanAgentId = cleanOptionalText(agentId);
  if (!cleanAgentId) return 0;
  const s = getStatements();
  s.deleteSkillGrantsForAgent.run(cleanAgentId);
  return getDbChanges();
}

export function dbDeleteSkillGrantsForSkill(skillName: string): number {
  const cleanSkill = cleanOptionalText(skillName);
  if (!cleanSkill) return 0;
  const s = getStatements();
  s.deleteSkillGrantsForSkill.run(cleanSkill);
  return getDbChanges();
}

// ============================================================================
// Instance CRUD
// ============================================================================

export function dbUpsertInstance(input: z.input<typeof InstanceInputSchema>): InstanceConfig {
  const validated = InstanceInputSchema.parse(input);
  if (validated.agent && !dbGetAgent(validated.agent)) {
    throw new Error(`Agent not found: ${validated.agent}`);
  }
  const s = getStatements();
  const now = Date.now();
  const normalizedTags = validated.defaultContactTags
    ? Array.from(new Set(validated.defaultContactTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)))
    : null;
  s.upsertInstance.run(
    validated.name,
    validated.instanceId ?? null,
    validated.channel,
    validated.agent ?? null,
    validated.dmPolicy,
    validated.groupPolicy,
    validated.contactIntakeMode,
    validated.dmScope ?? null,
    validated.enabled ? 1 : 0,
    validated.defaults ? JSON.stringify(validated.defaults) : null,
    normalizedTags && normalizedTags.length > 0 ? JSON.stringify(normalizedTags) : null,
    now,
    now,
  );
  log.info("Upserted instance", { name: validated.name });
  return dbGetInstance(validated.name)!;
}

export function dbGetInstance(name: string): InstanceConfig | null {
  const s = getStatements();
  const row = s.getInstanceByName.get(name) as InstanceRow | undefined;
  return row ? rowToInstance(row) : null;
}

export function dbGetInstanceByInstanceId(instanceId: string): InstanceConfig | null {
  const s = getStatements();
  const row = s.getInstanceByInstanceId.get(instanceId) as InstanceRow | undefined;
  return row ? rowToInstance(row) : null;
}

export function dbListInstances(): InstanceConfig[] {
  const s = getStatements();
  const rows = s.listInstances.all() as InstanceRow[];
  return rows.map(rowToInstance);
}

export function dbUpdateInstance(
  name: string,
  updates: Partial<Omit<InstanceConfig, "name" | "createdAt" | "updatedAt" | "defaults" | "defaultContactTags">> & {
    defaults?: Record<string, unknown> | null;
    defaultContactTags?: string[] | null;
  },
): InstanceConfig {
  const s = getStatements();
  const row = s.getInstanceByName.get(name) as InstanceRow | undefined;
  if (!row) throw new Error(`Instance not found: ${name}`);
  if (updates.agent && !dbGetAgent(updates.agent)) {
    throw new Error(`Agent not found: ${updates.agent}`);
  }
  if (updates.dmScope) DmScopeSchema.parse(updates.dmScope);
  if (updates.dmPolicy) DmPolicySchema.parse(updates.dmPolicy);
  if (updates.groupPolicy) GroupPolicySchema.parse(updates.groupPolicy);
  if (updates.contactIntakeMode) ContactIntakeModeSchema.parse(updates.contactIntakeMode);
  const now = Date.now();
  let nextDefaultContactTags: string | null;
  if (updates.defaultContactTags !== undefined) {
    if (updates.defaultContactTags === null) {
      nextDefaultContactTags = null;
    } else {
      const normalized = Array.from(
        new Set(updates.defaultContactTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)),
      );
      nextDefaultContactTags = normalized.length > 0 ? JSON.stringify(normalized) : null;
    }
  } else {
    nextDefaultContactTags = row.default_contact_tags ?? null;
  }
  s.updateInstance.run(
    updates.instanceId !== undefined ? (updates.instanceId ?? null) : row.instance_id,
    updates.channel ?? row.channel,
    updates.agent !== undefined ? (updates.agent ?? null) : row.agent,
    updates.dmPolicy ?? row.dm_policy,
    updates.groupPolicy ?? row.group_policy,
    updates.contactIntakeMode ?? row.contact_intake_mode ?? "off",
    updates.dmScope !== undefined ? (updates.dmScope ?? null) : row.dm_scope,
    updates.enabled !== undefined ? (updates.enabled ? 1 : 0) : (row.enabled ?? 1),
    updates.defaults !== undefined ? (updates.defaults ? JSON.stringify(updates.defaults) : null) : row.defaults,
    nextDefaultContactTags,
    now,
    name,
  );
  log.info("Updated instance", { name, ...updates });
  return dbGetInstance(name)!;
}

// ============================================================================
// Channel CRUD
// ============================================================================

export function dbUpsertChannel(input: z.input<typeof ChannelInputSchema>): ChannelConfig {
  const validated = ChannelInputSchema.parse(input);
  const s = getStatements();
  const now = Date.now();
  const mode = validated.mode ?? defaultChannelModeFor(validated.provider);
  // `mode_since` moves only when the mode really changes: a new row or a revived (soft-deleted) one starts over
  // (it does not inherit the stamp it had), a live row upserted without a mode keeps the stored mode and its stamp, and
  // a legacy row that keeps its mode keeps its absent stamp ("since always").
  const previous = s.getChannelRawByName.get(validated.name) as ChannelRow | undefined;
  const previousMode: ChannelMode = previous?.mode === "shadow" ? "shadow" : "active";
  const startsOver = !previous || previous.deleted_at !== null;
  const nextMode: ChannelMode = startsOver ? mode : (validated.mode ?? previousMode);
  const modeChanged = startsOver || nextMode !== previousMode;
  const modeSince = modeChanged ? now : (previous?.mode_since ?? null);
  s.upsertChannel.run(
    validated.name,
    validated.provider,
    validated.enabled ? 1 : 0,
    mode,
    validated.credentialConnection ?? null,
    validated.defaults ? JSON.stringify(validated.defaults) : null,
    now,
    now,
    modeSince ?? now,
    // Recreating a soft-deleted row starts over (the mode it had when deleted is not inherited); a live row that is
    // upserted without a mode keeps the stored one.
    mode,
    validated.mode ?? null,
    modeSince,
  );
  log.info("Upserted channel", { name: validated.name, provider: validated.provider });
  return dbGetChannel(validated.name)!;
}

export function dbGetChannel(name: string): ChannelConfig | null {
  const s = getStatements();
  const row = s.getChannelByName.get(name) as ChannelRow | undefined;
  return row ? rowToChannel(row) : null;
}

export function dbListChannels(): ChannelConfig[] {
  const s = getStatements();
  const rows = s.listChannels.all() as ChannelRow[];
  return rows.map(rowToChannel);
}

// ---------------------------------------------------------------------------------------------------------------------
// Shadow comparison (A3): what the native path and the reference path each saw, and the last verdict per account.

export interface ShadowObservationRecord {
  account: string;
  source: "native" | "reference";
  messageKey: string;
  fingerprintJson: string;
  observedAt: number;
}

export interface ShadowVerdictRecord {
  account: string;
  passed: boolean;
  reportJson: string;
  generatedAt: number;
}

/** First observation of an (account, source, message key) wins; a redelivery stores nothing. Returns whether a row was stored. */
export function dbRecordShadowObservation(input: ShadowObservationRecord): boolean {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO channel_shadow_observations (account, source, message_key, fingerprint_json, observed_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.account, input.source, input.messageKey, input.fingerprintJson, input.observedAt);
  return getDbChanges() > 0;
}

export function dbListShadowObservations(account: string, sinceMs: number): ShadowObservationRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT account, source, message_key, fingerprint_json, observed_at
         FROM channel_shadow_observations
        WHERE account = ? AND observed_at >= ?
        ORDER BY observed_at ASC, id ASC`,
    )
    .all(account, sinceMs) as Array<{
    account: string;
    source: "native" | "reference";
    message_key: string;
    fingerprint_json: string;
    observed_at: number;
  }>;
  return rows.map((row) => ({
    account: row.account,
    source: row.source,
    messageKey: row.message_key,
    fingerprintJson: row.fingerprint_json,
    observedAt: row.observed_at,
  }));
}

/** Deletes observations older than `beforeMs`; returns how many. */
export function dbPruneShadowObservations(beforeMs: number): number {
  getDb().prepare("DELETE FROM channel_shadow_observations WHERE observed_at < ?").run(beforeMs);
  return getDbChanges();
}

export interface HeldMessageRecord {
  channelInstance: string;
  messageRef: string;
  reason: string;
  heldAt: number;
}

export interface HeldMessageReasonCount {
  reason: string;
  count: number;
}

export interface HeldMessageSummaryRecord {
  channelInstance: string;
  count: number;
  /** When the oldest message still held was first held. */
  oldestHeldAt: number | null;
  /** The last time any message of the line was held. */
  lastHeldAt: number | null;
  /** The reasons, most frequent first (at most `reasonLimit`). */
  reasons: HeldMessageReasonCount[];
}

/** One more hold of a message: the first hold creates the row; a redelivery bumps `attempts` and keeps the first time. */
export function dbRecordHeldMessage(input: HeldMessageRecord): void {
  getDb()
    .prepare(
      `INSERT INTO channel_held_messages (channel_instance, message_ref, reason, first_held_at, last_held_at, attempts)
       VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT(channel_instance, message_ref) DO UPDATE SET
         reason = excluded.reason,
         last_held_at = MAX(channel_held_messages.last_held_at, excluded.last_held_at),
         attempts = channel_held_messages.attempts + 1`,
    )
    .run(input.channelInstance, input.messageRef, input.reason, input.heldAt, input.heldAt);
}

/** The message went through (or is gone for good): it is no longer held. Returns whether a row was removed. */
export function dbClearHeldMessage(channelInstance: string, messageRef: string): boolean {
  getDb()
    .prepare("DELETE FROM channel_held_messages WHERE channel_instance = ? AND message_ref = ?")
    .run(channelInstance, messageRef);
  return getDbChanges() > 0;
}

/**
 * Retention: drops rows last held before `beforeMs`, then keeps only the `maxPerInstance` most recent of the line.
 * Returns how many rows went.
 */
export function dbPruneHeldMessages(channelInstance: string, beforeMs: number, maxPerInstance: number): number {
  const db = getDb();
  db.prepare("DELETE FROM channel_held_messages WHERE last_held_at < ?").run(beforeMs);
  let removed = getDbChanges();
  db.prepare(
    `DELETE FROM channel_held_messages
      WHERE channel_instance = ?
        AND message_ref NOT IN (
          SELECT message_ref FROM channel_held_messages
           WHERE channel_instance = ?
           ORDER BY last_held_at DESC, message_ref DESC
           LIMIT ?
        )`,
  ).run(channelInstance, channelInstance, Math.max(0, Math.floor(maxPerInstance)));
  removed += getDbChanges();
  return removed;
}

/** What a line holds now, newer than `sinceMs`. */
export function dbSummarizeHeldMessages(
  channelInstance: string,
  sinceMs: number,
  reasonLimit = 5,
): HeldMessageSummaryRecord {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(first_held_at) AS oldest, MAX(last_held_at) AS last
         FROM channel_held_messages
        WHERE channel_instance = ? AND last_held_at >= ?`,
    )
    .get(channelInstance, sinceMs) as { count: number | null; oldest: number | null; last: number | null } | undefined;
  const reasons = db
    .prepare(
      `SELECT reason, COUNT(*) AS count
         FROM channel_held_messages
        WHERE channel_instance = ? AND last_held_at >= ?
        GROUP BY reason
        ORDER BY count DESC, reason ASC
        LIMIT ?`,
    )
    .all(channelInstance, sinceMs, Math.max(1, Math.floor(reasonLimit))) as Array<{ reason: string; count: number }>;
  return {
    channelInstance,
    count: Number(totals?.count ?? 0),
    oldestHeldAt: totals?.oldest ?? null,
    lastHeldAt: totals?.last ?? null,
    reasons: reasons.map((row) => ({ reason: row.reason, count: Number(row.count) })),
  };
}

/** Every row a line holds, most recently held first (tests and diagnostics; never message data). */
export function dbListHeldMessages(channelInstance: string): Array<{
  messageRef: string;
  reason: string;
  firstHeldAt: number;
  lastHeldAt: number;
  attempts: number;
}> {
  const rows = getDb()
    .prepare(
      `SELECT message_ref, reason, first_held_at, last_held_at, attempts
         FROM channel_held_messages
        WHERE channel_instance = ?
        ORDER BY last_held_at DESC, message_ref DESC`,
    )
    .all(channelInstance) as Array<{
    message_ref: string;
    reason: string;
    first_held_at: number;
    last_held_at: number;
    attempts: number;
  }>;
  return rows.map((row) => ({
    messageRef: row.message_ref,
    reason: row.reason,
    firstHeldAt: row.first_held_at,
    lastHeldAt: row.last_held_at,
    attempts: row.attempts,
  }));
}

/** The lines that hold at least one message newer than `sinceMs`. */
export function dbListHeldMessageInstances(sinceMs: number): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT channel_instance FROM channel_held_messages WHERE last_held_at >= ? ORDER BY channel_instance`,
    )
    .all(sinceMs) as Array<{ channel_instance: string }>;
  return rows.map((row) => row.channel_instance);
}

export function dbSaveShadowVerdict(input: ShadowVerdictRecord): void {
  getDb()
    .prepare(
      `INSERT INTO channel_shadow_verdicts (account, passed, report_json, generated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account) DO UPDATE SET passed = excluded.passed, report_json = excluded.report_json,
         generated_at = excluded.generated_at`,
    )
    .run(input.account, input.passed ? 1 : 0, input.reportJson, input.generatedAt);
}

export function dbGetShadowVerdict(account: string): ShadowVerdictRecord | null {
  const row = getDb()
    .prepare("SELECT account, passed, report_json, generated_at FROM channel_shadow_verdicts WHERE account = ?")
    .get(account) as { account: string; passed: number; report_json: string; generated_at: number } | undefined;
  return row
    ? { account: row.account, passed: row.passed === 1, reportJson: row.report_json, generatedAt: row.generated_at }
    : null;
}

export function dbUpdateChannel(
  name: string,
  updates: Partial<Omit<ChannelConfig, "name" | "createdAt" | "updatedAt" | "credentialConnection" | "defaults">> & {
    credentialConnection?: string | null;
    defaults?: Record<string, unknown> | null;
  },
): ChannelConfig {
  const s = getStatements();
  const row = s.getChannelByName.get(name) as ChannelRow | undefined;
  if (!row) throw new Error(`Channel not found: ${name}`);
  const now = Date.now();
  const currentMode: ChannelMode = row.mode === "shadow" ? "shadow" : "active";
  const nextMode: ChannelMode =
    updates.mode !== undefined ? (ChannelInputSchema.shape.mode.parse(updates.mode) ?? currentMode) : currentMode;
  s.updateChannel.run(
    updates.provider ?? row.provider,
    updates.enabled !== undefined ? (updates.enabled ? 1 : 0) : (row.enabled ?? 1),
    nextMode,
    // The instant the mode changed: the owner of each message is decided against it (`channelOwnsMessageAt`).
    nextMode !== currentMode ? now : (row.mode_since ?? null),
    updates.credentialConnection !== undefined ? (updates.credentialConnection ?? null) : row.credential_connection,
    updates.defaults !== undefined ? (updates.defaults ? JSON.stringify(updates.defaults) : null) : row.defaults,
    now,
    name,
  );
  log.info("Updated channel", { name, ...updates });
  return dbGetChannel(name)!;
}

export function dbDeleteChannel(name: string): boolean {
  const s = getStatements();
  const channel = dbGetChannel(name);
  if (!channel) return false;
  const now = Date.now();
  s.softDeleteChannel.run(now, name);
  if (getDbChanges() > 0) {
    s.insertAuditLog.run(
      "channel.deleted",
      "channel",
      name,
      JSON.stringify(channel),
      process.env.USER ?? "daemon",
      now,
    );
    log.info("Soft-deleted channel", { name });
    return true;
  }
  return false;
}

/**
 * Soft-delete an instance (sets deleted_at, keeps row for audit/recovery).
 */
export function dbDeleteInstance(name: string): boolean {
  const s = getStatements();
  const inst = dbGetInstance(name);
  if (!inst) return false;
  const now = Date.now();
  s.softDeleteInstance.run(now, name);
  if (getDbChanges() > 0) {
    s.insertAuditLog.run("instance.deleted", "instance", name, JSON.stringify(inst), process.env.USER ?? "daemon", now);
    log.info("Soft-deleted instance", { name });
    return true;
  }
  return false;
}

/**
 * True when the instance that carries this provider instance id is
 * soft-deleted (`instances.instance_id` is unique). An id no instance row
 * knows returns false: unknown is not proof of retirement (native lines and
 * other providers keep their own ids).
 */
export function dbIsRetiredInstanceId(instanceId: string): boolean {
  const trimmed = instanceId.trim();
  if (!trimmed) return false;
  const row = getDb().prepare("SELECT deleted_at FROM instances WHERE instance_id = ?").get(trimmed) as
    | { deleted_at: number | null }
    | undefined;
  return row?.deleted_at != null;
}

/**
 * Restore a soft-deleted instance.
 */
export function dbRestoreInstance(name: string): boolean {
  const s = getStatements();
  const now = Date.now();
  s.restoreInstance.run(name);
  if (getDbChanges() > 0) {
    s.insertAuditLog.run("instance.restored", "instance", name, null, process.env.USER ?? "daemon", now);
    log.info("Restored instance", { name });
    return true;
  }
  return false;
}

/**
 * List soft-deleted instances (for recovery/audit).
 */
export function dbListDeletedInstances(): InstanceConfig[] {
  const s = getStatements();
  return (s.listDeletedInstances.all() as InstanceRow[]).map(rowToInstance);
}

/**
 * Replace every clear key still stored in `contexts` with its hash. Live holders
 * keep working: they present the clear key, which hashes to the stored value.
 */
/**
 * Older releases also copied the bound key into session adapter debug
 * snapshots. Remove it there (the snapshot keeps the context id).
 */
function scrubStoredContextKeyCopies(db: Database): number {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_adapter_debug'")
    .get();
  if (!table) return 0;
  return db
    .prepare(`UPDATE session_adapter_debug
    SET snapshot_json = json_remove(snapshot_json, '$.bind.contextKey')
    WHERE json_valid(snapshot_json) AND json_extract(snapshot_json, '$.bind.contextKey') IS NOT NULL`)
    .run().changes;
}

/** Run `work` with SQLite zeroing the bytes it frees, whatever the build's default is. */
function withSecureDelete<T>(db: Database, work: () => T): T {
  const previous = (db.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete;
  db.exec("PRAGMA secure_delete = ON");
  try {
    return work();
  } finally {
    db.exec(`PRAGMA secure_delete = ${previous === 1 ? "ON" : previous === 2 ? "FAST" : "OFF"}`);
  }
}

/** Fold the WAL into the main file and truncate it; retried in the background when busy. */
function truncateWal(db: Database): boolean {
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
  if (checkpoint?.busy) scheduleWalTruncateRetry(db);
  return Boolean(checkpoint?.busy);
}

/** A busy truncate (another reader) leaves old frames in the WAL: try again shortly, a few times. */
function scheduleWalTruncateRetry(db: Database, attempt = 1): void {
  if (attempt > 5) {
    log.warn("WAL still busy after retries; migrated context keys may remain in the WAL until the next checkpoint");
    return;
  }
  const timer = setTimeout(() => {
    try {
      const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
      if (result?.busy) scheduleWalTruncateRetry(db, attempt + 1);
    } catch (error) {
      log.warn("WAL truncate retry failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }, 30_000 * attempt);
  timer.unref?.();
}

export function hashStoredContextKeys(db: Database): number {
  const rows = db
    .prepare(`SELECT context_id, context_key FROM contexts WHERE context_key NOT LIKE '${"sha256:"}%'`)
    .all() as Array<{ context_id: string; context_key: string }>;
  if (rows.length === 0) {
    // Snapshots written by an older release can hold a key even when every
    // context is already hashed; wipe them the same way as the rewrite below.
    if (withSecureDelete(db, () => scrubStoredContextKeyCopies(db)) > 0) truncateWal(db);
    return 0;
  }
  const update = db.prepare("UPDATE contexts SET context_key = ? WHERE context_id = ?");
  // Zero the bytes the clear keys occupied, then fold the WAL into the main file
  // and truncate it, so the keys do not survive in free pages or old WAL frames.
  withSecureDelete(db, () =>
    db.transaction(() => {
      for (const row of rows) update.run(hashContextKey(row.context_key), row.context_id);
      scrubStoredContextKeyCopies(db);
    })(),
  );
  const walCheckpointBusy = truncateWal(db);
  const now = Date.now();
  const stillLive = rows.length
    ? (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM contexts WHERE context_id IN (${rows.map(() => "?").join(",")})
               AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .get(...rows.map((row) => row.context_id), now) as { n: number }
      ).n
    : 0;
  // Copies made before this migration (update rollback snapshots, backups) still
  // hold these keys in the clear. They stay valid so paired devices and the
  // operator's credentials keep working; rotate them once those copies are gone.
  log.warn("Hashed stored context keys; earlier copies of the state database still hold them in the clear", {
    count: rows.length,
    stillLive,
    walCheckpointBusy,
    rotate: "ravi context revoke <contextId>, then issue a new key (see spec runtime/context-keys RUNBOOK)",
  });
  return rows.length;
}
// ============================================================================
// Context Registry
// ============================================================================

/**
 * Context keys are bearer secrets. The database keeps only a SHA-256 of each key
 * (`sha256:<hex>` in `context_key`), so reading `ravi.db` never yields a usable
 * key. The clear key exists only where it was issued (returned once by
 * `dbCreateContext`) and where a caller presents it.
 */
export const CONTEXT_KEY_HASH_PREFIX = "sha256:";

export function hashContextKey(contextKey: string): string {
  if (contextKey.startsWith(CONTEXT_KEY_HASH_PREFIX)) return contextKey;
  return `${CONTEXT_KEY_HASH_PREFIX}${createHash("sha256").update(contextKey, "utf8").digest("hex")}`;
}

/** Presented values that are already stored hashes are not keys: never resolve them. */
function storedFormForLookup(contextKey: string): string | null {
  if (!contextKey || contextKey.startsWith(CONTEXT_KEY_HASH_PREFIX)) return null;
  return hashContextKey(contextKey);
}

export function dbCreateContext(input: z.input<typeof ContextInputSchema>): ContextRecord {
  const validated = ContextInputSchema.parse(input);
  if (validated.agentId && !dbGetAgent(validated.agentId)) {
    throw new Error(`Agent not found: ${validated.agentId}`);
  }

  const s = getStatements();
  const createdAt = validated.createdAt ?? Date.now();

  try {
    s.insertContext.run(
      validated.contextId,
      hashContextKey(validated.contextKey),
      validated.kind,
      validated.agentId ?? null,
      validated.sessionKey ?? null,
      validated.sessionName ?? null,
      validated.source ? JSON.stringify(validated.source) : null,
      JSON.stringify(validated.capabilities),
      validated.metadata ? JSON.stringify(validated.metadata) : null,
      createdAt,
      validated.expiresAt ?? null,
      validated.lastUsedAt ?? null,
      validated.revokedAt ?? null,
    );
  } catch (err) {
    if ((err as Error).message.includes("UNIQUE constraint failed")) {
      throw new Error(`Context already exists: ${validated.contextId}`);
    }
    throw err;
  }

  const created = dbGetContext(validated.contextId)!;
  // The only place the clear key leaves the registry: the issuer gets it once.
  return { ...created, contextKey: validated.contextKey };
}

export function dbGetContext(contextId: string): ContextRecord | null {
  const s = getStatements();
  const row = s.getContextById.get(contextId) as ContextRow | undefined;
  return row ? rowToContext(row) : null;
}

export function dbGetContextByKey(contextKey: string): ContextRecord | null {
  const s = getStatements();
  const stored = storedFormForLookup(contextKey);
  if (!stored) return null;
  const row = s.getContextByKey.get(stored) as ContextRow | undefined;
  return row ? { ...rowToContext(row), contextKey } : null;
}

export function dbGetContextByKeyReadOnly(contextKey: string): ContextRecord | null {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return null;

  const db = new Database(dbPath, { readonly: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    const stored = storedFormForLookup(contextKey);
    if (!stored) return null;
    const row = db.prepare("SELECT * FROM contexts WHERE context_key = ?").get(stored) as ContextRow | undefined;
    return row ? { ...rowToContext(row), contextKey } : null;
  } catch (error) {
    if (error instanceof Error && /no such table: contexts/i.test(error.message)) {
      return null;
    }
    throw error;
  } finally {
    db.close();
  }
}

export function dbListContexts(options: ListContextsOptions = {}): ContextRecord[] {
  const now = Date.now();
  const where: string[] = [];
  const params: Array<number | string> = [];

  if (options.agentId) {
    where.push("agent_id = ?");
    params.push(options.agentId);
  }
  if (options.sessionKey) {
    where.push("session_key = ?");
    params.push(options.sessionKey);
  }
  if (options.kind) {
    where.push("kind = ?");
    params.push(options.kind);
  }

  if (!options.includeInactive) {
    where.push("(revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?)");
    params.push(now);
    if (options.sessionKey) {
      // Seek three disjoint expiry ranges within this session. A global expiry list
      // still leaves SQLite visiting every historical row of a long-lived session.
      const select = `SELECT * FROM contexts INDEXED BY idx_contexts_session_expiry WHERE ${where.join(" AND ")}`;
      const rows = getDb()
        .prepare(`${select} AND expires_at IS NULL
          UNION ALL ${select} AND expires_at = 0
          UNION ALL ${select} AND expires_at > ?
          ORDER BY created_at DESC`)
        .all(...params, ...params, ...params, now) as ContextRow[];
      return rows.map((row) => rowToContext(row));
    }
    // Select expiry candidates first so creation-order sorting cannot scan all historical payloads.
    where.push(`context_id IN (
      SELECT context_id FROM contexts WHERE expires_at IS NULL
      UNION ALL SELECT context_id FROM contexts WHERE expires_at = 0
      UNION ALL SELECT context_id FROM contexts WHERE expires_at > ?
    )`);
    params.push(now);
  }

  const sql = `SELECT * FROM contexts${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`;
  const rows = getDb()
    .prepare(sql)
    .all(...params) as ContextRow[];
  return rows.map((row) => rowToContext(row));
}

/** Direct children of a context (`metadata.parentContextId`), through idx_contexts_parent. */
export function dbListChildContexts(
  parentContextId: string,
  options: { includeInactive?: boolean } = {},
): ContextRecord[] {
  const now = Date.now();
  const sql = `SELECT * FROM contexts WHERE ${CONTEXT_PARENT_ID_EXPR} = ?${
    options.includeInactive ? "" : ` AND ${ACTIVE_CONTEXT_SQL}`
  } ORDER BY created_at DESC`;
  const params: Array<string | number> = options.includeInactive ? [parentContextId] : [parentContextId, now, now];
  const rows = getDb()
    .prepare(sql)
    .all(...params) as ContextRow[];
  return rows.map((row) => rowToContext(row));
}

/**
 * Live contexts that project the actor of one of `sourceContextIds`
 * (`metadata.actorProjection.sourceContextId`), through idx_contexts_projection_source.
 */
export function dbListActiveActorProjections(sourceContextIds: readonly string[]): ContextRecord[] {
  if (sourceContextIds.length === 0) return [];
  const now = Date.now();
  const out: ContextRecord[] = [];
  // Chunked to stay under SQLite's bound-parameter limit on a large cascade.
  for (let i = 0; i < sourceContextIds.length; i += 500) {
    const chunk = sourceContextIds.slice(i, i + 500);
    const sql = `SELECT * FROM contexts WHERE ${CONTEXT_PROJECTION_SOURCE_EXPR} IN (${chunk
      .map(() => "?")
      .join(", ")}) AND ${ACTIVE_CONTEXT_SQL} ORDER BY created_at DESC`;
    const rows = getDb()
      .prepare(sql)
      .all(...chunk, now, now) as ContextRow[];
    out.push(...rows.map((row) => rowToContext(row)));
  }
  return out;
}

export function dbTouchContext(contextId: string, lastUsedAt = Date.now()): void {
  const s = getStatements();
  s.touchContext.run(lastUsedAt, contextId);
}

/** Renew only a still-live host-owned turn lease; never revive a stale credential. */
export function dbRenewActiveContext(
  contextId: string,
  expectedExpiresAt: number | null | undefined,
  ttlMs: number,
  now = Date.now(),
): ContextRecord | null {
  if (!expectedExpiresAt || expectedExpiresAt <= now) return null;
  const result = getDb()
    .prepare(`
    UPDATE contexts SET expires_at = ?
    WHERE context_id = ? AND kind = 'turn-runtime' AND expires_at = ? AND expires_at > ?
      AND (revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?)
        AND json_extract(metadata_json, '$.authorityMode') = 'agent-identity'
        AND json_extract(metadata_json, '$.parentContextId') IS NULL
        AND json_extract(metadata_json, '$.bridgeTurnId') IS NULL
  `)
    .run(now + ttlMs, contextId, expectedExpiresAt, now, now);
  return result.changes > 0 ? dbGetContext(contextId) : null;
}

/**
 * Renew the Console control credential while it is live: compare-and-set on its current expiry, never reviving a
 * revoked or expired one, and only for that kind.
 */
export function dbRenewConsoleControlContext(
  contextId: string,
  expectedExpiresAt: number | null | undefined,
  ttlMs: number,
  now = Date.now(),
): ContextRecord | null {
  if (!expectedExpiresAt || expectedExpiresAt <= now) return null;
  const result = getDb()
    .prepare(`
    UPDATE contexts SET expires_at = ?
    WHERE context_id = ? AND kind = 'console-control' AND expires_at = ? AND expires_at > ?
      AND (revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?)
  `)
    .run(now + ttlMs, contextId, expectedExpiresAt, now, now);
  return result.changes > 0 ? dbGetContext(contextId) : null;
}

export function dbUpdateContextRuntimeState(
  contextId: string,
  input: {
    sessionName?: string;
    source?: ContextSource;
    metadata?: Record<string, unknown>;
  },
  lastUsedAt = Date.now(),
): ContextRecord {
  if (!dbGetContext(contextId)) {
    throw new Error(`Context not found: ${contextId}`);
  }
  const source = input.source === undefined ? undefined : ContextSourceSchema.parse(input.source);
  const metadata = input.metadata === undefined ? undefined : z.record(z.string(), z.unknown()).parse(input.metadata);
  const s = getStatements();
  s.updateContextRuntimeState.run(
    input.sessionName ?? null,
    source ? JSON.stringify(source) : null,
    metadata ? JSON.stringify(metadata) : null,
    lastUsedAt,
    contextId,
  );
  return dbGetContext(contextId)!;
}

/** Update authority metadata without changing provenance or last-use timestamps. */
export function dbUpdateContextMetadata(contextId: string, metadata: Record<string, unknown>): void {
  const parsed = z.record(z.string(), z.unknown()).parse(metadata);
  const result = getDb()
    .prepare("UPDATE contexts SET metadata_json = ? WHERE context_id = ?")
    .run(JSON.stringify(parsed), contextId);
  if (result.changes === 0) throw new Error(`Context not found: ${contextId}`);
}

export interface RevokeContextOptions {
  revokedAt?: number;
  cascade?: boolean;
  reason?: string;
}

export interface RevokeContextResult {
  context: ContextRecord;
  cascaded: ContextRecord[];
  revokedAt: number;
}

/**
 * Revoke a context. By default cascades to all descendants (children whose
 * `metadata.parentContextId` chains back to this context) within one
 * transaction; the same `revokedAt` timestamp is applied to every record.
 *
 * Pass `cascade: false` only when rotating a parent without invalidating
 * already-issued workers. The CLI surface should require an opt-in flag and
 * emit a warning before calling this with cascade disabled.
 */
export function dbRevokeContextCascade(contextId: string, options: RevokeContextOptions = {}): RevokeContextResult {
  const root = dbGetContext(contextId);
  if (!root) {
    throw new Error(`Context not found: ${contextId}`);
  }
  const revokedAt = options.revokedAt ?? Date.now();
  const cascade = options.cascade !== false;
  const s = getStatements();

  const targets: ContextRecord[] = [root];
  if (cascade) {
    // Walk the lineage one level at a time through idx_contexts_parent: loading
    // the whole table here stalled the event loop on every turn end (04/12).
    const visited = new Set<string>([root.contextId]);
    const queue: string[] = [root.contextId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = (s.listChildContexts.all(current) as ContextRow[]).map((row) => rowToContext(row));
      for (const child of children) {
        if (visited.has(child.contextId)) continue;
        visited.add(child.contextId);
        targets.push(child);
        queue.push(child.contextId);
      }
    }
  }

  const db = getDb();
  const reasonNote = options.reason?.trim() || "context_revoked";
  const reasonKey = "revocationReason";
  const cascadeKey = "cascadedFrom";
  const cascadeFlagKey = "revokedViaCascade";
  const cascadeRootKey = "cascadeRootContextId";

  const applyRevocation = (database: Database) => {
    for (const target of targets) {
      // Skip if already revoked at the same or earlier timestamp (idempotency).
      if (target.revokedAt && target.revokedAt <= revokedAt) {
        // Still update metadata if a reason or cascade flag should be set.
      }
      const metadata: Record<string, unknown> = {
        ...(target.metadata ?? {}),
      };
      // Terminal cleanup must never turn an explicit withdrawal back into a
      // benign completion and thereby revive already queued human work.
      if (
        !target.revokedAt ||
        isHandoffPreservingRevocation(metadata[reasonKey]) ||
        !isHandoffPreservingRevocation(reasonNote)
      ) {
        metadata[reasonKey] = reasonNote;
      }
      if (target.contextId !== root.contextId) {
        metadata[cascadeFlagKey] = true;
        metadata[cascadeRootKey] = root.contextId;
        const chain = Array.isArray(metadata[cascadeKey]) ? (metadata[cascadeKey] as unknown[]) : [];
        if (!chain.includes(root.contextId)) {
          chain.push(root.contextId);
        }
        metadata[cascadeKey] = chain;
      }

      database
        .prepare(`UPDATE contexts SET revoked_at = ?, metadata_json = ? WHERE context_id = ?`)
        .run(revokedAt, JSON.stringify(metadata), target.contextId);
    }
  };
  // Permission-profile updates compose this cascade with the definition write.
  if (db.inTransaction) applyRevocation(db);
  else executeWrite(db, applyRevocation, { label: "router:revokeContextCascade" });

  const finalRoot = dbGetContext(contextId)!;
  const cascaded: ContextRecord[] = [];
  for (const target of targets) {
    if (target.contextId === root.contextId) continue;
    const refreshed = dbGetContext(target.contextId);
    if (refreshed) cascaded.push(refreshed);
  }
  return { context: finalRoot, cascaded, revokedAt };
}

export function dbRevokeContext(contextId: string, revokedAt = Date.now()): ContextRecord {
  const result = dbRevokeContextCascade(contextId, {
    revokedAt,
    cascade: false,
  });
  return result.context;
}

export function dbUpdateContextCapabilities(contextId: string, capabilities: ContextCapability[]): ContextRecord {
  const s = getStatements();
  if (!dbGetContext(contextId)) {
    throw new Error(`Context not found: ${contextId}`);
  }
  const validated = z.array(ContextCapabilitySchema).parse(capabilities);
  s.updateContextCapabilities.run(JSON.stringify(validated), Date.now(), contextId);
  return dbGetContext(contextId)!;
}

export function dbDeleteContext(contextId: string): boolean {
  const s = getStatements();
  s.deleteContext.run(contextId);
  return getDbChanges() > 0;
}

export interface PruneContextsResult {
  matched: number;
  pruned: number;
}

/**
 * Compact the context store by deleting inactive (revoked or expired) runtime
 * contexts older than the retention cutoff. Active contexts are never removed,
 * so pruning cannot drop live authority. Timestamps are epoch milliseconds.
 */
export function dbPruneContexts(options: { apply?: boolean; olderThanMs?: number } = {}): PruneContextsResult {
  const db = getDb();
  const now = Date.now();
  const cutoff = options.olderThanMs != null ? now - Math.max(0, options.olderThanMs) : now;
  // A revoked row stays until it also expires: a running turn may still hold a
  // cached copy without revokedAt, and the stored row is what tells it apart
  // (see isRuntimeContextLive).
  const where = `
    created_at <= ?
    AND (
      (revoked_at IS NOT NULL AND revoked_at != 0 AND revoked_at <= ? AND (expires_at IS NULL OR expires_at = 0))
      OR (expires_at IS NOT NULL AND expires_at != 0 AND expires_at <= ?)
    )
  `;
  const params = [cutoff, now, now];
  const matched =
    (db.prepare(`SELECT COUNT(*) AS c FROM contexts WHERE ${where}`).get(...params) as { c?: number } | undefined)?.c ??
    0;

  if (options.apply === true) {
    db.prepare(`DELETE FROM contexts WHERE ${where}`).run(...params);
    return { matched, pruned: getDbChanges() };
  }

  return { matched, pruned: 0 };
}

// ============================================================================
// Convenience Getters
// ============================================================================

/**
 * Get default agent ID
 */
export function getDefaultAgentId(): string {
  return dbGetSetting("defaultAgent") ?? "main";
}

/**
 * Get default DM scope
 */
export function getDefaultDmScope(): DmScope {
  const value = dbGetSetting("defaultDmScope");
  if (value === null) {
    return "per-peer";
  }
  const parsed = DmScopeSchema.safeParse(value);
  return parsed.success ? parsed.data : "per-peer";
}

/**
 * Get default timezone for cron jobs
 */
export function getDefaultTimezone(): string | undefined {
  return dbGetSetting("defaultTimezone") ?? undefined;
}

/**
 * Get the first registered instance name.
 */
export function getFirstAccountName(): string | undefined {
  const instances = dbListInstances();
  return instances.find((instance) => instance.enabled !== false)?.name;
}

/**
 * Get the instance name explicitly mapped to a specific agent.
 *
 * Returns `undefined` when no enabled instance is mapped to the agent.
 * Previously this fell back to "first enabled instance", which silently
 * picked an unrelated account in multi-account setups and caused outbound
 * deliveries to fail with "chat not found". Callers that genuinely want a
 * best-effort guess must opt in explicitly.
 */
export function getAccountForAgent(agentId: string): string | undefined {
  const instances = dbListInstances();
  return instances.find((instance) => instance.enabled !== false && instance.agent === agentId)?.name;
}

/**
 * Whether to announce compaction start/end to the active session's channel.
 * Setting value: "true" or "false" (default: "false").
 * Compaction itself still runs; this only controls the user-facing chat notices.
 */
export function getAnnounceCompaction(): boolean {
  return dbGetSetting("announceCompaction") === "true";
}

// ============================================================================
// Database Management
// ============================================================================

/** Fixed membership from persisted ownership, never a session-name prefix. UNION also closes cycles. */
export function dbListWorkSessionTree(root: string): string[] {
  return (
    getDb()
      .query(`WITH RECURSIVE edges(parent,child) AS (
      SELECT parent_session_key,child_session_key FROM slack_thread_lifecycle WHERE status IN ('open','starting','root_delivered','queued')
      UNION ALL SELECT initiator_session_key,child_session_key FROM slack_thread_lifecycle
        WHERE status IN ('open','starting','root_delivered','queued') AND initiator_session_key IS NOT NULL
      UNION ALL SELECT parent_session_key,child_session_key FROM automation_child_runs WHERE status='open'
      UNION ALL SELECT parent_session_key,child_session_key FROM session_handoffs WHERE status='open'
      UNION ALL SELECT parent_key,executor_key FROM work_task_edges e WHERE dedicated=1
        AND NOT EXISTS (SELECT 1 FROM work_task_edges x WHERE x.executor_key=e.executor_key
          AND x.assignment_id<>e.assignment_id)
    ), tree(k) AS (
      SELECT ? UNION SELECT child FROM edges JOIN tree ON parent=k WHERE child IS NOT NULL
    ) SELECT k FROM tree`)
      .all(root) as { k: string }[]
  ).map((row) => row.k);
}

/** Close the database connection. */
export function closeRouterDb(): void {
  if (routerDbState.db !== null) {
    routerDbState.db.close();
    routerDbState.db = null;
    routerDbState.stmts = null;
    routerDbState.dbPath = null;
  }
}

/**
 * Get the shared database connection (for sessions.ts)
 */
export { getDb, getDbChanges };

/**
 * Get the database path
 */
export function getRaviDbPath(): string {
  return resolveDbPath();
}

/**
 * Get the ravi directory
 */
export function getRaviDir(): string {
  return getRaviStateDir();
}

// ============================================================================
// Matrix Accounts (all Matrix users - both regular users and agents)
// ============================================================================

function rowToMatrixAccount(row: MatrixAccountRow): MatrixAccount {
  const result: MatrixAccount = {
    username: row.username,
    userId: row.user_id,
    homeserver: row.homeserver,
    accessToken: row.access_token,
    createdAt: row.created_at,
  };
  if (row.device_id) result.deviceId = row.device_id;
  if (row.last_used_at) result.lastUsedAt = row.last_used_at;
  return result;
}

/**
 * Add or update a Matrix account
 */
export function dbUpsertMatrixAccount(account: Omit<MatrixAccount, "createdAt" | "lastUsedAt">): MatrixAccount {
  const s = getStatements();
  const existing = s.getMatrixAccount.get(account.username) as MatrixAccountRow | undefined;
  const now = Date.now();

  s.upsertMatrixAccount.run(
    account.username,
    account.userId,
    account.homeserver,
    account.accessToken,
    account.deviceId ?? null,
    existing?.created_at ?? now,
    now,
  );

  log.info("Upserted matrix account", {
    username: account.username,
    userId: account.userId,
  });
  return dbGetMatrixAccount(account.username)!;
}

/**
 * Get a Matrix account by username
 */
export function dbGetMatrixAccount(username: string): MatrixAccount | null {
  const s = getStatements();
  const row = s.getMatrixAccount.get(username) as MatrixAccountRow | undefined;
  return row ? rowToMatrixAccount(row) : null;
}

/**
 * List all Matrix accounts
 */
export function dbListMatrixAccounts(): MatrixAccount[] {
  const s = getStatements();
  const rows = s.listMatrixAccounts.all() as MatrixAccountRow[];
  return rows.map(rowToMatrixAccount);
}

/**
 * Delete a Matrix account
 */
export function dbDeleteMatrixAccount(username: string): boolean {
  // Check if any agent references this account
  const agents = dbListAgents();
  const referencingAgent = agents.find((a) => a.matrixAccount === username);
  if (referencingAgent) {
    throw new Error(`Cannot delete: account is used by agent "${referencingAgent.id}"`);
  }

  const s = getStatements();
  s.deleteMatrixAccount.run(username);
  if (getDbChanges() > 0) {
    log.info("Deleted matrix account", { username });
    return true;
  }
  return false;
}

/**
 * Touch a Matrix account (update last_used_at)
 */
export function dbTouchMatrixAccount(username: string): void {
  const s = getStatements();
  s.touchMatrixAccount.run(Date.now(), username);
}

/**
 * Get Matrix account for an agent
 */
export function dbGetAgentMatrixAccount(agentId: string): MatrixAccount | null {
  const agent = dbGetAgent(agentId);
  if (!agent?.matrixAccount) return null;
  return dbGetMatrixAccount(agent.matrixAccount);
}

// ============================================================================
// Message Metadata (transcriptions + media paths for reply reinjection)
// ============================================================================

export interface MessageMetadata {
  messageId: string;
  chatId: string;
  canonicalChatId?: string;
  actorType?: "contact" | "agent" | "system" | "unknown" | string;
  contactId?: string;
  agentId?: string;
  platformIdentityId?: string;
  rawSenderId?: string;
  normalizedSenderId?: string;
  identityConfidence?: number;
  identityProvenance?: Record<string, unknown>;
  transcription?: string;
  mediaPath?: string;
  mediaType?: string;
  createdAt: number;
}

interface MessageMetadataRow {
  message_id: string;
  chat_id: string;
  canonical_chat_id: string | null;
  actor_type: string | null;
  contact_id: string | null;
  agent_id: string | null;
  platform_identity_id: string | null;
  raw_sender_id: string | null;
  normalized_sender_id: string | null;
  identity_confidence: number | null;
  identity_provenance_json: string | null;
  transcription: string | null;
  media_path: string | null;
  media_type: string | null;
  created_at: number;
}

export interface MessageMetadataPage extends ListPage<MessageMetadata> {
  contactId: string;
}

function rowToMessageMetadata(row: MessageMetadataRow): MessageMetadata {
  return {
    messageId: row.message_id,
    chatId: row.chat_id,
    canonicalChatId: row.canonical_chat_id ?? undefined,
    actorType: row.actor_type ?? undefined,
    contactId: row.contact_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    platformIdentityId: row.platform_identity_id ?? undefined,
    rawSenderId: row.raw_sender_id ?? undefined,
    normalizedSenderId: row.normalized_sender_id ?? undefined,
    identityConfidence: row.identity_confidence ?? undefined,
    identityProvenance: parseJsonRecord(row.identity_provenance_json),
    transcription: row.transcription ?? undefined,
    mediaPath: row.media_path ?? undefined,
    mediaType: row.media_type ?? undefined,
    createdAt: row.created_at,
  };
}

/**
 * Store message metadata (transcription/media path).
 * Upserts — safe to call multiple times for the same message.
 */
export function dbSaveMessageMeta(
  messageId: string,
  chatId: string,
  opts: {
    canonicalChatId?: string;
    actorType?: string;
    contactId?: string;
    agentId?: string;
    platformIdentityId?: string;
    rawSenderId?: string;
    normalizedSenderId?: string;
    identityConfidence?: number;
    identityProvenance?: Record<string, unknown>;
    transcription?: string;
    mediaPath?: string;
    mediaType?: string;
  },
): void {
  const s = getStatements();
  s.upsertMessageMeta.run(
    messageId,
    chatId,
    opts.canonicalChatId ?? null,
    opts.actorType ?? null,
    opts.contactId ?? null,
    opts.agentId ?? null,
    opts.platformIdentityId ?? null,
    opts.rawSenderId ?? null,
    opts.normalizedSenderId ?? null,
    opts.identityConfidence ?? null,
    cleanJsonRecord(opts.identityProvenance),
    opts.transcription ?? null,
    opts.mediaPath ?? null,
    opts.mediaType ?? null,
    Date.now(),
  );
}

/**
 * Get message metadata by message ID.
 */
export function dbGetMessageMeta(messageId: string): MessageMetadata | null {
  const s = getStatements();
  const row = s.getMessageMeta.get(messageId) as MessageMetadataRow | null;
  return row ? rowToMessageMetadata(row) : null;
}

export function dbListMessageMetaByChatId(chatId: string, limit = 50): MessageMetadata[] {
  const s = getStatements();
  const rows = s.listMessageMetaByChatId.all(chatId, limit) as MessageMetadataRow[];
  return rows.reverse().map(rowToMessageMetadata);
}

export function dbListMessageMetaByContactId(
  contactId: string,
  options: {
    limit?: number | string | null;
    offset?: number | string | null;
  } = {},
): MessageMetadataPage {
  const { limit, offset } = normalizeLimitOffsetPage(options, {
    defaultLimit: 50,
    maxLimit: 500,
  });
  const db = getDb();
  const total =
    (
      db.prepare("SELECT COUNT(*) AS total FROM message_metadata WHERE contact_id = ?").get(contactId) as
        | { total: number }
        | undefined
    )?.total ?? 0;
  const rows = db
    .prepare("SELECT * FROM message_metadata WHERE contact_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?")
    .all(contactId, limit, offset) as MessageMetadataRow[];
  return {
    contactId,
    total,
    limit,
    offset,
    items: rows.map(rowToMessageMetadata),
  };
}

const MESSAGE_META_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SESSION_EVENTS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days — daily rollup preserves aggregate metrics
const SESSION_TRACE_BLOBS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days — keep blob TTL aligned with events
const AUDIT_LOG_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const COST_EVENTS_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

/** Rows deleted per TTL write. Sized so one batch stays well under the 30s crash-recovery boot lease. */
export const TTL_PRUNE_BATCH_SIZE = 2_000;
const TTL_PRUNE_BATCH_SIZE_MIN = 1;
const TTL_PRUNE_BATCH_SIZE_MAX = 50_000;

export interface DbPruneResult {
  messageMetadata: number;
  sessionEvents: number;
  sessionTraceBlobs: number;
  auditLog: number;
  costEvents: number;
  expiredSessions: number;
  vacuumed: boolean;
  vacuumedBytesReclaimed?: number;
  walCheckpointed: boolean;
  /** Set when `maxRows` stopped the deletes before every expired row was gone. */
  limitReached?: boolean;
}

export interface DbPruneBatchInfo {
  table: string;
  deleted: number;
  totalForTable: number;
}

export interface DbPruneOptions {
  vacuum?: boolean;
  dryRun?: boolean;
  walCheckpoint?: boolean;
  now?: number;
  /** Override the default `TTL_PRUNE_BATCH_SIZE` (tests / operator tuning). */
  batchSize?: number;
  /**
   * Yield to the event loop after each full batch so crash-recovery heartbeats
   * can run. Default yields via `setImmediate`. Pass `false` to keep the loop
   * tight (CLI), or a function to observe/inject the yield.
   */
  yieldBetweenBatches?: boolean | (() => Promise<void> | void);
  /** Called after every DELETE batch, including the final short/empty one. */
  onBatch?: (info: DbPruneBatchInfo) => void;
  /**
   * Delete at most this many rows in total, across every table (an approved
   * prune's ceiling). Unset: no limit.
   */
  maxRows?: number;
}

type TtlPruneResultKey = keyof Pick<
  DbPruneResult,
  "messageMetadata" | "sessionEvents" | "sessionTraceBlobs" | "auditLog" | "costEvents" | "expiredSessions"
>;

interface TtlPruneTableSpec {
  resultKey: TtlPruneResultKey;
  table: string;
  whereSql: string;
  threshold: number;
}

function ttlPruneTableSpecs(now: number): TtlPruneTableSpec[] {
  return [
    {
      resultKey: "messageMetadata",
      table: "message_metadata",
      whereSql: "created_at < ?",
      threshold: now - MESSAGE_META_TTL_MS,
    },
    {
      resultKey: "sessionEvents",
      table: "session_events",
      whereSql: "timestamp < ?",
      threshold: now - SESSION_EVENTS_TTL_MS,
    },
    {
      resultKey: "sessionTraceBlobs",
      table: "session_trace_blobs",
      whereSql: "created_at < ?",
      threshold: now - SESSION_TRACE_BLOBS_TTL_MS,
    },
    { resultKey: "auditLog", table: "audit_log", whereSql: "ts < ?", threshold: now - AUDIT_LOG_TTL_MS },
    {
      resultKey: "costEvents",
      table: "cost_events",
      whereSql: "created_at < ?",
      threshold: now - COST_EVENTS_TTL_MS,
    },
    {
      resultKey: "expiredSessions",
      table: "sessions",
      whereSql: "ephemeral = 1 AND expires_at IS NOT NULL AND expires_at <= ?",
      threshold: now,
    },
  ];
}

function resolveTtlPruneBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined) return TTL_PRUNE_BATCH_SIZE;
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < TTL_PRUNE_BATCH_SIZE_MIN ||
    batchSize > TTL_PRUNE_BATCH_SIZE_MAX
  ) {
    throw new Error(`batchSize must be an integer between ${TTL_PRUNE_BATCH_SIZE_MIN} and ${TTL_PRUNE_BATCH_SIZE_MAX}`);
  }
  return batchSize;
}

function resolveTtlPruneYield(
  yieldBetweenBatches: DbPruneOptions["yieldBetweenBatches"],
): (() => Promise<void> | void) | null {
  if (yieldBetweenBatches === false) return null;
  if (typeof yieldBetweenBatches === "function") return yieldBetweenBatches;
  return yieldToEventLoop;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function buildTtlPruneDeleteSql(table: string, whereSql: string): string {
  return `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${whereSql} LIMIT ?)`;
}

async function deleteExpiredRowsInBatches(
  db: Database,
  spec: TtlPruneTableSpec,
  batchSize: number,
  onBatch: DbPruneOptions["onBatch"],
  yieldBetweenBatches: (() => Promise<void> | void) | null,
  budget: { remaining: number } = { remaining: Number.POSITIVE_INFINITY },
): Promise<number> {
  const stmt = db.prepare(buildTtlPruneDeleteSql(spec.table, spec.whereSql));
  let total = 0;
  let batchIndex = 0;
  while (budget.remaining > 0) {
    const limit = Math.min(batchSize, budget.remaining);
    const deleted = executeWrite(db, () => Number(stmt.run(spec.threshold, limit).changes ?? 0), {
      label: `ttl-prune:${spec.table}`,
    });
    budget.remaining -= deleted;
    total += deleted;
    batchIndex += 1;
    onBatch?.({ table: spec.table, deleted, totalForTable: total });
    if (batchIndex === 1 || batchIndex % 25 === 0) {
      log.debug("TTL prune batch", { table: spec.table, batchIndex, deleted, total });
    }
    if (deleted < limit) break;
    if (yieldBetweenBatches) {
      await yieldBetweenBatches();
    }
  }
  return total;
}

const CHANNEL_SENT_MESSAGE_TTL_MS = MESSAGE_META_TTL_MS;

/**
 * Records the provider id of a message Ravi sent through a channel account. Only send paths call this: an inbound copy
 * of the same message (an echo, a sibling account receiving it) never writes here, so the row stays proof of who wrote
 * it. The first send wins; rows older than 7 days are pruned on the same write.
 */
export function dbRecordChannelSentMessage(input: {
  providerMessageId: string;
  instanceId: string;
  /** Unknown to the Omni sender; informational only, the proof is the provider id. */
  channel?: string | null;
  agentId?: string | null;
  sentAt?: number;
}): void {
  const providerMessageId = input.providerMessageId.trim();
  if (!providerMessageId) return;
  const sentAt = input.sentAt ?? Date.now();
  const database = getDb();
  database
    .prepare(
      `INSERT INTO channel_sent_messages (provider_message_id, channel, instance_id, agent_id, sent_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_message_id) DO NOTHING`,
    )
    .run(
      providerMessageId,
      normalizeChannelId(input.channel),
      input.instanceId.trim(),
      input.agentId?.trim() || null,
      sentAt,
    );
  database.prepare("DELETE FROM channel_sent_messages WHERE sent_at < ?").run(sentAt - CHANNEL_SENT_MESSAGE_TTL_MS);
}

/** True when Ravi itself sent a message with this provider id, through any of its accounts (see the record above). */
export function dbWasMessageSentByRavi(providerMessageId: string): boolean {
  const id = providerMessageId.trim();
  if (!id) return false;
  const row = getDb()
    .prepare("SELECT 1 AS found FROM channel_sent_messages WHERE provider_message_id = ? LIMIT 1")
    .get(id) as { found: number } | null;
  // bun:sqlite answers a missing row with null, not undefined.
  return row !== null && row !== undefined;
}

/**
 * Delete message metadata older than 7 days.
 * Returns number of rows deleted.
 */
export function dbCleanupMessageMeta(): number {
  const s = getStatements();
  s.cleanupMessageMeta.run(Date.now() - MESSAGE_META_TTL_MS);
  return getDbChanges();
}

/**
 * Hard-delete ephemeral sessions that have already expired.
 * Safe to call at any time — idempotent, only removes rows with expires_at <= now.
 * Returns number of rows deleted.
 */
export function dbCleanupExpiredSessions(): number {
  const s = getStatements();
  s.cleanupExpiredSessions.run(Date.now());
  return getDbChanges();
}

/**
 * Prune stale rows from large tables.
 *
 * In dry-run mode, returns the row counts that WOULD be deleted (no writes).
 *
 * In live mode, deletes run in bounded `LIMIT` batches. Each batch is its own
 * `BEGIN IMMEDIATE` write so a large backlog cannot hold one multi-minute lock.
 * The default path yields to the event loop between full batches so crash-recovery
 * heartbeats can renew the boot lease. After pruning, optionally runs
 * `PRAGMA wal_checkpoint(PASSIVE)` and `VACUUM`.
 */
export async function dbPruneStaleRows(options: DbPruneOptions = {}): Promise<DbPruneResult> {
  const db = getDb();
  const now = options.now ?? Date.now();
  const specs = ttlPruneTableSpecs(now);
  const result: DbPruneResult = {
    messageMetadata: 0,
    sessionEvents: 0,
    sessionTraceBlobs: 0,
    auditLog: 0,
    costEvents: 0,
    expiredSessions: 0,
    vacuumed: false,
    walCheckpointed: false,
  };

  if (options.dryRun) {
    const count = (sql: string, threshold: number): number =>
      Number((db.prepare(sql).get(threshold) as { c: number }).c ?? 0);
    // The local TTL is a hard retention boundary. An optional cloud-export
    // cursor must not pin an unbounded local backlog when export is disabled,
    // unlinked, or stale. The exporter already tolerates gaps and resumes from
    // the first surviving id above its cursor.
    for (const spec of specs) {
      result[spec.resultKey] = count(`SELECT COUNT(*) AS c FROM ${spec.table} WHERE ${spec.whereSql}`, spec.threshold);
    }
    return result;
  }

  const batchSize = resolveTtlPruneBatchSize(options.batchSize);
  const yieldBetweenBatches = resolveTtlPruneYield(options.yieldBetweenBatches);
  const budget = { remaining: options.maxRows ?? Number.POSITIVE_INFINITY };
  for (const spec of specs) {
    result[spec.resultKey] = await deleteExpiredRowsInBatches(
      db,
      spec,
      batchSize,
      options.onBatch,
      yieldBetweenBatches,
      budget,
    );
  }
  if (options.maxRows !== undefined && budget.remaining <= 0) result.limitReached = true;

  if (options.walCheckpoint) {
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    result.walCheckpointed = true;
  }

  if (options.vacuum) {
    const before = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
    const pageSize = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
    db.exec("VACUUM");
    const after = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
    result.vacuumed = true;
    result.vacuumedBytesReclaimed = Math.max(0, (before - after) * pageSize);
  }

  return result;
}

// ============================================================================
// Audit Log
// ============================================================================

export interface AuditEntry {
  id: number;
  action: string;
  entity: string;
  entityId: string;
  oldValue: unknown | null;
  actor: string;
  ts: number;
}

// ============================================================================
// Cost Events
// ============================================================================

export interface CostEvent {
  id: number;
  sessionKey: string;
  agentId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  inputCostUsd: number;
  outputCostUsd: number;
  cacheCostUsd: number;
  totalCostUsd: number;
  pricingStatus?: string | null;
  pricingSource?: string | null;
  pricingSourceUrl?: string | null;
  pricingSourceVersion?: string | null;
  pricingFetchedAt?: number | null;
  pricingModel?: string | null;
  pricingError?: string | null;
  createdAt: number;
}

/**
 * Insert a cost event for a single turn.
 */
export function dbInsertCostEvent(event: Omit<CostEvent, "id">): void {
  const s = getStatements();
  s.insertCostEvent.run(
    event.sessionKey,
    event.agentId,
    event.model,
    event.inputTokens,
    event.outputTokens,
    event.cacheReadTokens,
    event.cacheCreationTokens,
    event.inputCostUsd,
    event.outputCostUsd,
    event.cacheCostUsd,
    event.totalCostUsd,
    event.pricingStatus ?? "legacy",
    event.pricingSource ?? null,
    event.pricingSourceUrl ?? null,
    event.pricingSourceVersion ?? null,
    event.pricingFetchedAt ?? null,
    event.pricingModel ?? null,
    event.pricingError ?? null,
    event.createdAt,
  );
}

interface CostSummaryRow {
  total_cost: number;
  total_input: number;
  total_output: number;
  total_cache_read: number;
  total_cache_creation: number;
  turns: number;
}

interface AgentCostRow extends CostSummaryRow {
  agent_id: string;
  model: string;
}

interface SessionCostRow extends CostSummaryRow {
  session_key: string;
}

export interface CostPricingCoverageRow {
  pricing_status: string;
  model: string;
  pricing_model: string | null;
  pricing_source: string | null;
  events: number;
  total_cost: number;
  total_input: number;
  total_output: number;
  total_cache_read: number;
  total_cache_creation: number;
  last_created_at: number | null;
}

export interface CostEventPricingRecomputeRow {
  id: number;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  pricing_status: string;
  created_at: number;
}

export interface CostEventPricingUpdate {
  id: number;
  inputCostUsd: number;
  outputCostUsd: number;
  cacheCostUsd: number;
  totalCostUsd: number;
  pricingStatus: string;
  pricingSource?: string | null;
  pricingSourceUrl?: string | null;
  pricingSourceVersion?: string | null;
  pricingFetchedAt?: number | null;
  pricingModel?: string | null;
  pricingError?: string | null;
}

/**
 * Get total cost summary for a time range.
 */
export function dbGetCostSummary(sinceMs: number): CostSummaryRow {
  const db = getDb();
  return db
    .prepare(
      `SELECT
        COALESCE(SUM(total_cost_usd), 0) as total_cost,
        COALESCE(SUM(input_tokens), 0) as total_input,
        COALESCE(SUM(output_tokens), 0) as total_output,
        COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
        COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
        COUNT(*) as turns
      FROM cost_events WHERE created_at >= ?`,
    )
    .get(sinceMs) as CostSummaryRow;
}

/**
 * Get cost breakdown by agent for a time range.
 */
export function dbGetCostByAgent(sinceMs: number): AgentCostRow[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT
      agent_id,
      model,
      COALESCE(SUM(total_cost_usd), 0) as total_cost,
      COALESCE(SUM(input_tokens), 0) as total_input,
      COALESCE(SUM(output_tokens), 0) as total_output,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
      COUNT(*) as turns
    FROM cost_events WHERE created_at >= ?
    GROUP BY agent_id, model
    ORDER BY total_cost DESC`,
    )
    .all(sinceMs) as AgentCostRow[];
}

/**
 * Get cost for a specific agent in a time range.
 */
export function dbGetCostForAgent(agentId: string, sinceMs: number): CostSummaryRow {
  const db = getDb();
  return db
    .prepare(
      `SELECT
        COALESCE(SUM(total_cost_usd), 0) as total_cost,
        COALESCE(SUM(input_tokens), 0) as total_input,
        COALESCE(SUM(output_tokens), 0) as total_output,
        COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
        COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
        COUNT(*) as turns
      FROM cost_events WHERE agent_id = ? AND created_at >= ?`,
    )
    .get(agentId, sinceMs) as CostSummaryRow;
}

/**
 * Get cost for a specific session.
 */
export function dbGetCostForSession(sessionKey: string): CostSummaryRow {
  const db = getDb();
  return db
    .prepare(
      `SELECT
        COALESCE(SUM(total_cost_usd), 0) as total_cost,
        COALESCE(SUM(input_tokens), 0) as total_input,
        COALESCE(SUM(output_tokens), 0) as total_output,
        COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
        COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
        COUNT(*) as turns
      FROM cost_events WHERE session_key = ?`,
    )
    .get(sessionKey) as CostSummaryRow;
}

/**
 * Get top N most expensive sessions in a time range.
 */
export function dbGetTopSessions(sinceMs: number, limit = 10): SessionCostRow[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT
      session_key,
      COALESCE(SUM(total_cost_usd), 0) as total_cost,
      COALESCE(SUM(input_tokens), 0) as total_input,
      COALESCE(SUM(output_tokens), 0) as total_output,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
      COUNT(*) as turns
    FROM cost_events WHERE created_at >= ?
    GROUP BY session_key
    ORDER BY total_cost DESC
    LIMIT ?`,
    )
    .all(sinceMs, limit) as SessionCostRow[];
}

/**
 * Get cost report for a date range (from, to in ms).
 */
export function dbGetCostReport(fromMs: number, toMs: number): AgentCostRow[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT
      agent_id,
      model,
      COALESCE(SUM(total_cost_usd), 0) as total_cost,
      COALESCE(SUM(input_tokens), 0) as total_input,
      COALESCE(SUM(output_tokens), 0) as total_output,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
      COUNT(*) as turns
    FROM cost_events WHERE created_at >= ? AND created_at < ?
    GROUP BY agent_id, model
    ORDER BY total_cost DESC`,
    )
    .all(fromMs, toMs) as AgentCostRow[];
}

/**
 * Audit pricing coverage for recent cost events.
 */
export function dbGetCostPricingCoverage(sinceMs: number): CostPricingCoverageRow[] {
  const db = getDb();
  return db
    .prepare(
      `WITH coverage AS (
      SELECT
        CASE
          WHEN pricing_status = 'priced' AND pricing_source IS NULL AND pricing_model IS NULL THEN 'legacy'
          ELSE pricing_status
        END as pricing_status,
        model,
        pricing_model,
        pricing_source,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        total_cost_usd,
        created_at
      FROM cost_events
      WHERE created_at >= ?
    )
    SELECT
      pricing_status,
      model,
      pricing_model,
      pricing_source,
      COUNT(*) as events,
      COALESCE(SUM(total_cost_usd), 0) as total_cost,
      COALESCE(SUM(input_tokens), 0) as total_input,
      COALESCE(SUM(output_tokens), 0) as total_output,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COALESCE(SUM(cache_creation_tokens), 0) as total_cache_creation,
      MAX(created_at) as last_created_at
    FROM coverage
    GROUP BY pricing_status, model, pricing_model, pricing_source
    ORDER BY
      CASE pricing_status WHEN 'unpriced' THEN 0 ELSE 1 END,
      events DESC,
      last_created_at DESC`,
    )
    .all(sinceMs) as CostPricingCoverageRow[];
}

export function dbListCostEventsForPricingRecompute(options: {
  sinceMs: number;
  limit: number;
  includePriced?: boolean;
}): CostEventPricingRecomputeRow[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT
        id,
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        pricing_status,
        created_at
      FROM cost_events
      WHERE created_at >= ?
        AND (
          ? = 1
          OR pricing_status IS NULL
          OR pricing_status != 'priced'
          OR (pricing_status = 'priced' AND pricing_source IS NULL AND pricing_model IS NULL)
        )
      ORDER BY created_at ASC
      LIMIT ?`,
    )
    .all(options.sinceMs, options.includePriced ? 1 : 0, options.limit) as CostEventPricingRecomputeRow[];
}

export function dbUpdateCostEventPricing(update: CostEventPricingUpdate): void {
  const db = getDb();
  db.prepare(
    `UPDATE cost_events
      SET input_cost_usd = ?,
        output_cost_usd = ?,
        cache_cost_usd = ?,
        total_cost_usd = ?,
        pricing_status = ?,
        pricing_source = ?,
        pricing_source_url = ?,
        pricing_source_version = ?,
        pricing_fetched_at = ?,
        pricing_model = ?,
        pricing_error = ?
      WHERE id = ?`,
  ).run(
    update.inputCostUsd,
    update.outputCostUsd,
    update.cacheCostUsd,
    update.totalCostUsd,
    update.pricingStatus,
    update.pricingSource ?? null,
    update.pricingSourceUrl ?? null,
    update.pricingSourceVersion ?? null,
    update.pricingFetchedAt ?? null,
    update.pricingModel ?? null,
    update.pricingError ?? null,
    update.id,
  );
}

/**
 * Read recent audit log entries.
 * @param entity  Filter by entity type ("route" | "instance"). Omit for all.
 * @param limit   Max rows to return (default 100).
 */
export function dbListAuditLog(entity?: string, limit = 100): AuditEntry[] {
  const db = getDb();
  const rows = entity
    ? (db
        .prepare("SELECT * FROM audit_log WHERE entity = ? ORDER BY ts DESC, id DESC LIMIT ?")
        .all(entity, limit) as Array<{
        id: number;
        action: string;
        entity: string;
        entity_id: string;
        old_value: string | null;
        actor: string;
        ts: number;
      }>)
    : (db.prepare("SELECT * FROM audit_log ORDER BY ts DESC, id DESC LIMIT ?").all(limit) as Array<{
        id: number;
        action: string;
        entity: string;
        entity_id: string;
        old_value: string | null;
        actor: string;
        ts: number;
      }>);
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id,
    oldValue: r.old_value ? JSON.parse(r.old_value) : null,
    actor: r.actor,
    ts: r.ts,
  }));
}

/**
 * Debounce window per trigger (ms; 0 = fire per event). Existing triggers get 0,
 * so they keep firing exactly as before.
 */
/**
 * The MCP file upload columns (spec mcp, File Uploads): `mcp_calls.files_upload`
 * is 1 when the call declared the files extension, so its task polls declare it
 * too; `mcp_servers.files_catalog_json` is the catalog listed with the files
 * extension declared, what an attachment with uploads on sees;
 * `mcp_servers.catalog_expires_at` is when the listed catalog stops being
 * fresh (the server's `tools/list` ttlMs).
 */
export function migrateMcpFileColumns(database: Database): void {
  ensureColumn(database, "mcp_calls", "files_upload", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "mcp_servers", "files_catalog_json", "TEXT");
  // When the cached tool list stops being fresh (the server's tools/list ttlMs).
  ensureColumn(database, "mcp_servers", "catalog_expires_at", "INTEGER");
}

export function migrateTriggerDebounce(database: Database): void {
  ensureColumn(database, "triggers", "debounce_ms", "INTEGER DEFAULT 0");
}

const LEGACY_TRIGGER_SESSION_CHECK = /\s*CHECK\s*\(\s*session\s+IN\s*\(\s*'main'\s*,\s*'isolated'\s*\)\s*\)/;

/**
 * `triggers.owner_principal`: who a trigger's agent turns act as in Bases.
 * No backfill: a trigger written before owners were recorded stays without
 * one and keeps acting as nobody.
 */
export function migrateTriggerOwner(database: Database): void {
  ensureColumn(database, "triggers", "owner_principal", "TEXT");
}

/**
 * Older databases constrain `triggers.session` to main|isolated, but a trigger
 * session is now any session name (or name template). SQLite cannot drop a
 * CHECK, so rebuild the table from its stored definition (which keeps every
 * column added by later migrations) without it.
 */
export function migrateTriggerSessionCheck(database: Database): void {
  // Same lock-before-inspect rule as ensureChannelOutboundReceiptSchema: a
  // daemon and CLI can initialize the database concurrently.
  database.exec("BEGIN IMMEDIATE");
  try {
    const tableRow = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'triggers'")
      .get() as { sql: string | null } | undefined;
    const sql = tableRow?.sql ?? "";
    if (!LEGACY_TRIGGER_SESSION_CHECK.test(sql)) {
      database.exec("COMMIT");
      return;
    }
    const rebuiltSql = sql
      .replace(LEGACY_TRIGGER_SESSION_CHECK, "")
      .replace(/^CREATE TABLE\s+("?)triggers\1/, "CREATE TABLE triggers_session_migration");
    if (!rebuiltSql.startsWith("CREATE TABLE triggers_session_migration")) {
      throw new Error("Unexpected triggers table definition; cannot migrate session CHECK");
    }
    // DROP TABLE removes the table's indexes; recreate them as they were.
    const indexSqls = (
      database
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'triggers' AND sql IS NOT NULL")
        .all() as Array<{ sql: string }>
    ).map((row) => row.sql);
    database.exec(rebuiltSql);
    database.exec("INSERT INTO triggers_session_migration SELECT * FROM triggers");
    database.exec("DROP TABLE triggers");
    database.exec("ALTER TABLE triggers_session_migration RENAME TO triggers");
    for (const indexSql of indexSqls) database.exec(indexSql);
    database.exec("COMMIT");
    log.info("Dropped the triggers.session main|isolated CHECK; sessions are now names");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled the transaction back.
    }
    throw error;
  }
}

/**
 * Lazily required: the permissions module reaches the CLI context, which
 * imports this module back at load time.
 */
function assertAgentWorkspaceChangeAllowed(op: string): void {
  const { assertNotActorBreakGlassLimited } =
    require("../permissions/user-overlay-automation.js") as typeof import("../permissions/user-overlay-automation.js");
  assertNotActorBreakGlassLimited(op);
}
