import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import type { OperationDefinition } from "@/server/console/operations";
import { db, schema } from "@/server/db";

import { patchBridgeCapabilityClasses, type BridgeClassesWorkspace } from "./bridge-classes";
import { CONSOLE_MCP_SCOPES, listConsoleMcpTools, callConsoleMcpTool } from "./console-tools";
import { createBridge, updateBridgeCapabilityClasses } from "./write";

// The "Allow changes" switch against a migrated Console database: the change and its audit event are one write, the
// permission is read from real memberships, and the Console endpoint reads the stored classes with the membership
// (`loadActiveMember`) and enforces them. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at that database.
// Creates its own organizations, users, projects and bridges, and deletes them afterwards.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Capability classes & step-up).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const project = { id: randomUUID(), slug: `classes-p-${suffix}` };
const otherProject = { id: randomUUID(), slug: `classes-q-${suffix}` };
const foreignProject = { id: randomUUID(), slug: `classes-f-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  projectAdmin: { id: randomUUID(), role: "viewer" },
  otherProjectAdmin: { id: randomUUID(), role: "viewer" },
  projectViewer: { id: randomUUID(), role: "viewer" },
} as const;

const READ_OP: OperationDefinition = definition("ravi.bases.views.query", "read");
const WRITE_OP: OperationDefinition = definition("ravi.bases.views.rows.create", "write");

function definition(id: string, operationClass: OperationDefinition["class"]): OperationDefinition {
  return {
    id,
    title: id,
    description: id,
    class: operationClass,
    needsConfirmation: operationClass !== "read",
    surfaces: ["mcp"],
    guests: false,
    inputSchema: () => ({ type: "object", properties: { project: { type: "string" } } }),
  };
}

function workspace(user: keyof typeof users, organizationId = orgId): BridgeClassesWorkspace {
  return { mode: "authenticated", user: { id: users[user].id }, organization: { id: organizationId }, membership: { role: testRole(users[user].role) } };
}

async function newBridge(input: { projectId?: string; organizationId?: string; classes?: string[]; metadata?: Record<string, unknown> } = {}) {
  const created = await createBridge({
    organizationId: input.organizationId ?? orgId,
    projectId: input.projectId ?? project.id,
    createdByUserId: users.owner.id,
    name: `Classes ${randomUUID().slice(0, 6)}`,
    allowedCapabilityClasses: input.classes,
    baseUrl: "https://mcp.test.invalid",
  });
  if (input.metadata) {
    await db.update(schema.mcpBridges).set({ metadataJson: input.metadata }).where(eq(schema.mcpBridges.id, created.bridge.id));
  }
  return created.bridge.id;
}

async function storedClasses(bridgeId: string) {
  const [row] = await db
    .select({ classes: schema.mcpBridges.allowedCapabilityClassesJson })
    .from(schema.mcpBridges)
    .where(eq(schema.mcpBridges.id, bridgeId));
  return row?.classes;
}

async function auditsOf(bridgeId: string) {
  return db
    .select()
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.targetId, bridgeId), eq(schema.auditEvents.action, "mcp.bridge.classes_updated")));
}

const patch = (user: keyof typeof users, bridgeId: string, classes: string[]) =>
  patchBridgeCapabilityClasses({
    workspace: workspace(user),
    bridgeId,
    body: { allowedCapabilityClasses: classes },
    requestId: `req-${randomUUID()}`,
  });

describeDb("MCP bridge capability classes (database)", () => {
  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(
      all.map(([label, user]) => ({ id: user.id, primaryEmail: `classes-${suffix}-${label}@example.test`, displayName: label })),
    );
    await db.insert(schema.organizations).values([
      { id: orgId, slug: `classes-${suffix}`, name: "Capability classes test" },
      { id: otherOrgId, slug: `classes-other-${suffix}`, name: "Other org" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds(
      all.map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role as "owner" | "developer" | "viewer" })),
    ));
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: orgId, slug: project.slug, name: "Classes project" },
      { id: otherProject.id, organizationId: orgId, slug: otherProject.slug, name: "Other project" },
      { id: foreignProject.id, organizationId: otherOrgId, slug: foreignProject.slug, name: "Foreign project" },
    ]);
    await db.insert(schema.projectMemberships).values(await withRoleIds([
      { projectId: project.id, userId: users.projectAdmin.id, role: "project_admin" },
      { projectId: otherProject.id, userId: users.otherProjectAdmin.id, role: "project_admin" },
      { projectId: project.id, userId: users.dev.id, role: "developer" },
      { projectId: project.id, userId: users.projectViewer.id, role: "viewer" },
    ]));
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM audit_events WHERE organization_id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    // Project memberships point at the organization's roles (restrict), so the projects go first.
    await db.execute(sql`DELETE FROM projects WHERE organization_id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("turning changes on and off writes the classes and one audit event per change, with the old and new lists", async () => {
    const bridgeId = await newBridge();
    expect(await storedClasses(bridgeId)).toEqual(["read"]);

    const on = await patch("owner", bridgeId, ["read", "write"]);
    expect(on).toEqual({ status: 200, body: { status: "ok", bridgeId, allowedCapabilityClasses: ["read", "write"], changed: true } });
    expect(await storedClasses(bridgeId)).toEqual(["read", "write"]);

    // The same value again changes nothing and audits nothing.
    expect((await patch("owner", bridgeId, ["read", "write"])).body).toMatchObject({ changed: false });

    expect((await patch("projectAdmin", bridgeId, ["read"])).status).toBe(200);
    expect(await storedClasses(bridgeId)).toEqual(["read"]);

    const audits = (await auditsOf(bridgeId)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      organizationId: orgId,
      projectId: project.id,
      actorType: "user",
      actorId: users.owner.id,
      targetType: "mcp_bridge",
      beforeJson: { allowedCapabilityClasses: ["read"] },
      afterJson: { allowedCapabilityClasses: ["read", "write"] },
    });
    expect(audits[0]!.requestId).toMatch(/^req-/);
    expect(audits[1]).toMatchObject({
      actorId: users.projectAdmin.id,
      beforeJson: { allowedCapabilityClasses: ["read", "write"] },
      afterJson: { allowedCapabilityClasses: ["read"] },
    });
  });

  test("the permission comes from real memberships: on takes project write, off takes project read, never another project's role", async () => {
    const bridgeId = await newBridge();
    for (const user of ["projectViewer", "otherProjectAdmin"] as const) {
      expect(await patch(user, bridgeId, ["read", "write"])).toEqual({ status: 403, body: { status: "error", code: "bridge_forbidden" } });
    }
    expect(await storedClasses(bridgeId)).toEqual(["read"]);
    expect(await auditsOf(bridgeId)).toHaveLength(0);

    // A developer may create a bridge with changes allowed, so the switch lets them allow changes too.
    expect((await patch("dev", bridgeId, ["read", "write"])).status).toBe(200);
    expect(await storedClasses(bridgeId)).toEqual(["read", "write"]);

    // Turning changes off only removes authority: a viewer of the project may, a member outside it may not.
    expect(await patch("otherProjectAdmin", bridgeId, ["read"])).toEqual({ status: 403, body: { status: "error", code: "bridge_forbidden" } });
    expect((await patch("projectViewer", bridgeId, ["read"])).status).toBe(200);
    expect(await storedClasses(bridgeId)).toEqual(["read"]);

    expect((await patch("projectAdmin", bridgeId, ["read", "write"])).status).toBe(200);
    expect(await auditsOf(bridgeId)).toHaveLength(3);
  });

  test("a managed bridge, a revoked one and another organization's are left as they are", async () => {
    const managed = await newBridge({ classes: ["read", "write"], metadata: { kind: "cloud_agents" } });
    expect((await patch("owner", managed, ["read"])).body).toEqual({ status: "error", code: "bridge_managed" });
    expect(await storedClasses(managed)).toEqual(["read", "write"]);

    const revoked = await newBridge();
    await db.update(schema.mcpBridges).set({ status: "revoked" }).where(eq(schema.mcpBridges.id, revoked));
    expect((await patch("owner", revoked, ["read", "write"])).body).toEqual({ status: "error", code: "bridge_revoked" });
    expect(await storedClasses(revoked)).toEqual(["read"]);

    const foreign = await newBridge({ organizationId: otherOrgId, projectId: foreignProject.id });
    expect(await patch("owner", foreign, ["read", "write"])).toEqual({ status: 404, body: { status: "error", code: "bridge_not_found" } });
    expect(await storedClasses(foreign)).toEqual(["read"]);

    for (const bridgeId of [managed, revoked, foreign]) expect(await auditsOf(bridgeId)).toHaveLength(0);
  });

  test("a refused change inside the transaction leaves no row changed and no audit", async () => {
    const bridgeId = await newBridge();
    const result = await updateBridgeCapabilityClasses({
      organizationId: orgId,
      bridgeId,
      classes: ["read", "write"],
      actor: { type: "user", userId: users.owner.id },
      requestId: "req-refused",
      canChange: async ({ projectId }) => {
        expect(projectId).toBe(project.id);
        return false;
      },
    });
    expect(result).toEqual({ status: "forbidden" });
    expect(await storedClasses(bridgeId)).toEqual(["read"]);
    expect(await auditsOf(bridgeId)).toHaveLength(0);
  });

  test("the Console endpoint reads the stored classes with the membership and enforces them on the next call", async () => {
    const bridgeId = await newBridge();
    const caller = {
      organizationId: orgId,
      userId: users.dev.id,
      bridgeId,
      scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
      requestId: `req-${randomUUID()}`,
    };
    const runs: string[] = [];
    const deps = {
      listOperations: () => [READ_OP, WRITE_OP],
      runOperation: async (input: { id: string }) => {
        runs.push(input.id);
        return { id: input.id, class: "read" as const, output: {} };
      },
      validateWriteInput: () => {},
      describeChange: () => [],
      confirmationKeys: () => ({ current: { id: "k1", key: "classes-test-key" } }),
    };
    const listed = async () => (await listConsoleMcpTools(caller, deps)).tools.map((tool) => tool.operationId);

    expect(await listed()).toEqual([READ_OP.id]);
    await expect(callConsoleMcpTool(caller, { operationId: WRITE_OP.id, arguments: { project: project.slug } }, deps)).rejects.toMatchObject({
      status: 403,
      payload: { error: "capability_class_not_allowed" },
    });

    await patch("owner", bridgeId, ["read", "write"]);
    expect(await listed()).toEqual([READ_OP.id, WRITE_OP.id]);
    const preview = await callConsoleMcpTool(caller, { operationId: WRITE_OP.id, arguments: { project: project.slug } }, deps);
    expect(preview.status).toBe("confirmation_required");

    // A malformed stored value is reads only.
    for (const stored of [sql`'[]'::jsonb`, sql`'"write"'::jsonb`, sql`'["WRITE"]'::jsonb`]) {
      await db
        .update(schema.mcpBridges)
        .set({ allowedCapabilityClassesJson: stored as never })
        .where(eq(schema.mcpBridges.id, bridgeId));
      expect(await listed()).toEqual([READ_OP.id]);
    }
    expect(runs).toHaveLength(0);
  });
});
