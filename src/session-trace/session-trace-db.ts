import { redactSecretsInText } from "../cli/redaction.js";
import { createHash } from "node:crypto";
import {
  errorDiagnostic,
  projectDiagnosticContext,
  projectFailureDiagnostic,
  redactDiagnosticText,
} from "../utils/error-diagnostic.js";
import { safeDiagnosticField } from "../../packages/ravi-os-sdk/src/diagnostic-redactor.js";
import { getDb } from "../router/router-db.js";
import { normalizeLimitOffsetPage, normalizePageLimit, type ListPage } from "../utils/pagination.js";
import type {
  JsonValue,
  RecordSessionBlobInput,
  RecordSessionEventInput,
  RedactionResult,
  SessionEventRecord,
  SessionTraceBlobRecord,
  SessionTurnOutputState,
  SessionTurnRecord,
  UpsertSessionTurnInput,
} from "./types.js";

const REDACTED = "[REDACTED]";

const SECRET_KEY_PATTERN =
  /(^|[_\-.\s])(api[_\-.\s]*key|token|secret|password|passwd|pwd|credential|credentials|cookie|authorization|auth|bearer|private[_\-.\s]*key|access[_\-.\s]*token|refresh[_\-.\s]*token|client[_\-.\s]*secret|context[_\-.\s]*key)([_\-.\s]|$)/i;

const SECRET_ASSIGNMENT_PATTERN =
  /\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|COOKIE|AUTHORIZATION|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|CONTEXT_KEY)[A-Z0-9_]*)=([^\s"']+)/g;

/**
 * Raw `session_events` row. Exported for the test-only unbounded reader in
 * `src/test/session-trace-events.ts`; product code has no reason to touch it.
 */
export interface SessionEventRow {
  id: number;
  session_key: string;
  session_name: string | null;
  agent_id: string | null;
  run_id: string | null;
  turn_id: string | null;
  seq: number;
  event_type: string;
  event_group: string;
  status: string | null;
  timestamp: number;
  source_channel: string | null;
  source_account_id: string | null;
  source_chat_id: string | null;
  source_thread_id: string | null;
  canonical_chat_id: string | null;
  actor_type: string | null;
  contact_id: string | null;
  actor_agent_id: string | null;
  platform_identity_id: string | null;
  raw_sender_id: string | null;
  normalized_sender_id: string | null;
  identity_confidence: number | null;
  identity_provenance_json: string | null;
  message_id: string | null;
  provider: string | null;
  model: string | null;
  payload_json: string | null;
  preview: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: number;
}

interface SessionTraceBlobRow {
  sha256: string;
  kind: string;
  size_bytes: number;
  content_text: string | null;
  content_json: string | null;
  redacted: number;
  created_at: number;
}

interface SessionTurnRow {
  turn_id: string;
  session_key: string;
  session_name: string | null;
  run_id: string | null;
  agent_id: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  thinking: string | null;
  cwd: string | null;
  status: string;
  resume: number;
  fork: number;
  provider_session_id_before: string | null;
  provider_session_id_after: string | null;
  user_prompt_sha256: string | null;
  system_prompt_sha256: string | null;
  request_blob_sha256: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  error: string | null;
  abort_reason: string | null;
  output_state?: string | null;
  started_at: number;
  completed_at: number | null;
  updated_at: number;
}

export interface ContactSessionSummary {
  sessionKey: string;
  sessionName: string | null;
  agentId: string | null;
  eventCount: number;
  messageCount: number;
  firstSeenAt: number | null;
  lastSeenAt: number | null;
  latestEventType: string | null;
  latestPreview: string | null;
  latestMessageId: string | null;
}

export interface ContactSessionSummaryPage extends ListPage<ContactSessionSummary> {
  contactId: string;
}

export interface ContactSessionEventPage extends ListPage<SessionEventRecord> {
  contactId: string;
}

const CONTACT_ACTIVITY_GROUP_SQL = "'channel', 'routing', 'prompt', 'dispatch', 'response', 'delivery', 'session'";

type StoredTurn = {
  turnId: string;
  sessionKey: string;
  sessionName: string | null;
  runId: string | null;
  agentId: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  thinking: string | null;
  cwd: string | null;
  status: string;
  resume: boolean;
  fork: boolean;
  providerSessionIdBefore: string | null;
  providerSessionIdAfter: string | null;
  userPromptSha256: string | null;
  systemPromptSha256: string | null;
  requestBlobSha256: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: number | null;
  error: string | null;
  abortReason: string | null;
  outputState: SessionTurnOutputState | null;
  startedAt: number;
  completedAt: number | null;
  updatedAt: number;
};

function requireText(value: string | undefined | null, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`${name} is required`);
  }
  return trimmed;
}

