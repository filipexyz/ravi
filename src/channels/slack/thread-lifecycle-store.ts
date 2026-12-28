import { THREAD_WORK_ELIGIBLE_SQL } from "./thread-work-eligibility.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { CliExpectedError } from "../../cli/expected-error.js";
import { ContractError } from "../../cli/agent-contract.js";
import { resolveTriggerActivation } from "../../triggers/activation.js";
import { isGhFollowTriggerName } from "../../triggers/follow-trigger-names.js";
import { dbListTriggers } from "../../triggers/triggers-db.js";
import { randomUUID } from "node:crypto";
import { executeWrite } from "../../db/write-retry.js";
import { type ContextCapability, getDb } from "../../router/router-db.js";
import { threadAgentCeilingSnapshot } from "../../permissions/source/thread-agent.js";
import type { SlackThreadRequestIdentity } from "./thread-request-identity.js";

export type SlackThreadLifecycleSource = "action" | "inbound";
export type SlackThreadLifecycleStatus = "queued" | "root_delivered" | "starting" | "open" | "closed" | "failed";

export interface SlackThreadLifecycleRecord {
  requestId: string;
  source: SlackThreadLifecycleSource;
  status: SlackThreadLifecycleStatus;
  parentSessionKey: string;
  parentSessionName: string;
  /** Parent name frozen when the root was accepted; a rename of the parent never changes it. Absent on older rows. */
  rootSessionName?: string;
  initiatorSessionKey?: string;
  initiatorSessionName?: string;
  childSessionKey?: string;
  childSessionName?: string;
  accountId: string;
  instanceId: string;
  platformChatId: string;
  rootCanonicalChatId?: string;
  threadCanonicalChatId?: string;
  providerThreadId?: string;
  canonicalRootMessageId?: string;
  initialPrompt?: string;
  /** Who asked for a programmatic thread, as shown on its root card. */
  requestedBy?: string;
  /** Runtime context of the turn that asked for the thread; its turns never exceed that turn's overlay. */
  initiatorContextId?: string;
  /** Non-Slack direct chat that asked for the thread; its completion returns there. */
  origin?: SlackThreadOrigin;
  modelOverride?: string;
  /** Runtime provider requested for the child, recorded so a delayed materialization keeps it. */
  providerOverride?: string;
  effortOverride?: string;
  thinkingLevel?: string;
  /**
   * `skip` when the thread was asked for with `--clean-context`: the child runs without the
   * workspace's instruction files. Absent means the normal behavior.
   */
  workspaceInstructions?: "skip";
  /**
   * The agent the child runs as (`create-thread --agent`): its workspace, instructions, skills,
   * runtime defaults, identity and permissions, instead of the parent's. Absent: the parent's agent.
   */
  childAgentId?: string;
  /**
   * The chosen agent's grants when the request was checked against the caller: a child materialized later never
   * holds more (a grant added to the agent since refuses the creation).
   */
  childAgentCeiling?: ContextCapability[];
  creationClaimId?: string;
  creationClaimExpiresAt?: number;
  promptPublishedAt?: number;
  closeSequence: number;
  closeResult?: string;
  /** Runtime context of the turn that closed the thread; the parent return never exceeds its overlay. */
  closeContextId?: string;
  closedAt?: number;
  /** When the thread was last reopened. Only a reopen moves it, unlike updatedAt (messages, parent returns). */
  reopenedAt?: number;
  parentReturnRequested: boolean;
  parentEventId?: string;
  parentNotificationClaimId?: string;
  parentNotificationClaimExpiresAt?: number;
  parentNotifiedAt?: number;
  failureReason?: string;
  createdAt: number;
  updatedAt: number;
}

