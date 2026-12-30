import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import type { OidcVerifiedIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import {
  confirmLoginLineage,
  LINEAGE_CONFIRMATION_SECONDS,
  LINEAGE_RENEWAL_TAKEOVER_GRACE_SECONDS,
  OidcLineageRefusedError,
  setLineageTimingForTests,
  setOidcRefresherForTests,
  type OidcRefreshOutcome,
} from "@/lib/auth/oidc-lineage";
import {
  createOidcBrowserSession,
  OidcAccessDeniedError,
  OidcConfirmationStaleError,
  OidcRefreshUnavailableError,
  readOidcBrowserSession,
} from "@/lib/auth/oidc-store";
import { hashBrowserSessionToken } from "@/lib/auth/oidc-transaction";
import { authenticateCliRequest, exchangeCliAuth, refreshCliAuth } from "@/server/cli/auth";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { CliApiError } from "@/server/cli/errors";
import { hashToken, verifyCliAccessToken } from "@/server/cli/tokens";
import { lockOrganizationMembers } from "@/server/console/authorization/roles";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember, revokeMemberSignInSessions } from "@/server/console/members";
import {
  consumePagesClaimCode,
  createPagesClaimCode,
  pagesPrivateAuthRepositoryForDb,
  pagesSessionLineageCutoff,
  verifyPagesSessionForSite,
} from "@/server/console/pages/auth";
import { defaultSessionActive } from "@/server/console/pages/chat-rooms/agent/turn";
import { getConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

// `console/auth/single-tenant-oidc` (SPEC "Login lineage", CHECKS P1–P5, P7–P10, B2): every credential issued from an
// interactive OIDC sign-in carries the sign-in's lineage and is accepted only while the lineage is not revoked and was
// confirmed by an IdP refresh within the last 300 s. The IdP token endpoint is replaced by `setOidcRefresherForTests`;
// the global `fetch` is refused. Runs only with ACCESS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated
// Console database; creates and deletes its own fixtures. Synthetic data only.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const organizationId = randomUUID();
const issuer = `https://idp-${suffix}.example.test/realms/ravi`;
const origin = `https://console-${suffix}.example.test`;
const CLI_SECRET = `oidc-lineage-cli-secret-${suffix}`.padEnd(48, "x");
const IDP_REFRESH = `synthetic-idp-refresh-${suffix}`;

const person = (label: string) => ({
  id: randomUUID(), subject: `kc-${label}-${suffix}`, email: `${label}-${suffix}@example.test`, name: `Lineage ${label}`,
});
const owner = person("owner");
const member = person("member");
const racer = person("racer");
const PEOPLE = [owner, member, racer];
type Who = typeof owner;

const ENV: Record<string, string> = {
  RAVI_AUTH_MODE: "oidc",
  RAVI_OIDC_ISSUER: issuer,
  RAVI_OIDC_CLIENT_ID: "console-oidc-lineage",
  RAVI_OIDC_CLIENT_SECRET: `client-secret-${randomUUID()}`,
  RAVI_AUTH_SECRET: `auth-secret-${randomUUID()}-${randomUUID()}`,
  RAVI_CONSOLE_ORIGIN: origin,
  RAVI_SINGLE_TENANT_ORGANIZATION_ID: organizationId,
  RAVI_CLI_ACCESS_TOKEN_SECRET: CLI_SECRET,
  RAVI_PAGES_AUTH_SESSION_SECRET: `pages-auth-secret-${randomUUID()}-${randomUUID()}`,
};
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
const config = () => getOidcConfig();
const identityOf = (who: Who): OidcVerifiedIdentity => ({
  issuer, subject: who.subject, email: who.email, name: who.name, emailVerified: true,
});

let refreshCalls: string[] = [];
function useRefresher(outcome: (token: string, signal: AbortSignal) => OidcRefreshOutcome | Promise<OidcRefreshOutcome>) {
  setOidcRefresherForTests(async (token, signal) => { refreshCalls.push(token); return outcome(token, signal); });
}

async function signIn(who: Who, refreshToken: string | null = IDP_REFRESH, confirmedAt = new Date()) {
  return (await createOidcBrowserSession(identityOf(who), config(), { refreshToken, confirmedAt })).token;
}

async function lineageOf(token: string) {
  const [row] = await db.select({ lineageId: schema.consoleBrowserSessions.lineageId }).from(schema.consoleBrowserSessions)
    .where(eq(schema.consoleBrowserSessions.tokenHash, hashBrowserSessionToken(token)!));
  return row!.lineageId!;
}
async function lineageRow(id: string) {
  const [row] = await db.select().from(schema.oidcLoginLineages).where(eq(schema.oidcLoginLineages.id, id));
  return row!;
}
/** Ends a renewal claim left by an unanswered renewal past the takeover grace, standing in for the passage of time. */
async function pastTakeoverGrace(id: string) {
  await db.update(schema.oidcLoginLineages)
    .set({ renewalClaimedUntil: new Date(Date.now() - (LINEAGE_RENEWAL_TAKEOVER_GRACE_SECONDS + 1) * 1000) })
    .where(eq(schema.oidcLoginLineages.id, id));
}
/** Moves the lineage deadline, standing in for the passage of time. */
async function setDeadline(id: string, secondsFromNow: number) {
  await db.update(schema.oidcLoginLineages).set({ verifiedUntil: new Date(Date.now() + secondsFromNow * 1000) })
    .where(eq(schema.oidcLoginLineages.id, id));
}

/** A Pages site, and a claim code of `who`'s sign-in for it, as the Console issues them. */
async function pagesClaimFor(who: Who, label: string) {
  const token = await signIn(who);
  const lineageId = await lineageOf(token);
  const auth = await authOf(token);
  const workspace = await getConsoleWorkspace(auth);
  const project = await db.insert(schema.projects).values({ organizationId, slug: `lineage-${label}-${suffix}`, name: `Lineage ${label}` })
    .returning({ id: schema.projects.id });
  const host = `lineage-${label}-${suffix}.pages.example.test`;
  await db.insert(schema.pageSites).values({ organizationId, projectId: project[0]!.id, slug: `lineage-${label}-${suffix}`, defaultHostname: host });
  const claim = await createPagesClaimCode({ auth, canReadProject: async () => true, requestId: `req-lineage-${label}`,
    returnTo: `https://${host}/private`, workspace });
  const code = new URL(claim.claimUrl).searchParams.values().next().value!;
  return { lineageId, host, claim, code };
}
async function storedPagesSession(id: string) {
  const [row] = await db.select().from(schema.pagesSessions).where(eq(schema.pagesSessions.id, id));
  return row!;
}

async function authOf(token: string): Promise<ConsoleAuthState> {
  const read = await readOidcBrowserSession(token, config());
  if (!read) throw new Error("the session does not read back");
  return { mode: "oidc", oidc: read, viewer: { name: read.name, email: read.email, mark: "L" } };
}

/** An approved CLI device login carrying `lineageId`, as `approveCliDeviceAuthorization` stores it. */
async function deviceLogin(who: Who, lineageId: string | null) {
  const deviceCode = `device-${randomUUID()}`;
  const [membership] = await db.select({ id: schema.organizationMemberships.id }).from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, who.id)));
  await db.insert(schema.cliDeviceAuthorizations).values({
    deviceCodeHash: hashToken(`cli-device:${deviceCode}`), userCodeHash: hashToken(`cli-user:${randomUUID()}`),
    status: "approved", userId: who.id, organizationId, membershipId: membership!.id, lineageId,
    scopesJson: [...DEFAULT_CLI_SCOPES], expiresAt: new Date(Date.now() + 600_000), approvedAt: new Date(),
  });
  return deviceCode;
}
const exchange = (deviceCode: string, budgetMs?: number) => exchangeCliAuth({
  body: { deviceCode, installation: { name: `lineage-${suffix}`, hostname: "lab.example.test", platform: "linux" } },
  requestId: "req-lineage-exchange",
  ...(budgetMs === undefined ? {} : { budgetMs }),
});

