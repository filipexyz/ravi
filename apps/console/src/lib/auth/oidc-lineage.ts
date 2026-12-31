import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db, schema } from "@/server/db";
import { OIDC_HTTP_TIMEOUT_SECONDS, type OidcConfig } from "./oidc-config";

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
/** How long a renewal claim stands, on the database clock. Its holder aborts every IdP call (discovery, token request,
 * key set) by the end of the claim, measured from before it asked for the claim, so it never presents the token after
 * the claim ends. */
export const LINEAGE_RENEWAL_CLAIM_SECONDS = 3 * OIDC_HTTP_TIMEOUT_SECONDS;
/** After a claim ends, how long before another caller may take it: room for the holder to write its outcome. Within
 * this time a holder that got an answer still owns the claim; no one else presents the token. */
export const LINEAGE_RENEWAL_TAKEOVER_GRACE_SECONDS = 15;
/** The least time an IdP renewal is started with; less than this and the stored state answers instead. */
const LINEAGE_RENEWAL_MIN_IDP_MS = 2000;
/** Kept out of a caller's budget for what follows the confirmation (its own writes and the response). */
const LINEAGE_BUDGET_RESERVE_MS = 3000;
/** Kept between the end of an IdP call and the budget, for the fenced write and the stored-state read that follow. */
const LINEAGE_CLEANUP_RESERVE_MS = 1000;
const LINEAGE_RENEWAL_POLL_MS = 100;

/** The windows above, shortened only by tests that exercise them on a real clock. */
const defaultTiming = {
  confirmationSeconds: LINEAGE_CONFIRMATION_SECONDS,
  claimSeconds: LINEAGE_RENEWAL_CLAIM_SECONDS,
  graceSeconds: LINEAGE_RENEWAL_TAKEOVER_GRACE_SECONDS,
};
let timing = defaultTiming;
/** Test seam only. */
export function setLineageTimingForTests(overrides: Partial<typeof defaultTiming> | undefined) {
  timing = { ...defaultTiming, ...overrides };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbOrTx = typeof db | Tx;

export type OidcRefreshOutcome =
  | { kind: "confirmed"; refreshToken: string; subject?: string }
  | { kind: "refused"; reason: string }
  | { kind: "unreachable" };
export type OidcRefresher = (refreshToken: string, signal: AbortSignal) => Promise<OidcRefreshOutcome>;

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
  return (token, signal) => refreshOidcTokens(token, config, signal);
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
  return new Date(confirmedAt.getTime() + timing.confirmationSeconds * 1000);
}

export async function createLoginLineage(tx: Tx, input: {
  organizationId: string; userId: string; authIdentityId: string; refreshToken: string; confirmedAt: Date; now: Date;
  config: OidcConfig;
}) {
  const id = randomUUID();
  const verifiedUntil = lineageDeadline(input.confirmedAt);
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
  // Checked after the read: a slow query never accepts a deadline that passed while it ran.
  if (row.verifiedUntil.getTime() <= Math.max(now.getTime(), Date.now())) throw new OidcLineageRefusedError("expired");
  return row.verifiedUntil;
}

/**
 * Returns the deadline a credential of this lineage may be accepted or renewed until, after confirming with the IdP
 * when the deadline is within the refresh window (or already past: a later successful confirmation legitimately moves
 * it). One renewer per lineage across processes: the renewer claims the row (`renewal_claimed_until`) and asks the IdP
 * with no row lock and no database connection held; any other caller waits for that renewal by rereading the row and
 * never presents the refresh token again. A new deadline counts from the instant the IdP request was sent. Throws
 * `OidcLineageRefusedError` when the lineage is revoked, refused by the IdP, or not confirmed in time.
 */
export async function confirmLoginLineage(lineageId: string, config: OidcConfig, now = new Date(),
  options: { budgetMs?: number; requireAnswer?: boolean } = {}): Promise<Date> {
  const answer = await renewLineage(lineageId, config, now, options);
  // `requireAnswer`: the caller writes something that carries the deadline (a CLI credential rotation). When a renewal
  // was due and no IdP answer was recorded (by this call or another one), it gets `expired` instead of the old deadline,
  // so that write never happens without an answer.
  if (options.requireAnswer && !answer.answered) throw new OidcLineageRefusedError("expired");
  return answer.until;
}

/** A deadline and whether it stands on a recorded IdP answer: no renewal was due, or one was recorded (version moved). */
type LineageAnswer = { until: Date; answered: boolean };

