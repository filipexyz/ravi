import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import type { OidcVerifiedIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import { createLoginLineage } from "@/lib/auth/oidc-lineage";
import { createOidcBrowserSession, OidcAccessDeniedError, readOidcBrowserSession } from "@/lib/auth/oidc-store";
import { authenticateCliRequest } from "@/server/cli/auth";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { CliApiError } from "@/server/cli/errors";
import { signCliAccessToken } from "@/server/cli/tokens";
import { roleIdFor, withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember } from "@/server/console/members";
import { ConsoleWorkspaceSelectionRequiredError, getConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

import { generateOrganizationInviteToken, ORGANIZATION_INVITE_TTL_MS, organizationInviteTokenHash } from "./invites";

// `console/auth/single-tenant-oidc` (SPEC.md and CHECKS.md): the three identity flows of a standalone installation
// (`RAVI_AUTH_MODE=oidc`), through the code the Console runs and a real database, with no WorkOS variable and no global `fetch`.
// - Invite: an invite still pending from before invite links were refused in this mode does not let anyone in; the
//   invited person, signing in at the IdP with the invited and verified email, is refused and nothing links them,
//   because only identities provisioned by issuer and subject sign in.
// - Revocation: removing a member in the Console refuses their open browser session and their `ravi login` token on the
//   next request, and a new sign-in.
// - Member link: by issuer and subject only; the email at the IdP neither links nor rewrites the Ravi person.
// Fixtures are inserted the way `scripts/bootstrap-single-tenant.ts` provisions them. Runs only with
// ACCESS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own
// fixtures. Synthetic data only.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const organizationId = randomUUID();
const issuer = `https://idp-${suffix}.example.test/realms/ravi`;
const origin = `https://console-${suffix}.example.test`;
const CLI_SECRET = `oidc-flows-cli-secret-${suffix}`.padEnd(48, "x");

const person = (label: string) => ({
  id: randomUUID(),
  subject: `kc-${label}-${suffix}`,
  email: `${label}-${suffix}@example.test`,
  name: `OIDC ${label}`,
});
const owner = person("owner");
const leaver = person("leaver");
const linked = person("linked");
const invitee = person("invitee");
const PROVISIONED = [owner, leaver, linked];

const OIDC_ENV: Record<string, string> = {
  RAVI_AUTH_MODE: "oidc",
  RAVI_OIDC_ISSUER: issuer,
  RAVI_OIDC_CLIENT_ID: "console-oidc-flows",
  RAVI_OIDC_CLIENT_SECRET: `client-secret-${randomUUID()}`,
  RAVI_AUTH_SECRET: `auth-secret-${randomUUID()}-${randomUUID()}`,
  RAVI_CONSOLE_ORIGIN: origin,
  RAVI_SINGLE_TENANT_ORGANIZATION_ID: organizationId,
  RAVI_CLI_ACCESS_TOKEN_SECRET: CLI_SECRET,
};
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
const fetched: string[] = [];

const config = () => getOidcConfig();
const identityOf = (who: typeof owner, overrides: Partial<OidcVerifiedIdentity> = {}): OidcVerifiedIdentity => ({
  issuer,
  subject: who.subject,
  email: who.email,
  name: who.name,
  emailVerified: true,
  ...overrides,
});

async function signIn(who: typeof owner, overrides: Partial<OidcVerifiedIdentity> = {}) {
  const session = await createOidcBrowserSession(identityOf(who, overrides), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() });
  return session.token;
}

async function authFromSession(token: string): Promise<ConsoleAuthState> {
  const read = await readOidcBrowserSession(token, config());
  if (!read) throw new Error("the session does not read back");
  return { mode: "oidc", oidc: read, viewer: { name: read.name, email: read.email, mark: read.name.slice(0, 1) } };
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

async function cliToken(who: typeof owner) {
  const installationId = randomUUID();
  await db.insert(schema.localInstallations).values({ id: installationId, organizationId, userId: who.id, name: `oidc-${suffix}` });
  const sessionId = randomUUID();
  const scopes = [...DEFAULT_CLI_SCOPES];
  const signed = await signCliAccessToken({
    secret: CLI_SECRET, sessionId, localInstallationId: installationId, organizationId, userId: who.id, scopes,
  });
  await db.insert(schema.cliSessions).values({
    id: sessionId, localInstallationId: installationId, organizationId, userId: who.id,
    refreshTokenHash: `oidc-flows-refresh-${randomUUID()}`, accessTokenJti: signed.accessTokenJti, scopesJson: scopes,
    expiresAt: new Date(Date.now() + 3_600_000), lineageId: await fixtureLineage(who),
  });
  return signed.accessToken;
}

function cliRequest(token: string) {
  return new Request(`${origin}/api/cli/me`, { headers: { authorization: `Bearer ${token}` } });
}

async function cliRefusal(token: string) {
  try {
    await authenticateCliRequest(cliRequest(token), "req-oidc-flows", { actor: "executor", touch: false });
    return null;
  } catch (error) {
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
}

/** The organization's memberships as (id, user, status), in a stable order. */
async function memberships() {
  return (await db.select({ id: schema.organizationMemberships.id, userId: schema.organizationMemberships.userId,
    status: schema.organizationMemberships.status }).from(schema.organizationMemberships)
    .where(eq(schema.organizationMemberships.organizationId, organizationId)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

describeDb("single-tenant OIDC: invite, revocation and member link (db)", () => {
  beforeAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("WORKOS_") || key === "NEXT_PUBLIC_WORKOS_REDIRECT_URI" || key === "RAVI_PAGES_LIVE_EVENTS_ORIGIN") {
        savedEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(OIDC_ENV)) {
      savedEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    // No flow below may call the global `fetch` (WorkOS or anything else): every call is recorded and fails. A client that
    // opens its own socket is not caught by this.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("network is not allowed in this suite");
    }) as unknown as typeof fetch;

    await db.insert(schema.organizations).values({ id: organizationId, slug: `oidc-flows-${suffix}`, name: `OIDC flows ${suffix}` });
    await db.insert(schema.users).values(PROVISIONED.map((who) => ({ id: who.id, primaryEmail: who.email, displayName: who.name })));
    await db.insert(schema.authIdentities).values(PROVISIONED.map((who) => ({
      provider: oidcProvider(issuer), providerUserId: who.subject, userId: who.id, email: who.email,
      rawProfileJson: { issuer, subject: who.subject },
    })));
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId, role: "owner", userId: owner.id },
      { organizationId, role: "developer", userId: leaver.id },
      { organizationId, role: "viewer", userId: linked.id },
    ]));
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    try {
      await db.delete(schema.organizations).where(eq(schema.organizations.id, organizationId));
      await db.delete(schema.users).where(inArray(schema.users.primaryEmail, [...PROVISIONED, invitee].map((who) => who.email)));
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("an invite still pending from before invites were refused lets nobody in: the invited person, signed in at the IdP with that verified email, is refused and nothing links them", async () => {
    const workspace = await getConsoleWorkspace(await authFromSession(await signIn(owner)));
    expect(workspace.mode).toBe("oidc");
    expect(workspace.organization.id).toBe(organizationId);

    // A pending invite as the invite flow stored it before this mode refused new invites (written directly: issuing one
    // now is refused, see `single-tenant-people.db.test.ts`).
    await db.insert(schema.organizationInvites).values({
      email: invitee.email, expiresAt: new Date(Date.now() + ORGANIZATION_INVITE_TTL_MS), invitedByActorType: "user",
      invitedByUserId: owner.id, metadataJson: { requestId: "req-oidc-invite", source: "console.access.invites" },
      organizationId, roleId: await roleIdFor(organizationId, "viewer"), tokenHash: organizationInviteTokenHash(generateOrganizationInviteToken()),
    });
    const membershipsBefore = await memberships();

    // The IdP account exists and its email is the invited one, verified; its subject was never provisioned. Accepting
    // needs a Console session, and no session opens.
    // MUST STAY, whatever happens to invites: an identity that was not provisioned is refused and nothing is created
    // for it, so no identity is ever linked by email.
    await expect(createOidcBrowserSession(identityOf(invitee), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).rejects.toBeInstanceOf(OidcAccessDeniedError);
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, invitee.email))).toEqual([]);
    expect(await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.providerUserId, invitee.subject))).toEqual([]);
    expect(await memberships()).toEqual(membershipsBefore);
    // The invite is still pending and nothing linked it.
    const [invite] = await db.select({ status: schema.organizationInvites.status, acceptedByUserId: schema.organizationInvites.acceptedByUserId })
      .from(schema.organizationInvites)
      .where(and(eq(schema.organizationInvites.organizationId, organizationId), eq(schema.organizationInvites.email, invitee.email)));
    expect(invite).toEqual({ status: "pending", acceptedByUserId: null });
    expect(fetched).toEqual([]);
  });

  test("removing a member in the Console refuses their open browser session and their `ravi login` token on the next request, and a new sign-in", async () => {
    const browserToken = await signIn(leaver);
    const cli = await cliToken(leaver);
    expect((await readOidcBrowserSession(browserToken, config()))?.userId).toBe(leaver.id);
    expect(await cliRefusal(cli)).toBeNull();

    const ownerWorkspace = await getConsoleWorkspace(await authFromSession(await signIn(owner)));
    await removeConsoleOrganizationMember({ body: { userRef: leaver.id }, requestId: "req-oidc-remove", workspace: ownerWorkspace });
    const [membership] = await db.select({ status: schema.organizationMemberships.status }).from(schema.organizationMemberships)
      .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, leaver.id)));
    expect(membership?.status).toBe("removed");

    // No cache: the very next read of the same cookie and of the same CLI token is refused.
    expect(await readOidcBrowserSession(browserToken, config())).toBeNull();
    // The removal revokes the CLI session in its own transaction, so the token is refused as an expired session. Before
    // that change it was the membership check that refused it (ORG_ACCESS_DENIED).
    expect(await cliRefusal(cli)).toBe("AUTH_EXPIRED");
    await expect(getConsoleWorkspace({
      mode: "oidc", oidc: { ...identityOf(leaver), userId: leaver.id }, viewer: { name: leaver.name, email: leaver.email, mark: "L" },
    })).rejects.toBeInstanceOf(ConsoleWorkspaceSelectionRequiredError);
    // Signing in again at the IdP opens nothing and reactivates nothing.
    await expect(createOidcBrowserSession(identityOf(leaver), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).rejects.toBeInstanceOf(OidcAccessDeniedError);
    const [after] = await db.select({ status: schema.organizationMemberships.status }).from(schema.organizationMemberships)
      .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, leaver.id)));
    expect(after?.status).toBe("removed");
    expect(fetched).toEqual([]);
  });

  test("a member is linked by issuer and subject only: the email at the IdP neither links another account nor rewrites the Ravi person", async () => {
    // A second IdP account carrying the member's email (another subject) is refused, and no user or identity is created.
    await expect(createOidcBrowserSession(identityOf(linked, { subject: `kc-other-${suffix}` }), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() }))
      .rejects.toBeInstanceOf(OidcAccessDeniedError);
    expect(await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.providerUserId, `kc-other-${suffix}`))).toEqual([]);
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, linked.email))).toHaveLength(1);

    // The same subject from another issuer is someone else and is refused. This case checks that result only: the test
    // configuration keeps the original issuer, so the issuer guard at the top of `resolveOidcWorkspace` returns before the
    // identity lookup, and the `provider` filter of that lookup is not isolated here.
    await expect(createOidcBrowserSession(identityOf(linked, { issuer: `https://other-${suffix}.example.test/realms/ravi` }), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() }))
      .rejects.toBeInstanceOf(OidcAccessDeniedError);

    // The email changed at the IdP, verified: the same Ravi person signs in, under the Ravi email, which is not rewritten.
    const changed = `changed-${suffix}@example.test`;
    const read = await readOidcBrowserSession(await signIn(linked, { email: changed }), config());
    expect(read).toMatchObject({ userId: linked.id, subject: linked.subject, email: linked.email });
    const [user] = await db.select({ primaryEmail: schema.users.primaryEmail }).from(schema.users).where(eq(schema.users.id, linked.id));
    expect(user?.primaryEmail).toBe(linked.email);
    const [identity] = await db.select({ email: schema.authIdentities.email }).from(schema.authIdentities)
      .where(eq(schema.authIdentities.providerUserId, linked.subject));
    expect(identity?.email).toBe(linked.email);

    // An email the IdP has not verified never opens a session.
    await expect(createOidcBrowserSession({ ...identityOf(linked, { email: changed }), emailVerified: false as never }, config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() }))
      .rejects.toBeInstanceOf(OidcAccessDeniedError);
    expect(fetched).toEqual([]);
  });
});
