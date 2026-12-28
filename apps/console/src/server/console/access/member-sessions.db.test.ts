import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import type { OidcVerifiedIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import { createOidcBrowserSession, readOidcBrowserSession } from "@/lib/auth/oidc-store";
import { hashBrowserSessionToken } from "@/lib/auth/oidc-transaction";
import { authenticateCliRequest, refreshCliAuth } from "@/server/cli/auth";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { CliApiError } from "@/server/cli/errors";
import { generateCliCredentials } from "@/server/cli/tokens";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember, upsertConsoleOrganizationMember } from "@/server/console/members";
import { getConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

import { accessActorFromWorkspace } from "./common";
import { acceptOrganizationInvite, createOrganizationInvite } from "./invites";

// Removing a member ends the browser and CLI sessions they opened while they were a member, in the transaction of
// the removal. Adding the person back (from the member settings or with an invite) restores the membership, never those
// sessions: they sign in again. Other members' sessions are not touched. Runs with a single-tenant OIDC installation
// (`RAVI_AUTH_MODE=oidc`, the open distribution's sign-in) and no network. Runs only with ACCESS_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures. Synthetic data only.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const organizationId = randomUUID();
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

const config = () => getOidcConfig();
const identityOf = (who: typeof owner): OidcVerifiedIdentity => ({
  issuer, subject: who.subject, email: who.email, name: who.name, emailVerified: true,
});

async function browserSession(who: typeof owner) {
  return (await createOidcBrowserSession(identityOf(who), config())).token;
}

async function ownerWorkspace() {
  const read = await readOidcBrowserSession(await browserSession(owner), config());
  if (!read) throw new Error("the owner session does not read back");
  const auth: ConsoleAuthState = { mode: "oidc", oidc: read, viewer: { name: read.name, email: read.email, mark: "O" } };
  return getConsoleWorkspace(auth);
}

async function cliSession(who: typeof owner) {
  const installationId = randomUUID();
  await db.insert(schema.localInstallations).values({ id: installationId, organizationId, userId: who.id, name: `sessions-${suffix}` });
  const sessionId = randomUUID();
  const scopes = [...DEFAULT_CLI_SCOPES];
  const credentials = await generateCliCredentials({
    secret: CLI_SECRET, sessionId, localInstallationId: installationId, organizationId, userId: who.id, scopes,
  });
  await db.insert(schema.cliSessions).values({
    id: sessionId, localInstallationId: installationId, organizationId, userId: who.id,
    refreshTokenHash: credentials.refreshTokenHash, accessTokenJti: credentials.accessTokenJti, scopesJson: scopes,
    expiresAt: credentials.refreshTokenExpiresAt,
  });
  return { sessionId, accessToken: credentials.accessToken, refreshToken: credentials.refreshToken };
}

async function cliAccessRefusal(accessToken: string) {
  try {
    await authenticateCliRequest(
      new Request(`${origin}/api/cli/me`, { headers: { authorization: `Bearer ${accessToken}` } }),
      "req-member-sessions",
      { actor: "executor", touch: false },
    );
    return null;
  } catch (error) {
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
}

async function cliRefreshRefusal(refreshToken: string) {
  try {
    await refreshCliAuth({ body: { refreshToken }, requestId: "req-member-sessions-refresh" });
    return null;
  } catch (error) {
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
}

async function membershipStatus(userId: string) {
  const [row] = await db.select({ status: schema.organizationMemberships.status }).from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, userId)));
  return row?.status ?? null;
}

async function remove(who: typeof owner) {
  await removeConsoleOrganizationMember({ body: { userRef: who.id }, requestId: "req-member-remove", workspace: await ownerWorkspace() });
  expect(await membershipStatus(who.id)).toBe("removed");
}