function nullableText(value: string | undefined | null): string | null {
  return value ?? null;
}

function hasOwn<T extends object, K extends PropertyKey>(value: T, key: K): value is T & Record<K, unknown> {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function redactText(value: string): RedactionResult<string> {
  let redacted = false;
  let next = value.replace(SECRET_ASSIGNMENT_PATTERN, (_match, key: string) => {
    redacted = true;
    return `${key}=${REDACTED}`;
  });

  next = next.replace(/\b(authorization\s*[:=]\s*)bearer\s+[^\s,;]+/gi, (_match, prefix: string) => {
    redacted = true;
    return `${prefix}Bearer ${REDACTED}`;
  });

  next = next.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, () => {
    redacted = true;
    return `Bearer ${REDACTED}`;
  });

  next = next.replace(
    /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|token|authorization|cookie|context[_-]?key)["']?\s*[:=]\s*["'])([^"'\s,;}]+)/gi,
    (_match, prefix: string) => {
      redacted = true;
      return `${prefix}${REDACTED}`;
    },
  );

  return { value: next, redacted };
}

function toJsonValue(value: unknown, seen = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const mapped = value.map((item) =>
      item === undefined || typeof item === "function" || typeof item === "symbol" ? null : toJsonValue(item, seen),
    );
    seen.delete(value);
    return mapped;
  }
  if (isRecord(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const record: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        continue;
      }
      record[key] = toJsonValue(item, seen);
    }
    seen.delete(value);
    return record;
  }
  return String(value);
}

function redactJsonValue(value: JsonValue, keyHint?: string): RedactionResult<JsonValue> {
  if (keyHint && isSecretKey(keyHint)) {
    return { value: REDACTED, redacted: true };
  }

  if (typeof value === "string") {
    return redactText(value);
  }

  if (Array.isArray(value)) {
    let redacted = false;
    const mapped = value.map((item) => {
      const result = redactJsonValue(item, keyHint);
      redacted ||= result.redacted;
      return result.value;
    });
    return { value: mapped, redacted };
  }

  if (value !== null && typeof value === "object") {
    let redacted = false;
    const record: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort()) {
      const result = redactJsonValue(value[key], key);
      redacted ||= result.redacted;
      record[key] = result.value;
    }
    return { value: record, redacted };
  }

  return { value, redacted: false };
}

export function redactJson(value: unknown): RedactionResult<JsonValue> {
  return redactJsonValue(toJsonValue(value));
}

export function stableStringifyJson(value: unknown): string {
  return JSON.stringify(toJsonValue(value));
}

// Do not bind or return something the host would need to redact. Diagnostic
// normalization also removes ordinary bracketed message headers, so use the
// text redactors here and reject credential assignments even outside JSON.
export function safeJournalField(value: string): boolean {
  const assignment =
    /\b(?:password|passwd|api[_-]?key|token|secret|authorization|cookie|credential|context[_-]?key)["']?\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^\s/]+:[^\s/]+@/i;
  return (
    !value.includes("rctx_") &&
    !assignment.test(value) &&
    !redactText(value).redacted &&
    redactSecretsInText(value) === value
  );
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256Text(stableStringifyJson(value));
}

function parseJsonValue(raw: string | null): JsonValue | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return null;
  }
}

function nextEventSeq(input: RecordSessionEventInput): number {
  const db = getDb();
  if (input.runId) {
    const row = db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM session_events WHERE run_id = ?")
      .get(input.runId) as { seq: number };
    return row.seq;
  }
  if (input.turnId) {
    const row = db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM session_events WHERE turn_id = ?")
      .get(input.turnId) as { seq: number };
    return row.seq;
  }

  const row = db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM session_events WHERE session_key = ?")
    .get(input.sessionKey) as { seq: number };
  return row.seq;
}

/** Row mapper for `session_events`. Exported so the test-only unbounded reader can
 * reuse it instead of duplicating the payload/preview decoding. */
