import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { oidcModeEnabled } from "@/lib/auth/oidc-config";
import { revokeLoginLineagesForMember } from "@/lib/auth/oidc-lineage";
import { MEMBERS_MANAGED_BY_OPERATOR, OPERATOR_ADDS_PEOPLE_API_MESSAGE } from "@/lib/auth/operator-adds-people";
import type { SettingsData } from "@/features/console/types";
import { revokeRemovedMemberConnectorAccess } from "@/server/connectors/member-removal";
import { publishUserRevoked } from "@/server/console/pages/live-events";
import { revokePagesSessionsForUser } from "@/server/console/pages/live-revoke";
import { ConsoleApiError } from "@/server/console/api-error";
import {
  activeOwnerMemberships,
  findRoleByKey,
  isOwnerRole,
  loadRole,
  lockOrganizationMembers,
  roleAllows,
  roleCovers,
  type MemberRole,
} from "@/server/console/authorization";
import { db, schema } from "@/server/db";
import { getSettingsData } from "./read-model";
import { isUuidRef } from "./ref";
import type { ConsoleWorkspace } from "./workspace";

type MembershipRecord = typeof schema.organizationMemberships.$inferSelect;
type UserRecord = typeof schema.users.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A role key as stored in `organization_roles.key`; whether the organization has it is checked against its rows. */
const roleKeySchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const SOURCE = "console.settings.members";

const upsertMemberBodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  role: roleKeySchema.default("developer"),
});

const removeMemberBodySchema = z.object({
  userRef: z.string().trim().min(1).max(320),
});

type UpsertMemberInput = z.infer<typeof upsertMemberBodySchema>;
type RemoveMemberInput = z.infer<typeof removeMemberBodySchema>;

export async function upsertConsoleOrganizationMember({
  body,
  requestId,
  workspace,
}: {
  body: unknown;
  requestId: string;
  workspace: ConsoleWorkspace;
}): Promise<SettingsData> {
  assertCanManageMembers(workspace);
  const input = parseConsoleMemberUpsertInput(body);
  let roleChangedFor: string | null = null;

  await db.transaction(async (tx) => {
    await lockOrganizationMembers(tx, workspace.organization.id);
    const nextRole = await findRoleByKey(workspace.organization.id, "organization", input.role, tx);
    if (!nextRole) {
      throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { role: "Choose a valid role." } });
    }

    const { created: createdUser, user } = await findOrCreateUser(tx, {
      actorId: workspace.user.id,
      email: input.email,
      organizationId: workspace.organization.id,
      requestId,
    });

    const before = await findMembership(tx, workspace.organization.id, user.id);
    const beforeRole = before ? await loadRole(before.roleId, tx) : null;
    assertCanChangeMembership(workspace, beforeRole, nextRole);

    if (before?.status === "active" && isOwnerRole(beforeRole) && !isOwnerRole(nextRole)) {
      await assertNotLastOwner(tx, workspace.organization.id);
    }

    const isNoop = before?.status === "active" && before.roleId === nextRole.id;
    if (isNoop) return;

    const now = new Date();
    if (createdUser) {
      await tx.insert(schema.auditEvents).values({
        organizationId: workspace.organization.id,
        actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
        actorId: workspace.user.id,
        targetType: "user",
        targetId: user.id,
        action: "user.created_stub",
        requestId,
        beforeJson: null,
        afterJson: { user: sanitizeUser(user) },
        metadataJson: {
          source: SOURCE,
        },
      });
    }

    const [membership] = await tx
      .insert(schema.organizationMemberships)
      .values({
        organizationId: workspace.organization.id,
        roleId: nextRole.id,
        status: "active",
        userId: user.id,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.organizationMemberships.organizationId, schema.organizationMemberships.userId],
        set: {
          roleId: nextRole.id,
          status: "active",
          updatedAt: now,
        },
      })
      .returning();

    if (!membership) throw new Error("Failed to upsert organization membership.");

    // Coming back from removed (or any status that is not active): nothing issued before this moment signs them in.
    const signInSessions =
      before && before.status !== "active"
        ? await revokeMemberSignInSessions(tx, { organizationId: workspace.organization.id, userId: user.id, now })
        : null;

    // A role change can take away what a Pages session (and a live socket on it) was opened for: the person signs in again.
    if (before?.status === "active") {
      await revokePagesSessionsForUser(tx, { organizationId: workspace.organization.id, userId: user.id, now });
      roleChangedFor = user.id;
    }

    await tx.insert(schema.auditEvents).values({
      organizationId: workspace.organization.id,
      actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
      actorId: workspace.user.id,
      targetType: "organization_membership",
      targetId: membership.id,
      action: before && before.status !== "removed" ? "organization_member.updated" : "organization_member.added",
      requestId,
      beforeJson: before ? { membership: sanitizeMembership(before, beforeRole) } : null,
      afterJson: { membership: sanitizeMembership(membership, nextRole) },
      metadataJson: {
        ...(signInSessions ? { signInSessions } : {}),
        source: SOURCE,
        userCreated: createdUser,
        userId: user.id,
      },
    });
  });

  if (roleChangedFor) await publishUserRevoked(roleChangedFor);

  const settings = await getSettingsData(workspace, "org");
  if (!settings) throw new Error("Updated member settings could not be read.");
  return settings;
}

