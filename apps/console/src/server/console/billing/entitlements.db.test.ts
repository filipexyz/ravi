import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { billingEntitlements } from "./module";

// The billing module implements `core/entitlements` from its own tables: the
// plan from the billing account, the records from `entitlements`, and the one
// value cost ceilings read (`valueFor`). Open-module tests fix entitlements
// with `setEntitlementsForTests`, so this is the test of the cloud reading.
// Runs only with BILLING_TEST_DATABASE_URL (and DATABASE_URL) pointing at a
// migrated Console database; creates and deletes its own fixtures.
const url = process.env.BILLING_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const proOrg = randomUUID();
const legacyOrg = randomUUID();
const day = 86_400_000;
const startsLater = new Date(Date.now() + day);
const endedBefore = new Date(Date.now() - day);

describeDb("billing implements core/entitlements (db)", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: proOrg, slug: `ent-pro-${suffix}`, name: "Pro" },
      { id: legacyOrg, slug: `ent-legacy-${suffix}`, name: "Legacy" },
    ]);
    await db.insert(schema.billingAccounts).values({ organizationId: proOrg, provider: "manual", planKey: "pro" });
    await db.insert(schema.entitlements).values([
      { organizationId: proOrg, key: "console.meetings", valueJson: { enabled: false } },
      { organizationId: proOrg, key: "console.pages.chat", valueJson: { enabled: true, limits: { orgMonthlyBudgetUsd: 50 } } },
      { organizationId: proOrg, key: "console.knowledge", valueJson: { enabled: true }, startsAt: startsLater },
      { organizationId: proOrg, key: "console.library", valueJson: { enabled: true }, endsAt: endedBefore },
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [proOrg, legacyOrg]));
  });

  test("forOrganization returns the plan and every record, with its window", async () => {
    const snapshot = await billingEntitlements.forOrganization(proOrg);
    expect(snapshot.plan).toBe("pro");
    const byKey = new Map(snapshot.entitlements.map((record) => [record.key, record]));
    expect([...byKey.keys()].sort()).toEqual(["console.knowledge", "console.library", "console.meetings", "console.pages.chat"]);
    expect(byKey.get("console.meetings")?.valueJson).toEqual({ enabled: false });
    expect(byKey.get("console.knowledge")?.startsAt?.getTime()).toBe(startsLater.getTime());
    expect(byKey.get("console.library")?.endsAt?.getTime()).toBe(endedBefore.getTime());
    expect(byKey.get("console.meetings")?.source).toBe("manual");
  });

  test("an organization without a billing account is on free and has no records", async () => {
    expect(await billingEntitlements.forOrganization(legacyOrg)).toEqual({ plan: "free", entitlements: [] });
  });

  test("plansForOrganizations gives every id a plan, free without an account", async () => {
    expect([...(await billingEntitlements.plansForOrganizations([proOrg, legacyOrg]))]).toEqual([
      [proOrg, "pro"],
      [legacyOrg, "free"],
    ]);
  });

  test("valueFor returns the stored value, and null for another key or organization", async () => {
    expect(await billingEntitlements.valueFor(proOrg, "console.pages.chat")).toEqual({ enabled: true, limits: { orgMonthlyBudgetUsd: 50 } });
    expect(await billingEntitlements.valueFor(proOrg, "console.nope")).toBeNull();
    expect(await billingEntitlements.valueFor(legacyOrg, "console.pages.chat")).toBeNull();
  });
});