interface SlackThreadLifecycleRow {
  request_id: string;
  source: SlackThreadLifecycleSource;
  status: SlackThreadLifecycleStatus;
  parent_session_key: string;
  parent_session_name: string;
  root_session_name?: string | null;
  initiator_session_key: string | null;
  initiator_session_name: string | null;
  child_session_key: string | null;
  child_session_name: string | null;
  account_id: string;
  instance_id: string;
  platform_chat_id: string;
  root_canonical_chat_id: string | null;
  thread_canonical_chat_id: string | null;
  provider_thread_id: string | null;
  canonical_root_message_id: string | null;
  initial_prompt: string | null;
  requested_by: string | null;
  initiator_context_id: string | null;
  model_override: string | null;
  provider_override: string | null;
  effort_override: string | null;
  thinking_level: string | null;
  workspace_instructions?: string | null;
  child_agent_id?: string | null;
  child_agent_ceiling?: string | null;
  creation_claim_id: string | null;
  creation_claim_expires_at: number | null;
  prompt_published_at: number | null;
  close_sequence: number;
  close_result: string | null;
  close_context_id: string | null;
  reopened_at?: number | null;
  origin_json: string | null;
  closed_at: number | null;
  parent_return_requested: number;
  parent_event_id: string | null;
  parent_notification_claim_id: string | null;
  parent_notification_claim_expires_at: number | null;
  parent_notified_at: number | null;
  failure_reason: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * The non-Slack direct chat that asked for a thread (for example a WhatsApp DM).
 * The thread itself lives in Slack; only its completion goes back here.
 */
export interface SlackThreadOrigin {
  channel: string;
  accountId?: string;
  instanceId?: string;
  chatId: string;
  canonicalChatId?: string;
  sourceMessageId?: string;
}

export interface CreateSlackThreadLifecycleInput {
  requestId?: string;
  parentSessionKey: string;
  parentSessionName: string;
  initiatorSessionKey?: string;
  initiatorSessionName?: string;
  accountId: string;
  instanceId: string;
  platformChatId: string;
  rootCanonicalChatId?: string;
  initialPrompt: string;
  requestedBy?: string;
  initiatorContextId?: string;
  origin?: SlackThreadOrigin;
  modelOverride?: string;
  providerOverride?: string;
  effortOverride?: string;
  thinkingLevel?: string;
  workspaceInstructions?: "skip";
  childAgentId?: string;
  /** A replaced thread's ceiling, carried as is; absent: the agent's grants now (checked just before). */
  childAgentCeiling?: ContextCapability[];
  createdAt?: number;
}

export interface RegisterInboundSlackThreadInput {
  requestId?: string;
  parentSessionKey: string;
  parentSessionName: string;
  childSessionKey: string;
  childSessionName: string;
  accountId: string;
  instanceId: string;
  platformChatId: string;
  rootCanonicalChatId?: string;
  threadCanonicalChatId: string;
  providerThreadId: string;
  seenAt?: number;
}

export interface CloseSlackThreadLifecycleResult {
  record: SlackThreadLifecycleRecord;
  changed: boolean;
  /** The PR follows `handOffFollows` moved to the parent in the transaction that closed the thread. */
  handedOffTriggerIds?: string[];
}

export function createSlackThreadLifecycle(
  input: CreateSlackThreadLifecycleInput,
  stageRoot?: (record: SlackThreadLifecycleRecord) => void,
): SlackThreadLifecycleRecord {
  const requestId = requireText(input.requestId ?? `slack-thread:${randomUUID()}`, "requestId");
  const initialPrompt = requireText(input.initialPrompt, "initialPrompt");
  const now = input.createdAt ?? Date.now();
  executeWrite(
    getDb(),
    (database) => {
      const inserted = runThreadMutation(
        database,
        `
          INSERT INTO slack_thread_lifecycle (
            request_id, source, status, parent_session_key, parent_session_name,
            initiator_session_key, initiator_session_name, account_id, instance_id,
            platform_chat_id, root_canonical_chat_id, initial_prompt, requested_by, model_override,
            provider_override, effort_override, thinking_level, initiator_context_id, origin_json,
            workspace_instructions, child_agent_id, child_agent_ceiling, root_session_name, created_at, updated_at
          )
          VALUES (?, 'action', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(request_id) DO NOTHING
        `,
        requestId,
        requireText(input.parentSessionKey, "parentSessionKey"),
        requireText(input.parentSessionName, "parentSessionName"),
        cleanOptional(input.initiatorSessionKey),
        cleanOptional(input.initiatorSessionName),
        requireText(input.accountId, "accountId"),
        requireText(input.instanceId, "instanceId"),
        requireText(input.platformChatId, "platformChatId"),
        cleanOptional(input.rootCanonicalChatId),
        initialPrompt,
        cleanOptional(input.requestedBy),
        cleanOptional(input.modelOverride),
        cleanOptional(input.providerOverride),
        cleanOptional(input.effortOverride),
        cleanOptional(input.thinkingLevel),
        cleanOptional(input.initiatorContextId),
        serializeSlackThreadOrigin(input.origin),
        input.workspaceInstructions === "skip" ? "skip" : null,
        cleanOptional(input.childAgentId),
        // Taken with the request, right after the caller was checked against the same grants.
        cleanOptional(input.childAgentId)
          ? JSON.stringify(input.childAgentCeiling ?? threadAgentCeilingSnapshot(cleanOptional(input.childAgentId)!))
          : null,
        // The name the root job is staged under. Renames update parent_session_name only, so verification survives them.
        requireText(input.parentSessionName, "parentSessionName"),
        now,
        now,
      );
      if (inserted.changes) stageRoot?.(requireSlackThreadLifecycle(requestId));
    },
    { label: "slack_thread_lifecycle_create" },
  );
  return requireSlackThreadLifecycle(requestId);
}

export function getSlackThreadLifecycle(requestId: string): SlackThreadLifecycleRecord | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_lifecycle WHERE request_id = ?").get(requestId) as
    | SlackThreadLifecycleRow
    | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

/**
 * The thread request this asker already made for this parent with this content at or after `since`, if it is still
 * alive. A request that failed or whose thread was closed is not returned: the caller wants a new one.
 */
export function findRecentSlackThreadRequest(input: {
  parentSessionKey: string;
  initiatorSessionKey: string;
  identity: SlackThreadRequestIdentity;
  since: number;
}): SlackThreadLifecycleRecord | null {
  const identity = input.identity;
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ?
        AND source = 'action'
        AND initiator_session_key = ?
        AND initial_prompt = ?
        AND model_override IS ?
        AND provider_override IS ?
        AND effort_override IS ?
        AND thinking_level IS ?
        AND workspace_instructions IS ?
        AND child_agent_id IS ?
        AND created_at >= ?
        AND status IN ('queued', 'root_delivered', 'starting', 'open')
      ORDER BY created_at DESC
      LIMIT 1
    `,
    )
    .get(
      input.parentSessionKey,
      input.initiatorSessionKey,
      identity.initialPrompt.trim(),
      cleanOptional(identity.modelOverride),
      cleanOptional(identity.providerOverride),
      cleanOptional(identity.effortOverride),
      cleanOptional(identity.thinkingLevel),
      identity.workspaceInstructions === "skip" ? "skip" : null,
      cleanOptional(identity.childAgentId),
      input.since,
    ) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

export function findSlackThreadLifecycleByChildSession(childSessionKey: string): SlackThreadLifecycleRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE child_session_key = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    )
    .get(childSessionKey) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

/** The lifecycle survives session pruning; names must resolve unambiguously. */
export function findSlackThreadLifecycleByChildRef(ref: string, database = getDb()): SlackThreadLifecycleRecord | null {
  const rows = database
    .prepare(`SELECT * FROM slack_thread_lifecycle
      WHERE child_session_key = ? OR child_session_name = ? OR request_id = ? LIMIT 2`)
    .all(ref, ref, ref) as SlackThreadLifecycleRow[];
  return rows.length === 1 ? rowToSlackThreadLifecycle(rows[0]!) : null;
}

export function findSlackThreadLifecycleByProviderThread(input: {
  instanceId: string;
  platformChatId: string;
  providerThreadId: string;
}): SlackThreadLifecycleRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE instance_id = ? AND platform_chat_id = ? AND provider_thread_id = ?
      LIMIT 1
    `,
    )
    .get(input.instanceId, input.platformChatId, input.providerThreadId) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

/**
 * One of a parent's threads by the Slack root `ts`, asked of the table itself: a thread older than the
 * newest page of a parent's listing is still found. The newest row wins when two chats of one parent
 * share a `ts`.
 */
export function findSlackThreadLifecycleByParentAndProviderThread(
  parentSessionKey: string,
  providerThreadId: string,
): SlackThreadLifecycleRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ? AND provider_thread_id = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    )
    .get(parentSessionKey, providerThreadId) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

