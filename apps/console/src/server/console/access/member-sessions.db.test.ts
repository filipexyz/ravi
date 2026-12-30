import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import type { OidcVerifiedIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import { createLoginLineage } from "@/lib/auth/oidc-lineage";
import { createOidcBrowserSession, readOidcBrowserSession } from "@/lib/auth/oidc-store";
import { hashBrowserSessionToken, newBrowserSessionToken } from "@/lib/auth/oidc-transaction";
import { authenticateCliRequest, refreshCliAuth } from "@/server/cli/auth";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { resolveApprovedCliDeviceAuthorizationForExchange } from "@/server/cli/device-auth";
import { CliApiError } from "@/server/cli/errors";
import { generateCliCredentials, hashToken } from "@/server/cli/tokens";
import { roleIdFor, withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember, upsertConsoleOrganizationMember } from "@/server/console/members";
import { getConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

import {
  acceptOrganizationInvite,
  generateOrganizationInviteToken,
  ORGANIZATION_INVITE_TTL_MS,
  organizationInviteTokenHash,
} from "./invites";

// Session hygiene on removal and re-admission: removing a member revokes the browser sessions, CLI sessions and
// approved, not yet exchanged CLI device logins they hold in that organization, and adding them back (from the member
// settings or with an invite) revokes whatever was issued before, so a re-admission never restores an earlier
// credential. A role change of an active member revokes nothing, and the same person's credentials in another
// organization are not touched. Runs with a single-tenant OIDC installation (`RAVI_AUTH_MODE=oidc`) and no global
// `fetch`. Runs only with ACCESS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates
// and deletes its own fixtures. Synthetic data only.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const organizationId = randomUUID();
const otherOrganizationId = randomUUID();
const issuer = `https://idp-${suffix}.example.test/realms/ravi`;
const origin = `https://console-${suffix}.example.test`;
const CLI_SECRET = `member-sessions-cli-secret-${suffix}`.padEnd(48, "x");

const person = (label: string) => ({
  id: randomUUID(),
  subject: `kc-${label}-${suffix}`,
  email: `${label}-${suffix}@example.test`,
  name: `Member ${label}`,
});
const owner = person("owner");
const member = person("member");
const bystander = person("bystander");
const PEOPLE = [owner, member, bystander];
const identityIds = new Map<string, string>();

const ENV: Record<string, string> = {
  RAVI_AUTH_MODE: "oidc",
  RAVI_OIDC_ISSUER: issuer,
  RAVI_OIDC_CLIENT_ID: "console-member-sessions",
  RAVI_OIDC_CLIENT_SECRET: `client-secret-${randomUUID()}`,
  RAVI_AUTH_SECRET: `auth-secret-${randomUUID()}-${randomUUID()}`,
  RAVI_CONSOLE_ORIGIN: origin,
  RAVI_SINGLE_TENANT_ORGANIZATION_ID: organizationId,
  RAVI_CLI_ACCESS_TOKEN_SECRET: CLI_SECRET,
};
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;

type Who = typeof owner;
const config = () => getOidcConfig();
const identityOf = (who: Who): OidcVerifiedIdentity => ({
  issuer, subject: who.subject, email: who.email, name: who.name, emailVerified: true,
});

/** A sign-in through the Console's OIDC code (needs an active membership). */
async function signIn(who: Who) {
  return (await createOidcBrowserSession(identityOf(who), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).token;
}

/** A browser session row as it exists in the database, whatever the membership is at that moment. */
async function browserRow(who: Who, organization = organizationId) {
  const token = newBrowserSessionToken();
  await db.insert(schema.consoleBrowserSessions).values({
    tokenHash: hashBrowserSessionToken(token)!, userId: who.id, authIdentityId: identityIds.get(who.id)!,
    organizationId: organization, expiresAt: new Date(Date.now() + 3_600_000),
  });
  return token;
}

async function browserRevoked(token: string) {
  const [row] = await db.select({ revokedAt: schema.consoleBrowserSessions.revokedAt }).from(schema.consoleBrowserSessions)
    .where(eq(schema.consoleBrowserSessions.tokenHash, hashBrowserSessionToken(token)!));
  return row ? row.revokedAt !== null : null;
}

/** A login lineage of `who`, as an OIDC sign-in creates it: in OIDC mode every CLI credential carries one. */
async function fixtureLineage(who: { id: string }, organization = organizationId) {
  const [identity] = await db.select({ id: schema.authIdentities.id }).from(schema.authIdentities)
    .where(eq(schema.authIdentities.userId, who.id)).limit(1);
  const lineage = await db.transaction((tx) => createLoginLineage(tx, {
    organizationId: organization, userId: who.id, authIdentityId: identity!.id, refreshToken: "synthetic-idp-refresh",
    confirmedAt: new Date(), now: new Date(), config: config(),
  }));
  return lineage.id;
}

async function cliSession(who: Who, organization = organizationId) {
  const installationId = randomUUID();
  await db.insert(schema.localInstallations).values({ id: installationId, organizationId: organization, userId: who.id, name: `sessions-${suffix}` });
  const sessionId = randomUUID();
  const scopes = [...DEFAULT_CLI_SCOPES];
  const credentials = await generateCliCredentials({
    secret: CLI_SECRET, sessionId, localInstallationId: installationId, organizationId: organization, userId: who.id, scopes,
  });
  await db.insert(schema.cliSessions).values({
    id: sessionId, localInstallationId: installationId, organizationId: organization, userId: who.id,
    refreshTokenHash: credentials.refreshTokenHash, accessTokenJti: credentials.accessTokenJti, scopesJson: scopes,
    expiresAt: credentials.refreshTokenExpiresAt, lineageId: await fixtureLineage(who, organization),
  });
  return { accessToken: credentials.accessToken, refreshToken: credentials.refreshToken };
}

/** An approved CLI device login that was not exchanged yet. */
async function deviceLogin(who: Who, organization = organizationId) {
  const deviceCode = `device-${randomUUID()}`;
  const [membership] = await db.select({ id: schema.organizationMemberships.id }).from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organization), eq(schema.organizationMemberships.userId, who.id)));
  await db.insert(schema.cliDeviceAuthorizations).values({
    deviceCodeHash: hashToken(`cli-device:${deviceCode}`), userCodeHash: hashToken(`cli-user:${randomUUID()}`),
    status: "approved", userId: who.id, organizationId: organization, membershipId: membership!.id,
    lineageId: await fixtureLineage(who, organization), scopesJson: [...DEFAULT_CLI_SCOPES], expiresAt: new Date(Date.now() + 600_000), approvedAt: new Date(),
  });
  return deviceCode;
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
}

