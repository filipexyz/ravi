import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { hashBrowserSessionToken, newBrowserSessionToken } from "@/lib/auth/oidc-transaction";
import { createAdminOrganization, removeAdminOrganizationMembership, upsertAdminOrganizationMembership } from "@/server/admin/organizations";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { generateCliCredentials, hashToken } from "@/server/cli/tokens";
import { roleIdFor, withRoleIds } from "@/server/console/authorization/test-helpers";
import { db, schema } from "@/server/db";

// The platform admin's three membership writers (`admin/organizations.ts`) keep the rule the organization's own
// member routes keep (`console/access/member-sessions.db.test.ts`): a removal revokes the person's browser sessions,
// CLI sessions and approved, not yet exchanged CLI device logins in that organization, and making a membership that is
// not active active again (adding a member back, or ensuring a removed member as owner) revokes whatever was issued
// before. A change on an active member revokes nothing, and the same person's credentials in another organization are
// not touched. Lives with the platform module, which owns `admin/organizations.ts`. Runs only with
// PLATFORM_TEST_DATABASE_URL; creates and deletes its own fixtures. Synthetic data only.
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `adm-signin-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `adm-signin-other-${suffix}` };
const person = { id: randomUUID(), email: `adm-signin-${suffix}@example.test`, subject: `adm-signin-${suffix}` };
const CLI_SECRET = `adm-signin-cli-secret-${suffix}`.padEnd(48, "x");
let identityId = "";
const realFetch = globalThis.fetch;
const savedOrigin = process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;

type Credentials = { browser: string; cliSessionId: string; device: string };

async function issue(organizationId: string): Promise<Credentials> {
  const browser = newBrowserSessionToken();
  await db.insert(schema.consoleBrowserSessions).values({
    tokenHash: hashBrowserSessionToken(browser)!,
    userId: person.id,
    authIdentityId: identityId,
    organizationId,
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const installationId = randomUUID();
  await db.insert(schema.localInstallations).values({ id: installationId, organizationId, userId: person.id, name: `adm-signin-${suffix}` });
  const cliSessionId = randomUUID();
  const scopes = [...DEFAULT_CLI_SCOPES];
  const credentials = await generateCliCredentials({
    secret: CLI_SECRET, sessionId: cliSessionId, localInstallationId: installationId, organizationId, userId: person.id, scopes,
  });
  await db.insert(schema.cliSessions).values({
    id: cliSessionId, localInstallationId: installationId, organizationId, userId: person.id,
    refreshTokenHash: credentials.refreshTokenHash, accessTokenJti: credentials.accessTokenJti, scopesJson: scopes,
    expiresAt: credentials.refreshTokenExpiresAt,
  });

  const device = `device-${randomUUID()}`;
  const [membership] = await db.select({ id: schema.organizationMemberships.id }).from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, person.id)));
  await db.insert(schema.cliDeviceAuthorizations).values({
    deviceCodeHash: hashToken(`cli-device:${device}`), userCodeHash: hashToken(`cli-user:${randomUUID()}`),
    status: "approved", userId: person.id, organizationId, membershipId: membership!.id,
    scopesJson: scopes, expiresAt: new Date(Date.now() + 600_000), approvedAt: new Date(),
  });
  return { browser, cliSessionId, device };
}

async function state(credentials: Credentials) {
  const [browser] = await db.select({ revokedAt: schema.consoleBrowserSessions.revokedAt }).from(schema.consoleBrowserSessions)
    .where(eq(schema.consoleBrowserSessions.tokenHash, hashBrowserSessionToken(credentials.browser)!));
  const [cli] = await db.select({ status: schema.cliSessions.status }).from(schema.cliSessions)
    .where(eq(schema.cliSessions.id, credentials.cliSessionId));
  const [device] = await db.select({ status: schema.cliDeviceAuthorizations.status }).from(schema.cliDeviceAuthorizations)
    .where(eq(schema.cliDeviceAuthorizations.deviceCodeHash, hashToken(`cli-device:${credentials.device}`)));
  return { browserRevoked: browser ? browser.revokedAt !== null : null, cli: cli?.status ?? null, device: device?.status ?? null };
}

const REVOKED = { browserRevoked: true, cli: "revoked", device: "denied" } as const;
const INTACT = { browserRevoked: false, cli: "active", device: "approved" } as const;

async function setMembership(status: "active" | "removed", role = "viewer") {
  await db.update(schema.organizationMemberships)
    .set({ status, roleId: await roleIdFor(org.id, role) })
    .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, person.id)));
}

async function lastAudit(action: string) {
  const [row] = await db.select({ metadataJson: schema.auditEvents.metadataJson }).from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, action)))
    .orderBy(desc(schema.auditEvents.createdAt)).limit(1);
  return (row?.metadataJson ?? {}) as { signInSessions?: unknown };
}

describeDb("platform admin membership writers revoke sign-in credentials like the member routes (db)", () => {
  let elsewhere: Credentials;

  beforeAll(async () => {
    // The Pages Worker is off: nothing here may reach the network.
    delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    globalThis.fetch = (async () => {
      throw new Error("the global fetch is not allowed in this suite");
    }) as unknown as typeof fetch;

    await db.insert(schema.users).values({ id: person.id, primaryEmail: person.email, displayName: "adm-signin" });
    const [identity] = await db.insert(schema.authIdentities).values({
      provider: "oidc-test", providerUserId: person.subject, userId: person.id, email: person.email, rawProfileJson: {},
    }).returning({ id: schema.authIdentities.id });
    identityId = identity!.id;
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Admin sign-in" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Admin sign-in other" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org.id, userId: person.id, role: "viewer" },
      { organizationId: otherOrg.id, userId: person.id, role: "viewer" },
    ]));
    elsewhere = await issue(otherOrg.id);
  });

  beforeEach(async () => {
    await setMembership("active");
    // Each case counts only what it issues: what an earlier case left in this organization is ended first.
    const now = new Date();
    await db.update(schema.consoleBrowserSessions).set({ revokedAt: now })
      .where(and(eq(schema.consoleBrowserSessions.organizationId, org.id), isNull(schema.consoleBrowserSessions.revokedAt)));
    await db.update(schema.cliSessions).set({ status: "revoked", revokedAt: now })
      .where(and(eq(schema.cliSessions.organizationId, org.id), eq(schema.cliSessions.status, "active")));
    await db.update(schema.cliDeviceAuthorizations).set({ status: "denied", deniedAt: now })
      .where(and(eq(schema.cliDeviceAuthorizations.organizationId, org.id), eq(schema.cliDeviceAuthorizations.status, "approved")));
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (savedOrigin === undefined) delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    else process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = savedOrigin;
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${org.id}::uuid, ${otherOrg.id}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, [person.id]));
  });

  test("removal revokes the member's browser, CLI and approved device logins in that organization and records how many", async () => {
    const here = await issue(org.id);
    const removed = await removeAdminOrganizationMembership({
      body: { organizationRef: org.id, userRef: person.id, reason: "sign-in revoke test" },
      requestId: randomUUID(),
    });
    expect(removed.status).toBe("removed");
    expect(await state(here)).toEqual(REVOKED);
    expect(await state(elsewhere)).toEqual(INTACT);
    expect((await lastAudit("admin.organization_member.removed")).signInSessions).toEqual({ browser: 1, cli: 1, deviceAuthorizations: 1 });
  });

  test("adding a removed member back revokes what was issued before; the other organization is untouched", async () => {
    const before = await issue(org.id);
    await setMembership("removed");
    const readded = await upsertAdminOrganizationMembership({
      body: { organizationRef: org.id, userRef: person.id, role: "viewer", reason: "sign-in revoke test" },
      requestId: randomUUID(),
    });
    expect(readded.status).toBe("updated");
    expect(await state(before)).toEqual(REVOKED);
    expect(await state(elsewhere)).toEqual(INTACT);
    expect((await lastAudit("admin.organization_member.updated")).signInSessions).toEqual({ browser: 1, cli: 1, deviceAuthorizations: 1 });
  });

  test("a role change of an active member revokes no sign-in credential and records none", async () => {
    const here = await issue(org.id);
    const changed = await upsertAdminOrganizationMembership({
      body: { organizationRef: org.id, userRef: person.id, role: "developer", reason: "sign-in revoke test" },
      requestId: randomUUID(),
    });
    expect(changed.status).toBe("updated");
    expect(await state(here)).toEqual(INTACT);
    expect((await lastAudit("admin.organization_member.updated")).signInSessions).toBeUndefined();
  });

  test("ensuring a removed member as owner of the existing organization revokes what was issued before", async () => {
    const before = await issue(org.id);
    await setMembership("removed");
    const ensured = await createAdminOrganization({
      body: { slug: org.slug, ownerUserRef: person.id, reason: "sign-in revoke test", allowReservedSlug: true },
      requestId: randomUUID(),
    });
    expect(ensured.status).toBe("exists");
    expect(await state(before)).toEqual(REVOKED);
    expect(await state(elsewhere)).toEqual(INTACT);
    expect((await lastAudit("admin.organization.owner_ensured")).signInSessions).toEqual({ browser: 1, cli: 1, deviceAuthorizations: 1 });
  });

  test("ensuring an active member as owner revokes no sign-in credential", async () => {
    const here = await issue(org.id);
    const ensured = await createAdminOrganization({
      body: { slug: org.slug, ownerUserRef: person.id, reason: "sign-in revoke test", allowReservedSlug: true },
      requestId: randomUUID(),
    });
    expect(ensured.status).toBe("exists");
    expect(await state(here)).toEqual(INTACT);
    expect((await lastAudit("admin.organization.owner_ensured")).signInSessions).toBeUndefined();
  });
});
