import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { INSTALLED_DISTRIBUTION } from "@/server/console/modules/installed.generated";
import { syncConsoleIdentity, type ConsoleIdentity } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

// Sign-in creates the organization and emits `organization.created`; in the
// cloud distribution the billing module consumes it and opens the account.
// Runs only with BILLING_TEST_DATABASE_URL (and DATABASE_URL) pointing at a
// migrated Console database, with the cloud composition root; creates and
// deletes its own fixtures. The `anonymous` provider makes no network call.
const url = process.env.BILLING_TEST_DATABASE_URL;
const describeDb = url && INSTALLED_DISTRIBUTION === "cloud" ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const identity: ConsoleIdentity = {
  provider: "anonymous",
  providerUserId: `u-${suffix}`,
  providerOrganizationId: `po-${suffix}`,
  providerMembershipId: `m-${suffix}`,
  email: `probe-${suffix}@example.test`,
  name: "Probe",
  avatarUrl: null,
  organizationName: `Org ${suffix}`,
  organizationSlug: `probe-${suffix}`,
  role: "owner",
  rawProfile: { mode: "anonymous" },
};
const organizations: string[] = [];
const users: string[] = [];

describeDb("organization.created opens the billing account (db)", () => {
  afterAll(async () => {
    if (organizations.length > 0) await db.delete(schema.organizations).where(inArray(schema.organizations.id, organizations));
    if (users.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, users));
  });

  test("a new organization opens one free, trialing, internal account before its audit row; signing in again adds none", async () => {
    const { organization, user } = await syncConsoleIdentity(identity);
    organizations.push(organization.id);
    users.push(user.id);

    const accountsOf = () => db.select().from(schema.billingAccounts).where(eq(schema.billingAccounts.organizationId, organization.id));
    const accounts = await accountsOf();
    expect(accounts.map((account) => [account.provider, account.status, account.planKey])).toEqual([["internal", "trialing", "free"]]);

    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, organization.id), eq(schema.auditEvents.action, "organization.created")));
    expect(audit).toBeDefined();
    expect(accounts[0]!.createdAt.getTime()).toBeLessThanOrEqual(audit!.createdAt.getTime());

    await syncConsoleIdentity(identity);
    expect(await accountsOf()).toHaveLength(1);
  });
});
