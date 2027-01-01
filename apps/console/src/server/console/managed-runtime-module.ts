// The managed runtime's side of the core contracts (see `.ravi/specs/console/modules`): it keeps the rows it holds for a
// project in step with the project when an admin moves it. The core reaches this only through the composition root; the open
// distribution has no managed runtime module and drops the event.

import { and, eq, getTableName } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import type { ConsoleEventConsumer, ProjectMoveExecutor } from "@/server/console/events";
import { schema } from "@/server/db";

type ProjectScopedTable = PgTable & { id: PgColumn; projectId: PgColumn; organizationId: PgColumn };

/**
 * The tables of the managed runtime whose rows are scoped to a project (`project_id` and `organization_id`): the instances, their
 * leases and sessions, and the execution harnesses with their apps and tool projections. The admin project move used to name
 * these six in its own list of tables; it moves what it knows, and the modules move the rest when they hear `project.moved`.
 */
export const MANAGED_RUNTIME_PROJECT_TABLES: readonly ProjectScopedTable[] = [
  schema.managedRuntimeInstances,
  schema.runtimeLeases,
  schema.managedRuntimeSessions,
  schema.managedExecutionHarnesses,
  schema.managedExecutionHarnessApps,
  schema.managedExecutionToolProjections,
];

async function moveRows(
  executor: ProjectMoveExecutor,
  table: ProjectScopedTable,
  move: { projectId: string; sourceOrganizationId: string; targetOrganizationId: string },
) {
  const rows = await executor
    .update(table)
    .set({ organizationId: move.targetOrganizationId } as never)
    .where(and(eq(table.projectId, move.projectId), eq(table.organizationId, move.sourceOrganizationId)))
    .returning({ id: table.id });
  return rows.length;
}

/** The rows of a moved project change organization with it, and the move reports how many rows of each table did. */
export const moveProjectManagedRuntimeRows: ConsoleEventConsumer<"project.moved"> = async ({
  projectId,
  sourceOrganizationId,
  targetOrganizationId,
  executor,
  rowCounts,
}) => {
  for (const table of MANAGED_RUNTIME_PROJECT_TABLES) {
    rowCounts[getTableName(table)] = await moveRows(executor, table, { projectId, sourceOrganizationId, targetOrganizationId });
  }
};
