// The organization's settings row of cloud agents (created on first read) and
// what settings, credits, caps and the catalog share: the UTC month and the
// owners and admins who get `action_required` items.

import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { notifyCloudActor } from "./records";
import { roleHoldsActionSql } from "@/server/console/authorization";

export type CloudOrgSettingsRow = typeof schema.cloudAgentOrgSettings.$inferSelect;

/** The organization's settings, with the defaults written on first use. */
export async function loadOrgSettings(organizationId: string): Promise<CloudOrgSettingsRow> {
  const [created] = await db.insert(schema.cloudAgentOrgSettings).values({ organizationId }).onConflictDoNothing().returning();
  if (created) return created;
  const [row] = await db
    .select()
    .from(schema.cloudAgentOrgSettings)
    .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId))
    .limit(1);
  if (!row) throw new Error("cloud_agent_org_settings row missing after insert");
  return row;
}

/** The first instant of `now`'s calendar month, UTC. */
export function monthStartUtc(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** `YYYY-MM` of `now`, UTC. */
export function monthKey(now: Date) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The active owners and admins of an organization. */
export async function cloudAdminUserIds(organizationId: string) {
  const rows = await db
    .select({ userId: schema.organizationMemberships.userId })
    .from(schema.organizationMemberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.organizationMemberships.userId))
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.status, "active"),
        eq(schema.users.status, "active"),
        roleHoldsActionSql(schema.organizationMemberships.roleId, "organization.cloud_agents.manage"),
      ),
    );
  return rows.map((row) => row.userId);
}

/** One `action_required` inbox item per owner or admin; `dedupeKey` is suffixed with each person. */
export async function notifyCloudAdmins(input: {
  organizationId: string;
  projectId: string | null;
  eventType: string;
  title: string;
  summary: string;
  sourceId: string;
  dedupeKey: string;
  url: string | null;
  payload: JsonRecord;
  occurredAt: Date;
}) {
  let sent = 0;
  for (const userId of await cloudAdminUserIds(input.organizationId)) {
    const id = await notifyCloudActor({ ...input, userId, severity: "action_required", dedupeKey: `${input.dedupeKey}:${userId}` });
    if (id) sent += 1;
  }
  return sent;
}
