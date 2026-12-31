import {
  displayRuntimeCredentialLabel,
  displayRuntimeCredentialText,
  displayRuntimeCredentialIdentifier,
  hasUnsafeRuntimeCredentialLabelCharacter,
  isRuntimeCredentialIdentifier,
  RUNTIME_CREDENTIAL_IDENTIFIER_FIELDS,
  type RuntimeCredentialIdentifierField,
  runtimeCredentialIdentifierMessage,
  RUNTIME_CREDENTIAL_LABEL_UNSAFE_MESSAGE,
} from "./credential-label.js";
import { MAX_RESET_HORIZON_MS } from "./credential-reset-time.js";
import { isAccountWindow } from "./credential-classifier.js";
import { createHash, randomUUID } from "node:crypto";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { getDb } from "../router/router-db.js";
import { executeWrite } from "../db/write-retry.js";
import { normalizeLimitOffsetPage, type ListPage } from "../utils/pagination.js";
import { findRuntimeCredentialSecretShapeMismatch } from "./credential-secret-shape.js";
import type {
  RuntimeCredentialFailureSignal,
  RuntimeCredentialHealth,
  RuntimeCredentialInput,
  RuntimeCredentialProviderHealth,
  RuntimeCredentialRecord,
  RuntimeCredentialSecretBinding,
  RuntimeCredentialStatus,
} from "./credential-types.js";

interface RuntimeCredentialRow {
  id: string;
  label: string;
  runtime_provider: string;
  upstream_provider: string | null;
  model_allowlist_json: string | null;
  model_denylist_json: string | null;
  agent_allowlist_json: string | null;
  task_profile_allowlist_json: string | null;
  priority: number;
  weight: number | null;
  enabled: number;
  status: RuntimeCredentialStatus;
  auth_method: string | null;
  source_kind: string | null;
  strategy_hint: string | null;
  session_compatibility_key: string | null;
  auth_profile_ref: string | null;
  fingerprint: string;
  sensitive_env_keys_json: string | null;
  remote_forward_env_keys_json: string | null;
  last_error_code: string | null;
  last_error_reason: string | null;
  last_error_message_redacted: string | null;
  reset_at: number | null;
  notes: string | null;
  created_at: number;
  updated_at: number;
}

interface RuntimeCredentialSecretBindingRow {
  id: string;
  credential_id: string;
  source_kind: RuntimeCredentialSecretBinding["sourceKind"];
  target_kind: RuntimeCredentialSecretBinding["targetKind"];
  target_name: string;
  secret_ref: string;
  source_hint: string | null;
  sensitive: number;
  remote_forward: number;
  created_at: number;
  updated_at: number;
}

interface RuntimeCredentialHealthRow {
  credential_id: string;
  last_success_at: number | null;
  last_failure_at: number | null;
  cooldown_until: number | null;
  reset_at: number | null;
  consecutive_failures: number;
  request_count: number;
  last_failure_kind: RuntimeCredentialHealth["lastFailureKind"] | null;
  last_failure_confidence: RuntimeCredentialHealth["lastFailureConfidence"] | null;
  last_request_id: string | null;
  updated_at: number;
}

interface RuntimeProviderHealthRow {
  id: string;
  runtime_provider: string;
  upstream_provider: string | null;
  model: string | null;
  scope: string | null;
  kind: RuntimeCredentialProviderHealth["kind"];
  cooldown_until: number | null;
  last_request_id: string | null;
  reason: string | null;
  updated_at: number;
}

export interface ListRuntimeCredentialsOptions {
  runtimeProvider?: string;
  upstreamProvider?: string;
  /** Exact label match (used by provider setup, which looks credentials up by label across ALL pages). */
  label?: string;
  /** Exact auth method / auth profile / source kind matches, applied in SQL before the page limit. */
  authMethod?: string | null;
  authProfileRef?: string;
  sourceKind?: string | null;
  status?: RuntimeCredentialStatus;
  includeDisabled?: boolean;
  limit?: number | string | null;
  offset?: number | string | null;
}

export interface RuntimeCredentialHealthTransition {
  credential: RuntimeCredentialRecord;
  health: RuntimeCredentialHealth;
  providerHealth?: RuntimeCredentialProviderHealth;
}

export type RuntimeCredentialAttemptStatus = "reserved" | "started" | "succeeded" | "failed" | "abandoned";

export interface RuntimeCredentialAttemptReservationInput {
  credentialId: string;
  sessionKey?: string;
  sessionName?: string;
  runId?: string;
  turnId?: string;
  runtimeProvider: string;
  upstreamProvider?: string;
  model?: string;
  metadata?: Record<string, unknown>;
  now?: number;
}

export interface RuntimeCredentialAttemptCompletionInput {
  status: Exclude<RuntimeCredentialAttemptStatus, "reserved" | "started">;
  signal?: RuntimeCredentialFailureSignal;
  metadata?: Record<string, unknown>;
  now?: number;
}