/**
 * One of a parent's threads by the channel it was opened in and its root `ts`, exactly. A `ts` is only
 * unique within a channel, so a shortcut or a button, which name the thread by where they were used,
 * ask for it this way and never get another chat's thread of the same parent.
 */
export function findSlackThreadLifecycleByParentChatAndProviderThread(
  parentSessionKey: string,
  platformChatId: string,
  providerThreadId: string,
): SlackThreadLifecycleRecord | null {
  const row = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ? AND platform_chat_id = ? AND provider_thread_id = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    )
    .get(parentSessionKey, platformChatId, providerThreadId) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

export function markSlackThreadRootDelivered(input: {
  requestId: string;
  providerThreadId: string;
  canonicalRootMessageId?: string;
  deliveredAt?: number;
}): SlackThreadLifecycleRecord {
  const now = input.deliveredAt ?? Date.now();
  executeWrite(
    getDb(),
    (database) => {
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = CASE WHEN status = 'queued' THEN 'root_delivered' ELSE status END,
              provider_thread_id = COALESCE(provider_thread_id, ?),
              canonical_root_message_id = COALESCE(canonical_root_message_id, ?),
              failure_reason = NULL,
              updated_at = ?
          WHERE request_id = ?
            AND source = 'action' AND status != 'failed'
            AND (provider_thread_id IS NULL OR provider_thread_id = ?)
        `,
        requireText(input.providerThreadId, "providerThreadId"),
        cleanOptional(input.canonicalRootMessageId),
        now,
        requireText(input.requestId, "requestId"),
        requireText(input.providerThreadId, "providerThreadId"),
      );
    },
    { label: "slack_thread_lifecycle_root_delivered" },
  );
  return requireSlackThreadLifecycle(input.requestId);
}

export function claimSlackThreadCreation(input: {
  requestId: string;
  claimId?: string;
  leaseMs?: number;
  now?: number;
}): SlackThreadLifecycleRecord | null {
  const claimId = input.claimId?.trim() || randomUUID();
  const now = input.now ?? Date.now();
  const expiresAt = now + Math.max(1_000, input.leaseMs ?? 60_000);
  return executeWrite(
    getDb(),
    (database) => {
      const updated = runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = 'starting',
              creation_claim_id = ?,
              creation_claim_expires_at = ?,
              updated_at = ?
          WHERE request_id = ?
            AND source = 'action'
            AND provider_thread_id IS NOT NULL
            AND prompt_published_at IS NULL
            AND (
              status = 'root_delivered'
              OR (
                status = 'starting'
                AND COALESCE(creation_claim_expires_at, 0) <= ?
              )
            )
        `,
        claimId,
        expiresAt,
        now,
        input.requestId,
        now,
      );
      if (updated.changes === 0) return null;
      return selectSlackThreadLifecycle(database, input.requestId);
    },
    { label: "slack_thread_lifecycle_claim_creation" },
  );
}

