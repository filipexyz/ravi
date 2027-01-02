import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, like } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import { verifiedOidcIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import { createOidcBrowserSession, readOidcBrowserSession } from "@/lib/auth/oidc-store";
import { INSTALLED_SERVICES } from "@/server/console/modules/installed.generated";
import {
  NO_PLATFORM_OPERATORS,
  isPlatformOperator,
  platformOperatorsService,
  setPlatformOperatorsServiceForTests,
} from "@/server/console/operators";
import { getConsoleWorkspace, syncConsoleIdentity, type ConsoleIdentity } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

// The open distribution has no platform module: whatever a sign-in carries (the operator metadata key, operator
// claims in an OIDC ID token, an email on the local operator allowlist), the person signs in and nothing grants the
// platform-operator role. Each case signs in through the code the Console runs (the sign-in sync, the OIDC browser
// session) and then reads the database: no `platform_operators` row, no `platform_operator.*` audit event, and
// `isPlatformOperator` false. No module of another distribution is imported and the installed service is never
// replaced. Runs only with PLATFORM_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database.
// Synthetic data; creates and deletes its own fixtures; no network call.
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const OPERATOR_METADATA_KEY = "ravi_platform_operator";
const DEV_ALLOWLIST_ENV = "RAVI_PLATFORM_OPERATOR_DEV_ALLOWLIST";

const suffix = randomUUID().slice(0, 8);
const userIds: string[] = [];
const organizationIds: string[] = [];

const operatorRows = async (userId: string) =>
  db.select().from(schema.platformOperators).where(eq(schema.platformOperators.userId, userId));

const operatorAuditEvents = async (userId: string) =>
  db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).where(and(
    eq(schema.auditEvents.targetId, userId),
    like(schema.auditEvents.action, "platform_operator.%"),
  ));

async function expectNoOperatorGrant(userId: string) {
  expect(await operatorRows(userId)).toEqual([]);
  expect(await operatorAuditEvents(userId)).toEqual([]);
  expect(await isPlatformOperator({ id: userId })).toBe(false);
}

function workosIdentity(label: string, rawProfile: Record<string, unknown>): ConsoleIdentity {
  return {
    provider: "workos",
    providerUserId: `user_open_${label}_${suffix}`,
    providerOrganizationId: `org_open_${label}_${suffix}`,
    providerMembershipId: `om_open_${label}_${suffix}`,
    email: `open-${label}-${suffix}@example.test`,
    name: `Open ${label}`,
    avatarUrl: null,
    organizationName: `Open ${label} ${suffix}`,
    organizationSlug: `open-${label}-${suffix}`,
    role: "owner",
    rawProfile,
  };
}