export async function removeConsoleOrganizationMember({
  body,
  requestId,
  workspace,
}: {
  body: unknown;
  requestId: string;
  workspace: ConsoleWorkspace;
}): Promise<SettingsData> {
  assertCanManageMembers(workspace);
  const input = parseConsoleMemberRemoveInput(body);
  let removedUserId: string | null = null;

  await db.transaction(async (tx) => {
    await lockOrganizationMembers(tx, workspace.organization.id);
    const user = await findUser(tx, input.userRef);
    if (!user) {
      throw new ConsoleApiError(404, { error: "user_not_found" });
    }

    const before = await findMembership(tx, workspace.organization.id, user.id);
    if (!before || before.status === "removed") return;

    const beforeRole = await loadRole(before.roleId, tx);
    assertCanChangeMembership(workspace, beforeRole, null);
    if (isOwnerRole(beforeRole) && before.status === "active") {
      await assertNotLastOwner(tx, workspace.organization.id);
    }

    const [membership] = await tx
      .update(schema.organizationMemberships)
      .set({
        status: "removed",
        updatedAt: new Date(),
      })
      .where(eq(schema.organizationMemberships.id, before.id))
      .returning();

    if (!membership) throw new Error("Failed to remove organization membership.");

    const connectors = await revokeRemovedMemberConnectorAccess(tx, {
      organizationId: workspace.organization.id,
      userId: user.id,
    });
    // Their Pages sessions go with the membership, so a live socket on one is closed too (`pages/live-revoke.ts`).
    const pagesSessions = await revokePagesSessionsForUser(tx, { organizationId: workspace.organization.id, userId: user.id });
    // So do the Console and CLI sessions opened while they were a member: adding them back later never restores one.
    const signInSessions = await revokeMemberSignInSessions(tx, { organizationId: workspace.organization.id, userId: user.id });
    removedUserId = user.id;

    await tx.insert(schema.auditEvents).values({
      organizationId: workspace.organization.id,
      actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
      actorId: workspace.user.id,
      targetType: "organization_membership",
      targetId: before.id,
      action: "organization_member.removed",
      requestId,
      beforeJson: { membership: sanitizeMembership(before, beforeRole) },
      afterJson: { membership: sanitizeMembership(membership, beforeRole) },
      metadataJson: {
        connectors,
        pagesSessions,
        signInSessions,
        source: SOURCE,
        userId: user.id,
      },
    });
  });

  if (removedUserId) await publishUserRevoked(removedUserId);

  const settings = await getSettingsData(workspace, "org");
  if (!settings) throw new Error("Updated member settings could not be read.");
  return settings;
}

export function parseConsoleMemberUpsertInput(body: unknown): UpsertMemberInput {
  const result = upsertMemberBodySchema.safeParse(body);
  if (!result.success) {
    throw new ConsoleApiError(400, {
      error: "validation_failed",
      fieldErrors: zodFieldErrors(result.error, {
        email: "Enter a valid email.",
        role: "Choose a valid role.",
      }),
    });
  }
  return result.data;
}

export function parseConsoleMemberRemoveInput(body: unknown): RemoveMemberInput {
  const result = removeMemberBodySchema.safeParse(body);
  if (!result.success) {
    throw new ConsoleApiError(400, {
      error: "validation_failed",
      fieldErrors: zodFieldErrors(result.error, {
        userRef: "Choose a valid member.",
      }),
    });
  }
  return result.data;
}

function assertCanManageMembers(workspace: ConsoleWorkspace) {
  if (!roleAllows(workspace.membership.role, "organization.members.manage")) {
    throw new ConsoleApiError(403, { error: "forbidden" });
  }
}

/**
 * Owners (`organization.owners.manage`) change anyone. Other member managers never touch the owner role, and only
 * hand out or take away a role they hold entirely themselves (`roleCovers`): a custom role is no way up.
 * `nextRole` is null for a removal.
 */
export function assertCanChangeMembership(
  workspace: { membership: { role: MemberRole } },
  beforeRole: MemberRole | null,
  nextRole: MemberRole | null,
) {
  const caller = workspace.membership.role;
  if (roleAllows(caller, "organization.owners.manage")) return;
  if (!roleAllows(caller, "organization.members.manage")) {
    throw new ConsoleApiError(403, { error: "forbidden" });
  }
  if (isOwnerRole(nextRole) || isOwnerRole(beforeRole)) {
    throw new ConsoleApiError(403, { error: "owner_required" });
  }
  if ((nextRole && !roleCovers(caller, nextRole)) || (beforeRole && !roleCovers(caller, beforeRole))) {
    throw new ConsoleApiError(403, { error: "role_exceeds_caller" });
  }
}

