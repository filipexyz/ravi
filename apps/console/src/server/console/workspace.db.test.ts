import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import { resolveCliExchangeWorkspace } from "@/server/cli/auth";
import { CliApiError } from "@/server/cli/errors";
import { withRole } from "@/server/console/authorization/roles";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember, upsertConsoleOrganizationMember } from "@/server/console/members";
import { NO_PLATFORM_OPERATORS, setPlatformOperatorsServiceForTests } from "@/server/console/operators";
import {
  ConsoleMembershipRemovedError,
  ConsoleWorkspaceSelectionRequiredError,
  getConsoleWorkspace,
  normalizeConsoleRole,
  syncConsoleIdentity,
  type ConsoleIdentity,
  type ConsoleWorkspace,
} from "@/server/console/workspace";
import { db, schema } from "@/server/db";

// Reading the workspace (every Console page and API call, and the CLI sign-in) must not undo a removal made in the
// Console: a WorkOS session that is still valid used to turn a `removed` or `suspended` membership back to `active`.
// Runs only with PLATFORM_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database. Synthetic data;
// creates and deletes its own fixtures; no network call (the platform operator lookup is replaced).
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const hex = () => randomUUID().replace(/-/g, "");
const orgId = randomUUID();
const otherOrgId = randomUUID();
const ownerId = randomUUID();
const leaverId = randomUUID();
const newcomerId = randomUUID();
const leaverEmail = `leaver-${suffix}@example.test`;
const newcomerEmail = `newcomer-${suffix}@example.test`;
const leaverWorkosUserId = `user_test_${hex()}`;
const newcomerWorkosUserId = `user_test_${hex()}`;
const workosOrgId = `org_test${hex()}`;
const anonymousOrgSlug = `anon-${suffix}`;
const anonymousProviderUserId = `anon-u-${suffix}`;
const createdOrganizations = [orgId, otherOrgId];
const createdUsers = [ownerId, leaverId, newcomerId];

function workosSession(input: { workosUserId: string; email: string; name: string }): ConsoleAuthState {
  // What getConsoleAuthState returns while the WorkOS session cookie is valid.
  return {
    mode: "workos",
    initialAuth: {
      user: { id: input.workosUserId, email: input.email, emailVerified: true },
      organizationId: workosOrgId,
      role: "member",
    },
    viewer: { name: input.name, email: input.email, mark: input.name.slice(0, 1) },
  } as unknown as ConsoleAuthState;
}

const leaverSession = workosSession({ workosUserId: leaverWorkosUserId, email: leaverEmail, name: "Saiu" });
const newcomerSession = workosSession({ workosUserId: newcomerWorkosUserId, email: newcomerEmail, name: "Chegou" });

const membershipOf = (organizationId: string, userId: string) =>
  and(
    eq(schema.organizationMemberships.organizationId, organizationId),
    eq(schema.organizationMemberships.userId, userId),
  );

async function membership(organizationId: string, userId: string) {
  const [row] = await db.select().from(schema.organizationMemberships).where(membershipOf(organizationId, userId));
  return row ?? null;
}

async function setStatus(organizationId: string, userId: string, status: "active" | "removed" | "suspended" | "invited") {
  await db.update(schema.organizationMemberships).set({ status }).where(membershipOf(organizationId, userId));
}

async function ownerWorkspace(): Promise<ConsoleWorkspace> {
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, ownerId));
  const [organization] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId));
  const row = await membership(orgId, ownerId);
  return { mode: "workos", user: user!, organization: organization!, membership: await withRole(row!) };
}

async function expectRefused(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ConsoleMembershipRemovedError);
  // Every caller of getConsoleWorkspace already turns this class into the organization picker or a refusal.
  expect(error).toBeInstanceOf(ConsoleWorkspaceSelectionRequiredError);
  return error as ConsoleMembershipRemovedError;
}

