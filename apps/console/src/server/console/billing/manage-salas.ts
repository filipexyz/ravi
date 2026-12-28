import { randomUUID } from "node:crypto";
import { and, count, eq, inArray, isNull } from "drizzle-orm";

import { confirmSalas, previewSalas, SALAS_KEY, SALAS_SOURCE } from "@/server/admin/entitlements-salas";
import { ConsoleApiError } from "@/server/console/api-error";
import { listRoles, lockOrganizationMembers, roleAllows } from "@/server/console/authorization";
import { lockOrganizationRoles } from "@/server/console/authorization/role-admin";
import { assertPlatformOperator } from "@/server/console/operators";
import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";
import { postgresErrorCode, postgresErrorConstraint } from "@/server/db/postgres-errors";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function readScope(tx: Transaction, id: string) {
  const org = schema.organizations;
  const [organization] = await tx.select({ id: org.id, name: org.name, slug: org.slug, status: org.status })
    .from(org).where(eq(org.id, id)).limit(1);
  if (!organization) throw new ConsoleApiError(404, { error: "organization_not_found" });
  const roles = await listRoles(id, tx);
  const eligible = roles.filter(role => role.scope === "organization" && roleAllows(role, "console.salas.access"));
  const members = schema.organizationMemberships;
  const [aggregate] = eligible.length ? await tx.select({ total: count() }).from(members).where(and(
    eq(members.organizationId, id), eq(members.status, "active"), inArray(members.roleId, eligible.map(role => role.id)),
  )) : [];
  const ent = schema.entitlements;
  const [entitlement] = await tx.select().from(ent).where(and(eq(ent.organizationId, id), eq(ent.key, SALAS_KEY))).limit(1);
  return { organization, roles, eligibleMembers: aggregate?.total ?? 0, entitlement: entitlement ?? null };
}

export async function manageSalas(input: {
  organizationId: string;
  operatorId: string;
  method: "GET" | "POST";
  body: unknown;
}) {
  const { organizationId, operatorId, method } = input;
  if (!isUuidRef(organizationId)) throw new ConsoleApiError(404, { error: "organization_not_found" });
  if (method === "GET") {
    await assertPlatformOperator({ id: operatorId });
    return db.transaction(async tx => {
      const scope = await readScope(tx, organizationId);
      return previewSalas(scope, operatorId);
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  for (let attempt = 0; ; attempt++) {
    await assertPlatformOperator({ id: operatorId });
    try {
      return await db.transaction(async tx => {
        // READ COMMITTED gives the scope queries a fresh snapshot after waiting
        // for membership, role and competing Salas writes on this organization.
        await lockOrganizationMembers(tx, organizationId);
        await lockOrganizationRoles(tx, organizationId);
        const scope = await readScope(tx, organizationId);
        return saveConfirmation(tx, scope, operatorId, input.body);
      }, { isolationLevel: "read committed" });
    } catch (error) {
      const code = postgresErrorCode(error);
      const competingInsert = code === "23505" && postgresErrorConstraint(error) === "entitlements_org_key_unique";
      if (code !== "40001" && !competingInsert) throw error;
      // Re-evaluate the same receipt once in a new transaction, including authorization.
      if (attempt > 0) throw new ConsoleApiError(409, { error: "salas_preview_changed" });
    }
  }
}

async function saveConfirmation(
  tx: Transaction,
  scope: Awaited<ReturnType<typeof readScope>>,
  operatorId: string,
  body: unknown,
) {
  const organizationId = scope.organization.id;
  const change = confirmSalas(scope, operatorId, body);
  if (!change) return { changed: false };

  const { before, enabled, reason, revision } = change;
  const valueJson = { enabled, revision };
  const ent = schema.entitlements;
  const [saved] = scope.entitlement
    ? await tx.update(ent).set({ valueJson, updatedAt: new Date() }).where(and(
        eq(ent.id, scope.entitlement.id), eq(ent.organizationId, organizationId), eq(ent.key, SALAS_KEY),
        eq(ent.source, SALAS_SOURCE), isNull(ent.startsAt), isNull(ent.endsAt), eq(ent.valueJson, scope.entitlement.valueJson),
      )).returning({ id: ent.id })
    : await tx.insert(ent).values({ organizationId, key: SALAS_KEY, valueJson, source: SALAS_SOURCE })
        .returning({ id: ent.id });
  if (!saved) throw new ConsoleApiError(409, { error: "salas_preview_changed" });
  await tx.insert(schema.auditEvents).values({
    organizationId, actorType: "user", actorId: operatorId, requestId: randomUUID(),
    targetType: "entitlement", targetId: saved.id,
    action: enabled ? "admin.entitlement.granted" : "admin.entitlement.revoked",
    beforeJson: { enabled: before.enabled }, afterJson: { enabled },
    metadataJson: {
      featureKey: SALAS_KEY, platformOperator: true, reason,
      roleKeys: before.roleKeys, eligibleMembers: before.eligibleMembers,
    },
  });
  return { changed: true };
}
