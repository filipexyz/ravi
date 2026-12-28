// The billing module's side of the core contracts (see
// `.ravi/specs/console/modules`): it implements `core/entitlements` from its
// own tables, opens a billing account when an organization is created and
// moves a project's quota usage with it when an admin moves the project.
// The core reaches these only through the composition root.

import { and, eq, inArray } from "drizzle-orm";

import type { EntitlementsService } from "@/server/console/entitlements";
import type { ConsoleEventConsumer } from "@/server/console/events";
import { db, schema } from "@/server/db";

/** Plan an organization without a billing account is on. */
const DEFAULT_PLAN = "free";

export const billingEntitlements: EntitlementsService = {
  async forOrganization(organizationId) {
    const [billing, entitlements] = await Promise.all([
      db
        .select({ planKey: schema.billingAccounts.planKey })
        .from(schema.billingAccounts)
        .where(eq(schema.billingAccounts.organizationId, organizationId))
        .limit(1),
      db
        .select({
          key: schema.entitlements.key,
          source: schema.entitlements.source,
          startsAt: schema.entitlements.startsAt,
          endsAt: schema.entitlements.endsAt,
          valueJson: schema.entitlements.valueJson,
        })
        .from(schema.entitlements)
        .where(eq(schema.entitlements.organizationId, organizationId)),
    ]);
    return { plan: billing[0]?.planKey ?? DEFAULT_PLAN, entitlements };
  },

  async plansForOrganizations(organizationIds) {
    const plans = new Map(organizationIds.map((id) => [id, DEFAULT_PLAN]));
    if (organizationIds.length === 0) return plans;
    const rows = await db
      .select({ organizationId: schema.billingAccounts.organizationId, planKey: schema.billingAccounts.planKey })
      .from(schema.billingAccounts)
      .where(inArray(schema.billingAccounts.organizationId, [...organizationIds]));
    for (const row of rows) plans.set(row.organizationId, row.planKey);
    return plans;
  },

  async valueFor(organizationId, key) {
    const [entitlement] = await db
      .select({ valueJson: schema.entitlements.valueJson })
      .from(schema.entitlements)
      .where(and(eq(schema.entitlements.organizationId, organizationId), eq(schema.entitlements.key, key)))
      .limit(1);
    return entitlement?.valueJson ?? null;
  },
};

/** The quota usage of a moved project changes organization with it, and the move reports how many rows did. */
export const moveProjectQuotaUsage: ConsoleEventConsumer<"project.moved"> = async ({
  projectId,
  sourceOrganizationId,
  targetOrganizationId,
  executor,
  rowCounts,
}) => {
  const moved = await executor
    .update(schema.quotaUsage)
    .set({ organizationId: targetOrganizationId })
    .where(and(eq(schema.quotaUsage.projectId, projectId), eq(schema.quotaUsage.organizationId, sourceOrganizationId)))
    .returning({ id: schema.quotaUsage.id });
  rowCounts["quota_usage"] = moved.length;
};

/** A new organization starts on the free plan, in trial, billed internally. */
export const openBillingAccount: ConsoleEventConsumer<"organization.created"> = async ({ organizationId }) => {
  await db.insert(schema.billingAccounts).values({
    organizationId,
    provider: "internal",
    status: "trialing",
    planKey: DEFAULT_PLAN,
  });
};