describeDb("reading the workspace keeps a membership the organization removed (db)", () => {
  beforeAll(async () => {
    setPlatformOperatorsServiceForTests(NO_PLATFORM_OPERATORS);
    await db.insert(schema.users).values([
      { id: ownerId, primaryEmail: `owner-${suffix}@example.test`, displayName: "Dona" },
      { id: leaverId, primaryEmail: leaverEmail, displayName: "Saiu" },
      { id: newcomerId, primaryEmail: newcomerEmail, displayName: "Chegou" },
    ] as never);
    await db.insert(schema.authIdentities).values([
      { provider: "workos", providerUserId: leaverWorkosUserId, userId: leaverId, email: leaverEmail },
      { provider: "workos", providerUserId: newcomerWorkosUserId, userId: newcomerId, email: newcomerEmail },
    ] as never);
    await db.insert(schema.organizations).values([
      { id: orgId, name: "Removal test org", slug: `removal-${suffix}` },
      { id: otherOrgId, name: "Other test org", slug: `other-${suffix}` },
    ] as never);
    // The Console organization is linked to the WorkOS organization of the session: the sign-in resolves it.
    await db
      .insert(schema.authOrganizationLinks)
      .values({ provider: "workos", providerOrganizationId: workosOrgId, organizationId: orgId } as never);
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: orgId, userId: ownerId, role: "owner", status: "active" as const },
        { organizationId: orgId, userId: leaverId, role: "developer", status: "active" as const },
      ]),
    );
  });

  beforeEach(async () => {
    await db.delete(schema.organizationMemberships).where(
      and(
        inArray(schema.organizationMemberships.userId, [leaverId, newcomerId]),
        inArray(schema.organizationMemberships.organizationId, [orgId, otherOrgId]),
      ),
    );
    await db
      .insert(schema.organizationMemberships)
      .values(await withRoleIds({ organizationId: orgId, userId: leaverId, role: "developer", status: "active" as const }));
  });

  afterAll(async () => {
    setPlatformOperatorsServiceForTests(null);
    const anonymous = await db
      .select({ id: schema.organizations.id })
      .from(schema.organizations)
      .where(eq(schema.organizations.slug, anonymousOrgSlug));
    const anonymousUsers = await db
      .select({ userId: schema.authIdentities.userId })
      .from(schema.authIdentities)
      .where(
        and(eq(schema.authIdentities.provider, "anonymous"), eq(schema.authIdentities.providerUserId, anonymousProviderUserId)),
      );
    const organizations = [...createdOrganizations, ...anonymous.map((row) => row.id)];
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, organizations));
    await db
      .delete(schema.users)
      .where(inArray(schema.users.id, [...createdUsers, ...anonymousUsers.map((row) => row.userId)]));
  });

  test("removed in the Console: the next request is refused and the membership stays removed", async () => {
    expect((await getConsoleWorkspace(leaverSession)).organization.id).toBe(orgId);
    await removeConsoleOrganizationMember({ body: { userRef: leaverId }, requestId: randomUUID(), workspace: await ownerWorkspace() });
    expect((await membership(orgId, leaverId))?.status).toBe("removed");

    const error = await expectRefused(getConsoleWorkspace(leaverSession));
    expect(error.organizations).toEqual([]);
    expect((await membership(orgId, leaverId))?.status).toBe("removed");

    // A second request with the same session changes nothing either.
    await expectRefused(getConsoleWorkspace(leaverSession));
    expect((await membership(orgId, leaverId))?.status).toBe("removed");
  });

  test("suspended: refused the same way, and the membership stays suspended", async () => {
    await setStatus(orgId, leaverId, "suspended");
    await expectRefused(getConsoleWorkspace(leaverSession));
    expect((await membership(orgId, leaverId))?.status).toBe("suspended");
  });

  test("the role is not touched while refusing", async () => {
    const before = await membership(orgId, leaverId);
    await setStatus(orgId, leaverId, "removed");
    await expectRefused(getConsoleWorkspace(leaverSession));
    const after = await membership(orgId, leaverId);
    expect(after?.roleId).toBe(before!.roleId);
    expect(after?.status).toBe("removed");
  });

  test("removed but active elsewhere: the refusal lists only the other organization, which still opens", async () => {
    await db
      .insert(schema.organizationMemberships)
      .values(await withRoleIds({ organizationId: otherOrgId, userId: leaverId, role: "viewer", status: "active" as const }));
    await setStatus(orgId, leaverId, "removed");

    const error = await expectRefused(getConsoleWorkspace(leaverSession));
    expect(error.organizations.map((row) => row.organization.id)).toEqual([otherOrgId]);
    expect((await membership(orgId, leaverId))?.status).toBe("removed");

    // Asking for the removed organization by name is refused (picker), and does not reactivate it.
    await expect(getConsoleWorkspace(leaverSession, { organizationRef: orgId })).rejects.toBeInstanceOf(
      ConsoleWorkspaceSelectionRequiredError,
    );
    expect((await membership(orgId, leaverId))?.status).toBe("removed");

    // The organization the person still belongs to opens normally.
    expect((await getConsoleWorkspace(leaverSession, { organizationRef: otherOrgId })).organization.id).toBe(otherOrgId);
    // The WorkOS organization stays linked to the organization that removed the person, not to the other one.
    const [link] = await db
      .select({ organizationId: schema.authOrganizationLinks.organizationId })
      .from(schema.authOrganizationLinks)
      .where(eq(schema.authOrganizationLinks.providerOrganizationId, workosOrgId));
    expect(link?.organizationId).toBe(orgId);
  });

  test("the sign-in sync (also used by the CLI sign-in) creates no new access over a removal", async () => {
    // Anonymous provider: same upsert as a WorkOS sign-in without a linked organization, without network.
    const identity: ConsoleIdentity = {
      provider: "anonymous",
      providerUserId: anonymousProviderUserId,
      providerOrganizationId: `anon-po-${suffix}`,
      email: `anon-${suffix}@example.test`,
      name: "Anon",
      avatarUrl: null,
      organizationName: `Anon ${suffix}`,
      organizationSlug: anonymousOrgSlug,
      role: "owner",
      rawProfile: { mode: "anonymous" },
    };
    const first = await syncConsoleIdentity(identity);
    expect(first.membership.status).toBe("active");
    await setStatus(first.organization.id, first.user.id, "removed");

    // No pre-read here: this is the write itself refusing to reactivate.
    await expectRefused(syncConsoleIdentity(identity));
    expect((await membership(first.organization.id, first.user.id))?.status).toBe("removed");
  });

  describe("the CLI sign-in with a WorkOS role mapped to the organization", () => {
    const cliIdentity = (input: { workosUserId: string; email: string; name: string }): ConsoleIdentity => ({
      provider: "workos",
      providerUserId: input.workosUserId,
      providerOrganizationId: workosOrgId,
      email: input.email,
      name: input.name,
      avatarUrl: null,
      organizationName: "Removal test org",
      organizationSlug: `removal-${suffix}`,
      role: normalizeConsoleRole("member"),
      rawProfile: { id: input.workosUserId, email: input.email, emailVerified: true },
    });
    const exchange = (identity: ConsoleIdentity) =>
      resolveCliExchangeWorkspace({ identity, organizationRoleMapped: true, diagnostics: {} as never });

    for (const status of ["removed", "suspended"] as const) {
      test(`${status}: CLI denies access without disclosing or changing membership status`, async () => {
        await setStatus(orgId, leaverId, status);
        const error = await exchange(cliIdentity({ workosUserId: leaverWorkosUserId, email: leaverEmail, name: "Saiu" })).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(CliApiError);
        expect(error).toMatchObject({
          status: 403,
          code: "ORG_ACCESS_DENIED",
          message: "You do not have access to this organization. Contact an organization admin.",
        });
        expect((await membership(orgId, leaverId))?.status).toBe(status);
      });
    }

    test("positive control: an active member and a first sign-in both get the workspace", async () => {
      const active = await exchange(cliIdentity({ workosUserId: leaverWorkosUserId, email: leaverEmail, name: "Saiu" }));
      expect(active.organization.id).toBe(orgId);
      const first = await exchange(cliIdentity({ workosUserId: newcomerWorkosUserId, email: newcomerEmail, name: "Chegou" }));
      expect(first.organization.id).toBe(orgId);
      expect((await membership(orgId, newcomerId))?.status).toBe("active");
    });
  });

  test("positive control: an active member opens the workspace, keeps the role and stays active", async () => {
    const before = await membership(orgId, leaverId);
    const workspace = await getConsoleWorkspace(leaverSession);
    expect(workspace.organization.id).toBe(orgId);
    expect(workspace.membership.status).toBe("active");
    const after = await membership(orgId, leaverId);
    expect(after?.status).toBe("active");
    expect(after?.roleId).toBe(before!.roleId);
  });

  test("legitimate entry: a first sign-in into the linked organization still creates the membership", async () => {
    expect(await membership(orgId, newcomerId)).toBeNull();
    const workspace = await getConsoleWorkspace(newcomerSession);
    expect(workspace.organization.id).toBe(orgId);
    expect(workspace.membership.status).toBe("active");
    // The WorkOS role of the session maps to the organization's role of the same key.
    expect(workspace.membership.role.key).toBe(normalizeConsoleRole("member"));
    expect((await membership(orgId, newcomerId))?.status).toBe("active");
  });

  test("legitimate entry: an invited membership becomes active on sign-in, as before", async () => {
    await db
      .insert(schema.organizationMemberships)
      .values(await withRoleIds({ organizationId: orgId, userId: newcomerId, role: "viewer", status: "invited" as const }));
    expect((await getConsoleWorkspace(newcomerSession)).membership.status).toBe("active");
    expect((await membership(orgId, newcomerId))?.status).toBe("active");
  });

  test("explicit readmission by an admin restores access, and only then", async () => {
    await removeConsoleOrganizationMember({ body: { userRef: leaverId }, requestId: randomUUID(), workspace: await ownerWorkspace() });
    await expectRefused(getConsoleWorkspace(leaverSession));
    expect((await membership(orgId, leaverId))?.status).toBe("removed");

    await upsertConsoleOrganizationMember({
      body: { email: leaverEmail, role: "developer" },
      requestId: randomUUID(),
      workspace: await ownerWorkspace(),
    });
    expect((await membership(orgId, leaverId))?.status).toBe("active");
    const workspace = await getConsoleWorkspace(leaverSession);
    expect(workspace.organization.id).toBe(orgId);
    expect(workspace.membership.role.key).toBe("developer");
  });
});
