import { and, eq, ne, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import type { OidcBootstrapManifest } from "./oidc-bootstrap";
import { oidcProvider, type OidcConfig } from "./oidc-config";

/**
 * Applies a single-tenant manifest (`scripts/bootstrap-single-tenant.ts`, `scripts/add-single-tenant-member.ts`): the
 * organization, and for each person the user, the OIDC identity (issuer and subject) and the membership. Only creates.
 * For what already exists it checks the user's email and status, that the identity belongs to that user, and the
 * membership's status and role; the name is not compared (an existing user keeps theirs). Nothing is overwritten,
 * reassigned or reactivated, and a database holding another organization is refused. Returns how many memberships it
 * created.
 */
export async function applyOidcBootstrap(
  manifest: OidcBootstrapManifest,
  config: Pick<OidcConfig, "issuer" | "organizationId">,
): Promise<{ createdMemberships: number }> {
  let createdMemberships = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(828326486, 260523)`);
    const extra = await tx.select({ id: schema.organizations.id }).from(schema.organizations)
      .where(ne(schema.organizations.id, config.organizationId)).limit(1);
    if (extra.length) throw new Error("Bootstrap refuses a database containing another organization.");
    await tx.insert(schema.organizations).values({ ...manifest.organization,
      metadataJson: { createdFrom: "single-tenant-bootstrap" },
    }).onConflictDoNothing();
    const [organization] = await tx.select().from(schema.organizations).where(eq(schema.organizations.id, config.organizationId));
    if (!organization || organization.status !== "active") throw new Error("Bootstrap cannot create/reactivate this organization.");
    for (const user of manifest.users) {
      const emailMatches = await tx.select().from(schema.users)
        .where(sql`lower(${schema.users.primaryEmail}) = ${user.email}`);
      if (emailMatches.some((existing) => existing.id !== user.id)) throw new Error("Bootstrap email is already owned by another Ravi user.");
      await tx.insert(schema.users).values({ id: user.id, primaryEmail: user.email, displayName: user.name,
        metadataJson: { createdFrom: "single-tenant-bootstrap" },
      }).onConflictDoNothing();
      const [existingUser] = await tx.select().from(schema.users).where(eq(schema.users.id, user.id));
      if (!existingUser || existingUser.status !== "active" || existingUser.primaryEmail !== user.email) {
        throw new Error("Bootstrap cannot overwrite/reactivate this user.");
      }
      await tx.insert(schema.authIdentities).values({
        provider: oidcProvider(config.issuer), providerUserId: user.subject, userId: user.id, email: user.email,
        rawProfileJson: { createdFrom: "single-tenant-bootstrap", issuer: config.issuer, subject: user.subject },
      }).onConflictDoNothing();
      const [identity] = await tx.select().from(schema.authIdentities).where(and(
        eq(schema.authIdentities.provider, oidcProvider(config.issuer)), eq(schema.authIdentities.providerUserId, user.subject),
      ));
      if (!identity || identity.userId !== user.id) throw new Error("Bootstrap cannot reassign an identity.");
      // The manifest names the key of a default role; the organization got its default roles when it was created.
      const [role] = await tx.select({ id: schema.organizationRoles.id }).from(schema.organizationRoles).where(and(
        eq(schema.organizationRoles.organizationId, config.organizationId), eq(schema.organizationRoles.scope, "organization"),
        eq(schema.organizationRoles.key, user.role),
      ));
      if (!role) throw new Error(`Bootstrap organization has no role "${user.role}".`);
      const created = await tx.insert(schema.organizationMemberships).values({ organizationId: config.organizationId,
        userId: user.id, roleId: role.id, status: "active",
      }).onConflictDoNothing().returning();
      const [membership] = await tx.select().from(schema.organizationMemberships).where(and(
        eq(schema.organizationMemberships.organizationId, config.organizationId), eq(schema.organizationMemberships.userId, user.id),
      ));
      if (!membership || membership.status !== "active" || membership.roleId !== role.id) {
        throw new Error("Bootstrap cannot overwrite/reactivate this membership.");
      }
      if (created.length) {
        createdMemberships += 1;
        await tx.insert(schema.auditEvents).values({
          organizationId: config.organizationId, actorType: "system", targetType: "membership", targetId: membership.id,
          action: "organization_member.bootstrapped", metadataJson: { userId: user.id, provider: "oidc", role: user.role },
        });
      }
    }
  });
  return { createdMemberships };
}
