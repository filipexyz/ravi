import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { dbStore, getMcpOrgSettings, mcpSkillsEnabled, patchMcpOrgSettings, type McpOrgSettingsWorkspace } from "./org-settings";

// The organization's switch for skills over MCP against a migrated Console database: on without a row, and a change and its
// audit event (`mcp.skills_setting.changed`) in one transaction, one event per real change, concurrent changes included. Runs only
// with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at that database. Creates its own organization and users and deletes
// them afterwards. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Skills).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const owner = { id: randomUUID(), role: "owner" };
const dev = { id: randomUUID(), role: "developer" };

function workspace(user: { id: string; role: string }): McpOrgSettingsWorkspace {
  return { mode: "authenticated", user: { id: user.id }, organization: { id: orgId }, membership: { role: testRole(user.role) } };
}

async function auditRows() {
  return db
    .select()
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.organizationId, orgId), eq(schema.auditEvents.action, "mcp.skills_setting.changed")))
    .orderBy(schema.auditEvents.createdAt);
}

describeDb("mcp_org_settings (db)", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values(
      [owner, dev].map((user, index) => ({ id: user.id, primaryEmail: `mcp-settings-${suffix}-${index}@example.test`, displayName: `u${index}` })),
    );
    await db.insert(schema.organizations).values([{ id: orgId, slug: `mcp-settings-${suffix}`, name: "MCP settings test" }]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: orgId, userId: owner.id, role: "owner" },
      { organizationId: orgId, userId: dev.id, role: "developer" },
    ]));
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM audit_events WHERE organization_id = ${orgId}::uuid`);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, [owner.id, dev.id]));
  });

  test("skills are on without a row, and reading writes nothing", async () => {
    expect(await dbStore.read(orgId)).toBeNull();
    expect(await mcpSkillsEnabled(orgId)).toBe(true);
    expect((await getMcpOrgSettings(workspace(dev))).body).toEqual({ status: "ok", skillsEnabled: true, canManage: false });
    expect(await dbStore.read(orgId)).toBeNull();
  });

  test("a developer's change is refused and writes nothing", async () => {
    const result = await patchMcpOrgSettings({ workspace: workspace(dev), body: { skillsEnabled: false }, requestId: "req_dev" });
    expect(result.status).toBe(403);
    expect(await dbStore.read(orgId)).toBeNull();
    expect(await auditRows()).toEqual([]);
  });

  test("an owner's toggle writes the row and one audit row per real change; the same value again writes none", async () => {
    const off = await patchMcpOrgSettings({ workspace: workspace(owner), body: { skillsEnabled: false }, requestId: "req_off" });
    expect(off.body).toEqual({ status: "ok", skillsEnabled: false, canManage: true, changed: true });
    expect(await mcpSkillsEnabled(orgId)).toBe(false);
    const again = await patchMcpOrgSettings({ workspace: workspace(owner), body: { skillsEnabled: false }, requestId: "req_again" });
    expect(again.body).toMatchObject({ skillsEnabled: false, changed: false });
    const on = await patchMcpOrgSettings({ workspace: workspace(owner), body: { skillsEnabled: true }, requestId: "req_on" });
    expect(on.body).toMatchObject({ skillsEnabled: true, changed: true });

    const [row] = await db.select().from(schema.mcpOrgSettings).where(eq(schema.mcpOrgSettings.organizationId, orgId));
    expect(row).toMatchObject({ skillsEnabled: true, updatedByUserId: owner.id });
    const audits = await auditRows();
    expect(audits.map((audit) => [audit.requestId, audit.beforeJson, audit.afterJson])).toEqual([
      ["req_off", { skillsEnabled: true }, { skillsEnabled: false }],
      ["req_on", { skillsEnabled: false }, { skillsEnabled: true }],
    ]);
    for (const audit of audits) {
      expect(audit).toMatchObject({ actorType: "user", actorId: owner.id, targetType: "organization", targetId: orgId, metadataJson: { source: "console.mcp.settings" } });
    }
  });

  test("two changes at once to the same value: one change, one audit row", async () => {
    const before = (await auditRows()).length;
    const results = await Promise.all(
      [0, 1].map((index) => dbStore.write({ organizationId: orgId, skillsEnabled: false, actor: { type: "user", userId: owner.id }, requestId: `req_race_${index}` })),
    );
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect((await auditRows()).length).toBe(before + 1);
    expect(await mcpSkillsEnabled(orgId)).toBe(false);
  });
});