async function renewLineage(lineageId: string, config: OidcConfig, now: Date,
  options: { budgetMs?: number }): Promise<LineageAnswer> {
  // Local deadlines use the monotonic clock. `budgetMs` bounds the whole call (database waits, the renewer's IdP calls or
  // the wait for another renewer) for a caller with its own client deadline; at the budget it answers from what is stored.
  const started = performance.now();
  const budgetEnd = options.budgetMs === undefined ? Number.POSITIVE_INFINITY : started + options.budgetMs - LINEAGE_BUDGET_RESERVE_MS;
  // Every database wait counts against the budget too: past it the caller gets `expired` (a CLI 503, its token not
  // rotated) instead of an answer after its client gave up. A write still running is left to finish.
  const within = <T>(work: Promise<T>) => withinBudget(work, budgetEnd);
  const row = await within(readLineageRow(db, lineageId));
  if (row.revokedAt) throw new OidcLineageRefusedError("revoked");
  const checkedAt = Math.max(now.getTime(), Date.now());
  if (row.verifiedUntil.getTime() - checkedAt >= LINEAGE_REFRESH_WINDOW_SECONDS * 1000) {
    return { until: row.verifiedUntil, answered: true };
  }

  // No room left in the budget for an IdP renewal: do not claim; answer from what is stored.
  if (budgetEnd - performance.now() < LINEAGE_RENEWAL_MIN_IDP_MS) return within(storedDeadline(lineageId, row.version));
  // The claim is stamped on the database clock and identified by its own id: only its holder writes the outcome. Its end
  // is counted locally from before the request, so time spent waiting for the database is never counted as remaining.
  const claimId = randomUUID();
  const claimRequested = performance.now();
  const [claimed] = await within(db.update(schema.oidcLoginLineages).set({
    renewalClaimId: claimId,
    renewalClaimedUntil: sql`now() + make_interval(secs => ${timing.claimSeconds})`,
  }).where(and(eq(schema.oidcLoginLineages.id, lineageId), eq(schema.oidcLoginLineages.version, row.version),
    isNull(schema.oidcLoginLineages.revokedAt),
    or(isNull(schema.oidcLoginLineages.renewalClaimedUntil),
      lt(schema.oidcLoginLineages.renewalClaimedUntil, sql`now() - make_interval(secs => ${timing.graceSeconds})`))))
    .returning({ id: schema.oidcLoginLineages.id }));
  if (!claimed) return awaitOtherRenewal(lineageId, row.version, budgetEnd);
  const mine = and(eq(schema.oidcLoginLineages.id, lineageId), eq(schema.oidcLoginLineages.version, row.version),
    eq(schema.oidcLoginLineages.renewalClaimId, claimId), isNull(schema.oidcLoginLineages.revokedAt));
  // Before the token is presented the claim is released; after, it only ends now, so the takeover grace still holds (the
  // IdP may have rotated the token on a call that was cut).
  const release = () => within(db.update(schema.oidcLoginLineages).set({ renewalClaimId: null, renewalClaimedUntil: null }).where(mine));
  const endClaim = () => within(db.update(schema.oidcLoginLineages).set({ renewalClaimedUntil: sql`now()` }).where(mine));

  let refreshToken: string;
  try {
    refreshToken = openLineageRefreshToken(row.refreshTokenSealed, lineageId, config);
  } catch {
    // The sealed token no longer opens (the auth secret changed): it can never be presented, so the sign-in ends here,
    // and the caller sees a refusal (signed out), not a server error.
    const unreadableAt = new Date();
    const [revoked] = await within(db.update(schema.oidcLoginLineages).set({ revokedAt: unreadableAt, updatedAt: unreadableAt,
      renewalClaimId: null, renewalClaimedUntil: null, revokedReason: "sealed_token_unreadable" })
      .where(mine).returning({ id: schema.oidcLoginLineages.id }));
    if (revoked) throw new OidcLineageRefusedError("revoked");
    return within(storedDeadline(lineageId, row.version));
  }
  // Every IdP call of this renewal ends by the earlier of the claim end and the caller's budget.
  const idpEnd = Math.min(claimRequested + timing.claimSeconds * 1000, budgetEnd - LINEAGE_CLEANUP_RESERVE_MS);
  const refresh = await refresher(config);
  const idpMs = idpEnd - performance.now();
  if (idpMs < LINEAGE_RENEWAL_MIN_IDP_MS) {
    await release();
    return within(storedDeadline(lineageId, row.version));
  }
  const sentAt = new Date();
  const result = await boundedRefresh(refresh, refreshToken, idpMs);
  const at = new Date();
  if (result.kind === "confirmed" && (!result.subject || result.subject === row.subject)) {
    const verifiedUntil = lineageDeadline(sentAt);
    // The rotated token is written even if the caller's budget runs out first: the write keeps running.
    const [updated] = await within(db.update(schema.oidcLoginLineages).set({
      refreshTokenSealed: sealLineageRefreshToken(result.refreshToken, lineageId, config),
      verifiedUntil, version: row.version + 1, renewalClaimId: null, renewalClaimedUntil: null, updatedAt: at,
    }).where(mine).returning({ id: schema.oidcLoginLineages.id }));
    if (!updated) return within(storedDeadline(lineageId, row.version));
    // The rotated token is stored either way; a confirmation whose deadline already passed decides nothing.
    if (verifiedUntil.getTime() <= Date.now()) throw new OidcLineageRefusedError("expired");
    return { until: verifiedUntil, answered: true };
  }
  if (result.kind === "refused" || result.kind === "confirmed") {
    // One statement, committed before the caller sees the refusal: the refused token is never presented again. Only
    // the claim holder at the version it read revokes; a caller whose claim lapsed answers from what is stored.
    const [revoked] = await within(db.update(schema.oidcLoginLineages).set({ revokedAt: at, updatedAt: at,
      renewalClaimId: null, renewalClaimedUntil: null,
      revokedReason: result.kind === "refused" ? `idp_refused:${result.reason}` : "idp_subject_mismatch" })
      .where(mine).returning({ id: schema.oidcLoginLineages.id }));
    if (revoked) throw new OidcLineageRefusedError("revoked");
    return within(storedDeadline(lineageId, row.version));
  }
  // Unreachable IdP (or out of time): nothing is extended. The token was presented, so the claim ends now instead of
  // being released: no one presents it again for the takeover grace. The stored state decides (a revocation during the
  // call wins); still inside the old deadline, it holds; past it, refuse.
  await endClaim();
  return within(storedDeadline(lineageId, row.version));
}

