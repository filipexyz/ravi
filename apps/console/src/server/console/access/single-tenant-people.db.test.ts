import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { and, eq, inArray } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import type { OidcVerifiedIdentity } from "@/lib/auth/oidc-client";
import { getOidcConfig, oidcProvider } from "@/lib/auth/oidc-config";
import { createOidcBrowserSession, OidcAccessDeniedError, readOidcBrowserSession } from "@/lib/auth/oidc-store";
import { ConsoleApiError } from "@/server/console/api-error";
import { withRole } from "@/server/console/authorization/roles";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { upsertConsoleOrganizationMember } from "@/server/console/members";
import { getSettingsData } from "@/server/console/read-model";
import { getConsoleWorkspace, type ConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

import { accessActorFromWorkspace } from "./common";
import { sharePagesAccess } from "./grants";
import { createOrganizationInvite } from "./invites";

// How people get into a single-tenant OIDC installation (`RAVI_AUTH_MODE=oidc`): the operator adds them with
// `scripts/add-single-tenant-member.ts`, by issuer and subject; invite links and adding by email are refused, with a
// code the Console explains. Outside OIDC mode (WorkOS, the hosted Console) invites and adding by email work as before.
// Runs only with ACCESS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and
// deletes its own fixtures, and the manifest lives in a temporary directory it removes. Synthetic data only.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const organizationId = randomUUID();
const issuer = `https://idp-${suffix}.example.test/realms/ravi`;
const origin = `https://console-${suffix}.example.test`;

const person = (label: string) => ({
  id: randomUUID(),
  subject: `kc-${label}-${suffix}`,
  email: `${label}-${suffix}@example.test`,
  name: `Person ${label}`,
});
const owner = person("owner");
const removed = person("removed");
const newcomer = person("newcomer");
const late = person("late");
const projectId = randomUUID();
const siteId = randomUUID();
const PROVISIONED = [owner, removed];

const OIDC_ENV: Record<string, string> = {
  RAVI_AUTH_MODE: "oidc",
  RAVI_OIDC_ISSUER: issuer,
  RAVI_OIDC_CLIENT_ID: "console-single-tenant-people",
  RAVI_OIDC_CLIENT_SECRET: `client-secret-${randomUUID()}`,
  RAVI_AUTH_SECRET: `auth-secret-${randomUUID()}-${randomUUID()}`,
  RAVI_CONSOLE_ORIGIN: origin,
  RAVI_SINGLE_TENANT_ORGANIZATION_ID: organizationId,
};
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
let dir = "";
let manifestPath = "";

const config = () => getOidcConfig();
const identityOf = (who: typeof owner, overrides: Partial<OidcVerifiedIdentity> = {}): OidcVerifiedIdentity => ({
  issuer, subject: who.subject, email: who.email, name: who.name, emailVerified: true, ...overrides,
});

async function errorCode(promise: Promise<unknown>) {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof ConsoleApiError) return error.payload.error;
    throw error;
  }
}

async function ownerWorkspace() {
  const session = await createOidcBrowserSession(identityOf(owner), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() });
  const read = await readOidcBrowserSession(session.token, config());
  if (!read) throw new Error("the owner session does not read back");
  const auth: ConsoleAuthState = { mode: "oidc", oidc: read, viewer: { name: read.name, email: read.email, mark: "O" } };
  return getConsoleWorkspace(auth);
}

/** The operator command, as a separate process with the installation's environment, the way an operator runs it. */
async function addMember(args: string[], without: string[] = []) {
  const env: Record<string, string | undefined> = { ...process.env, ...OIDC_ENV, RAVI_SINGLE_TENANT_BOOTSTRAP: "true" };
  for (const key of without) delete env[key];
  const child = Bun.spawn([process.execPath, resolve("scripts/add-single-tenant-member.ts"), manifestPath, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: `${stdout}\n${stderr}` };
}

async function membershipOf(userId: string) {
  const [row] = await db.select({ status: schema.organizationMemberships.status, roleId: schema.organizationMemberships.roleId })
    .from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, userId)));
  return row ?? null;
}

