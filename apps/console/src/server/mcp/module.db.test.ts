import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { moveProjectMcpRows } from "./module";
import { createBridge } from "./write";

// A project moved to another organization takes its MCP tasks and consumed confirmations with it: they carry no project_id,
// so the core's table list does not move them, and a task left under the old organization would no longer be found by its
// client. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database. It creates and
// deletes its own fixtures. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Schema).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const userId = randomUUID();
const orgA = randomUUID();
const orgB = randomUUID();
const moving = randomUUID();
const staying = randomUUID();

async function bridgeWithRows(projectId: string) {
  const { bridge } = await createBridge({
    organizationId: orgA,
    projectId,
    createdByUserId: userId,
    name: `Move ${randomUUID().slice(0, 6)}`,
    baseUrl: "https://mcp.test.invalid",
  });
  const [client] = await db
    .insert(schema.mcpOAuthClients)
    .values({ organizationId: orgA, projectId, bridgeId: bridge.id, clientId: `mcp_client_${randomUUID()}`, clientName: "Claude" })
    .returning({ id: schema.mcpOAuthClients.id });
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const [task] = await db
    .insert(schema.mcpTasks)
    .values({
      taskIdHash: `hash-${randomUUID()}`,
      organizationId: orgA,
      bridgeId: bridge.id,
      oauthClientId: client!.id,
      subjectUserId: userId,
      operationId: "ravi.pages.ship",
      inputHash: "input",
      kind: "background",
      pollIntervalMs: 2000,
      ttlMs: 3_600_000,
      expiresAt,
    })
    .returning({ id: schema.mcpTasks.id });
  const jti = randomUUID();
  await db.insert(schema.mcpConfirmations).values({
    jti,
    organizationId: orgA,
    bridgeId: bridge.id,
    subjectUserId: userId,
    oauthClientId: client!.id,
    operationId: "ravi.pages.ship",
    stage: "confirm",
    outcome: "used",
    expiresAt,
  });
  return { taskId: task!.id, jti };
}

async function orgOf(table: "mcp_tasks" | "mcp_confirmations", key: string) {
  const rows =
    table === "mcp_tasks"
      ? await db.select({ org: schema.mcpTasks.organizationId }).from(schema.mcpTasks).where(eq(schema.mcpTasks.id, key))
      : await db.select({ org: schema.mcpConfirmations.organizationId }).from(schema.mcpConfirmations).where(eq(schema.mcpConfirmations.jti, key));
  return rows[0]?.org;
}

describeDb("MCP rows of a moved project (database)", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values({ id: userId, primaryEmail: `mcp-move-${suffix}@example.test` });
    await db.insert(schema.organizations).values([
      { id: orgA, slug: `mcp-move-a-${suffix}`, name: "A" },
      { id: orgB, slug: `mcp-move-b-${suffix}`, name: "B" },
    ]);
    await db.insert(schema.projects).values([
      { id: moving, organizationId: orgA, slug: `mcp-move-${suffix}`, name: "Moving" },
      { id: staying, organizationId: orgA, slug: `mcp-stay-${suffix}`, name: "Staying" },
    ]);
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}::uuid, ${orgB}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, [userId]));
  });

  test("moves the tasks and confirmations of the project's bridges, reports their counts, and leaves other projects' rows", async () => {
    const moved = await bridgeWithRows(moving);
    const kept = await bridgeWithRows(staying);
    const rowCounts: Record<string, number> = {};
    await db.transaction(async (tx) => {
      // What the core does first: the project and its project-scoped MCP tables change organization.
      await tx.update(schema.projects).set({ organizationId: orgB }).where(eq(schema.projects.id, moving));
      await tx.update(schema.mcpBridges).set({ organizationId: orgB }).where(eq(schema.mcpBridges.projectId, moving));
      await tx.update(schema.mcpOAuthClients).set({ organizationId: orgB }).where(eq(schema.mcpOAuthClients.projectId, moving));
      await moveProjectMcpRows({ projectId: moving, sourceOrganizationId: orgA, targetOrganizationId: orgB, executor: tx, rowCounts });
    });
    expect(rowCounts).toEqual({ mcp_tasks: 1, mcp_confirmations: 1 });
    expect(await orgOf("mcp_tasks", moved.taskId)).toBe(orgB);
    expect(await orgOf("mcp_confirmations", moved.jti)).toBe(orgB);
    expect(await orgOf("mcp_tasks", kept.taskId)).toBe(orgA);
    expect(await orgOf("mcp_confirmations", kept.jti)).toBe(orgA);
  });
});