describeDb("removing a member revokes their browser and CLI sessions (db)", () => {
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
      throw new Error("network is not allowed in this suite");
    }) as unknown as typeof fetch;

    await db.insert(schema.organizations).values({ id: organizationId, slug: `sessions-${suffix}`, name: `Sessions ${suffix}` });
    await db.insert(schema.users).values(PEOPLE.map((who) => ({ id: who.id, primaryEmail: who.email, displayName: who.name })));
    await db.insert(schema.authIdentities).values(PEOPLE.map((who) => ({
      provider: oidcProvider(issuer), providerUserId: who.subject, userId: who.id, email: who.email,
      rawProfileJson: { issuer, subject: who.subject },
    })));
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId, role: "owner", userId: owner.id },
      { organizationId, role: "developer", userId: member.id },
      { organizationId, role: "developer", userId: bystander.id },
    ]));
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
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

  test("the removal revokes the member's sessions, and adding them back from the member settings restores none of them", async () => {
    const browser = await browserSession(member);
    const cli = await cliSession(member);
    const otherBrowser = await browserSession(bystander);
    const otherCli = await cliSession(bystander);
    expect((await readOidcBrowserSession(browser, config()))?.userId).toBe(member.id);
    expect(await cliAccessRefusal(cli.accessToken)).toBeNull();

    await remove(member);

    await upsertConsoleOrganizationMember({
      body: { email: member.email, role: "developer" }, requestId: "req-member-readd", workspace: await ownerWorkspace(),
    });
    expect(await membershipStatus(member.id)).toBe("active");

    expect(await readOidcBrowserSession(browser, config())).toBeNull();
    expect(await cliAccessRefusal(cli.accessToken)).toBe("AUTH_EXPIRED");
    expect(await cliRefreshRefusal(cli.refreshToken)).toBe("AUTH_EXPIRED");
    // The removal itself marked them revoked.
    const [browserRow] = await db.select({ revokedAt: schema.consoleBrowserSessions.revokedAt }).from(schema.consoleBrowserSessions)
      .where(and(eq(schema.consoleBrowserSessions.userId, member.id), eq(schema.consoleBrowserSessions.tokenHash, hashBrowserSessionToken(browser)!)));
    expect(browserRow?.revokedAt).toBeInstanceOf(Date);
    const [cliRow] = await db.select({ status: schema.cliSessions.status, revokedAt: schema.cliSessions.revokedAt })
      .from(schema.cliSessions).where(eq(schema.cliSessions.id, cli.sessionId));
    expect(cliRow?.status).toBe("revoked");
    expect(cliRow?.revokedAt).toBeInstanceOf(Date);
    // Back in, they sign in again and get a new session.
    expect((await readOidcBrowserSession(await browserSession(member), config()))?.userId).toBe(member.id);

    // Nobody else lost anything.
    expect((await readOidcBrowserSession(otherBrowser, config()))?.userId).toBe(bystander.id);
    expect(await cliAccessRefusal(otherCli.accessToken)).toBeNull();
  });

  test("adding a removed member back with an invite restores none of the sessions revoked by the removal", async () => {
    if (await membershipStatus(member.id) !== "active") {
      await upsertConsoleOrganizationMember({
        body: { email: member.email, role: "developer" }, requestId: "req-member-ready", workspace: await ownerWorkspace(),
      });
    }
    const browser = await browserSession(member);
    const cli = await cliSession(member);
    await remove(member);

    const workspace = await ownerWorkspace();
    const invite = await createOrganizationInvite({
      actor: accessActorFromWorkspace(workspace), body: { email: member.email, role: "viewer" }, origin, requestId: "req-member-invite",
    });
    await acceptOrganizationInvite({
      requestId: "req-member-invite-accept",
      token: invite.url.split("/invite/")[1],
      viewer: { actorType: "user", email: member.email, emailVerified: true, impersonated: false, userId: member.id },
    });
    expect(await membershipStatus(member.id)).toBe("active");

    expect(await readOidcBrowserSession(browser, config())).toBeNull();
    expect(await cliAccessRefusal(cli.accessToken)).toBe("AUTH_EXPIRED");
    expect(await cliRefreshRefusal(cli.refreshToken)).toBe("AUTH_EXPIRED");
  });
});
