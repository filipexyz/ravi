// The metrics module's side of the core contracts (see `.ravi/specs/console/modules`): it keeps the usage
// rollups of a Page site or of a project in step with it when an admin moves it. The core reaches this only
// through the composition root; the open distribution has no metrics module and drops the events.

import { and, eq } from "drizzle-orm";

import type { ConsoleEventConsumer } from "@/server/console/events";
import { schema } from "@/server/db";

export const moveUsageRollups: ConsoleEventConsumer<"page.site.moved"> = async ({ siteId, owner, executor }) => {
  await executor.update(schema.usageRollups).set(owner).where(eq(schema.usageRollups.siteId, siteId));
};

/** The usage rollups of a moved project change organization with it, and the move reports how many did. */
export const moveProjectUsageRollups: ConsoleEventConsumer<"project.moved"> = async ({
  projectId,
  sourceOrganizationId,
  targetOrganizationId,
  executor,
  rowCounts,
}) => {
  const moved = await executor
    .update(schema.usageRollups)
    .set({ organizationId: targetOrganizationId })
    .where(and(eq(schema.usageRollups.projectId, projectId), eq(schema.usageRollups.organizationId, sourceOrganizationId)))
    .returning({ id: schema.usageRollups.id });
  rowCounts["usage_rollups"] = moved.length;
};