export function releaseSlackThreadCreationClaim(input: {
  requestId: string;
  claimId: string;
  failureReason: string;
  now?: number;
}): boolean {
  const now = input.now ?? Date.now();
  return executeWrite(
    getDb(),
    (database) =>
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = 'root_delivered',
              creation_claim_id = NULL,
              creation_claim_expires_at = NULL,
              failure_reason = ?,
              updated_at = ?
          WHERE request_id = ?
            AND status = 'starting'
            AND creation_claim_id = ?
            AND prompt_published_at IS NULL
        `,
        input.failureReason,
        now,
        input.requestId,
        input.claimId,
      ).changes > 0,
    { label: "slack_thread_lifecycle_release_creation" },
  );
}

// Publish only after the child is visible to the same snapshot that stops its initiator.
// Keep the claim and publication receipt separate. A retry reuses the materialized child.
export function bindSlackThreadCreation(input: {
  requestId: string;
  claimId: string;
  childSessionKey: string;
  childSessionName: string;
  threadCanonicalChatId: string;
}): boolean {
  return executeWrite(
    getDb(),
    (db) =>
      runThreadMutation(
        db,
        `
   UPDATE slack_thread_lifecycle AS t SET child_session_key=?, child_session_name=?, thread_canonical_chat_id=?
   WHERE request_id=? AND creation_claim_id=? AND status='starting' AND prompt_published_at IS NULL
     AND (child_session_key IS NULL OR child_session_key=?) AND ${THREAD_WORK_ELIGIBLE_SQL}`,
        input.childSessionKey,
        input.childSessionName,
        input.threadCanonicalChatId,
        input.requestId,
        input.claimId,
        input.childSessionKey,
      ).changes === 1,
    { label: "slack_thread_lifecycle_bind_creation" },
  );
}

export function completeSlackThreadCreation(input: {
  requestId: string;
  claimId: string;
  childSessionKey: string;
  childSessionName: string;
  threadCanonicalChatId: string;
  promptPublishedAt?: number;
}): SlackThreadLifecycleRecord {
  const now = input.promptPublishedAt ?? Date.now();
  const completed = executeWrite(
    getDb(),
    (database) =>
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = 'open',
              child_session_key = ?,
              child_session_name = ?,
              thread_canonical_chat_id = ?,
              prompt_published_at = COALESCE(prompt_published_at, ?),
              creation_claim_id = NULL,
              creation_claim_expires_at = NULL,
              failure_reason = NULL,
              updated_at = ?
          WHERE request_id = ?
            AND creation_claim_id = ?
        `,
        input.childSessionKey,
        input.childSessionName,
        input.threadCanonicalChatId,
        now,
        now,
        input.requestId,
        input.claimId,
      ).changes > 0,
    { label: "slack_thread_lifecycle_complete_creation" },
  );
  if (!completed) {
    throw new Error(`Slack thread creation claim was lost before completion: ${input.requestId}`);
  }
  return requireSlackThreadLifecycle(input.requestId);
}

/** Prompts of the threads the runtime itself opens to review a PR or to prove a reviewer runtime answers. */
export const REVIEW_THREAD_PROMPT_PREFIXES = ["Revisão independente: ", "Smoke de revisão: "] as const;

/**
 * Threads of a review or a smoke that are not finished: the ones the review liveness rule watches. A thread in
 * Only after a root lands can absence of a turn implicate a provider. An unconfirmed post must never
 * trigger a second review, even for a historic request whose publication evidence has expired.
 */
export function listLiveReviewThreadLifecycles(input: { limit?: number } = {}): SlackThreadLifecycleRecord[] {
  const limit = Math.max(1, Math.min(input.limit ?? 200, 500));
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle AS t
      WHERE status IN ('root_delivered', 'starting', 'open')
        AND ${THREAD_WORK_ELIGIBLE_SQL}
        AND (initial_prompt LIKE ? OR initial_prompt LIKE ?)
      ORDER BY created_at ASC
      LIMIT ?
    `,
    )
    .all(
      `${REVIEW_THREAD_PROMPT_PREFIXES[0]}%`,
      `${REVIEW_THREAD_PROMPT_PREFIXES[1]}%`,
      limit,
    ) as SlackThreadLifecycleRow[];
  return rows.map(rowToSlackThreadLifecycle);
}

/** A thread that never started and will not: the runtime gave up on it, with the reason on the record. */
export function failSlackThreadLifecycle(input: { requestId: string; reason: string; now?: number }): boolean {
  const now = input.now ?? Date.now();
  // The schema fence wraps every write of this table: a thread that is being migrated is not written under it.
  const result = executeWrite(getDb(), (database) =>
    runThreadMutation(
      database,
      `
        UPDATE slack_thread_lifecycle
        SET status = 'failed', failure_reason = ?, updated_at = ?
        WHERE request_id = ? AND status IN ('queued', 'root_delivered', 'starting')
      `,
      input.reason.slice(0, 500),
      now,
      input.requestId,
    ),
  );
  return result.changes > 0;
}

export function listPendingSlackThreadCreations(
  input: { now?: number; limit?: number } = {},
): SlackThreadLifecycleRecord[] {
  const now = input.now ?? Date.now();
  const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle AS t
      WHERE source = 'action'
        AND provider_thread_id IS NOT NULL
        AND prompt_published_at IS NULL
        AND ${THREAD_WORK_ELIGIBLE_SQL}
        AND (
          status = 'root_delivered'
          OR (status = 'starting' AND COALESCE(creation_claim_expires_at, 0) <= ?)
        )
      ORDER BY updated_at ASC
      LIMIT ?
    `,
    )
    .all(now, limit) as SlackThreadLifecycleRow[];
  return rows.map(rowToSlackThreadLifecycle);
}

