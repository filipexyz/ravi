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

/** Count one wrong guess against the live code; at the limit the code is locked for good. */
export function recordOwnerClaimFailure(id: string, maxAttempts: number): OwnerClaimCodeRecord | null {
  ensureTable();
  getDb()
    .prepare(
      `UPDATE owner_claim_codes
         SET failed_attempts = failed_attempts + 1,
             status = CASE WHEN failed_attempts + 1 >= ? THEN 'locked' ELSE status END
       WHERE id = ? AND status = 'active'`,
    )
    .run(maxAttempts, id);
  return getOwnerClaimCode(id);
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
