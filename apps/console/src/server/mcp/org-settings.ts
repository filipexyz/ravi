// MCP settings of an organization (`mcp_org_settings`). Today one switch: whether people's MCP clients receive the
// organization's published Library skills (skills over MCP). An absent row means every setting at its default, and skills
// are on by default. Owners and admins change it from Organization settings (the panel this module contributes to
// `core/org-settings-panels`); the change and its audit event (`mcp.skills_setting.changed`) are one transaction. See
// `.ravi/specs/console/library/SPEC.md` (Skills over MCP) and `.ravi/specs/console/mcp-bridges/SPEC.md` (Skills).

import { eq } from "drizzle-orm";
import { z } from "zod";

import { roleAllows, type MemberRole } from "@/server/console/authorization";
import { db, schema } from "@/server/db";

/** Skills over MCP when the organization has no settings row. */
export const MCP_SKILLS_ENABLED_DEFAULT = true;

/** The organization action that changes the switch: the organization's settings, owners and admins. */
const MANAGE_ACTION = "organization.settings.manage" as const;

/** The signed-in member reading or changing the settings, as the route resolved it (session, selected organization). */
export type McpOrgSettingsWorkspace = {
  mode: string;
  user: { id: string };
  organization: { id: string };
  membership: { role: MemberRole };
};

export type McpOrgSettingsView = { skillsEnabled: boolean; canManage: boolean };

export type McpOrgSettingsResponse = { status: number; body: Record<string, unknown> };

export type McpOrgSettingsStore = {
  /** The stored switch, or null without a row. */
  read(organizationId: string): Promise<boolean | null>;
  /** Sets the switch and writes the audit event in one transaction, when it changes. Returns the value before. */
  write(input: {
    organizationId: string;
    skillsEnabled: boolean;
    actor: { type: "user" | "anonymous"; userId: string };
    requestId: string;
  }): Promise<{ before: boolean; after: boolean; changed: boolean }>;
};

const bodySchema = z.object({ skillsEnabled: z.boolean() }).strict();

/** Whether the organization serves its Library skills over MCP: the stored switch, on without a row. */
export async function mcpSkillsEnabled(organizationId: string, store: Pick<McpOrgSettingsStore, "read"> = dbStore): Promise<boolean> {
  return (await store.read(organizationId)) ?? MCP_SKILLS_ENABLED_DEFAULT;
}

/** `GET`: the switch and whether this member may change it. Owners and admins only see the panel. */
export async function getMcpOrgSettings(
  workspace: McpOrgSettingsWorkspace,
  store: Pick<McpOrgSettingsStore, "read"> = dbStore,
): Promise<McpOrgSettingsResponse> {
  return {
    status: 200,
    body: {
      status: "ok",
      skillsEnabled: await mcpSkillsEnabled(workspace.organization.id, store),
      canManage: roleAllows(workspace.membership.role, MANAGE_ACTION),
    },
  };
}

/** `PATCH {skillsEnabled}`: owners and admins only; anything but exactly one boolean is refused. */
export async function patchMcpOrgSettings(
  input: { workspace: McpOrgSettingsWorkspace; body: unknown; requestId: string },
  store: McpOrgSettingsStore = dbStore,
): Promise<McpOrgSettingsResponse> {
  const { workspace } = input;
  if (!roleAllows(workspace.membership.role, MANAGE_ACTION)) return error(403, "organization_forbidden");
  const parsed = bodySchema.safeParse(input.body);
  if (!parsed.success) return error(400, "payload_invalid");
  const result = await store.write({
    organizationId: workspace.organization.id,
    skillsEnabled: parsed.data.skillsEnabled,
    actor: { type: workspace.mode === "anonymous" ? "anonymous" : "user", userId: workspace.user.id },
    requestId: input.requestId,
  });
  return { status: 200, body: { status: "ok", skillsEnabled: result.after, canManage: true, changed: result.changed } };
}

/** `mcp_org_settings` and `audit_events` in Postgres. */
export const dbStore: McpOrgSettingsStore = {
  async read(organizationId) {
    const [row] = await db
      .select({ skillsEnabled: schema.mcpOrgSettings.skillsEnabled })
      .from(schema.mcpOrgSettings)
      .where(eq(schema.mcpOrgSettings.organizationId, organizationId))
      .limit(1);
    return row ? row.skillsEnabled : null;
  },
  async write(input) {
    return db.transaction(async (tx) => {
      // The row exists (at the default) before it is locked, so two changes at once are serialized on it and the second
      // reads what the first wrote: one audit event per real change.
      await tx
        .insert(schema.mcpOrgSettings)
        .values({ organizationId: input.organizationId, skillsEnabled: MCP_SKILLS_ENABLED_DEFAULT })
        .onConflictDoNothing({ target: schema.mcpOrgSettings.organizationId });
      const [current] = await tx
        .select({ skillsEnabled: schema.mcpOrgSettings.skillsEnabled })
        .from(schema.mcpOrgSettings)
        .where(eq(schema.mcpOrgSettings.organizationId, input.organizationId))
        .for("update")
        .limit(1);
      const before = current ? current.skillsEnabled : MCP_SKILLS_ENABLED_DEFAULT;
      const after = input.skillsEnabled;
      if (before === after) return { before, after, changed: false };
      const now = new Date();
      await tx
        .update(schema.mcpOrgSettings)
        .set({ skillsEnabled: after, updatedByUserId: input.actor.userId, updatedAt: now })
        .where(eq(schema.mcpOrgSettings.organizationId, input.organizationId));
      await tx.insert(schema.auditEvents).values({
        organizationId: input.organizationId,
        actorType: input.actor.type,
        actorId: input.actor.userId,
        targetType: "organization",
        targetId: input.organizationId,
        action: "mcp.skills_setting.changed",
        requestId: input.requestId,
        beforeJson: { skillsEnabled: before },
        afterJson: { skillsEnabled: after },
        metadataJson: { source: "console.mcp.settings" },
      });
      return { before, after, changed: true };
    });
  },
};

function error(status: number, code: string): McpOrgSettingsResponse {
  return { status, body: { status: "error", code } };
}
