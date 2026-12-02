import { getDb } from "../router/router-db.js";
import { publish } from "../nats.js";
import { sanitizePublicValue } from "../cli/redaction.js";
import type { AuditContextProvenance } from "./audit-provenance.js";

const MAX_REASON_LENGTH = 500;
const MAX_COMMAND_LENGTH = 500;
/** A block type is a code Ravi writes, never text from the call it refused. */
const BLOCK_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;
type PermissionAuditPublisher = (topic: string, data: Record<string, unknown>) => Promise<void> | void;

let permissionAuditPublisher: PermissionAuditPublisher = publish;
const pendingPermissionAuditPublishes: Promise<void>[] = [];

export interface PermissionDenialInput {
  subjectType?: string;
  subjectId?: string;
  relation: string;
  objectType: string;
  objectId: string;
  agentId?: string | null;
  sessionKey?: string | null;
  sessionName?: string | null;
  contextId?: string | null;
  reason?: string | null;
  command?: string | null;
  /**
   * Ravi's own category for the refusal, such as `bash_executable_missing_grant`. The
   * free-text reason is redacted as content (it can carry paths and command text), so
   * this is what a later reader has to tell why the call was refused. Stored as
   * `detail.blockType`; only a lowercase snake_case code is kept.
   */
  blockType?: string | null;
  detail?: Record<string, unknown> | null;
}

export interface PermissionDenial {
  id: number;
  subjectType: string;
  subjectId: string;
  relation: string;
  objectType: string;
  objectId: string;
  agentId: string | null;
  sessionKey: string | null;
  sessionName: string | null;
  contextId: string | null;
  reason: string | null;
  command: string | null;
  detail: Record<string, unknown> | null;
  createdAt: number;
  resolvedAt: number | null;
  resolvedRelationId: number | null;
  notifiedAt: number | null;
}

export interface PermissionDeniedAuditEvent {
  type: string;
  agentId?: string | null;
  denied?: string | null;
  reason?: string | null;
  detail?: unknown;
  blockType?: string;
  missingPrincipals?: string[];
  missingPrincipalDetails?: unknown[];
  recommendedGrantSubjects?: string[];
  command?: string;
  denialId?: number;
  dedupeKey?: string;
  context?: AuditContextProvenance;
  [key: string]: unknown;
}

export interface RecordAndEmitPermissionDenialInput extends PermissionDenialInput {
  /** A recorded refusal always names its category; the ledger keeps it as `detail.blockType`. */
  audit: PermissionDeniedAuditEvent & { blockType: string };
}

interface PermissionDenialRow {
  id: number;
  subject_type: string;
  subject_id: string;
  relation: string;
  object_type: string;
  object_id: string;
  agent_id: string | null;
  session_key: string | null;
  session_name: string | null;
  context_id: string | null;
  reason: string | null;
  command: string | null;
  detail_json: string | null;
  created_at: number;
  resolved_at: number | null;
  resolved_relation_id: number | null;
  notified_at: number | null;
}