describeDb("single-tenant OIDC: the operator adds people; invite links and adding by email are refused (db)", () => {
  beforeAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("WORKOS_") || key === "RAVI_PAGES_LIVE_EVENTS_ORIGIN" || key === "RAVI_SINGLE_TENANT_BOOTSTRAP") {
        savedEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(OIDC_ENV)) {
      savedEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    globalThis.fetch = (async () => {
      throw new Error("network is not allowed in this suite");
    }) as unknown as typeof fetch;

    // As the installer leaves it: the organization and its owner provisioned by issuer and subject. A second person
    // was provisioned too and later removed in the Console.
    await db.insert(schema.organizations).values({ id: organizationId, slug: `people-${suffix}`, name: `People ${suffix}` });
    await db.insert(schema.users).values(PROVISIONED.map((who) => ({ id: who.id, primaryEmail: who.email, displayName: who.name })));
    await db.insert(schema.authIdentities).values(PROVISIONED.map((who) => ({
      provider: oidcProvider(issuer), providerUserId: who.subject, userId: who.id, email: who.email,
      rawProfileJson: { issuer, subject: who.subject },
    })));
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId, role: "owner", userId: owner.id },
      { organizationId, role: "viewer", userId: removed.id },
    ]));
    await db.update(schema.organizationMemberships).set({ status: "removed" })
      .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.userId, removed.id)));

    await db.insert(schema.projects).values({ id: projectId, name: "P", organizationId, slug: `people-p-${suffix}` });
    await db.insert(schema.pageSites).values({
      defaultHostname: `people-${suffix}.pages.example.test`, defaultVisibility: "private", id: siteId, organizationId,
      projectId, slug: `people-${suffix}`,
    });

    dir = await mkdtemp(join(tmpdir(), "ravi-single-tenant-people-"));
    manifestPath = join(dir, "bootstrap.json");
    await writeFile(manifestPath, `${JSON.stringify({
      issuer,
      organization: { id: organizationId, slug: `people-${suffix}`, name: `People ${suffix}` },
      users: PROVISIONED.map((who) => ({ id: who.id, subject: who.subject, email: who.email, name: who.name,
        role: who === owner ? "owner" : "viewer" })),
    }, null, 2)}\n`, { mode: 0o600 });
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    try {
      await db.delete(schema.organizations).where(eq(schema.organizations.id, organizationId));
      await db.delete(schema.users).where(inArray(schema.users.primaryEmail, [owner, removed, newcomer, late].map((who) => who.email)));
      if (dir) await rm(dir, { recursive: true, force: true });
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("outside OIDC mode, invites and adding a member by email work as before", async () => {
    const otherOrganization = randomUUID();
    const otherOwner = randomUUID();
    const invited = `workos-invited-${suffix}@example.test`;
    const added = `workos-added-${suffix}@example.test`;
    const mode = process.env.RAVI_AUTH_MODE;
    delete process.env.RAVI_AUTH_MODE;
    try {
      await db.insert(schema.organizations).values({ id: otherOrganization, slug: `people-workos-${suffix}`, name: "WorkOS org" });
      await db.insert(schema.users).values({ id: otherOwner, primaryEmail: `workos-owner-${suffix}@example.test` });
      await db.insert(schema.organizationMemberships).values(await withRoleIds([{ organizationId: otherOrganization, role: "owner", userId: otherOwner }]));
      const [user] = await db.select().from(schema.users).where(eq(schema.users.id, otherOwner));
      const [organization] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, otherOrganization));
      const [membership] = await db.select().from(schema.organizationMemberships).where(eq(schema.organizationMemberships.userId, otherOwner));
      const workspace = { mode: "workos", user: user!, organization: organization!, membership: await withRole(membership!) } as ConsoleWorkspace;

      const invite = await createOrganizationInvite({
        actor: accessActorFromWorkspace(workspace), body: { email: invited, role: "viewer" }, origin, requestId: "req-workos-invite",
      });
      expect(invite.url.startsWith(`${origin}/invite/rvinv_`)).toBe(true);
      const settings = await upsertConsoleOrganizationMember({ body: { email: added, role: "viewer" }, requestId: "req-workos-add", workspace });
      expect(settings.members.some((member) => member.email === added)).toBe(true);
      expect(settings.peopleAddedByOperator).toBeUndefined();
    } finally {
      if (mode === undefined) delete process.env.RAVI_AUTH_MODE;
      else process.env.RAVI_AUTH_MODE = mode;
      await db.delete(schema.organizations).where(eq(schema.organizations.id, otherOrganization));
      await db.delete(schema.users).where(inArray(schema.users.primaryEmail, [`workos-owner-${suffix}@example.test`, invited, added]));
    }
  });

  test("in OIDC mode, an invite link and adding a new email are refused with the operator codes, and nothing is created or brought back", async () => {
    const workspace = await ownerWorkspace();
    expect(await errorCode(createOrganizationInvite({
      actor: accessActorFromWorkspace(workspace), body: { email: newcomer.email, role: "viewer" }, origin, requestId: "req-oidc-invite",
    }))).toBe("invites_managed_by_operator");
    expect(await db.select().from(schema.organizationInvites).where(eq(schema.organizationInvites.organizationId, organizationId))).toEqual([]);
    // A removed member (identity provisioned, membership removed) is not brought back by an invite either.
    expect(await errorCode(createOrganizationInvite({
      actor: accessActorFromWorkspace(workspace), body: { email: removed.email, role: "viewer" }, origin, requestId: "req-oidc-reinvite",
    }))).toBe("invites_managed_by_operator");
    expect((await membershipOf(removed.id))?.status).toBe("removed");
    await expect(createOidcBrowserSession(identityOf(removed), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).rejects.toBeInstanceOf(OidcAccessDeniedError);

    expect(await errorCode(upsertConsoleOrganizationMember({
      body: { email: newcomer.email, role: "viewer" }, requestId: "req-oidc-add", workspace,
    }))).toBe("members_managed_by_operator");
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, newcomer.email))).toEqual([]);

    expect((await getSettingsData(workspace, "org"))?.peopleAddedByOperator).toBe(true);
  });

  test("the operator command lets a new person sign in by their subject, changes nothing on a re-run, and never links by email or brings back a removed member", async () => {
    await expect(createOidcBrowserSession(identityOf(newcomer), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).rejects.toBeInstanceOf(OidcAccessDeniedError);

    const first = await addMember(["--subject", newcomer.subject, "--email", newcomer.email, "--name", newcomer.name]);
    expect(first).toMatchObject({ code: 0 });
    const session = await createOidcBrowserSession(identityOf(newcomer), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() });
    const read = await readOidcBrowserSession(session.token, config());
    expect(read).toMatchObject({ subject: newcomer.subject, email: newcomer.email });
    const added = await membershipOf(read!.userId);
    expect(added?.status).toBe("active");
    const manifest = await readFile(manifestPath, "utf8");
    expect(JSON.parse(manifest).users.map((user: { subject: string }) => user.subject))
      .toEqual([owner.subject, removed.subject, newcomer.subject]);

    // The same person again: nothing changes.
    expect((await addMember(["--subject", newcomer.subject, "--email", newcomer.email, "--name", newcomer.name])).code).toBe(0);
    expect(await readFile(manifestPath, "utf8")).toBe(manifest);
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, newcomer.email))).toHaveLength(1);

    // The same email under another subject, or the same subject with another role: refused, nothing written.
    expect((await addMember(["--subject", `kc-other-${suffix}`, "--email", newcomer.email, "--name", newcomer.name])).code).not.toBe(0);
    expect((await addMember(["--subject", newcomer.subject, "--email", newcomer.email, "--name", newcomer.name, "--role", "admin"])).code).not.toBe(0);
    expect(await readFile(manifestPath, "utf8")).toBe(manifest);
    await expect(createOidcBrowserSession(identityOf(newcomer, { subject: `kc-other-${suffix}` }), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() }))
      .rejects.toBeInstanceOf(OidcAccessDeniedError);
    expect(await membershipOf(read!.userId)).toEqual(added);

    // A member removed in the Console stays removed.
    expect((await addMember(["--subject", removed.subject, "--email", removed.email, "--name", removed.name])).code).not.toBe(0);
    expect((await membershipOf(removed.id))?.status).toBe("removed");
    await expect(createOidcBrowserSession(identityOf(removed), config(), { refreshToken: "synthetic-idp-refresh", confirmedAt: new Date() })).rejects.toBeInstanceOf(OidcAccessDeniedError);
  });

  test("in OIDC mode, sharing a page with a new email is refused and creates no user, and an existing user still gets the share", async () => {
    const actor = accessActorFromWorkspace(await ownerWorkspace());
    const fresh = `shared-${suffix}@example.test`;
    expect(await errorCode(sharePagesAccess({ actor, body: { email: fresh, siteId }, requestId: "req-oidc-share" })))
      .toBe("members_managed_by_operator");
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, fresh))).toEqual([]);
    const shared = await sharePagesAccess({ actor, body: { email: removed.email, siteId }, requestId: "req-oidc-share-existing" });
    expect(shared).toMatchObject({ userCreated: false, grant: { userId: removed.id } });
  });

  test("the operator command refuses a database holding another organization, before writing anything", async () => {
    const other = randomUUID();
    const before = await readFile(manifestPath, "utf8");
    await db.insert(schema.organizations).values({ id: other, slug: `people-other-${suffix}`, name: "Other organization" });
    try {
      const result = await addMember(["--subject", late.subject, "--email", late.email, "--name", late.name]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("another organization");
      expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, late.email))).toEqual([]);
      expect(await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.providerUserId, late.subject))).toEqual([]);
      expect(await readFile(manifestPath, "utf8")).toBe(before);
    } finally {
      await db.delete(schema.organizations).where(eq(schema.organizations.id, other));
    }
  });

  test("the operator command runs only with OIDC mode, the bootstrap flag and a database URL", async () => {
    const before = await readFile(manifestPath, "utf8");
    for (const missing of ["RAVI_AUTH_MODE", "RAVI_SINGLE_TENANT_BOOTSTRAP", "DATABASE_URL"]) {
      const result = await addMember(["--subject", late.subject, "--email", late.email, "--name", late.name], [missing]);
      expect({ missing, code: result.code === 0 ? 0 : 1 }).toEqual({ missing, code: 1 });
      expect(result.output).toContain("requires explicit OIDC mode, RAVI_SINGLE_TENANT_BOOTSTRAP=true and DATABASE_URL");
    }
    expect(await db.select().from(schema.users).where(eq(schema.users.primaryEmail, late.email))).toEqual([]);
    expect(await readFile(manifestPath, "utf8")).toBe(before);
  });
});