async function findOrCreateUser(
  tx: Transaction,
  input: {
    actorId: string;
    email: string;
    organizationId: string;
    requestId: string;
  },
): Promise<{ created: boolean; user: UserRecord }> {
  const existing = await findUser(tx, input.email);
  if (existing) return { created: false, user: existing };
  // Single-tenant OIDC: a person signs in only with an identity the operator provisioned by issuer and subject, so a
  // user made here from an email could never sign in. The operator adds people (`scripts/add-single-tenant-member.ts`).
  if (oidcModeEnabled()) {
    throw new ConsoleApiError(409, { error: MEMBERS_MANAGED_BY_OPERATOR, message: OPERATOR_ADDS_PEOPLE_API_MESSAGE });
  }

  const [created] = await tx
    .insert(schema.users)
    .values({
      displayName: input.email.split("@")[0] || input.email,
      metadataJson: {
        actorId: input.actorId,
        createdFrom: "console_settings_member_add",
        organizationId: input.organizationId,
        requestId: input.requestId,
      },
      primaryEmail: input.email,
    })
    .onConflictDoNothing()
    .returning();

  if (created) return { created: true, user: created };

  const user = await findUser(tx, input.email);
  if (!user) throw new Error("Failed to create or find Console user.");
  return { created: false, user };
}

/**
 * Revokes what lets the person sign in to this organization: their Console browser sessions, their CLI sessions and
 * the CLI device authorizations they approved and have not exchanged yet. Returns how many of each. Called when a
 * member is removed and when a membership that is not active becomes active again, so that adding someone back never
 * restores a credential issued before.
 */
export async function revokeMemberSignInSessions(
  tx: Transaction,
  input: { organizationId: string; userId: string; now?: Date },
): Promise<{ browser: number; cli: number; deviceAuthorizations: number }> {
  const now = input.now ?? new Date();
  // Every OIDC sign-in of the person: what any credential issued from it inherits (`oidc-lineage.ts`). A sign-in racing
  // this removal takes the same members lock (`oidc-store.ts`), so it either sees the removal or is revoked here.
  await revokeLoginLineagesForMember(tx, { organizationId: input.organizationId, userId: input.userId,
    now, reason: "membership_changed" });
  const browser = await tx
    .update(schema.consoleBrowserSessions)
    .set({ revokedAt: now })
    .where(
      and(
        eq(schema.consoleBrowserSessions.organizationId, input.organizationId),
        eq(schema.consoleBrowserSessions.userId, input.userId),
        isNull(schema.consoleBrowserSessions.revokedAt),
      ),
    )
    .returning({ id: schema.consoleBrowserSessions.id });
  const cli = await tx
    .update(schema.cliSessions)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.cliSessions.organizationId, input.organizationId),
        eq(schema.cliSessions.userId, input.userId),
        eq(schema.cliSessions.status, "active"),
      ),
    )
    .returning({ id: schema.cliSessions.id });
  const deviceAuthorizations = await tx
    .update(schema.cliDeviceAuthorizations)
    .set({ status: "denied", deniedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.cliDeviceAuthorizations.organizationId, input.organizationId),
        eq(schema.cliDeviceAuthorizations.userId, input.userId),
        eq(schema.cliDeviceAuthorizations.status, "approved"),
      ),
    )
    .returning({ id: schema.cliDeviceAuthorizations.id });
  return { browser: browser.length, cli: cli.length, deviceAuthorizations: deviceAuthorizations.length };
}

async function findUser(tx: Transaction, userRef: string): Promise<UserRecord | null> {
  const ref = userRef.trim();
  const email = ref.toLowerCase();
  const [user] = await tx
    .select()
    .from(schema.users)
    .where(isUuidRef(ref) ? eq(schema.users.id, ref) : sql`lower(${schema.users.primaryEmail}) = ${email}`)
    .limit(1);
  return user ?? null;
}

async function findMembership(
  tx: Transaction,
  organizationId: string,
  userId: string,
): Promise<MembershipRecord | null> {
  const [membership] = await tx
    .select()
    .from(schema.organizationMemberships)
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.userId, userId),
      ),
    )
    .limit(1);
  return membership ?? null;
}

async function assertNotLastOwner(tx: Transaction, organizationId: string) {
  const activeOwners = await activeOwnerMemberships(organizationId, tx);
  if (activeOwners.length <= 1) {
    throw new ConsoleApiError(409, { error: "last_owner_required" });
  }
}

function sanitizeMembership(membership: MembershipRecord, role: MemberRole | null) {
  return {
    id: membership.id,
    roleId: membership.roleId,
    role: role?.key ?? null,
    status: membership.status,
    userId: membership.userId,
  };
}

function sanitizeUser(user: UserRecord) {
  return {
    id: user.id,
    primaryEmail: user.primaryEmail,
    status: user.status,
  };
}

function zodFieldErrors(error: z.ZodError, fallback: Record<string, string>) {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field === "string") {
      fieldErrors[field] = fallback[field] ?? issue.message;
    }
  }
  return Object.keys(fieldErrors).length ? fieldErrors : fallback;
}