export function registerInboundSlackThread(input: RegisterInboundSlackThreadInput): SlackThreadLifecycleRecord {
  const requestId =
    input.requestId?.trim() || `slack-inbound:${input.instanceId}:${input.platformChatId}:${input.providerThreadId}`;
  const now = input.seenAt ?? Date.now();
  return executeWrite(
    getDb(),
    (database) => {
      runThreadMutation(
        database,
        `
          INSERT INTO slack_thread_lifecycle (
            request_id, source, status, parent_session_key, parent_session_name,
            child_session_key, child_session_name, account_id, instance_id,
            platform_chat_id, root_canonical_chat_id, thread_canonical_chat_id,
            provider_thread_id, prompt_published_at, created_at, updated_at
          )
          VALUES (?, 'inbound', 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(instance_id, platform_chat_id, provider_thread_id) DO UPDATE SET
            parent_session_key = excluded.parent_session_key,
            parent_session_name = excluded.parent_session_name,
            child_session_key = excluded.child_session_key,
            child_session_name = excluded.child_session_name,
            account_id = excluded.account_id,
            root_canonical_chat_id = COALESCE(
              excluded.root_canonical_chat_id,
              slack_thread_lifecycle.root_canonical_chat_id
            ),
            thread_canonical_chat_id = excluded.thread_canonical_chat_id,
            status = CASE
              WHEN slack_thread_lifecycle.source = 'action'
                AND slack_thread_lifecycle.prompt_published_at IS NULL
                AND slack_thread_lifecycle.status IN ('root_delivered', 'starting')
                THEN slack_thread_lifecycle.status
              ELSE 'open'
            END,
            closed_at = CASE
              WHEN slack_thread_lifecycle.source = 'action'
                AND slack_thread_lifecycle.prompt_published_at IS NULL
                AND slack_thread_lifecycle.status IN ('root_delivered', 'starting')
                THEN slack_thread_lifecycle.closed_at
              ELSE NULL
            END,
            reopened_at = CASE
              WHEN slack_thread_lifecycle.status = 'closed' THEN excluded.updated_at
              ELSE slack_thread_lifecycle.reopened_at
            END,
            updated_at = excluded.updated_at
        `,
        requestId,
        input.parentSessionKey,
        input.parentSessionName,
        input.childSessionKey,
        input.childSessionName,
        input.accountId,
        input.instanceId,
        input.platformChatId,
        cleanOptional(input.rootCanonicalChatId),
        input.threadCanonicalChatId,
        input.providerThreadId,
        now,
        now,
        now,
      );
      return selectSlackThreadLifecycleByProviderThread(database, input);
    },
    { label: "slack_thread_lifecycle_register_inbound" },
  );
}

export function closeSlackThreadLifecycle(input: {
  childSessionKey: string;
  requestId?: string;
  returnResult?: string;
  closeContextId?: string;
  closedAt?: number;
  /**
   * Moves the PR follows addressed to this child to its durable parent. It runs in the same
   * transaction as the close, after every refusal has been decided, and rolls back with it: a close
   * that is refused (a pending decision, another active trigger) leaves the follows with the thread.
   * With it, an active PR follow no longer blocks the close; any other active trigger still does.
   */
  handOffFollows?: (database: ReturnType<typeof getDb>) => string[];
  /** Runs in the close transaction once the close went through (e.g. owe the closed card projection). */
  afterClose?: (database: ReturnType<typeof getDb>, record: SlackThreadLifecycleRecord) => void;
}): CloseSlackThreadLifecycleResult {
  const now = input.closedAt ?? Date.now();
  const returnResult = cleanOptional(input.returnResult);
  return executeWrite(
    getDb(),
    (database) => {
      const existing = input.requestId
        ? selectSlackThreadLifecycle(database, input.requestId)
        : selectSlackThreadLifecycleByChildSession(database, input.childSessionKey);
      if (existing && existing.childSessionKey !== input.childSessionKey) {
        throw new Error("Slack thread lifecycle child does not match the selected request");
      }
      if (!existing) {
        throw new Error(`Slack thread lifecycle not found for session: ${input.childSessionKey}`);
      }
      // Read under the same write lock as the close: a durable subscriber must
      // be handed off explicitly before its recipient can finish.
      const triggerIds = dbListTriggers()
        .filter(
          (trigger) =>
            !!trigger.replySession &&
            (trigger.replySession === existing.childSessionKey || trigger.replySession === existing.childSessionName) &&
            resolveTriggerActivation(trigger).state === "active" &&
            // A PR follow that `handOffFollows` will move is not a reason to refuse.
            !(input.handOffFollows && isGhFollowTriggerName(trigger.name)),
        )
        .map((trigger) => trigger.id);
      if (triggerIds.length) {
        throw new ContractError(
          "sessions close-thread",
          "THREAD_TRIGGERS_PENDING",
          `Thread still receives active triggers: ${triggerIds.join(", ")}.`,
          1,
          {
            ...errorDiagnostic(`Thread still receives active triggers: ${triggerIds.join(", ")}.`, {
              operation: "sessions close-thread",
            }),
            ...{
              triggerIds,
              suggestedAction:
                "Repoint each trigger with ravi triggers set <id> replySession <parent-session>, verify the destination, then retry sessions close-thread.",
            },
          },
        );
      }
      const pending = database
        .query(`SELECT 1 FROM decisions d WHERE d.origin_type='thread' AND d.origin_id=?
        AND (d.status='open' OR EXISTS (SELECT 1 FROM decision_deliveries x WHERE x.decision_id=d.id AND x.kind='answer' AND x.status NOT IN ('delivered','superseded'))) LIMIT 1`)
        .get(existing.requestId);
      if (pending)
        throw new CliExpectedError(
          "Thread has an open decision or an undelivered answer.",
          "THREAD_DECISIONS_PENDING",
          1,
          "Answer the pending question and verify delivery before closing.",
        );
      if (existing.status === "closed") {
        return { record: existing, changed: false };
      }
      // Every refusal is behind us: only a close that goes through moves the follows.
      const handedOffTriggerIds = input.handOffFollows?.(database) ?? [];
      const nextSequence = existing.closeSequence + 1;
      const parentEventId = returnResult ? `slack-thread-close:${existing.requestId}:${nextSequence}` : null;
      const updated = runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = 'closed',
              close_sequence = ?,
              close_result = ?,
              close_context_id = ?,
              closed_at = ?,
              parent_return_requested = ?,
              parent_event_id = ?,
              parent_notification_claim_id = NULL,
              parent_notification_claim_expires_at = NULL,
              parent_notified_at = NULL,
              updated_at = ?
          WHERE request_id = ?
            AND status != 'closed'
        `,
        nextSequence,
        returnResult,
        cleanOptional(input.closeContextId),
        now,
        returnResult ? 1 : 0,
        parentEventId,
        now,
        existing.requestId,
      );
      if (updated.changes === 0) {
        return {
          record: selectSlackThreadLifecycle(database, existing.requestId),
          changed: false,
        };
      }
      const closedRecord = selectSlackThreadLifecycle(database, existing.requestId);
      input.afterClose?.(database, closedRecord);
      return {
        record: closedRecord,
        changed: true,
        ...(handedOffTriggerIds.length ? { handedOffTriggerIds } : {}),
      };
    },
    { label: "slack_thread_lifecycle_close" },
  );
}

export function claimSlackThreadParentReturn(input: {
  requestId: string;
  claimId?: string;
  leaseMs?: number;
  now?: number;
}): SlackThreadLifecycleRecord | null {
  const claimId = input.claimId?.trim() || randomUUID();
  const now = input.now ?? Date.now();
  const expiresAt = now + Math.max(1_000, input.leaseMs ?? 60_000);
  return executeWrite(
    getDb(),
    (database) => {
      const updated = runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle AS t
          SET parent_notification_claim_id = ?,
              parent_notification_claim_expires_at = ?,
              updated_at = ?
          WHERE request_id = ?
            AND ${THREAD_WORK_ELIGIBLE_SQL}
            AND parent_return_requested = 1
            AND parent_notified_at IS NULL
            AND (
              parent_notification_claim_id IS NULL
              OR COALESCE(parent_notification_claim_expires_at, 0) <= ?
            )
        `,
        claimId,
        expiresAt,
        now,
        input.requestId,
        now,
      );
      if (updated.changes === 0) return null;
      return selectSlackThreadLifecycle(database, input.requestId);
    },
    { label: "slack_thread_lifecycle_claim_parent_return" },
  );
}

