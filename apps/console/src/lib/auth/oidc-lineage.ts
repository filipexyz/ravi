import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/server/db";
import type { OidcConfig } from "./oidc-config";

/**
 * Login lineage (`console/auth/single-tenant-oidc`, SPEC "Login lineage"). One row per interactive OIDC sign-in.
 * Every credential issued from that sign-in carries the row id and is accepted only while the row is not revoked and
 * `verified_until` (last successful IdP confirmation + 300 s) is in the future. Near the deadline the next use asks
 * the IdP again with the stored refresh token. A refused refresh revokes the row; an unreachable IdP extends nothing.
 */
export const LINEAGE_CONFIRMATION_SECONDS = 300;
/**
 * A use or renewal this close to `verified_until` triggers an IdP refresh first. Larger than the 60 s before expiry at
 * which the Ravi daemon renews its CLI access token (`ACCESS_TOKEN_REUSE_SKEW_MS` in ravi.bot), so that renewal always
 * lands inside the window instead of on its edge.
 */
export const LINEAGE_REFRESH_WINDOW_SECONDS = 90;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbOrTx = typeof db | Tx;

export type OidcRefreshOutcome =
  | { kind: "confirmed"; refreshToken: string; subject?: string }
  | { kind: "refused"; reason: string }
  | { kind: "unreachable" };
export type OidcRefresher = (refreshToken: string) => Promise<OidcRefreshOutcome>;

export class OidcLineageRefusedError extends Error {
  constructor(readonly reason: "revoked" | "expired" | "missing") {
    super(reason === "revoked" ? "This sign-in was revoked." : reason === "expired"
      ? "This sign-in could not be confirmed with the identity provider in time." : "This sign-in is unknown.");
  }
}

let refresherOverride: OidcRefresher | undefined;
/** Test seam only: replaces the IdP token endpoint call. Production uses `refreshOidcTokens`. */
export function setOidcRefresherForTests(refresher: OidcRefresher | undefined) { refresherOverride = refresher; }

async function refresher(config: OidcConfig): Promise<OidcRefresher> {
  if (refresherOverride) return refresherOverride;
  const { refreshOidcTokens } = await import("./oidc-client");
  return (token) => refreshOidcTokens(token, config);
}

function sealingKey(config: OidcConfig) {
  return createHash("sha256").update(`ravi-oidc-lineage-refresh\0${config.secret}`).digest();
}

/** AES-256-GCM, lineage id as additional data: a sealed token copied to another row does not open. */
export function sealLineageRefreshToken(token: string, lineageId: string, config: OidcConfig) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(config), iv);
  cipher.setAAD(Buffer.from(lineageId));
  const ct = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