describeDb("the open distribution never mints a platform operator at sign-in", () => {
  let platformOperatorRowsBefore = 0;

  beforeAll(async () => {
    setPlatformOperatorsServiceForTests(null);
    platformOperatorRowsBefore = (await db.select({ userId: schema.platformOperators.userId }).from(schema.platformOperators)).length;
  });

  afterAll(async () => {
    setPlatformOperatorsServiceForTests(null);
    if (userIds.length) await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, userIds));
    if (organizationIds.length) {
      await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.organizationId, organizationIds));
      await db.delete(schema.organizations).where(inArray(schema.organizations.id, organizationIds));
    }
    if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
  });

  test("the open composition installs no platform-operators service, so the default (nobody) answers", () => {
    expect(INSTALLED_SERVICES["core/platform-operators"]).toBeUndefined();
    expect(platformOperatorsService()).toBe(NO_PLATFORM_OPERATORS);
  });

  test("an identity carrying the operator metadata signs in, stores the metadata, and gets no operator role", async () => {
    const identity = workosIdentity("metadata", { emailVerified: true, metadata: { [OPERATOR_METADATA_KEY]: true } });
    const { user, organization, membership } = await syncConsoleIdentity(identity);
    userIds.push(user.id);
    organizationIds.push(organization.id);

    // The sign-in took effect: the person, the identity (metadata included), the organization and an active membership.
    expect(user.status).toBe("active");
    expect(user.primaryEmail).toBe(identity.email);
    expect(membership.status).toBe("active");
    const [stored] = await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.userId, user.id));
    expect(stored?.provider).toBe("workos");
    expect(stored?.rawProfileJson).toMatchObject({ metadata: { [OPERATOR_METADATA_KEY]: true } });

    // A second sign-in with the same identity changes nothing either.
    await syncConsoleIdentity(identity);
    await expectNoOperatorGrant(user.id);
  });

  test("an OIDC ID token with operator claims opens a browser session, and gets no operator role", async () => {
    const issuer = `https://idp-${suffix}.example.test`;
    const organizationId = randomUUID();
    const userId = randomUUID();
    const subject = `subject-${suffix}`;
    const email = `oidc-operator-${suffix}@example.test`;
    const config = getOidcConfig({
      RAVI_OIDC_ISSUER: issuer,
      RAVI_CONSOLE_ORIGIN: `https://console-${suffix}.example.test`,
      RAVI_OIDC_CLIENT_ID: "open-operator-test",
      RAVI_OIDC_CLIENT_SECRET: `client-secret-${randomUUID()}`,
      RAVI_AUTH_SECRET: `auth-secret-${randomUUID()}-${randomUUID()}`,
      RAVI_SINGLE_TENANT_ORGANIZATION_ID: organizationId,
    });

    // Explicitly provisioned person, as the single-tenant bootstrap does: organization (its default roles come with
    // it), user, OIDC identity and an owner membership.
    await db.insert(schema.organizations).values({ id: organizationId, slug: `oidc-${suffix}`, name: `OIDC ${suffix}` });
    organizationIds.push(organizationId);
    await db.insert(schema.users).values({ id: userId, primaryEmail: email, displayName: "OIDC operator claims" });
    userIds.push(userId);
    await db.insert(schema.authIdentities).values({
      provider: oidcProvider(issuer), providerUserId: subject, userId, email,
      rawProfileJson: { issuer, subject },
    });
    const [ownerRole] = await db.select({ id: schema.organizationRoles.id }).from(schema.organizationRoles).where(and(
      eq(schema.organizationRoles.organizationId, organizationId),
      eq(schema.organizationRoles.scope, "organization"),
      eq(schema.organizationRoles.key, "owner"),
    ));
    expect(ownerRole).toBeDefined();
    await db.insert(schema.organizationMemberships).values({ organizationId, userId, roleId: ownerRole!.id, status: "active" });

    // The claims an identity provider could send to ask for the role: the metadata key, a group and a role claim.
    const identity = verifiedOidcIdentity({
      iss: issuer, sub: subject, email, email_verified: true, name: "OIDC operator claims",
      [OPERATOR_METADATA_KEY]: true,
      metadata: { [OPERATOR_METADATA_KEY]: true },
      groups: ["ravi-platform-operators"],
      roles: ["platform_operator"],
    }, issuer);
    expect(identity).toEqual({ issuer, subject, email, name: "OIDC operator claims", emailVerified: true });

    // The sign-in took effect: a browser session that reads back as this person, with its audit event.
    const session = await createOidcBrowserSession(identity, config, { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() });
    const read = await readOidcBrowserSession(session.token, config);
    expect(read).toMatchObject({ issuer, subject, userId, email, emailVerified: true });
    const sessionEvents = await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, userId), eq(schema.auditEvents.action, "auth.session.created")));
    expect(sessionEvents).toHaveLength(1);

    // The workspace the Console builds for this session (every page and API call) does not mint the role either.
    const auth: ConsoleAuthState = {
      mode: "oidc",
      oidc: { ...identity, userId },
      viewer: { name: identity.name, email, mark: "O" },
    };
    const previousIssuer = process.env.RAVI_OIDC_ISSUER;
    const previousOrganization = process.env.RAVI_SINGLE_TENANT_ORGANIZATION_ID;
    const previousOrigin = process.env.RAVI_CONSOLE_ORIGIN;
    const previousClientId = process.env.RAVI_OIDC_CLIENT_ID;
    const previousClientSecret = process.env.RAVI_OIDC_CLIENT_SECRET;
    const previousAuthSecret = process.env.RAVI_AUTH_SECRET;
    try {
      process.env.RAVI_OIDC_ISSUER = issuer;
      process.env.RAVI_SINGLE_TENANT_ORGANIZATION_ID = organizationId;
      process.env.RAVI_CONSOLE_ORIGIN = config.origin;
      process.env.RAVI_OIDC_CLIENT_ID = config.clientId;
      process.env.RAVI_OIDC_CLIENT_SECRET = config.clientSecret;
      process.env.RAVI_AUTH_SECRET = config.secret;
      const workspace = await getConsoleWorkspace(auth);
      expect(workspace.user.id).toBe(userId);
      expect(workspace.organization.id).toBe(organizationId);
    } finally {
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore("RAVI_OIDC_ISSUER", previousIssuer);
      restore("RAVI_SINGLE_TENANT_ORGANIZATION_ID", previousOrganization);
      restore("RAVI_CONSOLE_ORIGIN", previousOrigin);
      restore("RAVI_OIDC_CLIENT_ID", previousClientId);
      restore("RAVI_OIDC_CLIENT_SECRET", previousClientSecret);
      restore("RAVI_AUTH_SECRET", previousAuthSecret);
    }

    await expectNoOperatorGrant(userId);
  });

  test("an email and a user id on the local operator allowlist, in development, sign in and get no operator role", async () => {
    const identity = workosIdentity("allowlist", { emailVerified: true });
    const previousAllowlist = process.env[DEV_ALLOWLIST_ENV];
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      // The allowlist names the person by email before the first sign-in, then by email and user id for the second.
      process.env[DEV_ALLOWLIST_ENV] = `${identity.email},anonymous@local`;
      (process.env as Record<string, string | undefined>).NODE_ENV = "development";
      const first = await syncConsoleIdentity(identity);
      userIds.push(first.user.id);
      organizationIds.push(first.organization.id);
      expect(first.user.status).toBe("active");
      expect(first.membership.status).toBe("active");

      process.env[DEV_ALLOWLIST_ENV] = `${identity.email},${first.user.id},anonymous@local`;
      const second = await syncConsoleIdentity(identity);
      expect(second.user.id).toBe(first.user.id);
      await expectNoOperatorGrant(first.user.id);

      // The anonymous developer sign-in (local mode) with its email on the allowlist. That person is shared by every
      // suite of the database, so it is cleaned up only when this case created it.
      const [existingAnonymous] = await db.select({ id: schema.authIdentities.id }).from(schema.authIdentities).where(and(
        eq(schema.authIdentities.provider, "anonymous"),
        eq(schema.authIdentities.providerUserId, "anonymous_user"),
      ));
      const anonymous = await getConsoleWorkspace({
        mode: "anonymous",
        viewer: { name: "Anonymous Developer", email: "anonymous@local", mark: "A" },
      });
      if (!existingAnonymous) {
        userIds.push(anonymous.user.id);
        organizationIds.push(anonymous.organization.id);
      }
      expect(anonymous.user.status).toBe("active");
      await expectNoOperatorGrant(anonymous.user.id);
    } finally {
      if (previousAllowlist === undefined) delete process.env[DEV_ALLOWLIST_ENV];
      else process.env[DEV_ALLOWLIST_ENV] = previousAllowlist;
      (process.env as Record<string, string | undefined>).NODE_ENV = previousNodeEnv;
    }
  });

  test("no case above, nor anything else in this run, added a platform_operators row", async () => {
    const after = await db.select({ userId: schema.platformOperators.userId }).from(schema.platformOperators);
    expect(after).toHaveLength(platformOperatorRowsBefore);
  });
});