/** `work`, or `expired` once the monotonic `end` passes (the work itself keeps running; its rejection is not lost). */
function withinBudget<T>(work: PromiseLike<T>, end: number): Promise<T> {
  // One native promise, subscribed once: a query builder runs again on every `then` (Drizzle), so observing it twice
  // would execute the statement twice.
  const settled = Promise.resolve(work);
  if (!Number.isFinite(end)) return settled;
  settled.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OidcLineageRefusedError("expired")), Math.max(0, end - performance.now()));
  });
  return Promise.race([settled, late]).finally(() => clearTimeout(timer));
}

/** One IdP renewal that ends within `ms`: the signal aborts the HTTP calls, and an unanswered call reads as unreachable. */
async function boundedRefresh(refresh: OidcRefresher, refreshToken: string, ms: number): Promise<OidcRefreshOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<OidcRefreshOutcome>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ kind: "unreachable" }); }, ms);
  });
  try {
    return await Promise.race([refresh(refreshToken, controller.signal).catch((): OidcRefreshOutcome => ({ kind: "unreachable" })), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits, without holding a lock, for the renewal another caller claimed, then answers from what it stored. */
async function awaitOtherRenewal(lineageId: string, version: number, budgetEnd: number): Promise<LineageAnswer> {
  const giveUpAt = Math.min(
    performance.now() + (timing.claimSeconds + timing.graceSeconds + 1) * 1000, budgetEnd);
  const decide = (current: Awaited<ReturnType<typeof readLineageRow>>) => {
    if (current.revokedAt) throw new OidcLineageRefusedError("revoked");
    if (current.verifiedUntil.getTime() > Date.now()) {
      return { until: current.verifiedUntil, answered: current.version !== version };
    }
    throw new OidcLineageRefusedError("expired");
  };
  for (;;) {
    // Each read and each sleep ends by the budget; past it the last read decides, with no new query.
    const current = await withinBudget(readLineageRow(db, lineageId), budgetEnd);
    const renewing = !current.revokedAt && current.version === version && current.renewalClaimedUntil
      && current.renewalClaimedUntil.getTime() + timing.graceSeconds * 1000 > Date.now();
    const left = giveUpAt - performance.now();
    if (!renewing || left <= 0) return decide(current);
    // A sleep that runs to the give-up point is the last one: a timer can fire a little early, and a new read started
    // with almost nothing left would lose to the budget timer and turn a stored deadline into `expired`.
    const lastSleep = left <= LINEAGE_RENEWAL_POLL_MS;
    await new Promise((resolve) => setTimeout(resolve, Math.min(LINEAGE_RENEWAL_POLL_MS, left)));
    if (lastSleep || performance.now() >= giveUpAt) return decide(current);
  }
}

/** The stored state decides; it stands on an answer only if a renewal was recorded since `readVersion`. */
async function storedDeadline(lineageId: string, readVersion: number): Promise<LineageAnswer> {
  const current = await readLineageRow(db, lineageId);
  if (current.revokedAt) throw new OidcLineageRefusedError("revoked");
  if (current.verifiedUntil.getTime() > Date.now()) {
    return { until: current.verifiedUntil, answered: current.version !== readVersion };
  }
  throw new OidcLineageRefusedError("expired");
}

async function readLineageRow(executor: DbOrTx, lineageId: string) {
  const [row] = await executor.select({ lineage: schema.oidcLoginLineages, subject: schema.authIdentities.providerUserId })
    .from(schema.oidcLoginLineages)
    .innerJoin(schema.authIdentities, eq(schema.authIdentities.id, schema.oidcLoginLineages.authIdentityId))
    .where(eq(schema.oidcLoginLineages.id, lineageId)).limit(1);
  if (!row) throw new OidcLineageRefusedError("missing");
  return { ...row.lineage, subject: row.subject };
}