export function openLineageRefreshToken(sealed: string, lineageId: string, config: OidcConfig) {
  const [version, iv, ct, tag] = sealed.split(".");
  if (version !== "v1" || !iv || !ct || !tag) throw new Error("Sealed lineage token is malformed.");
  const decipher = createDecipheriv("aes-256-gcm", sealingKey(config), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(lineageId));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

export function lineageDeadline(confirmedAt: Date) {
  return new Date(confirmedAt.getTime() + LINEAGE_CONFIRMATION_SECONDS * 1000);
}

export async function createLoginLineage(tx: Tx, input: {
  organizationId: string; userId: string; authIdentityId: string; refreshToken: string; now: Date; config: OidcConfig;
}) {
  const id = randomUUID();
  const verifiedUntil = lineageDeadline(input.now);
  await tx.insert(schema.oidcLoginLineages).values({
    id, organizationId: input.organizationId, userId: input.userId, authIdentityId: input.authIdentityId,
    refreshTokenSealed: sealLineageRefreshToken(input.refreshToken, id, input.config), verifiedUntil,
    createdAt: input.now, updatedAt: input.now,
  });
  return { id, verifiedUntil };
}

/** Revokes every open lineage of a person in an organization. Called inside the member-removal transaction. */
export async function revokeLoginLineagesForMember(tx: Tx, input: {
  organizationId: string; userId: string; now: Date; reason: string;
}) {
  const rows = await tx.update(schema.oidcLoginLineages)
    .set({ revokedAt: input.now, revokedReason: input.reason, updatedAt: input.now })
    .where(and(eq(schema.oidcLoginLineages.organizationId, input.organizationId),
      eq(schema.oidcLoginLineages.userId, input.userId), isNull(schema.oidcLoginLineages.revokedAt)))
    .returning({ id: schema.oidcLoginLineages.id });
  return rows.length;
}

/** Read-only check for paths that must not call the IdP (per-request CLI use): not revoked and deadline in the future. */
export async function readUsableLineageDeadline(lineageId: string, now = new Date(), executor: DbOrTx = db) {
  const [row] = await executor.select({ verifiedUntil: schema.oidcLoginLineages.verifiedUntil,
    revokedAt: schema.oidcLoginLineages.revokedAt })
    .from(schema.oidcLoginLineages).where(eq(schema.oidcLoginLineages.id, lineageId)).limit(1);
  if (!row) throw new OidcLineageRefusedError("missing");
  if (row.revokedAt) throw new OidcLineageRefusedError("revoked");
  if (row.verifiedUntil.getTime() <= now.getTime()) throw new OidcLineageRefusedError("expired");
  return row.verifiedUntil;
}

/**
 * Returns the deadline a credential of this lineage may be accepted or renewed until, after confirming with the IdP
 * when the deadline is within the refresh window (or already past: a later successful confirmation legitimately moves
 * it). One renewer per lineage across processes: the row is locked `FOR UPDATE` for the IdP call, and a waiter rereads
 * the winner's deadline instead of presenting the refresh token again. Throws `OidcLineageRefusedError` when the
 * lineage is revoked, refused by the IdP, or not confirmed in time.
 */
export async function confirmLoginLineage(lineageId: string, config: OidcConfig, now = new Date()): Promise<Date> {
  const fast = await readLineageRow(db, lineageId);
  if (fast.revokedAt) throw new OidcLineageRefusedError("revoked");
  if (fast.verifiedUntil.getTime() - now.getTime() >= LINEAGE_REFRESH_WINDOW_SECONDS * 1000) return fast.verifiedUntil;

  const refresh = await refresher(config);
  // The transaction never throws a refusal: a revocation written here must commit (a thrown error would roll it back
  // and the next caller would present the refused token to the IdP again). The refusal is raised after the commit.
  const outcome = await db.transaction(async (tx): Promise<Date | OidcLineageRefusedError["reason"]> => {
    await tx.execute(sql`select 1 from ${schema.oidcLoginLineages} where ${schema.oidcLoginLineages.id} = ${lineageId} for update`);
    const row = await readLineageRow(tx, lineageId);
    if (row.revokedAt) return "revoked";
    const checkedAt = new Date(Math.max(now.getTime(), Date.now()));
    if (row.verifiedUntil.getTime() - checkedAt.getTime() >= LINEAGE_REFRESH_WINDOW_SECONDS * 1000) return row.verifiedUntil;

    const result = await refresh(openLineageRefreshToken(row.refreshTokenSealed, lineageId, config));
    const at = new Date();
    if (result.kind === "confirmed" && (!result.subject || result.subject === row.subject)) {
      const verifiedUntil = lineageDeadline(at);
      const [updated] = await tx.update(schema.oidcLoginLineages).set({
        refreshTokenSealed: sealLineageRefreshToken(result.refreshToken, lineageId, config),
        verifiedUntil, version: row.version + 1, updatedAt: at,
      }).where(and(eq(schema.oidcLoginLineages.id, lineageId), eq(schema.oidcLoginLineages.version, row.version),
        isNull(schema.oidcLoginLineages.revokedAt))).returning({ id: schema.oidcLoginLineages.id });
      return updated ? verifiedUntil : "revoked";
    }
    if (result.kind === "refused" || result.kind === "confirmed") {
      await tx.update(schema.oidcLoginLineages).set({ revokedAt: at, updatedAt: at,
        revokedReason: result.kind === "refused" ? `idp_refused:${result.reason}` : "idp_subject_mismatch" })
        .where(and(eq(schema.oidcLoginLineages.id, lineageId), isNull(schema.oidcLoginLineages.revokedAt)));
      return "revoked";
    }
    // Unreachable IdP: nothing is extended. Still inside the old deadline, it holds; past it, refuse.
    return row.verifiedUntil.getTime() > at.getTime() ? row.verifiedUntil : "expired";
  });
  if (outcome instanceof Date) return outcome;
  throw new OidcLineageRefusedError(outcome);
}

async function readLineageRow(executor: DbOrTx, lineageId: string) {
  const [row] = await executor.select({ lineage: schema.oidcLoginLineages, subject: schema.authIdentities.providerUserId })
    .from(schema.oidcLoginLineages)
    .innerJoin(schema.authIdentities, eq(schema.authIdentities.id, schema.oidcLoginLineages.authIdentityId))
    .where(eq(schema.oidcLoginLineages.id, lineageId)).limit(1);
  if (!row) throw new OidcLineageRefusedError("missing");
  return { ...row.lineage, subject: row.subject };
}

/** The validity a credential issued now from this lineage may have: never past the deadline. */
export function capToLineage(expiresAt: Date, verifiedUntil: Date | null | undefined) {
  if (!verifiedUntil) return expiresAt;
  return verifiedUntil.getTime() < expiresAt.getTime() ? verifiedUntil : expiresAt;
}
