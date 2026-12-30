import { and, eq, gt, isNull } from "drizzle-orm";
import { loadRole, lockOrganizationMembers } from "@/server/console/authorization/roles";
import { db, schema } from "@/server/db";
import { getOidcConfig, oidcProvider, type OidcConfig } from "./oidc-config";
import { confirmLoginLineage, createLoginLineage, lineageDeadline, OidcLineageRefusedError } from "./oidc-lineage";
import { hashBrowserSessionToken, newBrowserSessionToken } from "./oidc-transaction";
import type { OidcVerifiedIdentity } from "./oidc-client";

export class OidcAccessDeniedError extends Error {
  constructor() { super("This identity has no active access to this installation."); }
}

/** The IdP returned no refresh token with the code: no session and no lineage is created. */
export class OidcRefreshUnavailableError extends Error {
  readonly code = "idp_refresh_unavailable";
  constructor() { super("The identity provider did not return a refresh token; ask the operator to let this client receive refresh tokens."); }
}

/** The IdP confirmation of this sign-in is already older than the lineage allows (a long wait for the database). */
export class OidcConfirmationStaleError extends Error {
  readonly code = "idp_confirmation_stale";
  constructor() { super("The identity provider confirmed this sign-in too long ago; sign in again."); }
}

type Executor = Pick<typeof db, "select">;

export async function resolveOidcWorkspace(input: { issuer: string; subject: string; userId?: string },
  config = getOidcConfig(), executor: Executor = db) {
  if (input.issuer !== config.issuer || !input.subject) return null;
  const [row] = await executor.select({
    identity: schema.authIdentities, user: schema.users,
    organization: schema.organizations, membership: schema.organizationMemberships,
  }).from(schema.authIdentities)
    .innerJoin(schema.users, eq(schema.authIdentities.userId, schema.users.id))
    .innerJoin(schema.organizationMemberships, and(
      eq(schema.organizationMemberships.userId, schema.users.id),
      eq(schema.organizationMemberships.organizationId, config.organizationId),
    ))
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.organizationMemberships.organizationId))
    .where(and(
      eq(schema.authIdentities.provider, oidcProvider(input.issuer)),
      eq(schema.authIdentities.providerUserId, input.subject),
      input.userId ? eq(schema.users.id, input.userId) : undefined,
      eq(schema.users.status, "active"), eq(schema.organizations.status, "active"),
      eq(schema.organizationMemberships.status, "active"),
    )).limit(1);
  return row ?? null;
}

/** Server-only bridge: no JIT user, email linkage or provider-role grants. */
export async function resolveOidcRuntimeIdentity(input: { issuer: string; subject: string }) {
  const row = await resolveOidcWorkspace(input);
  if (!row) return null;
  return { userId: row.user.id, organizationId: row.organization.id,
    email: row.user.primaryEmail, name: row.user.displayName ?? row.user.primaryEmail,
    role: (await loadRole(row.membership.roleId))?.key ?? null };
}

export async function createOidcBrowserSession(identity: OidcVerifiedIdentity, config: OidcConfig,
  idp: { refreshToken: string | null; confirmedAt: Date }) {
  if (identity.emailVerified !== true) throw new OidcAccessDeniedError();
  if (!idp.refreshToken) throw new OidcRefreshUnavailableError();
  const refreshToken = idp.refreshToken;
  const token = newBrowserSessionToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlSeconds * 1000);
  await db.transaction(async (tx) => {
    // Serialized with member removal (`members.ts` takes the same lock) and the membership is read again inside: a
    // removal that commits first is seen and refused here; one that waits revokes the lineage created here.
    await lockOrganizationMembers(tx, config.organizationId);
    const row = await resolveOidcWorkspace(identity, config, tx);
    if (!row) throw new OidcAccessDeniedError();
    // The deadline counts from the IdP confirmation (`completeOidcLogin`), never from this write after the lock wait.
    const now = new Date();
    if (lineageDeadline(idp.confirmedAt).getTime() <= now.getTime()) throw new OidcConfirmationStaleError();
    const lineage = await createLoginLineage(tx, { organizationId: row.organization.id, userId: row.user.id,
      authIdentityId: row.identity.id, refreshToken, confirmedAt: idp.confirmedAt, now, config });
    await tx.insert(schema.consoleBrowserSessions).values({
      tokenHash: hashBrowserSessionToken(token)!, userId: row.user.id, lineageId: lineage.id,
      authIdentityId: row.identity.id, organizationId: row.organization.id, expiresAt,
    });
    await tx.insert(schema.auditEvents).values({
      organizationId: row.organization.id, actorType: "user", actorId: row.user.id,
      targetType: "user", targetId: row.user.id, action: "auth.session.created",
      metadataJson: { provider: "oidc", issuer: config.issuer, lineageId: lineage.id },
    });
  });
  return { token, expiresAt };
}

export async function readOidcBrowserSession(token: string | undefined, config = getOidcConfig()) {
  const tokenHash = token ? hashBrowserSessionToken(token) : null;
  if (!tokenHash) return null;
  const [row] = await db.select({ session: schema.consoleBrowserSessions, identity: schema.authIdentities })
    .from(schema.consoleBrowserSessions)
    .innerJoin(schema.authIdentities, and(
      eq(schema.authIdentities.id, schema.consoleBrowserSessions.authIdentityId),
      eq(schema.authIdentities.userId, schema.consoleBrowserSessions.userId),
    ))
    .where(and(eq(schema.consoleBrowserSessions.tokenHash, tokenHash),
      eq(schema.consoleBrowserSessions.organizationId, config.organizationId),
      isNull(schema.consoleBrowserSessions.revokedAt), gt(schema.consoleBrowserSessions.expiresAt, new Date()),
      eq(schema.authIdentities.provider, oidcProvider(config.issuer)),
    )).limit(1);
  if (!row) return null;
  // A session without a lineage predates this rule; it is not accepted any more.
  if (!row.session.lineageId) return null;
  let lineageVerifiedUntil: Date;
  try { lineageVerifiedUntil = await confirmLoginLineage(row.session.lineageId, config); } catch (error) {
    if (error instanceof OidcLineageRefusedError) return null;
    throw error;
  }
  const workspace = await resolveOidcWorkspace({ issuer: config.issuer,
    subject: row.identity.providerUserId, userId: row.session.userId }, config);
  if (!workspace) return null;
  return { issuer: config.issuer, subject: row.identity.providerUserId, userId: workspace.user.id,
    lineageId: row.session.lineageId, lineageVerifiedUntil,
    email: workspace.user.primaryEmail, emailVerified: true as const,
    name: workspace.user.displayName ?? workspace.user.primaryEmail };
}

export async function revokeOidcBrowserSession(token: string | undefined) {
  const hash = token ? hashBrowserSessionToken(token) : null;
  if (!hash) return;
  await db.transaction(async (tx) => {
    const [session] = await tx.update(schema.consoleBrowserSessions).set({ revokedAt: new Date() })
      .where(and(eq(schema.consoleBrowserSessions.tokenHash, hash), isNull(schema.consoleBrowserSessions.revokedAt)))
      .returning();
    if (session) await tx.insert(schema.auditEvents).values({
      organizationId: session.organizationId, actorType: "user", actorId: session.userId,
      targetType: "user", targetId: session.userId, action: "auth.session.revoked",
      metadataJson: { provider: "oidc" },
    });
  });
}