async function refusal(promise: Promise<unknown>) {
  try { await promise; return null; } catch (error) {
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
}
const cliAccess = (accessToken: string) => refusal(authenticateCliRequest(
  new Request(`${origin}/api/cli/me`, { headers: { authorization: `Bearer ${accessToken}` } }),
  "req-lineage-access", { actor: "executor", touch: false },
));

describeDb("OIDC login lineage: every credential of a sign-in ends within 300 s of the last IdP confirmation (db)", () => {
  beforeAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("WORKOS_") || key === "RAVI_PAGES_LIVE_EVENTS_ORIGIN") {
        savedEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(ENV)) {
      savedEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    globalThis.fetch = (async () => { throw new Error("the global fetch is not allowed in this suite"); }) as unknown as typeof fetch;
    await db.insert(schema.organizations).values({ id: organizationId, slug: `lineage-${suffix}`, name: `Lineage ${suffix}` });
    await db.insert(schema.users).values(PEOPLE.map((who) => ({ id: who.id, primaryEmail: who.email, displayName: who.name })));
    await db.insert(schema.authIdentities).values(PEOPLE.map((who) => ({
      provider: oidcProvider(issuer), providerUserId: who.subject, userId: who.id, email: who.email,
      rawProfileJson: { issuer, subject: who.subject },
    })));
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId, role: "owner", userId: owner.id },
      { organizationId, role: "developer", userId: member.id },
      { organizationId, role: "developer", userId: racer.id },
    ]));
  });

  afterEach(() => { setOidcRefresherForTests(undefined); setLineageTimingForTests(undefined); refreshCalls = []; });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    setOidcRefresherForTests(undefined);
    try {
      await db.delete(schema.organizations).where(eq(schema.organizations.id, organizationId));
      await db.delete(schema.users).where(inArray(schema.users.id, PEOPLE.map((who) => who.id)));
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("P1: a sign-in whose IdP returned no refresh token creates no session and no lineage", async () => {
    const before = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(eq(schema.oidcLoginLineages.userId, member.id));
    await expect(signIn(member, null)).rejects.toBeInstanceOf(OidcRefreshUnavailableError);
    const after = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(eq(schema.oidcLoginLineages.userId, member.id));
    expect(after.length).toBe(before.length);
  });

  test("P2: near the deadline the web session asks the IdP; a refusal revokes the lineage and the session reads as signed out", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 30);
    useRefresher(() => ({ kind: "refused", reason: "invalid_grant" }));
    expect(await readOidcBrowserSession(token, config())).toBeNull();
    expect(refreshCalls).toEqual([IDP_REFRESH]);
    expect((await lineageRow(lineageId)).revokedAt).not.toBeNull();
  });

  test("P3: an unreachable IdP extends nothing; the session holds until the old deadline and is refused after it, unrevoked", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 30);
    const before = (await lineageRow(lineageId)).verifiedUntil;
    useRefresher(() => ({ kind: "unreachable" }));
    expect((await readOidcBrowserSession(token, config()))?.userId).toBe(member.id);
    expect((await lineageRow(lineageId)).verifiedUntil.getTime()).toBe(before.getTime());
    // The unanswered renewal ended its claim; the next attempt comes after the takeover grace (P23 covers the grace).
    await pastTakeoverGrace(lineageId);
    await setDeadline(lineageId, -1);
    expect(await readOidcBrowserSession(token, config())).toBeNull();
    const row = await lineageRow(lineageId);
    expect(row.revokedAt).toBeNull();
    await pastTakeoverGrace(lineageId);
    // A later successful confirmation moves the deadline legitimately.
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-r2`, subject: member.subject }));
    expect((await readOidcBrowserSession(token, config()))?.userId).toBe(member.id);
    expect((await lineageRow(lineageId)).verifiedUntil.getTime()).toBeGreaterThan(Date.now() + (LINEAGE_CONFIRMATION_SECONDS - 10) * 1000);
  });

  test("P4: a CLI session from a device login inherits the lineage; once the lineage is revoked, its access token, refresh and a pending exchange are refused", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const [session] = await db.select({ lineageId: schema.cliSessions.lineageId }).from(schema.cliSessions)
      .where(eq(schema.cliSessions.id, (await verifyCliAccessToken(credentials.accessToken, CLI_SECRET)).sessionId));
    expect(session?.lineageId).toBe(lineageId);
    expect(await cliAccess(credentials.accessToken)).toBeNull();

    const pending = await deviceLogin(member, lineageId);
    // Revoked by the IdP through another credential of the same sign-in, not by a removal.
    await db.update(schema.oidcLoginLineages).set({ revokedAt: new Date(), revokedReason: "idp_refused:invalid_grant" })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    expect(await cliAccess(credentials.accessToken)).toBe("AUTH_EXPIRED");
    expect(await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-refresh" }))).toBe("AUTH_EXPIRED");
    expect(await refusal(exchange(pending))).toBe("AUTH_EXPIRED");
  });

  test("P5: the CLI access token never outlives the lineage deadline, on exchange and on refresh", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 120);
    const deadline = (await lineageRow(lineageId)).verifiedUntil;
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const claims = await verifyCliAccessToken(credentials.accessToken, CLI_SECRET);
    expect(claims.expiresAt.getTime()).toBeLessThanOrEqual(deadline.getTime());

    await setDeadline(lineageId, 100);
    const renewedDeadline = (await lineageRow(lineageId)).verifiedUntil;
    const refreshed = await refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-refresh-cap" });
    if (!("accessToken" in refreshed)) throw new Error("expected a person credential");
    const refreshedClaims = await verifyCliAccessToken(refreshed.accessToken, CLI_SECRET);
    expect(refreshedClaims.expiresAt.getTime()).toBeLessThanOrEqual(renewedDeadline.getTime());
  });

  test("P3b: a CLI renewal past the deadline with the IdP unreachable answers 503 and keeps the login; when the IdP answers again it renews", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    const credentials = await exchange(await deviceLogin(member, lineageId));
    await setDeadline(lineageId, -1);
    useRefresher(() => ({ kind: "unreachable" }));
    expect(await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-idp-down" }))).toBe("SERVER_UNAVAILABLE");
    expect((await lineageRow(lineageId)).revokedAt).toBeNull();
    await pastTakeoverGrace(lineageId);
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-back`, subject: member.subject }));
    const renewed = await refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-idp-back" });
    expect("accessToken" in renewed).toBe(true);
  });

  test("P7: a Pages claim code carries the sign-in's lineage and, once the lineage is revoked, issues no Pages session", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    const auth = await authOf(token);
    const workspace = await getConsoleWorkspace(auth);
    const project = await db.insert(schema.projects).values({ organizationId, slug: `lineage-pages-${suffix}`, name: "Lineage Pages" })
      .returning({ id: schema.projects.id });
    const projectId = project[0]!.id;
    const host = `lineage-${suffix}.pages.example.test`;
    await db.insert(schema.pageSites).values({ organizationId, projectId, slug: `lineage-${suffix}`, defaultHostname: host });
    const claim = await createPagesClaimCode({ auth, canReadProject: async () => true, requestId: "req-lineage-pages",
      returnTo: `https://${host}/private`, workspace });
    const code = new URL(claim.claimUrl).searchParams.values().next().value!;
    const [stored] = await db.select({ lineageId: schema.pagesClaimCodes.lineageId }).from(schema.pagesClaimCodes)
      .where(eq(schema.pagesClaimCodes.id, claim.claimCodeId));
    expect(stored?.lineageId).toBe(lineageId);

    await db.update(schema.oidcLoginLineages).set({ revokedAt: new Date() }).where(eq(schema.oidcLoginLineages.id, lineageId));
    expect(await consumePagesClaimCode({ code, host, requestId: "req-lineage-pages-consume" })).toBeNull();
    const sessions = await db.select({ id: schema.pagesSessions.id }).from(schema.pagesSessions)
      .where(eq(schema.pagesSessions.issuedFromClaimCodeId, claim.claimCodeId));
    expect(sessions).toEqual([]);
  });

  test("P7b: an open Pages session of a revoked lineage is refused on its next use", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    const auth = await authOf(token);
    const workspace = await getConsoleWorkspace(auth);
    const project = await db.insert(schema.projects).values({ organizationId, slug: `lineage-open-${suffix}`, name: "Lineage open" })
      .returning({ id: schema.projects.id });
    const host = `lineage-open-${suffix}.pages.example.test`;
    await db.insert(schema.pageSites).values({ organizationId, projectId: project[0]!.id, slug: `lineage-open-${suffix}`, defaultHostname: host });
    const claim = await createPagesClaimCode({ auth, canReadProject: async () => true, requestId: "req-lineage-open",
      returnTo: `https://${host}/private`, workspace });
    const code = new URL(claim.claimUrl).searchParams.values().next().value!;
    const issued = await consumePagesClaimCode({ code, host, requestId: "req-lineage-open-consume" });
    if (!issued) throw new Error("the claim code issued no session");
    const site = (await pagesPrivateAuthRepositoryForDb().findSiteByHost(host))!;
    expect(await verifyPagesSessionForSite({ host, requestId: "req-lineage-open-use", sessionToken: issued.sessionToken, site })).not.toBeNull();
    await db.update(schema.oidcLoginLineages).set({ revokedAt: new Date() }).where(eq(schema.oidcLoginLineages.id, lineageId));
    expect(await verifyPagesSessionForSite({ host, requestId: "req-lineage-open-use-2", sessionToken: issued.sessionToken, site })).toBeNull();
  });

  test("P8: removing a member revokes every lineage of the person, including two open sign-ins", async () => {
    const first = await lineageOf(await signIn(racer));
    const second = await lineageOf(await signIn(racer));
    const ownerAuth = await authOf(await signIn(owner));
    await removeConsoleOrganizationMember({ body: { userRef: racer.id }, requestId: "req-lineage-remove",
      workspace: await getConsoleWorkspace(ownerAuth) });
    expect((await lineageRow(first)).revokedAt).not.toBeNull();
    expect((await lineageRow(second)).revokedAt).not.toBeNull();
    const open = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(and(eq(schema.oidcLoginLineages.userId, racer.id), isNull(schema.oidcLoginLineages.revokedAt)));
    expect(open).toEqual([]);
  });

  test("B2: a sign-in racing a member removal either sees the removal or is revoked by it; no lineage stays open after the removal commits", async () => {
    await db.update(schema.organizationMemberships).set({ status: "active" })
      .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, racer.id)));
    let releaseRemoval!: () => void;
    const removalHoldsLock = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    let lockTaken!: () => void;
    const lockIsTaken = new Promise<void>((resolve) => { lockTaken = resolve; });
    // The removal, stopped after its writes and before its commit (the order of `removeConsoleOrganizationMember`).
    const removal = db.transaction(async (tx) => {
      await lockOrganizationMembers(tx, organizationId);
      await tx.update(schema.organizationMemberships).set({ status: "removed" })
        .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, racer.id)));
      await revokeMemberSignInSessions(tx, { organizationId, userId: racer.id });
      lockTaken();
      await removalHoldsLock;
    });
    await lockIsTaken;
    const login = signIn(racer).then(() => "signed-in", (error) => error);
    await Bun.sleep(200);
    releaseRemoval();
    await removal;
    expect(await login).toBeInstanceOf(OidcAccessDeniedError);
    const open = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(and(eq(schema.oidcLoginLineages.userId, racer.id), isNull(schema.oidcLoginLineages.revokedAt)));
    expect(open).toEqual([]);
  });

  test("P9: two renewals of the same lineage at once ask the IdP once; both get the winner's deadline and the rotated token is kept", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 30);
    useRefresher(async () => { await Bun.sleep(150); return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-rotated`, subject: member.subject }; });
    const [a, b] = await Promise.all([confirmLoginLineage(lineageId, config()), confirmLoginLineage(lineageId, config())]);
    expect(refreshCalls.length).toBe(1);
    expect(a.getTime()).toBe(b.getTime());
    await setDeadline(lineageId, 30);
    useRefresher((presented) => ({ kind: "confirmed", refreshToken: presented, subject: member.subject }));
    await confirmLoginLineage(lineageId, config());
    expect(refreshCalls.at(-1)).toBe(`${IDP_REFRESH}-rotated`);
  });

  test("P9b: an IdP that refuses during a renewal revokes the lineage for both concurrent callers; nothing is extended", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 30);
    useRefresher(async () => { await Bun.sleep(100); return { kind: "refused", reason: "invalid_grant" }; });
    const results = await Promise.allSettled([confirmLoginLineage(lineageId, config()), confirmLoginLineage(lineageId, config())]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(OidcLineageRefusedError);
    }
    expect(refreshCalls.length).toBe(1);
    expect((await lineageRow(lineageId)).revokedAt).not.toBeNull();
  });

  test("P10: the IdP refresh token appears in no audit event, no session row and no read result; the stored value is sealed", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    const read = await readOidcBrowserSession(token, config());
    expect(JSON.stringify(read)).not.toContain(IDP_REFRESH);
    expect((await lineageRow(lineageId)).refreshTokenSealed).not.toContain(IDP_REFRESH);
    const leaks = await db.execute(sql`select count(*)::int as n from audit_events
      where organization_id = ${organizationId} and metadata_json::text like ${`%${IDP_REFRESH}%`}`);
    expect(Number((leaks as unknown as { rows?: Array<{ n: number }> }).rows?.[0]?.n ?? (leaks as unknown as Array<{ n: number }>)[0]?.n)).toBe(0);
  });

  test("P11: a sign-in's deadline counts from the IdP confirmation, not from the session write; a confirmation already past 300 s creates nothing", async () => {
    const confirmedAt = new Date(Date.now() - 200_000);
    const lineageId = await lineageOf(await signIn(member, IDP_REFRESH, confirmedAt));
    expect((await lineageRow(lineageId)).verifiedUntil.getTime()).toBe(confirmedAt.getTime() + LINEAGE_CONFIRMATION_SECONDS * 1000);

    const before = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(eq(schema.oidcLoginLineages.userId, member.id));
    await expect(signIn(member, IDP_REFRESH, new Date(Date.now() - (LINEAGE_CONFIRMATION_SECONDS + 1) * 1000)))
      .rejects.toBeInstanceOf(OidcConfirmationStaleError);
    const after = await db.select({ id: schema.oidcLoginLineages.id }).from(schema.oidcLoginLineages)
      .where(eq(schema.oidcLoginLineages.userId, member.id));
    expect(after.length).toBe(before.length);
  });

  test("P12: a renewal's deadline counts from when the IdP request was sent, and the IdP is asked with no row lock held", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    let lockFreeDuringCall = false;
    let claimedDuringCall = false;
    let sentBy = 0;
    useRefresher(async () => {
      sentBy = Date.now();
      const locked = await db.transaction(async (tx) => {
        try {
          await tx.execute(sql`select 1 from oidc_login_lineages where id = ${lineageId} for update nowait`);
          return false;
        } catch { return true; }
      });
      lockFreeDuringCall = !locked;
      claimedDuringCall = (await lineageRow(lineageId)).renewalClaimedUntil !== null;
      await Bun.sleep(1500);
      return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-slow`, subject: member.subject };
    });
    const deadline = await confirmLoginLineage(lineageId, config());
    expect(lockFreeDuringCall).toBe(true);
    expect(claimedDuringCall).toBe(true);
    expect(deadline.getTime()).toBeLessThanOrEqual(sentBy + LINEAGE_CONFIRMATION_SECONDS * 1000);
    expect((await lineageRow(lineageId)).renewalClaimedUntil).toBeNull();
  });

  test("P13: a Page Chat turn and a Salas check read the lineage of the speaker's Pages session; the decision ends at its deadline and a revoked lineage refuses", async () => {
    const { lineageId, host, code } = await pagesClaimFor(member, "chat");
    const issued = await consumePagesClaimCode({ code, host, requestId: "req-lineage-chat-consume" });
    if (!issued) throw new Error("the claim code issued no session");
    const session = await storedPagesSession(issued.sessionId);
    expect(await defaultSessionActive(issued.sessionId)).toBe(true);
    expect(await pagesSessionLineageCutoff({ ...session, metadataJson: session.metadataJson as Record<string, unknown> }))
      .toBe((await lineageRow(lineageId)).verifiedUntil.getTime());

    await db.update(schema.oidcLoginLineages).set({ revokedAt: new Date() }).where(eq(schema.oidcLoginLineages.id, lineageId));
    expect(await defaultSessionActive(issued.sessionId)).toBe(false);
    expect(await pagesSessionLineageCutoff({ ...session, metadataJson: session.metadataJson as Record<string, unknown> })).toBeNull();
  });

  test("P14: in OIDC mode a person's credential without a lineage issues nothing and is refused: CLI approval, CLI session, Pages claim code, Pages session", async () => {
    expect(await refusal(exchange(await deviceLogin(member, null)))).toBe("AUTH_EXPIRED");

    const lineageId = await lineageOf(await signIn(member));
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const { sessionId } = await verifyCliAccessToken(credentials.accessToken, CLI_SECRET);
    await db.update(schema.cliSessions).set({ lineageId: null }).where(eq(schema.cliSessions.id, sessionId));
    expect(await cliAccess(credentials.accessToken)).toBe("AUTH_EXPIRED");
    expect(await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-none-refresh" }))).toBe("AUTH_EXPIRED");

    const pending = await pagesClaimFor(member, "none-code");
    await db.update(schema.pagesClaimCodes).set({ lineageId: null }).where(eq(schema.pagesClaimCodes.id, pending.claim.claimCodeId));
    expect(await consumePagesClaimCode({ code: pending.code, host: pending.host, requestId: "req-lineage-none-consume" })).toBeNull();

    const open = await pagesClaimFor(member, "none-session");
    const issued = await consumePagesClaimCode({ code: open.code, host: open.host, requestId: "req-lineage-none-open" });
    if (!issued) throw new Error("the claim code issued no session");
    const site = (await pagesPrivateAuthRepositoryForDb().findSiteByHost(open.host))!;
    await db.update(schema.pagesSessions).set({ lineageId: null }).where(eq(schema.pagesSessions.id, issued.sessionId));
    expect(await verifyPagesSessionForSite({ host: open.host, requestId: "req-lineage-none-use", sessionToken: issued.sessionToken, site })).toBeNull();
    expect(await defaultSessionActive(issued.sessionId)).toBe(false);
  });

  test("P15: a revocation committed while the IdP is unreachable wins; the old deadline is not returned", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    useRefresher(async () => {
      await db.update(schema.oidcLoginLineages).set({ revokedAt: new Date(), revokedReason: "member_removed" })
        .where(eq(schema.oidcLoginLineages.id, lineageId));
      return { kind: "unreachable" };
    });
    await expect(confirmLoginLineage(lineageId, config())).rejects.toBeInstanceOf(OidcLineageRefusedError);
  });

  test("P16: a renewer whose claim lapsed and was taken does not write its outcome; an IdP refusal it sees revokes nothing", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    useRefresher(async () => {
      // Another caller took the claim after this one lapsed (moved on the database clock).
      await db.update(schema.oidcLoginLineages).set({ renewalClaimId: randomUUID() })
        .where(eq(schema.oidcLoginLineages.id, lineageId));
      return { kind: "refused", reason: "invalid_grant" };
    });
    const deadline = await confirmLoginLineage(lineageId, config());
    const row = await lineageRow(lineageId);
    expect(row.revokedAt).toBeNull();
    expect(deadline.getTime()).toBe(row.verifiedUntil.getTime());
  });

  test("P17: a Salas room check never waits for the IdP; inside the refresh window it answers the stored deadline and renews in the background", async () => {
    const { lineageId, host, code } = await pagesClaimFor(member, "room");
    const issued = await consumePagesClaimCode({ code, host, requestId: "req-lineage-room-consume" });
    if (!issued) throw new Error("the claim code issued no session");
    const session = await storedPagesSession(issued.sessionId);
    const stored = { ...session, metadataJson: session.metadataJson as Record<string, unknown> };
    await setDeadline(lineageId, 30);
    const before = (await lineageRow(lineageId)).verifiedUntil.getTime();
    let release!: () => void;
    const idpAnswers = new Promise<void>((resolve) => { release = resolve; });
    useRefresher(async () => { await idpAnswers; return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-room`, subject: member.subject }; });
    const startedAt = Date.now();
    expect(await pagesSessionLineageCutoff(stored, { renew: "background" })).toBe(before);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    release();
    for (let i = 0; i < 50 && (await lineageRow(lineageId)).verifiedUntil.getTime() === before; i += 1) await Bun.sleep(100);
    expect((await lineageRow(lineageId)).verifiedUntil.getTime()).toBeGreaterThan(before);
    expect(refreshCalls.length).toBe(1);
  });

  test("P18: a caller with a budget (the CLI, below its 30 s client deadline) waits for a stalled renewer only until the budget: the stored deadline while it holds, expired after", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    // Another renewer holds the claim and stalls (crashed or slow IdP).
    await db.update(schema.oidcLoginLineages)
      .set({ renewalClaimId: randomUUID(), renewalClaimedUntil: new Date(Date.now() + 60_000) })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    useRefresher(() => ({ kind: "unreachable" }));
    let startedAt = Date.now();
    const held = await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 6000 });
    // It waited (the claim was busy) and stopped at the budget less what it keeps for the response.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2500);
    expect(Date.now() - startedAt).toBeLessThan(6000);
    expect(held.getTime()).toBe((await lineageRow(lineageId)).verifiedUntil.getTime());
    expect(refreshCalls).toEqual([]);

    await setDeadline(lineageId, -1);
    startedAt = Date.now();
    await expect(confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 6000 })).rejects.toBeInstanceOf(OidcLineageRefusedError);
    expect(Date.now() - startedAt).toBeLessThan(6000);

    // A budget too short for a renewal claims nothing and never presents the token.
    await db.update(schema.oidcLoginLineages).set({ renewalClaimId: null, renewalClaimedUntil: null })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    await setDeadline(lineageId, 30);
    // 4.5 s less the 3 s kept for the response leaves 1.5 s, under the 2 s an IdP renewal is started with.
    await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 4500 });
    expect(refreshCalls).toEqual([]);
    expect((await lineageRow(lineageId)).renewalClaimId).toBeNull();
    // 5.5 s leaves 2.5 s: it claims, but after the 1 s kept for cleanup the IdP would get 1.5 s, so it releases the claim
    // without presenting the token.
    await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 5500 });
    expect(refreshCalls).toEqual([]);
    const released = await lineageRow(lineageId);
    expect({ claim: released.renewalClaimId, until: released.renewalClaimedUntil }).toEqual({ claim: null, until: null });
  }, 30_000);

  test("P19: a sealed refresh token that no longer opens (the auth secret changed) ends the sign-in as a refusal, not a server error", async () => {
    const token = await signIn(member);
    const lineageId = await lineageOf(token);
    await setDeadline(lineageId, 30);
    await db.update(schema.oidcLoginLineages).set({ refreshTokenSealed: "v1.AAAA.BBBB.CCCC" })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-never`, subject: member.subject }));
    expect(await readOidcBrowserSession(token, config())).toBeNull();
    expect(refreshCalls).toEqual([]);
    const row = await lineageRow(lineageId);
    expect(row.revokedAt).not.toBeNull();
    expect(row.revokedReason).toBe("sealed_token_unreadable");
    expect(row.renewalClaimId).toBeNull();
  });

  test("P20: a claim that ended less than the takeover grace ago is not taken (its holder may still be writing); after the grace it is", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    await db.update(schema.oidcLoginLineages)
      .set({ renewalClaimId: randomUUID(), renewalClaimedUntil: new Date(Date.now() - 5_000) })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-taken`, subject: member.subject }));
    const startedAt = Date.now();
    await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 6000 });
    expect(refreshCalls).toEqual([]);
    // It waited for the holder through the grace (until its budget), not just declined to take the claim.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2500);

    await db.update(schema.oidcLoginLineages)
      .set({ renewalClaimedUntil: new Date(Date.now() - (LINEAGE_RENEWAL_TAKEOVER_GRACE_SECONDS + 1) * 1000) })
      .where(eq(schema.oidcLoginLineages.id, lineageId));
    await confirmLoginLineage(lineageId, config());
    expect(refreshCalls.length).toBe(1);
  }, 30_000);

  test("P21: a slow IdP is cut at the caller's budget: the call is aborted, nothing is extended, the claim ends and the answer comes in time", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    const before = (await lineageRow(lineageId)).verifiedUntil.getTime();
    let aborted = false;
    useRefresher((_token, signal) => new Promise<OidcRefreshOutcome>((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; resolve({ kind: "unreachable" }); });
    }));
    const startedAt = Date.now();
    const deadline = await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 8000 });
    expect(Date.now() - startedAt).toBeLessThan(8000);
    expect(aborted).toBe(true);
    expect(refreshCalls.length).toBe(1);
    expect(deadline.getTime()).toBe(before);
    const row = await lineageRow(lineageId);
    expect(row.verifiedUntil.getTime()).toBe(before);
    // The token was presented, so the claim is not released: it ends now and the takeover grace applies (P23).
    expect(row.renewalClaimId).not.toBeNull();
    expect(row.renewalClaimedUntil!.getTime()).toBeLessThanOrEqual(Date.now());
  }, 30_000);

  test("P22: a browser session without a lineage (made before lineages existed) reads as signed out", async () => {
    const token = await signIn(member);
    expect((await readOidcBrowserSession(token, config()))?.userId).toBe(member.id);
    await db.update(schema.consoleBrowserSessions).set({ lineageId: null })
      .where(eq(schema.consoleBrowserSessions.tokenHash, hashBrowserSessionToken(token)!));
    expect(await readOidcBrowserSession(token, config())).toBeNull();
  });

  /** Holds a row lock on `table` row `id` in another transaction until the returned release is called. */
  async function holdRowLock(table: "oidc_login_lineages" | "cli_sessions" | "cli_device_authorizations", id: string) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from ${sql.identifier(table)} where id = ${id} for update`);
      locked();
      await held;
    });
    await isLocked;
    return async () => { release(); await holder; };
  }

  test("P23: after a renewal that presented the token and got no answer, no one presents it again during the takeover grace", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    useRefresher((_token, signal) => new Promise<OidcRefreshOutcome>((resolve) => {
      signal.addEventListener("abort", () => resolve({ kind: "unreachable" }));
    }));
    // 8 s less the 3 s kept for the response and the 1 s kept for cleanup leaves 4 s at the IdP.
    await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 8000 });
    expect(refreshCalls.length).toBe(1);
    const ended = await lineageRow(lineageId);
    expect(ended.renewalClaimId).not.toBeNull();
    // The second caller gets the same budget, enough to reach the IdP: only the grace keeps it from presenting the token.
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-second`, subject: member.subject }));
    const held = await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 8000 });
    expect(refreshCalls.length).toBe(1);
    expect(held.getTime()).toBe((await lineageRow(lineageId)).verifiedUntil.getTime());
    expect((await lineageRow(lineageId)).renewalClaimId).toBe(ended.renewalClaimId);
    // Past the grace, the same budget does present it.
    await pastTakeoverGrace(lineageId);
    await confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 8000 });
    expect(refreshCalls.length).toBe(2);
  }, 40_000);

  test("P24: a database wait inside the lineage confirmation counts against the budget: the caller gets expired in time", async () => {
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-db`, subject: member.subject }));
    const release = await holdRowLock("oidc_login_lineages", lineageId);
    const startedAt = Date.now();
    try {
      await expect(confirmLoginLineage(lineageId, config(), new Date(), { budgetMs: 6000 })).rejects.toBeInstanceOf(OidcLineageRefusedError);
      expect(Date.now() - startedAt).toBeLessThan(6000);
      expect(refreshCalls).toEqual([]);
    } finally {
      await release();
    }
  }, 30_000);

  test("P25: a CLI refresh whose rotation cannot commit before the deadline answers 503 and leaves the refresh token valid", async () => {
    const lineageId = await lineageOf(await signIn(member));
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const { sessionId } = await verifyCliAccessToken(credentials.accessToken, CLI_SECRET);
    const release = await holdRowLock("cli_sessions", sessionId);
    const startedAt = Date.now();
    let code: string | null;
    try {
      code = await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-slow-db", budgetMs: 6000 }));
      expect(Date.now() - startedAt).toBeLessThan(6500);
    } finally {
      await release();
    }
    expect(code).toBe("SERVER_UNAVAILABLE");
    const [stored] = await db.select({ refreshTokenHash: schema.cliSessions.refreshTokenHash, status: schema.cliSessions.status })
      .from(schema.cliSessions).where(eq(schema.cliSessions.id, sessionId));
    expect(stored).toEqual({ refreshTokenHash: hashToken(credentials.refreshToken), status: "active" });
    const renewed = await refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-slow-db-again" });
    expect("accessToken" in renewed).toBe(true);
  }, 30_000);

  test("P26: without a budget, the IdP call is cut at the end of the claim; the token is never presented past it", async () => {
    setLineageTimingForTests({ claimSeconds: 4 });
    const lineageId = await lineageOf(await signIn(member));
    await setDeadline(lineageId, 30);
    let aborted = false;
    useRefresher((_token, signal) => new Promise<OidcRefreshOutcome>((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; resolve({ kind: "unreachable" }); });
    }));
    const startedAt = Date.now();
    await confirmLoginLineage(lineageId, config());
    expect(aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(8000);
  }, 30_000);

  test("P27: a confirmation whose new deadline passed while it ran decides nothing, and the rotated token is still stored", async () => {
    setLineageTimingForTests({ confirmationSeconds: 1 });
    const lineageId = await lineageOf(await signIn(member));
    const before = await lineageRow(lineageId);
    useRefresher(async () => {
      await Bun.sleep(1500);
      return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-late`, subject: member.subject };
    });
    await expect(confirmLoginLineage(lineageId, config())).rejects.toBeInstanceOf(OidcLineageRefusedError);
    const after = await lineageRow(lineageId);
    expect(after.version).toBe(before.version + 1);
    expect(after.refreshTokenSealed).not.toBe(before.refreshTokenSealed);
    expect(after.revokedAt).toBeNull();
  }, 30_000);

  test("P28: a Page Chat operation is refused when the Pages session's own expiry passes while its lineage is confirmed", async () => {
    const { lineageId, host, code } = await pagesClaimFor(member, "chat-expiry");
    const issued = await consumePagesClaimCode({ code, host, requestId: "req-lineage-chat-expiry" });
    if (!issued) throw new Error("the claim code issued no session");
    await setDeadline(lineageId, 30);
    await db.update(schema.pagesSessions).set({ expiresAt: new Date(Date.now() + 500) })
      .where(eq(schema.pagesSessions.id, issued.sessionId));
    useRefresher(async () => {
      await Bun.sleep(1000);
      return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-chat`, subject: member.subject };
    });
    expect(await defaultSessionActive(issued.sessionId)).toBe(false);
    expect((await lineageRow(lineageId)).verifiedUntil.getTime()).toBeGreaterThan(Date.now());
  }, 30_000);

  test("P29: a Pages session revoked while its lineage is being confirmed is refused for the Page Chat (no stale status)", async () => {
    const { lineageId, host, code } = await pagesClaimFor(member, "chat-revoked");
    const issued = await consumePagesClaimCode({ code, host, requestId: "req-lineage-chat-revoked" });
    if (!issued) throw new Error("the claim code issued no session");
    await setDeadline(lineageId, 30);
    useRefresher(async () => {
      // A role change revokes the person's Pages sessions, not the lineage, while the IdP is being asked.
      await db.update(schema.pagesSessions).set({ status: "revoked" }).where(eq(schema.pagesSessions.id, issued.sessionId));
      return { kind: "confirmed", refreshToken: `${IDP_REFRESH}-chat-revoked`, subject: member.subject };
    });
    expect(await defaultSessionActive(issued.sessionId)).toBe(false);
    expect((await lineageRow(lineageId)).revokedAt).toBeNull();
  }, 30_000);

  /** Holds `table` in ACCESS EXCLUSIVE mode in another transaction, so even a plain read of it waits, until released. */
  async function holdTableLock(table: "cli_sessions" | "cli_device_authorizations" | "audit_events") {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`lock table ${sql.identifier(table)} in access exclusive mode`);
      locked();
      await held;
    });
    await isLocked;
    return async () => { release(); await holder; };
  }

  test("P30: a person's CLI refresh whose first lookup waits past the deadline answers 503 in time; the token is not rotated and still works", async () => {
    const lineageId = await lineageOf(await signIn(member));
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const { sessionId } = await verifyCliAccessToken(credentials.accessToken, CLI_SECRET);
    const release = await holdTableLock("cli_sessions");
    const startedAt = Date.now();
    let code: string | null;
    try {
      code = await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-slow-lookup", budgetMs: 4000 }));
      expect(Date.now() - startedAt).toBeLessThan(4500);
    } finally {
      await release();
    }
    expect(code).toBe("SERVER_UNAVAILABLE");
    const [stored] = await db.select({ refreshTokenHash: schema.cliSessions.refreshTokenHash, status: schema.cliSessions.status })
      .from(schema.cliSessions).where(eq(schema.cliSessions.id, sessionId));
    expect(stored).toEqual({ refreshTokenHash: hashToken(credentials.refreshToken), status: "active" });
    const renewed = await refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-slow-lookup-again" });
    expect("accessToken" in renewed).toBe(true);
  }, 30_000);

  test("P31: a CLI exchange whose approval lookup waits past the deadline answers 503 in time; the approval is not consumed and still exchanges", async () => {
    const lineageId = await lineageOf(await signIn(member));
    const deviceCode = await deviceLogin(member, lineageId);
    const release = await holdTableLock("cli_device_authorizations");
    const startedAt = Date.now();
    let code: string | null;
    try {
      code = await refusal(exchange(deviceCode, 4000));
      expect(Date.now() - startedAt).toBeLessThan(4500);
    } finally {
      await release();
    }
    expect(code).toBe("SERVER_UNAVAILABLE");
    const [approval] = await db.select({ status: schema.cliDeviceAuthorizations.status }).from(schema.cliDeviceAuthorizations)
      .where(eq(schema.cliDeviceAuthorizations.deviceCodeHash, hashToken(`cli-device:${deviceCode}`)));
    expect(approval?.status).toBe("approved");
    const credentials = await exchange(deviceCode);
    expect(credentials.refreshToken).toBeTruthy();
  }, 30_000);

  test("P32: a CLI refresh whose due renewal gets no IdP answer rotates nothing (503); with an answer, the rotation carries the new deadline", async () => {
    const lineageId = await lineageOf(await signIn(member));
    const credentials = await exchange(await deviceLogin(member, lineageId));
    const { sessionId } = await verifyCliAccessToken(credentials.accessToken, CLI_SECRET);
    // Inside the refresh window and still valid: a renewal is due.
    await setDeadline(lineageId, 60);
    const before = await lineageRow(lineageId);
    useRefresher(() => ({ kind: "unreachable" }));
    expect(await refusal(refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-no-answer" }))).toBe("SERVER_UNAVAILABLE");
    expect(refreshCalls.length).toBe(1);
    const [unrotated] = await db.select({ refreshTokenHash: schema.cliSessions.refreshTokenHash, status: schema.cliSessions.status })
      .from(schema.cliSessions).where(eq(schema.cliSessions.id, sessionId));
    expect(unrotated).toEqual({ refreshTokenHash: hashToken(credentials.refreshToken), status: "active" });
    const unanswered = await lineageRow(lineageId);
    expect({ version: unanswered.version, verifiedUntil: unanswered.verifiedUntil.getTime(), revokedAt: unanswered.revokedAt })
      .toEqual({ version: before.version, verifiedUntil: before.verifiedUntil.getTime(), revokedAt: null });

    await pastTakeoverGrace(lineageId);
    useRefresher(() => ({ kind: "confirmed", refreshToken: `${IDP_REFRESH}-answered`, subject: member.subject }));
    const renewed = await refreshCliAuth({ body: { refreshToken: credentials.refreshToken }, requestId: "req-lineage-answered" });
    if (!("accessToken" in renewed)) throw new Error("expected a person credential");
    const answered = await lineageRow(lineageId);
    expect(answered.version).toBe(before.version + 1);
    const [rotated] = await db.select({ refreshTokenHash: schema.cliSessions.refreshTokenHash }).from(schema.cliSessions)
      .where(eq(schema.cliSessions.id, sessionId));
    expect(rotated?.refreshTokenHash).toBe(hashToken(renewed.refreshToken));
    expect((await verifyCliAccessToken(renewed.accessToken, CLI_SECRET)).expiresAt.getTime())
      .toBeLessThanOrEqual(answered.verifiedUntil.getTime());
  }, 30_000);

  test("P33: a refused CLI refresh does not wait past the deadline for its audit write: the refusal arrives in time", async () => {
    const release = await holdTableLock("audit_events");
    const startedAt = Date.now();
    let code: string | null;
    try {
      code = await refusal(refreshCliAuth({ body: { refreshToken: `unknown-${randomUUID()}` }, requestId: "req-lineage-slow-audit", budgetMs: 3000 }));
      expect(Date.now() - startedAt).toBeLessThan(3500);
    } finally {
      await release();
    }
    expect(code).toBe("AUTH_EXPIRED");
  }, 30_000);

  test("P34: a CLI exchange whose approval cannot be consumed before the deadline answers 503 in time; the approval still exchanges", async () => {
    const lineageId = await lineageOf(await signIn(member));
    const deviceCode = await deviceLogin(member, lineageId);
    const [row] = await db.select({ id: schema.cliDeviceAuthorizations.id }).from(schema.cliDeviceAuthorizations)
      .where(eq(schema.cliDeviceAuthorizations.deviceCodeHash, hashToken(`cli-device:${deviceCode}`)));
    const release = await holdRowLock("cli_device_authorizations", row!.id);
    const startedAt = Date.now();
    let code: string | null;
    try {
      code = await refusal(exchange(deviceCode, 4000));
      expect(Date.now() - startedAt).toBeLessThan(4500);
    } finally {
      await release();
    }
    expect(code).toBe("SERVER_UNAVAILABLE");
    const [approval] = await db.select({ status: schema.cliDeviceAuthorizations.status }).from(schema.cliDeviceAuthorizations)
      .where(eq(schema.cliDeviceAuthorizations.id, row!.id));
    expect(approval?.status).toBe("approved");
    expect((await exchange(deviceCode)).refreshToken).toBeTruthy();
  }, 30_000);
});