const cliAccess = (accessToken: string) => refusal(authenticateCliRequest(
  new Request(`${origin}/api/cli/me`, { headers: { authorization: `Bearer ${accessToken}` } }),
  "req-member-sessions",
  { actor: "executor", touch: false },
));
const cliRefresh = (refreshToken: string) => refusal(refreshCliAuth({ body: { refreshToken }, requestId: "req-member-sessions-refresh" }));
const deviceExchange = (deviceCode: string) => refusal(resolveApprovedCliDeviceAuthorizationForExchange({ deviceCode, requestId: "req-member-sessions-device" }));

async function membershipStatus(userId: string, organization = organizationId) {
  const [row] = await db.select({ status: schema.organizationMemberships.status }).from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organization), eq(schema.organizationMemberships.userId, userId)));
  return row?.status ?? null;
}

async function ownerWorkspace() {
  const read = await readOidcBrowserSession(await signIn(owner), config());
  if (!read) throw new Error("the owner session does not read back");
  const auth: ConsoleAuthState = { mode: "oidc", oidc: read, viewer: { name: read.name, email: read.email, mark: "O" } };
  return getConsoleWorkspace(auth);
}

async function lastAudit(action: string) {
  const [row] = await db.select({ metadataJson: schema.auditEvents.metadataJson }).from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.organizationId, organizationId), eq(schema.auditEvents.action, action)))
    .orderBy(desc(schema.auditEvents.createdAt)).limit(1);
  return (row?.metadataJson ?? {}) as { signInSessions?: unknown };
}