export function rowToSessionEvent(row: SessionEventRow): SessionEventRecord {
  return {
    id: row.id,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    agentId: row.agent_id,
    runId: row.run_id,
    turnId: row.turn_id,
    seq: row.seq,
    eventType: row.event_type,
    eventGroup: row.event_group,
    status: row.status,
    timestamp: row.timestamp,
    sourceChannel: row.source_channel,
    sourceAccountId: row.source_account_id,
    sourceChatId: row.source_chat_id,
    sourceThreadId: row.source_thread_id,
    canonicalChatId: row.canonical_chat_id,
    actorType: row.actor_type,
    contactId: row.contact_id,
    actorAgentId: row.actor_agent_id,
    platformIdentityId: row.platform_identity_id,
    rawSenderId: row.raw_sender_id,
    normalizedSenderId: row.normalized_sender_id,
    identityConfidence: row.identity_confidence,
    identityProvenance: parseJsonValue(row.identity_provenance_json),
    messageId: row.message_id,
    provider: row.provider,
    model: row.model,
    payloadJson: parseJsonValue(row.payload_json),
    preview: row.preview,
    error: row.error,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

function rowToSessionTraceBlob(row: SessionTraceBlobRow): SessionTraceBlobRecord {
  return {
    sha256: row.sha256,
    kind: row.kind,
    sizeBytes: row.size_bytes,
    contentText: row.content_text,
    contentJson: parseJsonValue(row.content_json),
    redacted: row.redacted === 1,
    createdAt: row.created_at,
  };
}

function rowToSessionTurn(row: SessionTurnRow): SessionTurnRecord {
  return {
    turnId: row.turn_id,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    runId: row.run_id,
    agentId: row.agent_id,
    provider: row.provider,
    model: row.model,
    effort: row.effort,
    thinking: row.thinking,
    cwd: row.cwd,
    status: row.status,
    resume: row.resume === 1,
    fork: row.fork === 1,
    providerSessionIdBefore: row.provider_session_id_before,
    providerSessionIdAfter: row.provider_session_id_after,
    userPromptSha256: row.user_prompt_sha256,
    systemPromptSha256: row.system_prompt_sha256,
    requestBlobSha256: row.request_blob_sha256,
    // NULL is "the provider reported no usage", never zero (sessions/turn-output inv. 7).
    inputTokens: row.input_tokens ?? null,
    outputTokens: row.output_tokens ?? null,
    cacheReadTokens: row.cache_read_tokens ?? null,
    cacheCreationTokens: row.cache_creation_tokens ?? null,
    costUsd: row.cost_usd ?? null,
    error: row.error,
    abortReason: row.abort_reason,
    outputState: toOutputState(row.output_state),
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

function projectFailureEventPayload(input: RecordSessionEventInput): Record<string, unknown> {
  const source = input.payloadJson;
  const controls: Record<string, string | number | boolean> = {};
  for (const field of ["reason", "abort_reason", "agentId", "credentialFailureKind", "recoveryKind"] as const) {
    const value = safeDiagnosticField(source, field);
    if (
      typeof value === "string" &&
      /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/.test(value) &&
      redactDiagnosticText(value) === value
    )
      controls[field] = value;
  }
  const stage = safeDiagnosticField(source, "stage");
  if (stage === "dispatch" || stage === "launch") controls.stage = stage;
  for (const field of ["previousModel", "nextModel"] as const) {
    const model = projectDiagnosticContext({ model: safeDiagnosticField(source, field) }).model;
    if (model) controls[field] = model;
  }
  const strategy = safeDiagnosticField(source, "strategy");
  if (strategy === "direct-set" || strategy === "restart-next-turn") controls.strategy = strategy;
  const fallback = safeDiagnosticField(source, "fallback");
  if (fallback === "restart-next-turn") controls.fallback = fallback;
  for (const field of [
    "userFacing",
    "autoRecovered",
    "recoverable",
    "suppressedRecoverable",
    "credentialRetry",
    "credentialHold",
    "credentialAgentRestricted",
    "credentialQuotaExhausted",
    "resumeStashedMessages",
    "userResponseSuppressed",
    "is_error",
  ] as const) {
    const value = safeDiagnosticField(source, field);
    if (typeof value === "boolean") controls[field] = value;
  }
  for (const field of ["restartAttempts", "stashedQueueSize"] as const) {
    const value = safeDiagnosticField(source, field);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) controls[field] = value;
  }

  const hasDiagnostic = (value: unknown): boolean =>
    typeof value === "string" ||
    value instanceof Error ||
    ["message", "cause", "error"].some((field) => safeDiagnosticField(value, field) != null);
  if (hasDiagnostic(source)) return { ...controls, ...projectFailureDiagnostic(source) };

  // Event payloads often contain only lifecycle controls. The actual failure
  // lives on the event; provider details contribute only their diagnostic shape.
  const rawEvent = safeDiagnosticField(source, "rawEvent");
  const diagnostic = errorDiagnostic({
    message: input.error,
    cause: hasDiagnostic(rawEvent) ? rawEvent : undefined,
    context: safeDiagnosticField(source, "context"),
    provider: input.provider,
    model: input.model,
  });
  return {
    ...controls,
    message: typeof input.error === "string" ? redactDiagnosticText(input.error) : diagnostic.cause,
    ...diagnostic,
  };
}

export function recordSessionEvent(input: RecordSessionEventInput): SessionEventRecord {
  const db = getDb();
  const now = Date.now();
  const failure = Boolean(input.error) || /(?:^|[._-])(?:error|failed|failure)(?:$|[._-])/.test(input.eventType);
  const payload = hasOwn(input, "payloadJson")
    ? failure
      ? { value: projectFailureEventPayload(input) }
      : redactJson(input.payloadJson)
    : null;
  const preview =
    input.preview === undefined || input.preview === null
      ? null
      : failure
        ? redactDiagnosticText(input.preview)
        : redactText(input.preview).value;
  const error = input.error === undefined || input.error === null ? null : redactDiagnosticText(input.error);
  const identityProvenance =
    input.identityProvenance === undefined || input.identityProvenance === null
      ? null
      : redactJson(input.identityProvenance);
  const seq = input.seq ?? nextEventSeq(input);
  const timestamp = input.timestamp ?? now;
  const createdAt = input.createdAt ?? now;

  const result = db
    .prepare(
      `
      INSERT INTO session_events (
        session_key, session_name, agent_id, run_id, turn_id, seq, event_type, event_group,
        status, timestamp, source_channel, source_account_id, source_chat_id, source_thread_id,
        canonical_chat_id, actor_type, contact_id, actor_agent_id, platform_identity_id,
        raw_sender_id, normalized_sender_id, identity_confidence, identity_provenance_json,
        message_id, provider, model, payload_json, preview, error, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      requireText(input.sessionKey, "sessionKey"),
      nullableText(input.sessionName),
      nullableText(input.agentId),
      nullableText(input.runId),
      nullableText(input.turnId),
      seq,
      requireText(input.eventType, "eventType"),
      requireText(input.eventGroup, "eventGroup"),
      nullableText(input.status),
      timestamp,
      nullableText(input.sourceChannel),
      nullableText(input.sourceAccountId),
      nullableText(input.sourceChatId),
      nullableText(input.sourceThreadId),
      nullableText(input.canonicalChatId),
      nullableText(input.actorType),
      nullableText(input.contactId),
      nullableText(input.actorAgentId),
      nullableText(input.platformIdentityId),
      nullableText(input.rawSenderId),
      nullableText(input.normalizedSenderId),
      input.identityConfidence ?? null,
      identityProvenance ? stableStringifyJson(identityProvenance.value) : null,
      nullableText(input.messageId),
      nullableText(input.provider),
      nullableText(input.model),
      payload ? stableStringifyJson(payload.value) : null,
      preview,
      error,
      input.durationMs ?? null,
      createdAt,
    );

  const row = db.prepare("SELECT * FROM session_events WHERE id = ?").get(result.lastInsertRowid) as SessionEventRow;
  return rowToSessionEvent(row);
}

export function recordSessionBlob(input: RecordSessionBlobInput): SessionTraceBlobRecord {
  const db = getDb();
  const hasText = hasOwn(input, "contentText") && input.contentText !== undefined;
  const hasJson = hasOwn(input, "contentJson") && input.contentJson !== undefined;
  if (hasText === hasJson) {
    throw new Error("recordSessionBlob requires exactly one of contentText or contentJson");
  }

  const kind = requireText(input.kind, "kind");
  const createdAt = input.createdAt ?? Date.now();
  let contentText: string | null = null;
  let contentJson: string | null = null;
  let redacted = false;
  let storedContent: string;

  if (hasText) {
    const failure = /(?:^|[._-])(?:error|failure|diagnostic)(?:$|[._-])/.test(kind);
    const result = failure
      ? {
          value: redactDiagnosticText(input.contentText),
          redacted: redactDiagnosticText(input.contentText) !== input.contentText,
        }
      : redactText(input.contentText);
    contentText = result.value;
    redacted = result.redacted;
    storedContent = contentText;
  } else {
    const failure = /(?:^|[._-])(?:error|failure|diagnostic)(?:$|[._-])/.test(kind);
    const result = failure
      ? { value: projectFailureDiagnostic(input.contentJson), redacted: true }
      : redactJson(input.contentJson);
    contentJson = stableStringifyJson(result.value);
    redacted = failure || result.redacted;
    storedContent = contentJson;
  }

  const sha256 = sha256Text(storedContent);
  db.prepare(
    `
    INSERT OR IGNORE INTO session_trace_blobs (
      sha256, kind, size_bytes, content_text, content_json, redacted, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(sha256, kind, Buffer.byteLength(storedContent, "utf8"), contentText, contentJson, redacted ? 1 : 0, createdAt);

  return getSessionTraceBlob(sha256)!;
}

function getExistingTurn(turnId: string): StoredTurn | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM session_turns WHERE turn_id = ?").get(turnId) as SessionTurnRow | undefined;
  return row ? rowToSessionTurn(row) : null;
}

function pickText<K extends keyof UpsertSessionTurnInput>(
  input: UpsertSessionTurnInput,
  key: K,
  current: string | null,
): string | null {
  if (!hasOwn(input, key) || input[key] === undefined) return current;
  return (input[key] as string | null) ?? null;
}

function pickNumber<K extends keyof UpsertSessionTurnInput>(
  input: UpsertSessionTurnInput,
  key: K,
  current: number | null,
): number | null {
  if (!hasOwn(input, key) || input[key] === undefined) return current;
  const value = input[key];
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) ? value : current;
}

function toOutputState(value: unknown): SessionTurnOutputState | null {
  return value === "final" || value === "incomplete" || value === "silent" ? value : null;
}

function pickBoolean<K extends keyof UpsertSessionTurnInput>(
  input: UpsertSessionTurnInput,
  key: K,
  current: boolean,
): boolean {
  if (!hasOwn(input, key) || input[key] === undefined) return current;
  return Boolean(input[key]);
}

function normalizeTurn(input: UpsertSessionTurnInput, current: StoredTurn | null): StoredTurn {
  const now = input.updatedAt ?? Date.now();
  const error =
    hasOwn(input, "error") && input.error !== undefined
      ? input.error === null
        ? null
        : redactDiagnosticText(input.error)
      : (current?.error ?? null);
  const abortReason =
    hasOwn(input, "abortReason") && input.abortReason !== undefined
      ? input.abortReason === null
        ? null
        : redactDiagnosticText(input.abortReason)
      : (current?.abortReason ?? null);

  return {
    turnId: requireText(input.turnId, "turnId"),
    sessionKey: requireText(input.sessionKey, "sessionKey"),
    sessionName: pickText(input, "sessionName", current?.sessionName ?? null),
    runId: pickText(input, "runId", current?.runId ?? null),
    agentId: pickText(input, "agentId", current?.agentId ?? null),
    provider: pickText(input, "provider", current?.provider ?? null),
    model: pickText(input, "model", current?.model ?? null),
    effort: pickText(input, "effort", current?.effort ?? null),
    thinking: pickText(input, "thinking", current?.thinking ?? null),
    cwd: pickText(input, "cwd", current?.cwd ?? null),
    status: requireText(input.status, "status"),
    resume: pickBoolean(input, "resume", current?.resume ?? false),
    fork: pickBoolean(input, "fork", current?.fork ?? false),
    providerSessionIdBefore: pickText(input, "providerSessionIdBefore", current?.providerSessionIdBefore ?? null),
    providerSessionIdAfter: pickText(input, "providerSessionIdAfter", current?.providerSessionIdAfter ?? null),
    userPromptSha256: pickText(input, "userPromptSha256", current?.userPromptSha256 ?? null),
    systemPromptSha256: pickText(input, "systemPromptSha256", current?.systemPromptSha256 ?? null),
    requestBlobSha256: pickText(input, "requestBlobSha256", current?.requestBlobSha256 ?? null),
    inputTokens: pickNumber(input, "inputTokens", current?.inputTokens ?? null),
    outputTokens: pickNumber(input, "outputTokens", current?.outputTokens ?? null),
    cacheReadTokens: pickNumber(input, "cacheReadTokens", current?.cacheReadTokens ?? null),
    cacheCreationTokens: pickNumber(input, "cacheCreationTokens", current?.cacheCreationTokens ?? null),
    costUsd: pickNumber(input, "costUsd", current?.costUsd ?? null),
    error,
    abortReason,
    outputState: hasOwn(input, "outputState") ? toOutputState(input.outputState) : (current?.outputState ?? null),
    startedAt:
      hasOwn(input, "startedAt") && input.startedAt !== undefined
        ? input.startedAt
        : (current?.startedAt ?? input.updatedAt ?? now),
    completedAt:
      hasOwn(input, "completedAt") && input.completedAt !== undefined
        ? (input.completedAt ?? null)
        : (current?.completedAt ?? null),
    updatedAt: now,
  };
}

export function upsertSessionTurn(input: UpsertSessionTurnInput): SessionTurnRecord {
  const db = getDb();
  const turn = normalizeTurn(input, getExistingTurn(input.turnId));

  db.prepare(
    `
    INSERT INTO session_turns (
      turn_id, session_key, session_name, run_id, agent_id, provider, model, effort, thinking,
      cwd, status, resume, fork, provider_session_id_before, provider_session_id_after,
      user_prompt_sha256, system_prompt_sha256, request_blob_sha256, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, cost_usd, error, abort_reason, output_state, started_at,
      completed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      session_key = excluded.session_key,
      session_name = excluded.session_name,
      run_id = excluded.run_id,
      agent_id = excluded.agent_id,
      provider = excluded.provider,
      model = excluded.model,
      effort = excluded.effort,
      thinking = excluded.thinking,
      cwd = excluded.cwd,
      status = excluded.status,
      resume = excluded.resume,
      fork = excluded.fork,
      provider_session_id_before = excluded.provider_session_id_before,
      provider_session_id_after = excluded.provider_session_id_after,
      user_prompt_sha256 = excluded.user_prompt_sha256,
      system_prompt_sha256 = excluded.system_prompt_sha256,
      request_blob_sha256 = excluded.request_blob_sha256,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_creation_tokens = excluded.cache_creation_tokens,
      cost_usd = excluded.cost_usd,
      error = excluded.error,
      abort_reason = excluded.abort_reason,
      output_state = excluded.output_state,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at,
      updated_at = excluded.updated_at
  `,
  ).run(
    turn.turnId,
    turn.sessionKey,
    turn.sessionName,
    turn.runId,
    turn.agentId,
    turn.provider,
    turn.model,
    turn.effort,
    turn.thinking,
    turn.cwd,
    turn.status,
    turn.resume ? 1 : 0,
    turn.fork ? 1 : 0,
    turn.providerSessionIdBefore,
    turn.providerSessionIdAfter,
    turn.userPromptSha256,
    turn.systemPromptSha256,
    turn.requestBlobSha256,
    turn.inputTokens,
    turn.outputTokens,
    turn.cacheReadTokens,
    turn.cacheCreationTokens,
    turn.costUsd,
    turn.error,
    turn.abortReason,
    turn.outputState,
    turn.startedAt,
    turn.completedAt,
    turn.updatedAt,
  );

  return getSessionTurn(turn.turnId)!;
}

export function getSessionTraceBlob(sha256: string): SessionTraceBlobRecord | null {
  const row = getDb().prepare("SELECT * FROM session_trace_blobs WHERE sha256 = ?").get(sha256) as
    | SessionTraceBlobRow
    | undefined;
  return row ? rowToSessionTraceBlob(row) : null;
}

export function getSessionTurn(turnId: string): SessionTurnRecord | null {
  const row = getDb().prepare("SELECT * FROM session_turns WHERE turn_id = ?").get(turnId) as
    | SessionTurnRow
    | undefined;
  return row ? rowToSessionTurn(row) : null;
}

/** The newest turn of a session that started at or after `since`. */
export function getLatestSessionTurn(sessionKey: string, since = 0): SessionTurnRecord | null {
  const row = getDb()
    .prepare(`
      SELECT *
      FROM session_turns
      WHERE session_key = ? AND started_at >= ?
      ORDER BY started_at DESC, turn_id DESC
      LIMIT 1
    `)
    .get(sessionKey, since) as SessionTurnRow | undefined;
  return row ? rowToSessionTurn(row) : null;
}

/**
 * Every name this session was recorded under lately, newest first: the name on its latest turns and on the events of
 * its very latest ones (the turn that renames a session started under the old name, and its terminal write may
 * already carry the new one). Names are the only handle jobs have on a session, so this is how a reader finds what
 * a renamed session left under an earlier name.
 */
export function listRecentSessionNames(
  sessionKey: string,
  options: { turns?: number; eventTurns?: number } = {},
): string[] {
  const turnLimit = Math.max(1, Math.floor(options.turns ?? 200));
  const eventTurnLimit = Math.max(0, Math.floor(options.eventTurns ?? 10));
  const db = getDb();
  const turns = db
    .prepare(
      "SELECT turn_id, session_name FROM session_turns WHERE session_key = ? ORDER BY started_at DESC, turn_id DESC LIMIT ?",
    )
    .all(sessionKey, turnLimit) as Array<{ turn_id: string; session_name: string | null }>;
  const names = new Set<string>();
  for (const turn of turns) if (turn.session_name) names.add(turn.session_name);
  const recent = turns.slice(0, eventTurnLimit).map((turn) => turn.turn_id);
  if (recent.length > 0) {
    const events = db
      .prepare(
        `SELECT DISTINCT session_name FROM session_events WHERE turn_id IN (${recent.map(() => "?").join(",")}) AND session_name IS NOT NULL`,
      )
      .all(...recent) as Array<{ session_name: string }>;
    for (const event of events) names.add(event.session_name);
  }
  return [...names];
}

/** The session's latest turns, newest first. */
export function listLatestSessionTurns(sessionKey: string, limit: number): SessionTurnRecord[] {
  const rows = getDb()
    .prepare(`
      SELECT *
      FROM session_turns
      WHERE session_key = ?
      ORDER BY started_at DESC, turn_id DESC
      LIMIT ?
    `)
    .all(sessionKey, Math.max(1, Math.floor(limit))) as SessionTurnRow[];
  return rows.map(rowToSessionTurn);
}

/**
 * Events for a single turn, in trace order.
 *
 * Scope on `turn_id` alone, on purpose. `idx_session_events_turn_seq` is
 * (turn_id, seq), so this is a handful of rows. Adding `session_key = ?` as a
 * second predicate looks safer but is much slower: the planner then enters by
 * `idx_session_events_key_id` and walks every event the session ever wrote,
 * filtering `turn_id` as a residual. Measured on a 940k-row session:
 * turn_id only = 3ms, session_key + turn_id = 21s, and the old
 * `listSessionEvents(...).filter(turnId)` = 22.6s while it loaded 395MB of
 * payload into JS. That stall is what expired the 30s crash-recovery lease.
 */
export function listSessionEventsByTurn(turnId: string): SessionEventRecord[] {
  const rows = getDb()
    .prepare("SELECT * FROM session_events WHERE turn_id = ? ORDER BY seq ASC, id ASC")
    .all(turnId) as SessionEventRow[];
  return rows.map(rowToSessionEvent);
}

export function listRecentSessionEventsByType(
  sessionKey: string,
  eventType: string,
  options: { limit?: number | string | null } = {},
): SessionEventRecord[] {
  const limit = normalizePageLimit(options.limit, { defaultLimit: 200, maxLimit: 1000 });
  const rows = getDb()
    .prepare("SELECT * FROM session_events WHERE session_key = ? AND event_type = ? ORDER BY id DESC LIMIT ?")
    .all(sessionKey, eventType, limit) as SessionEventRow[];
  return rows.map(rowToSessionEvent);
}

/** A later event for another request in this session cannot hide a terminal review decision. */
export function getReviewEndEvent(
  sessionKey: string,
  requestId: string,
  createdAt: number,
): SessionEventRecord | undefined {
  const row = getDb()
    .prepare(`SELECT * FROM session_events
    WHERE session_key = ? AND event_type = 'review.start.ended' AND timestamp >= ?
      AND status IN ('expired','obsolete') AND json_extract(payload_json, '$.requestId') = ?
    ORDER BY id DESC LIMIT 1`)
    .get(sessionKey, createdAt, requestId) as SessionEventRow | null;
  return row ? rowToSessionEvent(row) : undefined;
}

export function listSessionEventsByContactId(
  contactId: string,
  options: { limit?: number | string | null; offset?: number | string | null; includeLowLevel?: boolean } = {},
): ContactSessionEventPage {
  const { limit, offset } = normalizeLimitOffsetPage(options, { defaultLimit: 50, maxLimit: 500 });
  const db = getDb();
  const where = options.includeLowLevel
    ? "contact_id = ?"
    : `contact_id = ? AND event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`;
  const total =
    (
      db.prepare(`SELECT COUNT(*) AS total FROM session_events WHERE ${where}`).get(contactId) as
        | { total: number }
        | undefined
    )?.total ?? 0;
  const rows = db
    .prepare(`SELECT * FROM session_events WHERE ${where} ORDER BY timestamp DESC, seq DESC, id DESC LIMIT ? OFFSET ?`)
    .all(contactId, limit, offset) as SessionEventRow[];
  return {
    contactId,
    total,
    limit,
    offset,
    items: rows.map(rowToSessionEvent),
  };
}

export function listContactSessionSummaries(
  contactId: string,
  options: { limit?: number | string | null; offset?: number | string | null; includeLowLevel?: boolean } = {},
): ContactSessionSummaryPage {
  const { limit, offset } = normalizeLimitOffsetPage(options, { defaultLimit: 50, maxLimit: 500 });
  const db = getDb();
  const where = options.includeLowLevel
    ? "contact_id = ?"
    : `contact_id = ? AND event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`;
  const total =
    (
      db.prepare(`SELECT COUNT(DISTINCT session_key) AS total FROM session_events WHERE ${where}`).get(contactId) as
        | { total: number }
        | undefined
    )?.total ?? 0;
  const rows = db
    .prepare(
      `
      SELECT
        e.session_key,
        COALESCE(s.name, MAX(e.session_name)) AS session_name,
        COALESCE(s.agent_id, MAX(e.agent_id)) AS agent_id,
        COUNT(*) AS event_count,
        COUNT(DISTINCT e.message_id) AS message_count,
        MIN(e.timestamp) AS first_seen_at,
        MAX(e.timestamp) AS last_seen_at,
        (
          SELECT e2.event_type
          FROM session_events e2
          WHERE ${options.includeLowLevel ? "e2.contact_id = ?" : `e2.contact_id = ? AND e2.event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`}
            AND e2.session_key = e.session_key
          ORDER BY e2.timestamp DESC, e2.seq DESC, e2.id DESC
          LIMIT 1
        ) AS latest_event_type,
        (
          SELECT e2.preview
          FROM session_events e2
          WHERE ${options.includeLowLevel ? "e2.contact_id = ?" : `e2.contact_id = ? AND e2.event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`}
            AND e2.session_key = e.session_key
          ORDER BY e2.timestamp DESC, e2.seq DESC, e2.id DESC
          LIMIT 1
        ) AS latest_preview,
        (
          SELECT e2.message_id
          FROM session_events e2
          WHERE ${options.includeLowLevel ? "e2.contact_id = ?" : `e2.contact_id = ? AND e2.event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`}
            AND e2.session_key = e.session_key
          ORDER BY e2.timestamp DESC, e2.seq DESC, e2.id DESC
          LIMIT 1
        ) AS latest_message_id
      FROM session_events e
      LEFT JOIN sessions s ON s.session_key = e.session_key
      WHERE ${options.includeLowLevel ? "e.contact_id = ?" : `e.contact_id = ? AND e.event_group IN (${CONTACT_ACTIVITY_GROUP_SQL})`}
      GROUP BY e.session_key
      ORDER BY last_seen_at DESC, e.session_key ASC
      LIMIT ? OFFSET ?
    `,
    )
    .all(contactId, contactId, contactId, contactId, limit, offset) as Array<{
    session_key: string;
    session_name: string | null;
    agent_id: string | null;
    event_count: number;
    message_count: number | null;
    first_seen_at: number | null;
    last_seen_at: number | null;
    latest_event_type: string | null;
    latest_preview: string | null;
    latest_message_id: string | null;
  }>;

  return {
    contactId,
    total,
    limit,
    offset,
    items: rows.map((row) => ({
      sessionKey: row.session_key,
      sessionName: row.session_name,
      agentId: row.agent_id,
      eventCount: row.event_count,
      messageCount: row.message_count ?? 0,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      latestEventType: row.latest_event_type,
      latestPreview: row.latest_preview,
      latestMessageId: row.latest_message_id,
    })),
  };
}
