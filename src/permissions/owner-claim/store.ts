import { getDb } from "../../router/router-db.js";

/**
 * One issued owner claim code. `boundContactId`: a code issued from a chat turn
 * belongs to the verified person who asked for it, and only that person can
 * redeem it; a code issued at the operator terminal is unbound.
 */
export interface OwnerClaimCodeRecord {
  readonly id: string;
  readonly codeHash: string;
  readonly issuedBy: string;
  readonly boundContactId: string | null;
  readonly status: "active" | "consumed" | "revoked" | "locked";
  readonly failedAttempts: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly consumedByContactId: string | null;
  readonly consumedVia: string | null;
}

interface Row {
  id: string;
  code_hash: string;
  issued_by: string;
  bound_contact_id: string | null;
  status: string;
  failed_attempts: number;
  issued_at: number;
  expires_at: number;
  consumed_at: number | null;
  consumed_by_contact_id: string | null;
  consumed_via: string | null;
}

function ensureTable(): void {
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS owner_claim_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        issued_by TEXT NOT NULL,
        bound_contact_id TEXT,
        status TEXT NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_by_contact_id TEXT,
        consumed_via TEXT
      )`,
    )
    .run();
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS owner_claim_failures (
        code_id TEXT NOT NULL,
        sender_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (code_id, sender_key)
      )`,
    )
    .run();
}

function toRecord(row: Row): OwnerClaimCodeRecord {
  return {
    id: row.id,
    codeHash: row.code_hash,
    issuedBy: row.issued_by,
    boundContactId: row.bound_contact_id,
    status: row.status as OwnerClaimCodeRecord["status"],
    failedAttempts: row.failed_attempts,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    consumedByContactId: row.consumed_by_contact_id,
    consumedVia: row.consumed_via,
  };
}

/** Issue a new code and revoke every code still active: one live code at a time. */
export function insertOwnerClaimCode(input: {
  readonly id: string;
  readonly codeHash: string;
  readonly issuedBy: string;
  readonly boundContactId: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
}): OwnerClaimCodeRecord {
  ensureTable();
  const db = getDb();
  db.transaction(() => {
    db.prepare(`UPDATE owner_claim_codes SET status = 'revoked' WHERE status = 'active'`).run();
    db.prepare(
      `INSERT INTO owner_claim_codes (id, code_hash, issued_by, bound_contact_id, status, failed_attempts, issued_at, expires_at)
       VALUES (?, ?, ?, ?, 'active', 0, ?, ?)`,
    ).run(input.id, input.codeHash, input.issuedBy, input.boundContactId, input.issuedAt, input.expiresAt);
  })();
  return getOwnerClaimCode(input.id) as OwnerClaimCodeRecord;
}

export function getOwnerClaimCode(id: string): OwnerClaimCodeRecord | null {
  ensureTable();
  const row = getDb().prepare(`SELECT * FROM owner_claim_codes WHERE id = ?`).get(id) as Row | undefined;
  return row ? toRecord(row) : null;
}

/** The one code that is active and not past its expiry, if any. */
export function getLiveOwnerClaimCode(now: number): OwnerClaimCodeRecord | null {
  ensureTable();
  const row = getDb()
    .prepare(
      `SELECT * FROM owner_claim_codes WHERE status = 'active' AND expires_at > ? ORDER BY issued_at DESC LIMIT 1`,
    )
    .get(now) as Row | undefined;
  return row ? toRecord(row) : null;
}

/** Wrong guesses one verified sender already spent on this code. */
export function getOwnerClaimSenderAttempts(codeId: string, senderKey: string): number {
  ensureTable();
  const row = getDb()
    .prepare(`SELECT attempts FROM owner_claim_failures WHERE code_id = ? AND sender_key = ?`)
    .get(codeId, senderKey) as { attempts: number } | undefined;
  return row?.attempts ?? 0;
}

/**
 * Count one wrong guess: against the sender who made it, and against the code
 * as a whole. A sender who reaches `perSender` is locked out of this code
 * alone; the code itself locks only at the much higher `total`, so one
 * stranger cannot lock out the person the code was meant for.
 */
export function recordOwnerClaimFailure(input: {
  readonly codeId: string;
  readonly senderKey: string;
  readonly perSender: number;
  readonly total: number;
}): { readonly senderLocked: boolean; readonly codeLocked: boolean; readonly senderAttempts: number } {
  ensureTable();
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO owner_claim_failures (code_id, sender_key, attempts) VALUES (?, ?, 1)
       ON CONFLICT(code_id, sender_key) DO UPDATE SET attempts = attempts + 1`,
    ).run(input.codeId, input.senderKey);
    db.prepare(
      `UPDATE owner_claim_codes
         SET failed_attempts = failed_attempts + 1,
             status = CASE WHEN failed_attempts + 1 >= ? THEN 'locked' ELSE status END
       WHERE id = ? AND status = 'active'`,
    ).run(input.total, input.codeId);
  })();
  const senderAttempts = getOwnerClaimSenderAttempts(input.codeId, input.senderKey);
  return {
    senderAttempts,
    senderLocked: senderAttempts >= input.perSender,
    codeLocked: getOwnerClaimCode(input.codeId)?.status === "locked",
  };
}

/** Undo a consume after the owner write failed: the code is live again, as it was. */
export function reopenOwnerClaimCode(id: string): void {
  ensureTable();
  getDb()
    .prepare(
      `UPDATE owner_claim_codes
         SET status = 'active', consumed_at = NULL, consumed_by_contact_id = NULL, consumed_via = NULL
       WHERE id = ? AND status = 'consumed'`,
    )
    .run(id);
}

/** Single use: true only for the one caller that moved the code from active to consumed. */
export function consumeOwnerClaimCode(input: {
  readonly id: string;
  readonly contactId: string;
  readonly via: string;
  readonly now: number;
}): boolean {
  ensureTable();
  const result = getDb()
    .prepare(
      `UPDATE owner_claim_codes
         SET status = 'consumed', consumed_at = ?, consumed_by_contact_id = ?, consumed_via = ?
       WHERE id = ? AND status = 'active' AND expires_at > ?`,
    )
    .run(input.now, input.contactId, input.via, input.id, input.now);
  return result.changes === 1;
}

export function revokeActiveOwnerClaimCodes(): number {
  ensureTable();
  return getDb().prepare(`UPDATE owner_claim_codes SET status = 'revoked' WHERE status = 'active'`).run().changes;
}
