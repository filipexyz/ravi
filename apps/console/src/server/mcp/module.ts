// The MCP module's side of the core contracts (`.ravi/specs/console/modules`): when an admin moves a project to another
// organization, the core moves the MCP tables that carry `project_id` (bridges, OAuth clients, authorizations, tokens,
// events, usage; `projectMoveProjectScopedTables`). `mcp_tasks` and `mcp_confirmations` carry only `organization_id`, so they
// are moved here, through their bridge, in the move's own transaction: a task in flight stays readable by its client after
// the move (`tasks/get` reads it under the caller's organization). `mcp_org_settings` belongs to an organization, not a project,
// and stays. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Schema).

import { and, eq, inArray } from "drizzle-orm";

import type { ConsoleEventConsumer } from "@/server/console/events";
import { db, schema } from "@/server/db";

export const moveProjectMcpRows: ConsoleEventConsumer<"project.moved"> = async ({
  projectId,
  sourceOrganizationId,
  targetOrganizationId,
  executor,
  rowCounts,
}) => {
  // A subquery, run inside each update below (built here, executed through the move's transaction).
  const bridges = db.select({ id: schema.mcpBridges.id }).from(schema.mcpBridges).where(eq(schema.mcpBridges.projectId, projectId));
  const tasks = await executor
    .update(schema.mcpTasks)
    .set({ organizationId: targetOrganizationId })
    .where(and(inArray(schema.mcpTasks.bridgeId, bridges), eq(schema.mcpTasks.organizationId, sourceOrganizationId)))
    .returning({ id: schema.mcpTasks.id });
  rowCounts["mcp_tasks"] = tasks.length;
  const confirmations = await executor
    .update(schema.mcpConfirmations)
    .set({ organizationId: targetOrganizationId })
    .where(and(inArray(schema.mcpConfirmations.bridgeId, bridges), eq(schema.mcpConfirmations.organizationId, sourceOrganizationId)))
    .returning({ jti: schema.mcpConfirmations.jti });
  rowCounts["mcp_confirmations"] = confirmations.length;
};