export function releaseSlackThreadParentReturnClaim(input: {
  requestId: string;
  claimId: string;
  failureReason: string;
  now?: number;
}): boolean {
  const now = input.now ?? Date.now();
  return executeWrite(
    getDb(),
    (database) =>
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET parent_notification_claim_id = NULL,
              parent_notification_claim_expires_at = NULL,
              failure_reason = ?,
              updated_at = ?
          WHERE request_id = ?
            AND parent_notification_claim_id = ?
            AND parent_notified_at IS NULL
        `,
        input.failureReason,
        now,
        input.requestId,
        input.claimId,
      ).changes > 0,
    { label: "slack_thread_lifecycle_release_parent_return" },
  );
}

export function completeSlackThreadParentReturn(input: {
  requestId: string;
  claimId: string;
  notifiedAt?: number;
}): SlackThreadLifecycleRecord {
  const now = input.notifiedAt ?? Date.now();
  const completed = executeWrite(
    getDb(),
    (database) =>
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET parent_notified_at = COALESCE(parent_notified_at, ?),
              parent_notification_claim_id = NULL,
              parent_notification_claim_expires_at = NULL,
              failure_reason = NULL,
              updated_at = ?
          WHERE request_id = ?
            AND parent_notification_claim_id = ?
        `,
        now,
        now,
        input.requestId,
        input.claimId,
      ).changes > 0,
    { label: "slack_thread_lifecycle_complete_parent_return" },
  );
  if (!completed) {
    throw new Error(`Slack thread parent return claim was lost before completion: ${input.requestId}`);
  }
  return requireSlackThreadLifecycle(input.requestId);
}

export function listPendingSlackThreadParentReturns(
  input: { now?: number; limit?: number } = {},
): SlackThreadLifecycleRecord[] {
  const now = input.now ?? Date.now();
  const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle AS t
      WHERE parent_return_requested = 1
        AND ${THREAD_WORK_ELIGIBLE_SQL}
        AND parent_notified_at IS NULL
        AND (
          parent_notification_claim_id IS NULL
          OR COALESCE(parent_notification_claim_expires_at, 0) <= ?
        )
      ORDER BY updated_at ASC
      LIMIT ?
    `,
    )
    .all(now, limit) as SlackThreadLifecycleRow[];
  return rows.map(rowToSlackThreadLifecycle);
}

/**
 * Which threads a listing covers: `open` (anything not closed), `closed`, or `all`. `includeClosed` is the older
 * spelling of `all`; an explicit `state` wins.
 */
export type SlackThreadListState = "open" | "closed" | "all";

function threadListState(input: { includeClosed?: boolean; state?: SlackThreadListState }): SlackThreadListState {
  return input.state ?? (input.includeClosed ? "all" : "open");
}

/**
 * Whether each lifecycle status is a live thread: the states of a creation in progress or a thread running. `closed`
 * and `failed` (a creation the runtime gave up on) are terminal. "Open" in a listing, its totals and the thread audit
 * means exactly the live ones (review of #1435, round 11, B18: thirty failed creations counted as open used up every
 * PR read of the audit). A `Record` over the status type, so a new status must be classified here.
 */
export const SLACK_THREAD_STATUS_IS_LIVE: Record<SlackThreadLifecycleStatus, boolean> = {
  queued: true,
  root_delivered: true,
  starting: true,
  open: true,
  closed: false,
  failed: false,
};

const LIVE_STATUSES_SQL = (Object.keys(SLACK_THREAD_STATUS_IS_LIVE) as SlackThreadLifecycleStatus[])
  .filter((status) => SLACK_THREAD_STATUS_IS_LIVE[status])
  .map((status) => `'${status}'`)
  .join(", ");

const THREAD_STATE_CLAUSE: Record<SlackThreadListState, string> = {
  open: `status IN (${LIVE_STATUSES_SQL})`,
  closed: "status = 'closed'",
  all: "1 = 1",
};

export function listSlackThreadLifecyclesByParent(
  parentSessionKey: string,
  input: {
    includeClosed?: boolean;
    state?: SlackThreadListState;
    limit?: number;
    offset?: number;
    /** Only threads of this Slack account and these instance ids, applied before the page limit. */
    scope?: { accountId: string; instanceIds: readonly string[] };
  } = {},
): SlackThreadLifecycleRecord[] {
  const limit = Math.max(1, Math.min(input.limit ?? 50, 500));
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const instanceIds = input.scope ? [...new Set(input.scope.instanceIds)] : [];
  // A scope with no instance id matches nothing (never "every instance").
  const scopeClause = input.scope
    ? `AND account_id = ? AND instance_id IN (${instanceIds.length ? instanceIds.map(() => "?").join(",") : "NULL"})`
    : "";
  const scopeParams = input.scope ? [input.scope.accountId, ...instanceIds] : [];
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ?
        AND ${THREAD_STATE_CLAUSE[threadListState(input)]}
        ${scopeClause}
      ORDER BY created_at DESC, request_id DESC
      LIMIT ? OFFSET ?
    `,
    )
    .all(parentSessionKey, ...scopeParams, limit, offset) as SlackThreadLifecycleRow[];
  return rows.map(rowToSlackThreadLifecycle);
}