export function ensureRuntimeCredentialTables(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_credentials (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      runtime_provider TEXT NOT NULL,
      upstream_provider TEXT,
      model_allowlist_json TEXT,
      model_denylist_json TEXT,
      agent_allowlist_json TEXT,
      task_profile_allowlist_json TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      weight INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      status TEXT NOT NULL DEFAULT 'healthy',
      auth_method TEXT,
      source_kind TEXT,
      strategy_hint TEXT,
      session_compatibility_key TEXT,
      auth_profile_ref TEXT,
      fingerprint TEXT NOT NULL,
      sensitive_env_keys_json TEXT,
      remote_forward_env_keys_json TEXT,
      last_error_code TEXT,
      last_error_reason TEXT,
      last_error_message_redacted TEXT,
      reset_at INTEGER,
      notes TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_credentials_provider ON runtime_credentials(runtime_provider, upstream_provider);
    CREATE INDEX IF NOT EXISTS idx_runtime_credentials_status ON runtime_credentials(status, enabled);

    CREATE TABLE IF NOT EXISTS runtime_credential_secret_bindings (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL REFERENCES runtime_credentials(id) ON DELETE CASCADE,
      source_kind TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_name TEXT NOT NULL,
      secret_ref TEXT NOT NULL,
      source_hint TEXT,
      sensitive INTEGER NOT NULL DEFAULT 1 CHECK(sensitive IN (0,1)),
      remote_forward INTEGER NOT NULL DEFAULT 0 CHECK(remote_forward IN (0,1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_credential_bindings_credential ON runtime_credential_secret_bindings(credential_id);

    -- One row per credential whose secret was replaced in place (a rotation): the revision a session resolved is
    -- compared with it, so an authentication failure of a replaced secret leaves the current one alone.
    CREATE TABLE IF NOT EXISTS runtime_credential_secret_revisions (
      credential_id TEXT PRIMARY KEY REFERENCES runtime_credentials(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runtime_credential_health (
      credential_id TEXT PRIMARY KEY REFERENCES runtime_credentials(id) ON DELETE CASCADE,
      last_success_at INTEGER,
      last_failure_at INTEGER,
      cooldown_until INTEGER,
      reset_at INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      last_failure_kind TEXT,
      last_failure_confidence TEXT,
      last_request_id TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runtime_credential_attempts (
      id TEXT PRIMARY KEY,
      session_key TEXT,
      session_name TEXT,
      run_id TEXT,
      turn_id TEXT,
      runtime_provider TEXT NOT NULL,
      upstream_provider TEXT,
      model TEXT,
      credential_id TEXT REFERENCES runtime_credentials(id) ON DELETE SET NULL,
      status TEXT NOT NULL,
      classifier_kind TEXT,
      classifier_confidence TEXT,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      metadata_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_credential_attempts_credential ON runtime_credential_attempts(credential_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS runtime_credential_windows (
      credential_id TEXT PRIMARY KEY REFERENCES runtime_credentials(id) ON DELETE CASCADE,
      until_ms INTEGER NOT NULL, provider_reset INTEGER
    );
    CREATE TABLE IF NOT EXISTS runtime_profile_checks (
      credential_id TEXT PRIMARY KEY REFERENCES runtime_credentials(id) ON DELETE CASCADE,
      revision TEXT NOT NULL, claim TEXT NOT NULL, retry_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_credential_episodes (
      session_key TEXT NOT NULL, agent_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      episode TEXT NOT NULL, turn_id TEXT, first_slot TEXT NOT NULL,
      expires_at INTEGER NOT NULL, switched INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0,
      provider_reset INTEGER, parent_notified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(session_key,agent_id,provider,model), UNIQUE(episode)
    );
    CREATE TABLE IF NOT EXISTS runtime_provider_health (
      id TEXT PRIMARY KEY,
      runtime_provider TEXT NOT NULL,
      upstream_provider TEXT,
      model TEXT,
      scope TEXT,
      kind TEXT NOT NULL,
      cooldown_until INTEGER,
      last_request_id TEXT,
      reason TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_provider_health_provider ON runtime_provider_health(runtime_provider, upstream_provider, cooldown_until);
  `);
}

export function createRuntimeCredential(input: RuntimeCredentialInput): RuntimeCredentialRecord {
  ensureRuntimeCredentialTables();
  validateRuntimeCredentialInput(input);
  const now = Date.now();
  const id = input.id?.trim() || `rcred_${randomUUID()}`;
  const enabled = input.enabled ?? true;
  const shapeMismatch = enabled ? findRuntimeCredentialSecretShapeMismatch(input) : null;
  const status: RuntimeCredentialStatus = !enabled
    ? "disabled"
    : shapeMismatch
      ? "invalid"
      : (input.status ?? "healthy");
  const fingerprint = computeRuntimeCredentialFingerprint({ ...input, id });
  const sensitiveEnvKeys = input.sensitiveEnvKeys ?? inferSensitiveEnvKeys(input);
  const remoteForwardEnvKeys = input.remoteForwardEnvKeys ?? inferRemoteForwardEnvKeys(input);

  executeWrite(
    getDb(),
    (db) => {
      db.prepare(
        `
        INSERT INTO runtime_credentials (
          id, label, runtime_provider, upstream_provider, model_allowlist_json, model_denylist_json,
          agent_allowlist_json, task_profile_allowlist_json, priority, weight, enabled, status,
          auth_method, source_kind, strategy_hint, session_compatibility_key, auth_profile_ref, fingerprint,
          sensitive_env_keys_json, remote_forward_env_keys_json, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        id,
        input.label.trim(),
        input.runtimeProvider.trim(),
        normalizeOptional(input.upstreamProvider),
        stringifyList(input.modelAllowlist),
        stringifyList(input.modelDenylist),
        stringifyList(input.agentAllowlist),
        stringifyList(input.taskProfileAllowlist),
        input.priority ?? 0,
        input.weight ?? null,
        enabled ? 1 : 0,
        status,
        normalizeOptional(input.authMethod),
        normalizeOptional(input.sourceKind),
        normalizeOptional(input.strategyHint),
        normalizeOptional(input.sessionCompatibilityKey) ?? fingerprint,
        normalizeOptional(input.authProfileRef),
        fingerprint,
        JSON.stringify(sensitiveEnvKeys),
        JSON.stringify(remoteForwardEnvKeys),
        normalizeOptional(input.notes),
        now,
        now,
      );

      for (const binding of input.bindings) {
        db.prepare(
          `
          INSERT INTO runtime_credential_secret_bindings (
            id, credential_id, source_kind, target_kind, target_name, secret_ref, source_hint,
            sensitive, remote_forward, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ).run(
          binding.id?.trim() || `rcbind_${randomUUID()}`,
          id,
          binding.sourceKind,
          binding.targetKind,
          binding.targetName.trim(),
          binding.secretRef.trim(),
          normalizeOptional(binding.sourceHint),
          binding.sensitive ? 1 : 0,
          binding.remoteForward ? 1 : 0,
          now,
          now,
        );
      }

      db.prepare(
        `
        INSERT INTO runtime_credential_health (
          credential_id, consecutive_failures, request_count, updated_at
        ) VALUES (?, 0, 0, ?)
      `,
      ).run(id, now);

      if (shapeMismatch) {
        applyRuntimeCredentialShapeInvalid(db, id, shapeMismatch.message, now);
      }
    },
    { label: "runtime-credential-create" },
  );

  return getRuntimeCredential(id) ?? failMissingCredential(id);
}

export function getRuntimeCredential(id: string): RuntimeCredentialRecord | null {
  ensureRuntimeCredentialTables();
  const db = getDb();
  const row = db.prepare("SELECT * FROM runtime_credentials WHERE id = ?").get(id) as RuntimeCredentialRow | undefined;
  if (!row) return null;
  const bindings = db
    .prepare("SELECT * FROM runtime_credential_secret_bindings WHERE credential_id = ? ORDER BY created_at ASC, id ASC")
    .all(id) as RuntimeCredentialSecretBindingRow[];
  return rowToCredential(row, bindings);
}

export function listRuntimeCredentials(options: ListRuntimeCredentialsOptions = {}): ListPage<RuntimeCredentialRecord> {
  ensureRuntimeCredentialTables();
  const { limit, offset } = normalizeLimitOffsetPage(options, { defaultLimit: 50, maxLimit: 500 });
  const where: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (options.runtimeProvider) {
    where.push("runtime_provider = ?");
    params.push(options.runtimeProvider);
  }
  if (options.upstreamProvider) {
    where.push("upstream_provider = ?");
    params.push(options.upstreamProvider);
  }
  if (options.label !== undefined) {
    where.push("label = ?");
    params.push(options.label);
  }
  if (options.authMethod === null) where.push("auth_method IS NULL");
  else if (options.authMethod !== undefined) {
    where.push("auth_method = ?");
    params.push(options.authMethod);
  }
  if (options.authProfileRef !== undefined) {
    where.push("auth_profile_ref = ?");
    params.push(options.authProfileRef);
  }
  if (options.sourceKind === null) where.push("source_kind IS NULL");
  else if (options.sourceKind !== undefined) {
    where.push("source_kind = ?");
    params.push(options.sourceKind);
  }
  if (options.status) {
    where.push("status = ?");
    params.push(options.status);
  }
  if (!options.includeDisabled) {
    where.push("enabled = 1");
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const db = getDb();
  const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM runtime_credentials ${whereSql}`).get(...params) as
    | { total: number }
    | undefined;
  const rows = db
    .prepare(
      `
      SELECT * FROM runtime_credentials
      ${whereSql}
      ORDER BY priority DESC, updated_at DESC, id ASC
      LIMIT ? OFFSET ?
    `,
    )
    .all(...params, limit, offset) as RuntimeCredentialRow[];
  const ids = rows.map((row) => row.id);
  const bindings = ids.length
    ? (db
        .prepare(
          `
          SELECT * FROM runtime_credential_secret_bindings
          WHERE credential_id IN (${ids.map(() => "?").join(",")})
          ORDER BY created_at ASC, id ASC
        `,
        )
        .all(...ids) as RuntimeCredentialSecretBindingRow[])
    : [];
  const byCredential = new Map<string, RuntimeCredentialSecretBindingRow[]>();
  for (const binding of bindings) {
    const list = byCredential.get(binding.credential_id) ?? [];
    list.push(binding);
    byCredential.set(binding.credential_id, list);
  }
  return {
    items: rows.map((row) => rowToCredential(row, byCredential.get(row.id) ?? [])),
    total: totalRow?.total ?? 0,
    limit,
    offset,
  };
}

export function getRuntimeCredentialHealth(credentialId: string): RuntimeCredentialHealth | null {
  ensureRuntimeCredentialTables();
  const row = getDb().prepare("SELECT * FROM runtime_credential_health WHERE credential_id = ?").get(credentialId) as
    | RuntimeCredentialHealthRow
    | undefined;
  return row ? rowToHealth(row) : null;
}

export function setRuntimeCredentialEnabled(id: string, enabled: boolean): RuntimeCredentialRecord {
  ensureRuntimeCredentialTables();
  const now = Date.now();
  executeWrite(
    getDb(),
    (db) => {
      const existing = db.prepare("SELECT id, status FROM runtime_credentials WHERE id = ?").get(id) as
        | { id: string; status: RuntimeCredentialStatus }
        | undefined;
      if (!existing) throw new Error(`Runtime credential not found: ${id}`);
      let status: RuntimeCredentialStatus =
        enabled && existing.status === "disabled" ? "healthy" : !enabled ? "disabled" : existing.status;
      const current = getRuntimeCredential(id);
      const shapeMismatch =
        enabled && status === "healthy" && current ? findRuntimeCredentialSecretShapeMismatch(current) : null;
      if (shapeMismatch) status = "invalid";
      db.prepare("UPDATE runtime_credentials SET enabled = ?, status = ?, updated_at = ? WHERE id = ?").run(
        enabled ? 1 : 0,
        status,
        now,
        id,
      );
      if (shapeMismatch) applyRuntimeCredentialShapeInvalid(db, id, shapeMismatch.message, now);
    },
    { label: "runtime-credential-enabled" },
  );
  return getRuntimeCredential(id) ?? failMissingCredential(id);
}

/**
 * What a rotation (the same credential configured again with a new secret) changes besides the secret:
 *
 * - the secret revision moves on, so a late authentication failure of a session that still uses the replaced
 *   secret does not touch the new one (`recordRuntimeCredentialFailure` with `secretRevision`);
 * - `agentAllowlist`, when given, replaces the agents the credential serves;
 * - an enabled credential that a failed authentication left `invalid` or `needs_reauth` becomes `healthy` again,
 *   because the secret that failed is gone. A credential the operator disabled stays disabled, and quota windows,
 *   cooldowns and exhaustion stay as they are: they belong to the account, not to the secret's value.
 */
export function applyRuntimeCredentialRotation(
  id: string,
  options: {
    agentAllowlist?: string[];
    /**
     * The revision the caller read before writing the new secret: a different current revision means another
     * rotation committed in between, and nothing is changed ({@link RuntimeCredentialRotationConflictError}).
     */
    expectedRevision?: number;
    /** Switch the `ravi-secret` binding targeting `targetName` to `secretRef`, in the same transaction as the revision. */
    rebind?: { targetName: string; secretRef: string };
  } = {},
): RuntimeCredentialRecord {
  ensureRuntimeCredentialTables();
  const now = Date.now();
  executeWrite(
    getDb(),
    (db) => {
      const existing = db.prepare("SELECT id FROM runtime_credentials WHERE id = ?").get(id);
      if (!existing) throw new Error(`Runtime credential not found: ${id}`);
      if (options.expectedRevision !== undefined) {
        const current = db
          .prepare("SELECT revision FROM runtime_credential_secret_revisions WHERE credential_id = ?")
          .get(id) as { revision: number } | undefined;
        if ((current?.revision ?? 0) !== options.expectedRevision) throw new RuntimeCredentialRotationConflictError(id);
      }
      if (options.rebind) {
        const rebound = db
          .prepare(
            `UPDATE runtime_credential_secret_bindings SET secret_ref = ?, updated_at = ?
             WHERE credential_id = ? AND source_kind = 'ravi-secret' AND target_name = ?`,
          )
          .run(options.rebind.secretRef, now, id, options.rebind.targetName);
        if (rebound.changes !== 1) throw new RuntimeCredentialRotationConflictError(id);
      }
      db.prepare(
        `
        INSERT INTO runtime_credential_secret_revisions (credential_id, revision, updated_at) VALUES (?, 1, ?)
        ON CONFLICT(credential_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
      `,
      ).run(id, now);
      if (options.agentAllowlist !== undefined) {
        db.prepare("UPDATE runtime_credentials SET agent_allowlist_json = ?, updated_at = ? WHERE id = ?").run(
          stringifyList(options.agentAllowlist),
          now,
          id,
        );
      }
      const reactivated = db
        .prepare(
          `
          UPDATE runtime_credentials
          SET status = 'healthy',
              last_error_code = NULL,
              last_error_reason = NULL,
              last_error_message_redacted = NULL,
              reset_at = NULL,
              updated_at = ?
          WHERE id = ? AND enabled = 1 AND status IN ('invalid', 'needs_reauth')
        `,
        )
        .run(now, id);
      if (reactivated.changes > 0) {
        db.prepare(
          `
          UPDATE runtime_credential_health
          SET consecutive_failures = 0,
              last_failure_kind = NULL,
              last_failure_confidence = NULL,
              updated_at = ?
          WHERE credential_id = ? AND last_failure_kind IN ('auth_invalid', 'permission_denied')
        `,
        ).run(now, id);
      }
    },
    { label: "runtime-credential-rotation" },
  );
  return getRuntimeCredential(id) ?? failMissingCredential(id);
}

/** Another rotation of the same credential committed between the caller's read and its write. Nothing changed. */
export class RuntimeCredentialRotationConflictError extends Error {
  constructor(readonly credentialId: string) {
    super(
      `Credential ${credentialId} was changed by another configure at the same time. Nothing changed; run it again.`,
    );
    this.name = "RuntimeCredentialRotationConflictError";
  }
}

/** The revision of the credential's secret: 0 until it is first replaced in place, then one more per rotation. */
export function getRuntimeCredentialSecretRevision(id: string): number {
  ensureRuntimeCredentialTables();
  const row = getDb()
    .prepare("SELECT revision FROM runtime_credential_secret_revisions WHERE credential_id = ?")
    .get(id) as { revision: number } | undefined;
  return row?.revision ?? 0;
}

export const RUNTIME_CREDENTIAL_LABEL_MAX_LENGTH = 80;

/** A runtime provider, upstream provider or auth method that does not follow the identifier grammar. */
export class RuntimeCredentialIdentifierError extends Error {
  constructor(readonly field: RuntimeCredentialIdentifierField) {
    super(runtimeCredentialIdentifierMessage(field));
    this.name = "RuntimeCredentialIdentifierError";
  }
}

/** Refuse an identifier field outside the grammar (raw value; undefined or null is absent, any string is checked, empty included). */
export function assertRuntimeCredentialIdentifiers(input: {
  runtimeProvider?: string | null;
  upstreamProvider?: string | null;
  authMethod?: string | null;
}): void {
  for (const field of RUNTIME_CREDENTIAL_IDENTIFIER_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (!isRuntimeCredentialIdentifier(value)) throw new RuntimeCredentialIdentifierError(field);
  }
}

/** A rename was refused for the label itself: `invalid` (usage error) or `conflict` (already used). */
export class RuntimeCredentialLabelError extends Error {
  constructor(
    readonly kind: "invalid" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "RuntimeCredentialLabelError";
  }
}

export interface RuntimeCredentialRename {
  credentialId: string;
  runtimeProvider: string;
  previousLabel: string;
  label: string;
  changed: boolean;
}

/**
 * Validate a new credential label. The label never takes part in pool selection
 * or session compatibility, and the stored fingerprint is not recomputed from it
 * (the fingerprint is frozen at creation and still encodes the original label).
 * It is, however, the lookup key of the provider setup commands
 * (`runtime providers claude|codex|grok configure|login`), so a rename must be
 * followed by `--label <new>` on the next reconfigure. It must stay free of control
 * and bidi characters (it lands in logs and terminals) and short enough to read.
 */
export function normalizeRuntimeCredentialLabel(raw: string): string {
  // The raw value first: a control at an edge must not be trimmed away before the rule sees it.
  assertRuntimeCredentialLabelPrintable(raw);
  const label = raw.trim();
  if (!label) throw new RuntimeCredentialLabelError("invalid", "Credential label is required");
  if (label.length > RUNTIME_CREDENTIAL_LABEL_MAX_LENGTH) {
    throw new RuntimeCredentialLabelError(
      "invalid",
      `Credential label is too long (max ${RUNTIME_CREDENTIAL_LABEL_MAX_LENGTH} UTF-16 code units)`,
    );
  }
  assertRuntimeCredentialLabelPrintable(label);
  return label;
}

/** Refuse a label with a control, separator, bidi, invisible character or lone surrogate (create, import, provider setup and rename). */
export function assertRuntimeCredentialLabelPrintable(label: string): void {
  if (hasUnsafeRuntimeCredentialLabelCharacter(label)) {
    throw new RuntimeCredentialLabelError("invalid", RUNTIME_CREDENTIAL_LABEL_UNSAFE_MESSAGE);
  }
}

export { displayRuntimeCredentialIdentifier, displayRuntimeCredentialLabel, displayRuntimeCredentialText };

export function resolveRuntimeCredentialRename(
  db: ReturnType<typeof getDb>,
  id: string,
  rawLabel: string,
): RuntimeCredentialRename {
  const existing = db.prepare("SELECT id, label, runtime_provider FROM runtime_credentials WHERE id = ?").get(id) as
    | { id: string; label: string; runtime_provider: string }
    | undefined;
  if (!existing) throw new Error(`Runtime credential not found: ${id}`);
  const base = { credentialId: existing.id, runtimeProvider: existing.runtime_provider, previousLabel: existing.label };
  // The requested label is the stored one: a no-op, whatever the label rules or other rows say. Credentials
  // created by add/import may carry a duplicate or an over-long label; repeating it must never be refused.
  if (
    rawLabel === existing.label ||
    (rawLabel.trim() === existing.label && !hasUnsafeRuntimeCredentialLabelCharacter(rawLabel))
  ) {
    return { ...base, label: existing.label, changed: false };
  }
  const label = normalizeRuntimeCredentialLabel(rawLabel);
  const clash = db
    .prepare("SELECT 1 AS found FROM runtime_credentials WHERE runtime_provider = ? AND label = ? AND id <> ? LIMIT 1")
    .get(existing.runtime_provider, label, id) as { found: number } | undefined;
  if (clash) {
    throw new RuntimeCredentialLabelError(
      "conflict",
      `Credential label "${label}" is already used by another credential of runtime provider ${existing.runtime_provider}`,
    );
  }
  return { ...base, label, changed: existing.label !== label };
}

// Delayed success, pressure or cooldown reports from another handle cannot
// turn a failed login into a slot that recovers on a timer.
function rejectedCodexProfile(db: Database, id: string): boolean {
  return Boolean(
    db
      .query(`SELECT 1 FROM runtime_credentials
    WHERE id=? AND runtime_provider='codex' AND source_kind='provider-profile'
    AND last_error_reason='auth_invalid' AND status IN ('invalid','needs_reauth')`)
      .get(id),
  );
}

interface ProfileCheck {
  credential: RuntimeCredentialRecord;
  health: RuntimeCredentialHealth;
  claim: string;
  isCurrentRevision: () => boolean;
}

function sameProfileFailure(
  db: Database,
  c: RuntimeCredentialRecord,
  h: RuntimeCredentialHealth,
  now: number,
): boolean {
  return Boolean(
    db
      .query(`SELECT 1 FROM runtime_credentials c JOIN runtime_credential_health h ON h.credential_id=c.id
 WHERE c.id=? AND c.enabled=1 AND c.status IN ('invalid','needs_reauth') AND c.last_error_reason='auth_invalid'
 AND c.updated_at=? AND c.fingerprint=? AND c.auth_profile_ref=? AND h.last_failure_at=? AND h.request_count=?
 AND NOT EXISTS (SELECT 1 FROM runtime_credential_windows WHERE credential_id=c.id AND until_ms>?)`)
      .get(c.id, c.updatedAt, c.fingerprint, c.authProfileRef ?? null, h.lastFailureAt ?? null, h.requestCount, now),
  );
}

// Serialize across processes and leave a bounded cooldown after a crashed probe.
export function claimProfileCheck(
  c: RuntimeCredentialRecord,
  h: RuntimeCredentialHealth,
  revision: string,
  clock: () => number,
): string | undefined {
  return executeWrite(
    getDb(),
    (db) => {
      const now = clock();
      if (!sameProfileFailure(db, c, h, now)) return;
      const claim = randomUUID();
      const retryMs = 300_000;
      const changedMs = 30_000;
      const result = db
        .query(`INSERT INTO runtime_profile_checks(credential_id,revision,claim,retry_at) VALUES(?,?,?,?)
 ON CONFLICT(credential_id) DO UPDATE SET revision=excluded.revision,claim=excluded.claim,retry_at=excluded.retry_at
 WHERE retry_at<=? OR (revision<>excluded.revision AND retry_at<=?)`)
        .run(c.id, revision, claim, now + retryMs, now, now + retryMs - changedMs);
      return result.changes ? claim : undefined;
    },
    { label: "runtime-profile-check" },
  );
}

interface ExpiryCheck {
  credential: RuntimeCredentialRecord;
  health: RuntimeCredentialHealth | null;
  checkedAt: number;
}

// The caller read the pool outside the write transaction. Never let an old
// expiry clear a concurrent refusal, replacement or longer account window.
function sameExpiredCredential(db: Database, proof: ExpiryCheck): boolean {
  const { credential: c, health: h, checkedAt } = proof;
  return Boolean(
    db
      .query(`SELECT 1 FROM runtime_credentials c
    LEFT JOIN runtime_credential_health h ON h.credential_id=c.id
    WHERE c.id=? AND c.enabled=1 AND c.status=? AND c.status IN ('cooldown','exhausted')
      AND c.updated_at=? AND c.fingerprint=? AND c.reset_at IS ?
      AND h.updated_at IS ? AND h.request_count IS ? AND h.cooldown_until IS ? AND h.reset_at IS ?
      AND COALESCE(c.reset_at,0)<=? AND COALESCE(h.cooldown_until,0)<=? AND COALESCE(h.reset_at,0)<=?
      AND NOT EXISTS (SELECT 1 FROM runtime_credential_windows WHERE credential_id=c.id AND until_ms>?)`)
      .get(
        c.id,
        c.status,
        c.updatedAt,
        c.fingerprint,
        c.resetAt ?? null,
        h?.updatedAt ?? null,
        h?.requestCount ?? null,
        h?.cooldownUntil ?? null,
        h?.resetAt ?? null,
        checkedAt,
        checkedAt,
        checkedAt,
        checkedAt,
      ),
  );
}

export function resetRuntimeCredentialHealth(
  id: string,
  proof?: ProfileCheck | ExpiryCheck,
): RuntimeCredentialHealthTransition {
  ensureRuntimeCredentialTables();
  const now = Date.now();
  executeWrite(
    getDb(),
    (db) => {
      const existing = db.prepare("SELECT id FROM runtime_credentials WHERE id = ?").get(id);
      if (!existing) throw new Error(`Runtime credential not found: ${id}`);
      if (proof) {
        if (id !== proof.credential.id) return;
        if ("checkedAt" in proof) {
          if (!sameExpiredCredential(db, proof)) return;
        } else if (
          !sameProfileFailure(db, proof.credential, proof.health, now) ||
          !db.query("SELECT 1 FROM runtime_profile_checks WHERE credential_id=? AND claim=?").get(id, proof.claim) ||
          !proof.isCurrentRevision()
        ) {
          return;
        }
      }
      db.run("DELETE FROM runtime_profile_checks WHERE credential_id=?", [id]);
      db.run("DELETE FROM runtime_credential_windows WHERE credential_id=?", [id]);
      db.prepare(
        `
        UPDATE runtime_credentials
        SET status = CASE WHEN enabled = 1 THEN 'healthy' ELSE 'disabled' END,
            last_error_code = NULL,
            last_error_reason = NULL,
            last_error_message_redacted = NULL,
            reset_at = NULL,
            updated_at = ?
        WHERE id = ?
      `,
      ).run(now, id);
      db.prepare(
        `
        UPDATE runtime_credential_health
        SET cooldown_until = NULL,
            reset_at = NULL,
            consecutive_failures = 0,
            last_failure_kind = NULL,
            last_failure_confidence = NULL,
            last_request_id = NULL,
            updated_at = ?
        WHERE credential_id = ?
      `,
      ).run(now, id);
      const refreshed = getRuntimeCredential(id);
      const shapeMismatch = refreshed?.enabled ? findRuntimeCredentialSecretShapeMismatch(refreshed) : null;
      if (shapeMismatch) applyRuntimeCredentialShapeInvalid(db, id, shapeMismatch.message, now);
    },
    { label: "runtime-credential-reset-health" },
  );
  return {
    credential: getRuntimeCredential(id) ?? failMissingCredential(id),
    health: getRuntimeCredentialHealth(id) ?? failMissingHealth(id),
  };
}

/**
 * Re-read healthy credentials whose bound secret is present in `env` and mark
 * shape mismatches invalid. Only call this with the daemon's env: a CLI shell
 * can hold different values, so read commands warn instead of persisting.
 */
export function reconcileRuntimeCredentialSecretShapes(env: Record<string, string | undefined> = process.env): number {
  ensureRuntimeCredentialTables();
  const items: RuntimeCredentialRecord[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = listRuntimeCredentials({ includeDisabled: true, limit: 500, offset });
    items.push(...page.items);
    if (page.items.length === 0 || offset + page.items.length >= page.total) break;
  }
  const pending = items.flatMap((credential) => {
    if (!credential.enabled || (credential.status !== "healthy" && credential.status !== "unknown")) return [];
    const mismatch = findRuntimeCredentialSecretShapeMismatch(credential, env);
    return mismatch ? [{ id: credential.id, message: mismatch.message }] : [];
  });
  if (!pending.length) return 0;
  const now = Date.now();
  executeWrite(
    getDb(),
    (db) => {
      for (const item of pending) applyRuntimeCredentialShapeInvalid(db, item.id, item.message, now);
    },
    { label: "runtime-credential-shape-reconcile" },
  );
  return pending.length;
}

export function applyRuntimeCredentialShapeInvalid(
  db: Database,
  credentialId: string,
  message: string,
  now = Date.now(),
): void {
  db.prepare(
    `
    UPDATE runtime_credentials
    SET status = CASE WHEN enabled = 1 THEN 'invalid' ELSE status END,
        last_error_code = 'secret_shape_mismatch',
        last_error_reason = 'auth_invalid',
        last_error_message_redacted = ?,
        updated_at = ?
    WHERE id = ?
  `,
  ).run(message, now, credentialId);
}

export function getRuntimeCredentialActiveAttemptCount(credentialId: string): number {
  ensureRuntimeCredentialTables();
  const row = getDb()
    .prepare(
      `
      SELECT COUNT(*) AS total
      FROM runtime_credential_attempts
      WHERE credential_id = ?
        AND completed_at IS NULL
        AND status IN ('reserved', 'started')
    `,
    )
    .get(credentialId) as { total: number } | undefined;
  return row?.total ?? 0;
}

export function reserveRuntimeCredentialAttempt(input: RuntimeCredentialAttemptReservationInput): string {
  ensureRuntimeCredentialTables();
  const now = input.now ?? Date.now();
  const id = `rcatt_${randomUUID()}`;
  executeWrite(
    getDb(),
    (db) => {
      const existing = db.prepare("SELECT id FROM runtime_credentials WHERE id = ?").get(input.credentialId);
      if (!existing) throw new Error(`Runtime credential not found: ${input.credentialId}`);
      db.prepare(
        `
        INSERT INTO runtime_credential_attempts (
          id, session_key, session_name, run_id, turn_id, runtime_provider, upstream_provider,
          model, credential_id, status, started_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
      `,
      ).run(
        id,
        input.sessionKey ?? null,
        input.sessionName ?? null,
        input.runId ?? null,
        input.turnId ?? null,
        input.runtimeProvider,
        input.upstreamProvider ?? null,
        input.model ?? null,
        input.credentialId,
        now,
        input.metadata ? JSON.stringify(input.metadata) : null,
      );
    },
    { label: "runtime-credential-attempt-reserve" },
  );
  return id;
}

export function markRuntimeCredentialAttemptStarted(attemptId: string | undefined, now = Date.now()): void {
  if (!attemptId) return;
  ensureRuntimeCredentialTables();
  executeWrite(
    getDb(),
    (db) => {
      db.prepare(
        `
        UPDATE runtime_credential_attempts
        SET status = 'started'
        WHERE id = ?
          AND completed_at IS NULL
          AND status = 'reserved'
      `,
      ).run(attemptId);
      db.prepare(
        `
        UPDATE runtime_credential_attempts
        SET started_at = COALESCE(started_at, ?)
        WHERE id = ?
      `,
      ).run(now, attemptId);
    },
    { label: "runtime-credential-attempt-start" },
  );
}

export function bindRuntimeCredentialAttemptTurn(attemptId: string | undefined, turnId: string | undefined): void {
  if (!attemptId || !turnId) return;
  ensureRuntimeCredentialTables();
  executeWrite(
    getDb(),
    (db) => {
      db.prepare(
        `
        UPDATE runtime_credential_attempts
        SET turn_id = COALESCE(turn_id, ?)
        WHERE id = ?
      `,
      ).run(turnId, attemptId);
    },
    { label: "runtime-credential-attempt-bind-turn" },
  );
}

export function completeRuntimeCredentialAttempt(
  attemptId: string | undefined,
  input: RuntimeCredentialAttemptCompletionInput,
): void {
  if (!attemptId) return;
  ensureRuntimeCredentialTables();
  const now = input.now ?? Date.now();
  executeWrite(
    getDb(),
    (db) => {
      db.prepare(
        `
        UPDATE runtime_credential_attempts
        SET status = ?,
            classifier_kind = ?,
            classifier_confidence = ?,
            completed_at = ?,
            metadata_json = ?
        WHERE id = ?
          AND completed_at IS NULL
      `,
      ).run(
        input.status,
        input.signal?.kind ?? null,
        input.signal?.confidence ?? null,
        now,
        input.metadata ? JSON.stringify(input.metadata) : null,
        attemptId,
      );
    },
    { label: "runtime-credential-attempt-complete" },
  );
}

export function recordRuntimeCredentialSuccess(
  credentialId: string,
  now = Date.now(),
): RuntimeCredentialHealthTransition {
  ensureRuntimeCredentialTables();
  executeWrite(
    getDb(),
    (db) => {
      const existing = db.prepare("SELECT id FROM runtime_credentials WHERE id = ?").get(credentialId);
      if (!existing) throw new Error(`Runtime credential not found: ${credentialId}`);
      if (rejectedCodexProfile(db, credentialId)) return;
      // A late success from a different handle cannot erase an active account limit.
      if (
        db.query("SELECT 1 FROM runtime_credential_windows WHERE credential_id=? AND until_ms>?").get(credentialId, now)
      )
        return;
      db.prepare(
        `
        UPDATE runtime_credentials
        SET status = CASE WHEN enabled = 1 THEN 'healthy' ELSE 'disabled' END,
            last_error_code = NULL,
            last_error_reason = NULL,
            last_error_message_redacted = NULL,
            reset_at = NULL,
            updated_at = ?
        WHERE id = ?
      `,
      ).run(now, credentialId);
      db.prepare(
        `
        INSERT INTO runtime_credential_health (
          credential_id, last_success_at, consecutive_failures, request_count, updated_at
        ) VALUES (?, ?, 0, 1, ?)
        ON CONFLICT(credential_id) DO UPDATE SET
          last_success_at = excluded.last_success_at,
          cooldown_until = NULL,
          reset_at = NULL,
          consecutive_failures = 0,
          request_count = runtime_credential_health.request_count + 1,
          updated_at = excluded.updated_at
      `,
      ).run(credentialId, now, now);
    },
    { label: "runtime-credential-success" },
  );
  return {
    credential: getRuntimeCredential(credentialId) ?? failMissingCredential(credentialId),
    health: getRuntimeCredentialHealth(credentialId) ?? failMissingHealth(credentialId),
  };
}

export function recordRuntimeCredentialFailure(
  credentialId: string,
  signal: RuntimeCredentialFailureSignal,
  now = Date.now(),
  /**
   * `secretRevision`: the revision the failing session resolved (`getRuntimeCredentialSecretRevision`). When it is
   * not the current one, the secret that failed was replaced since: an authentication failure is not the current
   * secret's, so the credential's status and health are left as they are.
   */
  options: { secretRevision?: number } = {},
): RuntimeCredentialHealthTransition {
  ensureRuntimeCredentialTables();
  const credential = getRuntimeCredential(credentialId);
  if (!credential) throw new Error(`Runtime credential not found: ${credentialId}`);
  // Structured/header resets must respect the same horizon as textual notices.
  // Preserve the refusal, but never display an invalid date or pin the slot indefinitely.
  if (
    isAccountWindow(signal) &&
    signal.resetAt !== undefined &&
    (!Number.isFinite(signal.resetAt) || signal.resetAt > now + MAX_RESET_HORIZON_MS)
  ) {
    signal = { ...signal, resetAt: undefined, retryAfterMs: undefined };
  }
  const nextStatus = statusForFailure(credential, signal);
  const cooldownUntil =
    signal.scope === "provider" && signal.kind === "rate_limited" ? undefined : cooldownUntilForFailure(signal, now);
  const providerHealth = providerHealthForSignal(signal, now);

  executeWrite(
    getDb(),
    (db) => {
      if (providerHealth) {
        db.prepare(
          `
          INSERT INTO runtime_provider_health (
            id, runtime_provider, upstream_provider, model, scope, kind, cooldown_until, last_request_id, reason, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            cooldown_until = excluded.cooldown_until,
            last_request_id = excluded.last_request_id,
            reason = excluded.reason,
            updated_at = excluded.updated_at
        `,
        ).run(
          providerHealth.id,
          providerHealth.runtimeProvider,
          providerHealth.upstreamProvider ?? null,
          providerHealth.model ?? null,
          providerHealth.scope ?? null,
          providerHealth.kind,
          providerHealth.cooldownUntil ?? null,
          providerHealth.lastRequestId ?? null,
          providerHealth.reason ?? null,
          now,
        );
      }
      if (
        options.secretRevision !== undefined &&
        (signal.kind === "auth_invalid" || signal.kind === "permission_denied")
      ) {
        const current = db
          .prepare("SELECT revision FROM runtime_credential_secret_revisions WHERE credential_id = ?")
          .get(credentialId) as { revision: number } | undefined;
        if ((current?.revision ?? 0) !== options.secretRevision) return;
      }
      const nativeProfile = credential.runtimeProvider === "codex" && credential.sourceKind === "provider-profile";
      const accountWindow =
        isAccountWindow(signal) && cooldownUntil !== undefined && cooldownUntil > now && signal.retryableByCredential;
      // Commit a deadline and its provider evidence together, in either order
      // relative to a 401. A shorter report cannot shorten health either.
      if (nativeProfile && accountWindow) {
        const recorded = db
          .query(`INSERT INTO runtime_credential_windows(credential_id,until_ms,provider_reset) VALUES(?,?,?)
          ON CONFLICT(credential_id) DO UPDATE SET until_ms=excluded.until_ms,provider_reset=excluded.provider_reset
          WHERE excluded.until_ms>until_ms`)
          .run(credentialId, cooldownUntil, signal.resetAt ?? null);
        if (!recorded.changes) return;
      }
      if (signal.kind !== "auth_invalid" && rejectedCodexProfile(db, credentialId)) return;
      if (signal.scope === "provider") {
        // A provider throttle must not remove an existing account deadline,
        // including an ordinary cooldown with no confirmed window.
        if (
          signal.kind === "rate_limited" &&
          db
            .query("SELECT 1 FROM runtime_credential_health WHERE credential_id=? AND cooldown_until>?")
            .get(credentialId, now)
        )
          return;
        // Shared pressure from an overlapping handle cannot replace an account reset.
        if (
          db
            .query("SELECT 1 FROM runtime_credential_windows WHERE credential_id=? AND until_ms>?")
            .get(credentialId, now)
        )
          return;
      }
      db.prepare(
        `
        UPDATE runtime_credentials
        SET status = ?,
            last_error_code = ?,
            last_error_reason = ?,
            last_error_message_redacted = ?,
            reset_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
      ).run(
        nextStatus,
        signal.providerCode ?? null,
        signal.kind,
        signal.message ?? null,
        signal.resetAt ?? cooldownUntil ?? null,
        now,
        credentialId,
      );
      db.prepare(
        `
        INSERT INTO runtime_credential_health (
          credential_id, last_failure_at, cooldown_until, reset_at, consecutive_failures,
          request_count, last_failure_kind, last_failure_confidence, last_request_id, updated_at
        ) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?)
        ON CONFLICT(credential_id) DO UPDATE SET
          last_failure_at = excluded.last_failure_at,
          cooldown_until = excluded.cooldown_until,
          reset_at = excluded.reset_at,
          consecutive_failures = runtime_credential_health.consecutive_failures + 1,
          request_count = runtime_credential_health.request_count + 1,
          last_failure_kind = excluded.last_failure_kind,
          last_failure_confidence = excluded.last_failure_confidence,
          last_request_id = excluded.last_request_id,
          updated_at = excluded.updated_at
      `,
      ).run(
        credentialId,
        now,
        cooldownUntil ?? null,
        signal.resetAt ?? cooldownUntil ?? null,
        signal.kind,
        signal.confidence,
        signal.requestId ?? null,
        now,
      );

      if (nativeProfile) return;
      db.run("DELETE FROM runtime_credential_windows WHERE credential_id=?", [credentialId]);
      // Only a proven account/credential constraint permits an automatic slot change.
      // The synthetic hourly recheck is never the provider's promised reset.
      if (accountWindow) {
        db.run(
          `INSERT OR REPLACE INTO runtime_credential_windows(credential_id,until_ms,provider_reset)
                VALUES(?,?,?)`,
          [credentialId, cooldownUntil, signal.resetAt ?? null],
        );
      }
    },
    { label: "runtime-credential-failure" },
  );

  return {
    credential: getRuntimeCredential(credentialId) ?? failMissingCredential(credentialId),
    health: getRuntimeCredentialHealth(credentialId) ?? failMissingHealth(credentialId),
    ...(providerHealth ? { providerHealth } : {}),
  };
}

export function recordRuntimeCredentialLimitPressure(
  credentialId: string,
  signal: RuntimeCredentialFailureSignal,
  now = Date.now(),
): RuntimeCredentialHealthTransition {
  ensureRuntimeCredentialTables();
  const credential = getRuntimeCredential(credentialId);
  if (!credential) throw new Error(`Runtime credential not found: ${credentialId}`);
  const cooldownUntil = limitPressureCooldownUntil(signal, now);

  executeWrite(
    getDb(),
    (db) => {
      if (rejectedCodexProfile(db, credentialId)) return;
      // A pressure estimate is weaker evidence than a live account rejection.
      if (
        db.query("SELECT 1 FROM runtime_credential_windows WHERE credential_id=? AND until_ms>?").get(credentialId, now)
      )
        return;
      db.prepare(
        `
        UPDATE runtime_credentials
        SET status = CASE WHEN enabled = 1 THEN 'cooldown' ELSE 'disabled' END,
            last_error_code = ?,
            last_error_reason = ?,
            last_error_message_redacted = ?,
            reset_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
      ).run(
        signal.providerCode ?? null,
        "near_limit",
        signal.message ?? null,
        signal.resetAt ?? cooldownUntil,
        now,
        credentialId,
      );
      db.prepare(
        `
        INSERT INTO runtime_credential_health (
          credential_id, last_failure_at, cooldown_until, reset_at, consecutive_failures,
          request_count, last_failure_kind, last_failure_confidence, last_request_id, updated_at
        ) VALUES (?, NULL, ?, ?, 0, 1, NULL, NULL, ?, ?)
        ON CONFLICT(credential_id) DO UPDATE SET
          last_failure_at = NULL,
          cooldown_until = excluded.cooldown_until,
          reset_at = excluded.reset_at,
          consecutive_failures = 0,
          request_count = runtime_credential_health.request_count + 1,
          last_failure_kind = NULL,
          last_failure_confidence = NULL,
          last_request_id = excluded.last_request_id,
          updated_at = excluded.updated_at
      `,
      ).run(credentialId, cooldownUntil, signal.resetAt ?? cooldownUntil, signal.requestId ?? null, now);
    },
    { label: "runtime-credential-limit-pressure" },
  );

  return {
    credential: getRuntimeCredential(credentialId) ?? failMissingCredential(credentialId),
    health: getRuntimeCredentialHealth(credentialId) ?? failMissingHealth(credentialId),
  };
}

export function listRuntimeProviderHealth(): RuntimeCredentialProviderHealth[] {
  ensureRuntimeCredentialTables();
  const rows = getDb()
    .prepare("SELECT * FROM runtime_provider_health ORDER BY updated_at DESC, id ASC")
    .all() as RuntimeProviderHealthRow[];
  return rows.map(rowToProviderHealth);
}

export function serializeRuntimeCredential(
  record: RuntimeCredentialRecord,
  options: { includeBindings?: boolean } = {},
) {
  const base = {
    id: record.id,
    label: record.label,
    runtimeProvider: record.runtimeProvider,
    upstreamProvider: record.upstreamProvider ?? null,
    modelAllowlist: record.modelAllowlist,
    modelDenylist: record.modelDenylist,
    agentAllowlist: record.agentAllowlist,
    taskProfileAllowlist: record.taskProfileAllowlist,
    priority: record.priority,
    weight: record.weight ?? null,
    enabled: record.enabled,
    status: record.status,
    authMethod: record.authMethod ?? null,
    sourceKind: record.sourceKind ?? null,
    strategyHint: record.strategyHint ?? null,
    sessionCompatibilityKey: record.sessionCompatibilityKey ?? null,
    authProfileRef: record.authProfileRef ? redactPath(record.authProfileRef) : null,
    fingerprint: record.fingerprint,
    sensitiveEnvKeys: record.sensitiveEnvKeys.map(redactEnvName),
    remoteForwardEnvKeys: record.remoteForwardEnvKeys.map(redactEnvName),
    lastErrorCode: record.lastErrorCode ?? null,
    lastErrorReason: record.lastErrorReason ?? null,
    lastErrorMessageRedacted: record.lastErrorMessageRedacted ?? null,
    resetAt: record.resetAt ?? null,
    notes: record.notes ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (!options.includeBindings) return base;
  return {
    ...base,
    bindings: record.bindings.map((binding) => ({
      id: binding.id,
      sourceKind: binding.sourceKind,
      targetKind: binding.targetKind,
      targetName: redactEnvName(binding.targetName),
      secretRef: redactSecretRef(binding.secretRef),
      sourceHint: binding.sourceHint ? redactEnvName(binding.sourceHint) : null,
      sensitive: binding.sensitive,
      remoteForward: binding.remoteForward,
    })),
  };
}

function validateRuntimeCredentialInput(input: RuntimeCredentialInput): void {
  // The raw value, first: a control at an edge must not be trimmed away before the rule sees it.
  assertRuntimeCredentialLabelPrintable(input.label);
  if (!input.label.trim()) throw new Error("Credential label is required");
  if (typeof input.runtimeProvider !== "string") throw new Error("Runtime provider is required");
  assertRuntimeCredentialIdentifiers(input);
  if (input.authMethod === "model-broker") {
    throw new Error("Model-broker routes must be leased by a registered broker, not stored as local credentials");
  }
  if (!input.bindings.length) {
    throw new Error("At least one secret binding is required");
  }
  for (const binding of input.bindings) {
    if (!binding.targetName.trim()) throw new Error("Secret binding targetName is required");
    if (!binding.secretRef.trim()) throw new Error("Secret binding secretRef is required");
    if (binding.secretRef.includes("\n"))
      throw new Error("Secret binding secretRef must be a reference, not a raw multiline value");
  }
}

function rowToCredential(
  row: RuntimeCredentialRow,
  bindingRows: RuntimeCredentialSecretBindingRow[],
): RuntimeCredentialRecord {
  return {
    id: row.id,
    label: row.label,
    runtimeProvider: row.runtime_provider,
    ...(row.upstream_provider ? { upstreamProvider: row.upstream_provider } : {}),
    modelAllowlist: parseList(row.model_allowlist_json),
    modelDenylist: parseList(row.model_denylist_json),
    agentAllowlist: parseList(row.agent_allowlist_json),
    taskProfileAllowlist: parseList(row.task_profile_allowlist_json),
    priority: row.priority,
    ...(row.weight !== null ? { weight: row.weight } : {}),
    enabled: Boolean(row.enabled),
    status: row.status,
    ...(row.auth_method ? { authMethod: row.auth_method } : {}),
    ...(row.source_kind ? { sourceKind: row.source_kind as RuntimeCredentialRecord["sourceKind"] } : {}),
    ...(row.strategy_hint ? { strategyHint: row.strategy_hint as RuntimeCredentialRecord["strategyHint"] } : {}),
    ...(row.session_compatibility_key ? { sessionCompatibilityKey: row.session_compatibility_key } : {}),
    ...(row.auth_profile_ref ? { authProfileRef: row.auth_profile_ref } : {}),
    fingerprint: row.fingerprint,
    sensitiveEnvKeys: parseList(row.sensitive_env_keys_json),
    remoteForwardEnvKeys: parseList(row.remote_forward_env_keys_json),
    ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
    ...(row.last_error_reason ? { lastErrorReason: row.last_error_reason } : {}),
    ...(row.last_error_message_redacted ? { lastErrorMessageRedacted: row.last_error_message_redacted } : {}),
    ...(row.reset_at !== null ? { resetAt: row.reset_at } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    bindings: bindingRows.map(rowToBinding),
  };
}

function rowToBinding(row: RuntimeCredentialSecretBindingRow): RuntimeCredentialSecretBinding {
  return {
    id: row.id,
    credentialId: row.credential_id,
    sourceKind: row.source_kind,
    targetKind: row.target_kind,
    targetName: row.target_name,
    secretRef: row.secret_ref,
    ...(row.source_hint ? { sourceHint: row.source_hint } : {}),
    sensitive: Boolean(row.sensitive),
    remoteForward: Boolean(row.remote_forward),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToHealth(row: RuntimeCredentialHealthRow): RuntimeCredentialHealth {
  return {
    credentialId: row.credential_id,
    ...(row.last_success_at !== null ? { lastSuccessAt: row.last_success_at } : {}),
    ...(row.last_failure_at !== null ? { lastFailureAt: row.last_failure_at } : {}),
    ...(row.cooldown_until !== null ? { cooldownUntil: row.cooldown_until } : {}),
    ...(row.reset_at !== null ? { resetAt: row.reset_at } : {}),
    consecutiveFailures: row.consecutive_failures,
    requestCount: row.request_count,
    ...(row.last_failure_kind ? { lastFailureKind: row.last_failure_kind } : {}),
    ...(row.last_failure_confidence ? { lastFailureConfidence: row.last_failure_confidence } : {}),
    ...(row.last_request_id ? { lastRequestId: row.last_request_id } : {}),
    updatedAt: row.updated_at,
  };
}

function rowToProviderHealth(row: RuntimeProviderHealthRow): RuntimeCredentialProviderHealth {
  return {
    id: row.id,
    runtimeProvider: row.runtime_provider,
    ...(row.upstream_provider ? { upstreamProvider: row.upstream_provider } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.scope ? { scope: row.scope } : {}),
    kind: row.kind,
    ...(row.cooldown_until !== null ? { cooldownUntil: row.cooldown_until } : {}),
    ...(row.last_request_id ? { lastRequestId: row.last_request_id } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    updatedAt: row.updated_at,
  };
}

function statusForFailure(
  credential: RuntimeCredentialRecord,
  signal: RuntimeCredentialFailureSignal,
): RuntimeCredentialStatus {
  if (!credential.enabled) return "disabled";
  if (signal.kind === "rate_limited" && signal.scope !== "provider") return "cooldown";
  if (signal.kind === "quota_exhausted" || signal.kind === "billing_blocked") return "exhausted";
  if (signal.kind === "auth_invalid") return credential.authMethod?.includes("oauth") ? "needs_reauth" : "invalid";
  if (signal.kind === "permission_denied")
    return signal.scope === "credential" || signal.scope === "account" ? "invalid" : "healthy";
  return credential.status === "disabled" ? "disabled" : credential.status;
}

/**
 * Re-check window for an exhausted quota whose reset time the provider did not
 * give in any form (event, header or notice text). Provider usage windows
 * (Claude five-hour and weekly, Codex windows) can reset at any hour, so a
 * 24-hour guess kept a credential out of the pool for up to a day after its
 * limit had already reset (27/11: a weekly limit that reset at 14:00 stayed
 * blocked until 11:25 the next day and emptied the pool). Re-checking hourly
 * costs at most one failed attempt per hour on a credential that is still
 * exhausted; that attempt is classified again and re-arms the window.
 */
const UNKNOWN_QUOTA_RESET_RECHECK_MS = 60 * 60_000;
/** Billing blocks clear on a payment, not on a usage window; keep the day. */
const BILLING_BLOCK_RECHECK_MS = 24 * 60 * 60_000;

function cooldownUntilForFailure(signal: RuntimeCredentialFailureSignal, now: number): number | undefined {
  if (signal.resetAt) return signal.resetAt;
  if (signal.retryAfterMs) return now + signal.retryAfterMs;
  if (signal.kind === "rate_limited") return now + 60_000;
  if (signal.kind === "quota_exhausted") return now + UNKNOWN_QUOTA_RESET_RECHECK_MS;
  if (signal.kind === "billing_blocked") return now + BILLING_BLOCK_RECHECK_MS;
  return undefined;
}

function limitPressureCooldownUntil(signal: RuntimeCredentialFailureSignal, now: number): number {
  if (signal.resetAt) return signal.resetAt;
  for (const dimension of signal.limitDimensions ?? []) {
    if (dimension.resetAt) return dimension.resetAt;
  }
  return now + 60_000;
}

function providerHealthForSignal(
  signal: RuntimeCredentialFailureSignal,
  now: number,
): RuntimeCredentialProviderHealth | undefined {
  if (signal.scope !== "provider" && signal.kind !== "provider_overloaded" && signal.kind !== "network_transient") {
    return undefined;
  }
  const id = [
    "provider",
    signal.runtimeProvider,
    signal.upstreamProvider ?? "_",
    signal.model ?? "_",
    signal.scope ?? "provider",
  ].join(":");
  return {
    id,
    runtimeProvider: signal.runtimeProvider,
    ...(signal.upstreamProvider ? { upstreamProvider: signal.upstreamProvider } : {}),
    ...(signal.model ? { model: signal.model } : {}),
    scope: signal.scope ?? "provider",
    kind: signal.kind,
    cooldownUntil: cooldownUntilForFailure(signal, now) ?? now + 60_000,
    ...(signal.requestId ? { lastRequestId: signal.requestId } : {}),
    ...(signal.message ? { reason: signal.message } : {}),
    updatedAt: now,
  };
}

function computeRuntimeCredentialFingerprint(input: RuntimeCredentialInput & { id: string }): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      id: input.id,
      label: input.label,
      runtimeProvider: input.runtimeProvider,
      upstreamProvider: input.upstreamProvider ?? null,
      authMethod: input.authMethod ?? null,
      authProfileRef: input.authProfileRef ?? null,
      bindings: input.bindings.map((binding) => ({
        sourceKind: binding.sourceKind,
        targetKind: binding.targetKind,
        targetName: binding.targetName,
        secretRef: binding.secretRef,
      })),
    }),
  );
  return `sha256:${hash.digest("hex").slice(0, 24)}`;
}

function inferSensitiveEnvKeys(input: RuntimeCredentialInput): string[] {
  return uniqueStrings(
    input.bindings.flatMap((binding) => {
      const keys = [];
      if (binding.sourceKind === "env") keys.push(envNameFromSecretRef(binding.secretRef));
      if (binding.targetKind === "env") keys.push(binding.targetName);
      return keys.filter(Boolean) as string[];
    }),
  );
}

function inferRemoteForwardEnvKeys(input: RuntimeCredentialInput): string[] {
  return uniqueStrings(
    input.bindings
      .filter((binding) => binding.remoteForward && binding.targetKind === "env")
      .map((binding) => binding.targetName),
  );
}

function stringifyList(value: string[] | undefined): string | null {
  const normalized = uniqueStrings(value ?? []);
  return normalized.length ? JSON.stringify(normalized) : null;
}

function parseList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
  } catch {
    return [];
  }
  return [];
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
}

function normalizeOptional(value: string | undefined | null): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function envNameFromSecretRef(secretRef: string): string | null {
  return secretRef.startsWith("env:") ? secretRef.slice("env:".length) : null;
}

function redactSecretRef(secretRef: string): string {
  if (secretRef.startsWith("env:")) return `env:${redactEnvName(secretRef.slice(4))}`;
  if (secretRef.startsWith("file:")) return `file:${redactPath(secretRef.slice(5))}`;
  const [kind] = secretRef.split(":", 1);
  return kind ? `${kind}:[redacted]` : "[redacted]";
}

function redactEnvName(value: string): string {
  if (!value) return value;
  const parts = value.split("_");
  if (parts.length <= 2) return value;
  return `${parts[0]}_${parts[1]}_[redacted]`;
}

function redactPath(value: string): string {
  return value.replace(/\/Users\/[^/]+/g, "/Users/[redacted]");
}

function failMissingCredential(id: string): never {
  throw new Error(`Runtime credential not found after write: ${id}`);
}

function failMissingHealth(id: string): never {
  throw new Error(`Runtime credential health not found after write: ${id}`);
}