async function remove(who: Who) {
  await removeConsoleOrganizationMember({ body: { userRef: who.id }, requestId: "req-member-remove", workspace: await ownerWorkspace() });
  expect(await membershipStatus(who.id)).toBe("removed");
}

async function readd(who: Who, role = "developer") {
  await upsertConsoleOrganizationMember({ body: { email: who.email, role }, requestId: "req-member-readd", workspace: await ownerWorkspace() });
  expect(await membershipStatus(who.id)).toBe("active");
}

/** The member's credentials in the other organization, where they stay an active member throughout. */
const elsewhere: { browser: string; cli: { accessToken: string; refreshToken: string }; device: string } = {
  browser: "", cli: { accessToken: "", refreshToken: "" }, device: "",
};
async function expectElsewhereIntact() {
  expect(await browserRevoked(elsewhere.browser)).toBe(false);
  expect(await cliAccess(elsewhere.cli.accessToken)).toBeNull();
  const [device] = await db.select({ status: schema.cliDeviceAuthorizations.status }).from(schema.cliDeviceAuthorizations)
    .where(eq(schema.cliDeviceAuthorizations.deviceCodeHash, hashToken(`cli-device:${elsewhere.device}`)));
  expect(device?.status).toBe("approved");
}

describeDb("session hygiene when a member is removed and added back (db)", () => {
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
    globalThis.fetch = (async () => {
      throw new Error("the global fetch is not allowed in this suite");
    }) as unknown as typeof fetch;

    await db.insert(schema.organizations).values([
      { id: organizationId, slug: `sessions-${suffix}`, name: `Sessions ${suffix}` },
      { id: otherOrganizationId, slug: `sessions-other-${suffix}`, name: `Sessions other ${suffix}` },
    ]);
    await db.insert(schema.users).values(PEOPLE.map((who) => ({ id: who.id, primaryEmail: who.email, displayName: who.name })));
    const identities = await db.insert(schema.authIdentities).values(PEOPLE.map((who) => ({
      provider: oidcProvider(issuer), providerUserId: who.subject, userId: who.id, email: who.email,
      rawProfileJson: { issuer, subject: who.subject },
    }))).returning({ id: schema.authIdentities.id, userId: schema.authIdentities.userId });
    for (const row of identities) identityIds.set(row.userId, row.id);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId, role: "owner", userId: owner.id },
      { organizationId, role: "developer", userId: member.id },
      { organizationId, role: "developer", userId: bystander.id },
      { organizationId: otherOrganizationId, role: "developer", userId: member.id },
    ]));
    elsewhere.browser = await browserRow(member, otherOrganizationId);
    elsewhere.cli = await cliSession(member, otherOrganizationId);
    elsewhere.device = await deviceLogin(member, otherOrganizationId);
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    try {
      await db.delete(schema.organizations).where(inArray(schema.organizations.id, [organizationId, otherOrganizationId]));
      await db.delete(schema.users).where(inArray(schema.users.id, PEOPLE.map((who) => who.id)));
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("a removal revokes the member's browser sessions, CLI sessions and approved device logins in that organization, and records how many", async () => {
    const browser = await signIn(member);
    const cli = await cliSession(member);
    const device = await deviceLogin(member);
    const otherBrowser = await signIn(bystander);
    const otherCli = await cliSession(bystander);
    expect(await cliAccess(cli.accessToken)).toBeNull();

    await remove(member);
    expect(await readOidcBrowserSession(browser, config())).toBeNull();
    expect(await browserRevoked(browser)).toBe(true);
    expect(await cliAccess(cli.accessToken)).toBe("AUTH_EXPIRED");
    expect(await deviceExchange(device)).toBe("AUTH_EXPIRED");
    expect((await lastAudit("organization_member.removed")).signInSessions).toEqual({ browser: 1, cli: 1, deviceAuthorizations: 1 });

    // Nobody else lost anything, and neither did the member in the other organization.
    expect((await readOidcBrowserSession(otherBrowser, config()))?.userId).toBe(bystander.id);
    expect(await cliAccess(otherCli.accessToken)).toBeNull();
    await expectElsewhereIntact();
  });

  test("adding a removed member back from the settings revokes what was issued before, including while they were removed", async () => {
    if (await membershipStatus(member.id) === "active") await remove(member);
    // Credentials that exist while the membership is removed (issued in a race with the removal, for instance).
    const browser = await browserRow(member);
    const cli = await cliSession(member);
    const device = await deviceLogin(member);

    await readd(member);
    expect(await readOidcBrowserSession(browser, config())).toBeNull();
    expect(await cliAccess(cli.accessToken)).toBe("AUTH_EXPIRED");
    expect(await cliRefresh(cli.refreshToken)).toBe("AUTH_EXPIRED");
    expect(await deviceExchange(device)).toBe("AUTH_EXPIRED");
    expect((await lastAudit("organization_member.added")).signInSessions).toEqual({ browser: 1, cli: 1, deviceAuthorizations: 1 });
    // Back in, they sign in again.
    expect((await readOidcBrowserSession(await signIn(member), config()))?.userId).toBe(member.id);
    await expectElsewhereIntact();
  });

  test("a member removed before the removal revoked anything is cleaned up when added back with an invite", async () => {
    if (await membershipStatus(member.id) !== "active") await readd(member);
    const browser = await signIn(member);
    const cli = await cliSession(member);
    const device = await deviceLogin(member);
    // Removed the way it was stored before: only the membership status changed, so every session they had stays active.
    await db.update(schema.organizationMemberships).set({ status: "removed" })
      .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, member.id)));
    const activeBrowser = (await db.select({ id: schema.consoleBrowserSessions.id }).from(schema.consoleBrowserSessions).where(and(
      eq(schema.consoleBrowserSessions.organizationId, organizationId), eq(schema.consoleBrowserSessions.userId, member.id),
      isNull(schema.consoleBrowserSessions.revokedAt),
    ))).length;
    expect(activeBrowser).toBeGreaterThanOrEqual(1);

    // A pending invite as the invite flow stores it (written directly, so the case does not depend on the auth mode).
    const token = generateOrganizationInviteToken();
    await db.insert(schema.organizationInvites).values({
      email: member.email, expiresAt: new Date(Date.now() + ORGANIZATION_INVITE_TTL_MS), invitedByActorType: "user",
      invitedByUserId: owner.id, metadataJson: { requestId: "req-member-invite", source: "console.access.invites" },
      organizationId, roleId: await roleIdFor(organizationId, "viewer"), tokenHash: organizationInviteTokenHash(token),
    });
    await acceptOrganizationInvite({
      requestId: "req-member-invite-accept",
      token,
      viewer: { actorType: "user", email: member.email, emailVerified: true, impersonated: false, userId: member.id },
    });
    expect(await membershipStatus(member.id)).toBe("active");

    expect(await readOidcBrowserSession(browser, config())).toBeNull();
    expect(await cliAccess(cli.accessToken)).toBe("AUTH_EXPIRED");
    expect(await cliRefresh(cli.refreshToken)).toBe("AUTH_EXPIRED");
    expect(await deviceExchange(device)).toBe("AUTH_EXPIRED");
    expect((await lastAudit("organization_member.added")).signInSessions).toEqual({ browser: activeBrowser, cli: 1, deviceAuthorizations: 1 });
    await expectElsewhereIntact();
  });

  test("a role change of an active member revokes none of their sessions", async () => {
    if (await membershipStatus(member.id) !== "active") await readd(member);
    const browser = await signIn(member);
    const cli = await cliSession(member);
    const device = await deviceLogin(member);

    await readd(member, "admin");
    expect((await readOidcBrowserSession(browser, config()))?.userId).toBe(member.id);
    expect(await cliAccess(cli.accessToken)).toBeNull();
    expect(await deviceExchange(device)).toBeNull();
    expect((await lastAudit("organization_member.updated")).signInSessions).toBeUndefined();
    await expectElsewhereIntact();
  });
});