/** How many threads a parent session has, with no page limit: a count never undercounts. */
export function countSlackThreadLifecyclesByParent(
  parentSessionKey: string,
  input: { includeClosed?: boolean; state?: SlackThreadListState } = {},
): number {
  const row = getDb()
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ?
        AND ${THREAD_STATE_CLAUSE[threadListState(input)]}
    `,
    )
    .get(parentSessionKey) as { count: number };
  return row.count;
}

/**
 * Every thread of a parent in a state, in the listing's order, with no cap, in ONE read: paging with OFFSET while
 * threads close or open in between skips a thread that stayed open the whole time (review of #1435, B6), and a
 * sweep that must not stop at the newest page (11/12: 252 thread sessions of `main` were older than the 50 the
 * listing shows) must not lose one either.
 */
export function listAllSlackThreadLifecyclesByParent(
  parentSessionKey: string,
  state: SlackThreadListState,
): SlackThreadLifecycleRecord[] {
  const rows = getDb()
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE parent_session_key = ?
        AND ${THREAD_STATE_CLAUSE[state]}
      ORDER BY created_at DESC, request_id DESC
    `,
    )
    .all(parentSessionKey) as SlackThreadLifecycleRow[];
  return rows.map(rowToSlackThreadLifecycle);
}

/** Reopen a closed thread for new work; a pending parent completion is kept. */
export function reopenSlackThreadLifecycle(requestId: string, now = Date.now()): SlackThreadLifecycleRecord {
  return executeWrite(
    getDb(),
    (database) => {
      runThreadMutation(
        database,
        `
          UPDATE slack_thread_lifecycle
          SET status = 'open',
              closed_at = NULL,
              reopened_at = ?,
              updated_at = ?
          WHERE request_id = ?
            AND status = 'closed'
        `,
        now,
        now,
        requestId,
      );
      return selectSlackThreadLifecycle(database, requestId);
    },
    { label: "slack_thread_lifecycle_reopen" },
  );
}

function selectSlackThreadLifecycle(database: ReturnType<typeof getDb>, requestId: string): SlackThreadLifecycleRecord {
  const row = database.prepare("SELECT * FROM slack_thread_lifecycle WHERE request_id = ?").get(requestId) as
    | SlackThreadLifecycleRow
    | undefined;
  if (!row) throw new Error(`Slack thread lifecycle not found: ${requestId}`);
  return rowToSlackThreadLifecycle(row);
}

function selectSlackThreadLifecycleByChildSession(
  database: ReturnType<typeof getDb>,
  childSessionKey: string,
): SlackThreadLifecycleRecord | null {
  const row = database
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE child_session_key = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    )
    .get(childSessionKey) as SlackThreadLifecycleRow | undefined;
  return row ? rowToSlackThreadLifecycle(row) : null;
}

function selectSlackThreadLifecycleByProviderThread(
  database: ReturnType<typeof getDb>,
  input: Pick<RegisterInboundSlackThreadInput, "instanceId" | "platformChatId" | "providerThreadId">,
): SlackThreadLifecycleRecord {
  const row = database
    .prepare(
      `
      SELECT *
      FROM slack_thread_lifecycle
      WHERE instance_id = ? AND platform_chat_id = ? AND provider_thread_id = ?
      LIMIT 1
    `,
    )
    .get(input.instanceId, input.platformChatId, input.providerThreadId) as SlackThreadLifecycleRow | undefined;
  if (!row) throw new Error("Slack thread lifecycle was not registered");
  return rowToSlackThreadLifecycle(row);
}

function requireSlackThreadLifecycle(requestId: string): SlackThreadLifecycleRecord {
  const record = getSlackThreadLifecycle(requestId);
  if (!record) throw new Error(`Slack thread lifecycle not found: ${requestId}`);
  return record;
}