export function recordPermissionDenial(input: PermissionDenialInput): PermissionDenial | null {
  const subjectType = normalizeText(input.subjectType ?? (input.agentId ? "agent" : undefined));
  const subjectId = normalizeText(input.subjectId ?? input.agentId ?? undefined);
  if (!subjectType || !subjectId) return null;

  const relation = normalizeText(input.relation);
  const objectType = normalizeText(input.objectType);
  const objectId = normalizeText(input.objectId);
  if (!relation || !objectType || !objectId) return null;

  const blockType = normalizeBlockType(input.blockType);
  const detail = blockType ? { ...(input.detail ?? {}), blockType } : input.detail;
  const detailJson = detail ? safeStringify(sanitizePublicValue(detail) as Record<string, unknown>) : null;
  const now = Date.now();
  const result = getDb()
    .prepare(
      `
      INSERT INTO permission_denials (
        subject_type, subject_id, relation, object_type, object_id,
        agent_id, session_key, session_name, context_id, reason, command, detail_json,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      subjectType,
      subjectId,
      relation,
      objectType,
      objectId,
      normalizeNullableText(input.agentId ?? subjectId),
      normalizeNullableText(input.sessionKey),
      normalizeNullableText(input.sessionName),
      normalizeNullableText(input.contextId),
      truncate(sanitizeNullableText(input.reason, "reason"), MAX_REASON_LENGTH),
      truncate(sanitizeNullableText(input.command, "command"), MAX_COMMAND_LENGTH),
      detailJson,
      now,
    );

  const id = Number(result.lastInsertRowid);
  return getPermissionDenial(id);
}

export function recordAndEmitPermissionDenial(input: RecordAndEmitPermissionDenialInput): PermissionDenial | null {
  const { audit, ...denialInput } = input;
  const denial = recordPermissionDenial({ ...denialInput, blockType: denialInput.blockType ?? audit.blockType });
  emitPermissionDeniedAudit({
    ...audit,
    ...(denial?.id ? { denialId: denial.id } : {}),
  });
  return denial;
}

export function emitPermissionDeniedAudit(event: PermissionDeniedAuditEvent): void {
  if (process.env.RAVI_SUPPRESS_AUDIT_EVENTS === "1") return;
  const { blockType: rawBlockType, ...rest } = event;
  // The event keeps a category only when it is a code, the same filter as the ledger.
  const blockType = normalizeBlockType(rawBlockType);
  const enriched = sanitizePublicValue({
    ...rest,
    ...(blockType ? { blockType } : {}),
    dedupeKey: event.dedupeKey ?? buildAuditDeniedDedupeKey(event),
  }) as PermissionDeniedAuditEvent;

  const p = Promise.resolve(permissionAuditPublisher("ravi.audit.denied", enriched as Record<string, unknown>))
    .then(() => {
      if (typeof enriched.denialId === "number") {
        markPermissionDenialNotified(enriched.denialId);
      }
    })
    .catch(() => {
      console.error("[audit] permission denial event could not be emitted");
    });

  pendingPermissionAuditPublishes.push(p);
  p.finally(() => {
    const index = pendingPermissionAuditPublishes.indexOf(p);
    if (index >= 0) pendingPermissionAuditPublishes.splice(index, 1);
  }).catch(() => {});
}

/**
 * Audit one provider-owned permission grant applied from an approval card. Same
 * publisher and sanitization as denial audits; no secrets, no context keys.
 */
export function emitPermissionGrantAudit(event: Record<string, unknown>): void {
  if (process.env.RAVI_SUPPRESS_AUDIT_EVENTS === "1") return;
  const enriched = sanitizePublicValue({ type: "permission_grant", ...event }) as Record<string, unknown>;
  const p = Promise.resolve(permissionAuditPublisher("ravi.audit.permission_grant", enriched)).catch(() => {
    console.error("[audit] permission grant event could not be emitted");
  });
  pendingPermissionAuditPublishes.push(p);
  p.finally(() => {
    const index = pendingPermissionAuditPublishes.indexOf(p);
    if (index >= 0) pendingPermissionAuditPublishes.splice(index, 1);
  }).catch(() => {});
}

export async function flushPermissionAuditEvents(): Promise<void> {
  if (pendingPermissionAuditPublishes.length === 0) return;
  await Promise.allSettled([...pendingPermissionAuditPublishes]);
}

export function setPermissionAuditPublisherForTest(publisher?: PermissionAuditPublisher): void {
  permissionAuditPublisher = publisher ?? publish;
}

export function listPermissionDenials(filter?: {
  subjectType?: string;
  subjectId?: string;
  resolved?: boolean;
}): PermissionDenial[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (filter?.subjectType) {
    conditions.push("subject_type = ?");
    params.push(filter.subjectType);
  }
  if (filter?.subjectId) {
    conditions.push("subject_id = ?");
    params.push(filter.subjectId);
  }
  if (filter?.resolved === true) {
    conditions.push("resolved_at IS NOT NULL");
  } else if (filter?.resolved === false) {
    conditions.push("resolved_at IS NULL");
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = getDb()
    .prepare(`SELECT * FROM permission_denials ${where} ORDER BY id`)
    .all(...params) as PermissionDenialRow[];
  return rows.map(rowToPermissionDenial);
}

export function getPermissionDenial(id: number): PermissionDenial | null {
  const row = getDb().prepare("SELECT * FROM permission_denials WHERE id = ?").get(id) as PermissionDenialRow | null;
  return row ? rowToPermissionDenial(row) : null;
}

export function markPermissionDenialNotified(id: number, notifiedAt = Date.now()): PermissionDenial | null {
  getDb().prepare("UPDATE permission_denials SET notified_at = ? WHERE id = ?").run(notifiedAt, id);
  return getPermissionDenial(id);
}

export interface ResolvePermissionDenialsInput {
  /** The denial the caller acted on, when it is known. */
  denialId?: number;
  subjectType?: string;
  subjectId?: string;
  relation: string;
  objectType: string;
  objectId: string;
  /**
   * Only close denials recorded from this chat (raw channel chat id), used by a
   * chat-scoped grant. Denials without provenance are kept: they cannot be
   * attributed to another chat.
   */
  chatId?: string;
  /**
   * Only close denials whose actor resolved to this contact, used by contact
   * and chat-tag scoped grants. Same provenance rule as `chatId`.
   */
  contactId?: string;
  now?: number;
}

/**
 * Mark open denials resolved after a durable grant landed. The grant covers the
 * subject, not one ledger row, so every still-open denial for the same subject
 * and capability is closed. `resolved_relation_id` stays untouched: it belongs
 * to another ledger.
 */
export function resolvePermissionDenials(input: ResolvePermissionDenialsInput): number {
  const relation = normalizeText(input.relation);
  const objectType = normalizeText(input.objectType);
  const objectId = normalizeText(input.objectId);
  if (!relation || !objectType || !objectId) return 0;

  const matching = ["relation = ?", "object_type = ?", "object_id = ?", "resolved_at IS NULL"];
  const params: Array<string | number> = [relation, objectType, objectId];
  if (typeof input.denialId === "number" && Number.isFinite(input.denialId)) {
    matching.push("id = ?");
    params.push(input.denialId);
  } else if (input.subjectType && input.subjectId) {
    matching.push("subject_type = ?", "subject_id = ?");
    params.push(input.subjectType, input.subjectId);
  } else {
    return 0;
  }

  const chatId = normalizeText(input.chatId);
  if (chatId) {
    matching.push(
      "(json_extract(detail_json, '$.context.source.chatId') IS NULL OR json_extract(detail_json, '$.context.source.chatId') = ?)",
    );
    params.push(chatId);
  }
  const contactId = normalizeText(input.contactId);
  if (contactId) {
    matching.push(
      "(json_extract(detail_json, '$.context.actorPrincipal') IS NULL OR json_extract(detail_json, '$.context.actorPrincipal') = ?)",
    );
    params.push(`contact:${contactId}`);
  }

  const result = getDb()
    .prepare(`UPDATE permission_denials SET resolved_at = ? WHERE ${matching.join(" AND ")}`)
    .run(input.now ?? Date.now(), ...params);
  return result.changes;
}

function rowToPermissionDenial(row: PermissionDenialRow): PermissionDenial {
  return {
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    relation: row.relation,
    objectType: row.object_type,
    objectId: row.object_id,
    agentId: row.agent_id,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    contextId: row.context_id,
    reason: row.reason,
    command: row.command,
    detail: parseDetail(row.detail_json),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedRelationId: row.resolved_relation_id,
    notifiedAt: row.notified_at,
  };
}

function normalizeText(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function buildAuditDeniedDedupeKey(event: {
  type?: string | null;
  agentId?: string | null;
  denied?: string | null;
  reason?: string | null;
}): string {
  const sanitizedReason = sanitizePublicValue(event.reason, "reason");
  const reasonPart = typeof sanitizedReason === "string" ? sanitizedReason : null;
  return ["audit.denied", event.type, event.agentId, event.denied, reasonPart].map(normalizeDedupePart).join(":");
}

function normalizeDedupePart(value: string | null | undefined): string {
  return (value ?? "-").trim().replace(/\s+/g, " ").slice(0, 240) || "-";
}

function normalizeNullableText(value: string | null | undefined): string | null {
  return normalizeText(value);
}

function normalizeBlockType(value: string | null | undefined): string | null {
  const normalized = normalizeText(value);
  return normalized && BLOCK_TYPE_PATTERN.test(normalized) ? normalized : null;
}

function sanitizeNullableText(value: string | null | undefined, key: string): string | null {
  const normalized = normalizeNullableText(value);
  if (!normalized) return null;
  const sanitized = sanitizePublicValue(normalized, key);
  return typeof sanitized === "string" ? sanitized : null;
}

function truncate(value: string | null, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function safeStringify(value: Record<string, unknown>): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function parseDetail(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