function rowToSlackThreadLifecycle(row: SlackThreadLifecycleRow): SlackThreadLifecycleRecord {
  return {
    requestId: row.request_id,
    source: row.source,
    status: row.status,
    parentSessionKey: row.parent_session_key,
    parentSessionName: row.parent_session_name,
    ...(row.root_session_name ? { rootSessionName: row.root_session_name } : {}),
    ...(row.initiator_session_key ? { initiatorSessionKey: row.initiator_session_key } : {}),
    ...(row.initiator_session_name ? { initiatorSessionName: row.initiator_session_name } : {}),
    ...(row.child_session_key ? { childSessionKey: row.child_session_key } : {}),
    ...(row.child_session_name ? { childSessionName: row.child_session_name } : {}),
    accountId: row.account_id,
    instanceId: row.instance_id,
    platformChatId: row.platform_chat_id,
    ...(row.root_canonical_chat_id ? { rootCanonicalChatId: row.root_canonical_chat_id } : {}),
    ...(row.thread_canonical_chat_id ? { threadCanonicalChatId: row.thread_canonical_chat_id } : {}),
    ...(row.provider_thread_id ? { providerThreadId: row.provider_thread_id } : {}),
    ...(row.canonical_root_message_id ? { canonicalRootMessageId: row.canonical_root_message_id } : {}),
    ...(row.initial_prompt ? { initialPrompt: row.initial_prompt } : {}),
    ...(row.requested_by ? { requestedBy: row.requested_by } : {}),
    ...(row.initiator_context_id ? { initiatorContextId: row.initiator_context_id } : {}),
    ...(row.model_override ? { modelOverride: row.model_override } : {}),
    ...(row.provider_override ? { providerOverride: row.provider_override } : {}),
    ...(row.effort_override ? { effortOverride: row.effort_override } : {}),
    ...(row.thinking_level ? { thinkingLevel: row.thinking_level } : {}),
    ...(row.workspace_instructions === "skip" ? { workspaceInstructions: "skip" as const } : {}),
    ...(row.child_agent_id ? { childAgentId: row.child_agent_id } : {}),
    ...(row.child_agent_ceiling ? { childAgentCeiling: parseChildAgentCeiling(row.child_agent_ceiling) } : {}),
    ...(row.creation_claim_id ? { creationClaimId: row.creation_claim_id } : {}),
    ...(row.creation_claim_expires_at !== null ? { creationClaimExpiresAt: row.creation_claim_expires_at } : {}),
    ...(row.prompt_published_at !== null ? { promptPublishedAt: row.prompt_published_at } : {}),
    closeSequence: row.close_sequence,
    ...(row.close_result ? { closeResult: row.close_result } : {}),
    ...(row.close_context_id ? { closeContextId: row.close_context_id } : {}),
    ...(row.reopened_at ? { reopenedAt: row.reopened_at } : {}),
    ...(parseSlackThreadOrigin(row.origin_json) ? { origin: parseSlackThreadOrigin(row.origin_json)! } : {}),
    ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
    parentReturnRequested: row.parent_return_requested === 1,
    ...(row.parent_event_id ? { parentEventId: row.parent_event_id } : {}),
    ...(row.parent_notification_claim_id ? { parentNotificationClaimId: row.parent_notification_claim_id } : {}),
    ...(row.parent_notification_claim_expires_at !== null
      ? { parentNotificationClaimExpiresAt: row.parent_notification_claim_expires_at }
      : {}),
    ...(row.parent_notified_at !== null ? { parentNotifiedAt: row.parent_notified_at } : {}),
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

function cleanOptional(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function serializeSlackThreadOrigin(origin: SlackThreadOrigin | undefined): string | null {
  if (!origin) return null;
  const channel = cleanOptional(origin.channel);
  const chatId = cleanOptional(origin.chatId);
  if (!channel || !chatId || channel.toLowerCase() === "slack") return null;
  const value: SlackThreadOrigin = { channel, chatId };
  const accountId = cleanOptional(origin.accountId);
  const instanceId = cleanOptional(origin.instanceId);
  const canonicalChatId = cleanOptional(origin.canonicalChatId);
  const sourceMessageId = cleanOptional(origin.sourceMessageId);
  if (accountId) value.accountId = accountId;
  if (instanceId) value.instanceId = instanceId;
  if (canonicalChatId) value.canonicalChatId = canonicalChatId;
  if (sourceMessageId) value.sourceMessageId = sourceMessageId;
  return JSON.stringify(value);
}

/** Unreadable origin reads as none: the completion then stays in Slack, as before origins existed. */
export function parseSlackThreadOrigin(raw: string | null | undefined): SlackThreadOrigin | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const channel = typeof value.channel === "string" ? value.channel.trim() : "";
    const chatId = typeof value.chatId === "string" ? value.chatId.trim() : "";
    if (!channel || !chatId || channel.toLowerCase() === "slack") return undefined;
    const text = (key: string) => (typeof value[key] === "string" && (value[key] as string).trim()) || undefined;
    return {
      channel,
      chatId,
      ...(text("accountId") ? { accountId: text("accountId") } : {}),
      ...(text("instanceId") ? { instanceId: text("instanceId") } : {}),
      ...(text("canonicalChatId") ? { canonicalChatId: text("canonicalChatId") } : {}),
      ...(text("sourceMessageId") ? { sourceMessageId: text("sourceMessageId") } : {}),
    };
  } catch {
    // no-cause: A malformed origin only loses the WhatsApp return; the completion then stays in Slack, as before origins existed.
    return undefined;
  }
}

/** A stored ceiling that does not parse is an empty ceiling: every grant of the agent is then beyond it. */
function parseChildAgentCeiling(value: string): ContextCapability[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is ContextCapability =>
            !!entry &&
            typeof entry.permission === "string" &&
            typeof entry.objectType === "string" &&
            typeof entry.objectId === "string",
        )
      : [];
  } catch {
    // no-cause: an unreadable ceiling fails closed (empty), it is not an error to report.
    return [];
  }
}
