import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";

import type { ConsoleAuthState } from "@/lib/auth/session";
import { ConsoleApiError } from "@/server/console/api-error";
import { canAccessProject, type ProjectAccessWorkspace } from "@/server/console/project-access";
import { db, schema } from "@/server/db";
import type { PageVisibility } from "../pages";
import type { ConsoleWorkspace } from "../workspace";

export const PAGES_SESSION_COOKIE_NAME = "__Host-ravi_page_session";
export const PAGES_CLAIM_CODE_QUERY_PARAM = "code";
export const PAGES_AUTH_CLAIM_PATH = "/_ravi/auth/claim";

import { hostedPagesDomain } from "@/server/console/pages/hosted-domain";
import type { MemberRole } from "@/server/console/authorization";
import { withRole } from "@/server/console/authorization";
const DEFAULT_CLAIM_CODE_TTL_SECONDS = 60;
const MAX_CLAIM_CODE_TTL_SECONDS = 5 * 60;
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60;
const MAX_SESSION_TTL_SECONDS = 12 * 60 * 60;
const CAPTURE_SESSION_TTL_SECONDS = 2 * 60;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export type PagesAuthSite = {
  id: string;
  organizationId: string;
  projectId: string;
  defaultHostname: string;
  defaultVisibility: PageVisibility;
  status: "active" | "disabled" | "deleted";
};

type PagesAuthWorkspace = {
  mode: ConsoleWorkspace["mode"];
  user: { id: string };
  organization: { id: string };
  membership: { role: MemberRole };
};

export type PagesClaimCodeRecord = {
  id: string;
  codeHash: string;
  organizationId: string;
  projectId: string;
  siteId: string;
  routeId: string | null;
  artifactId: string | null;
  artifactVersionId: string | null;
  userId: string;
  returnUrl: string;
  requestedHost: string;
  requestedPath: string;
  /** Login lineage of the Console sign-in that asked for the code (`oidc-lineage.ts`); null outside OIDC. */
  lineageId?: string | null;
  status: "active" | "consumed" | "expired" | "revoked";
  expiresAt: Date;
  consumedAt: Date | null;
  consumedRequestId: string | null;
  metadataJson: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

export type PagesSessionRecord = {
  id: string;
  sessionTokenHash: string;
  organizationId: string;
  projectId: string | null;
  siteId: string;
  userId: string;
  status: "active" | "revoked" | "expired";
  issuedForHost: string;
  issuedFromClaimCodeId: string | null;
  lineageId?: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  lastRequestId: string | null;
  metadataJson: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

/** Whether a person outside the org was given access to the page at `path`. */
export type PagesGuestPathAccess = (input: { path: string; site: PagesAuthSite; userId: string }) => Promise<boolean>;

/** Whether a person outside the org was given access to this route of the site. */
export type PagesGuestRouteAccess = (input: { routeId: string; siteId: string; userId: string }) => Promise<boolean>;

type OrganizationMembershipRecord = {
  role: MemberRole;
  status: string;
};

type AuditInput = {
  action: string;
  actorId: string | null;
  actorType: "anonymous" | "user" | "system";
  metadataJson: Record<string, unknown>;
  organizationId?: string | null;
  projectId?: string | null;
  requestId?: string | null;
  targetId?: string | null;
  targetType: string;
};

type InsertClaimCodeInput = {
  codeHash: string;
  lineageId?: string | null;
  expiresAt: Date;
  metadataJson: Record<string, unknown>;
  organizationId: string;
  projectId: string;
  requestedHost: string;
  requestedPath: string;
  returnUrl: string;
  siteId: string;
  userId: string;
};

type InsertSessionInput = {
  expiresAt: Date;
  lineageId?: string | null;
  issuedForHost: string;
  issuedFromClaimCodeId: string | null;
  metadataJson?: Record<string, unknown>;
  organizationId: string;
  projectId: string;
  sessionTokenHash: string;
  siteId: string;
  userId: string;
};

export type PagesPrivateAuthRepository = {
  consumeClaimCode(input: {
    codeHash: string;
    host: string;
    now: Date;
    requestId: string;
  }): Promise<PagesClaimCodeRecord | null>;
  findOrganizationMembership(input: {
    organizationId: string;
    userId: string;
  }): Promise<OrganizationMembershipRecord | null>;
  findSessionByHash(sessionTokenHash: string): Promise<PagesSessionRecord | null>;
  findSiteByHost(host: string): Promise<PagesAuthSite | null>;
  insertAudit(input: AuditInput): Promise<void>;
  insertClaimCode(input: InsertClaimCodeInput): Promise<PagesClaimCodeRecord>;
  insertSession(input: InsertSessionInput): Promise<PagesSessionRecord>;
  markSessionExpired(sessionId: string, now: Date, requestId: string): Promise<void>;
  touchSession(sessionId: string, now: Date, requestId: string): Promise<void>;
};

type DbExecutor = Pick<typeof db, "insert" | "select" | "update">;

export function pagesPrivateAuthRepositoryForDb(database: DbExecutor = db): PagesPrivateAuthRepository {
  return {
    async consumeClaimCode(input) {
      const [claimCode] = await database
        .update(schema.pagesClaimCodes)
        .set({
          status: "consumed",
          consumedAt: input.now,
          consumedRequestId: input.requestId,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(schema.pagesClaimCodes.codeHash, input.codeHash),
            eq(schema.pagesClaimCodes.requestedHost, input.host),
            eq(schema.pagesClaimCodes.status, "active"),
            gt(schema.pagesClaimCodes.expiresAt, input.now),
          ),
        )
        .returning();

      return claimCode ?? null;
    },

    async findOrganizationMembership(input) {
      const [membership] = await database
        .select({
          roleId: schema.organizationMemberships.roleId,
          status: schema.organizationMemberships.status,
        })
        .from(schema.organizationMemberships)
        .where(
          and(
            eq(schema.organizationMemberships.organizationId, input.organizationId),
            eq(schema.organizationMemberships.userId, input.userId),
          ),
        )
        .limit(1);

      return membership ? withRole(membership, database) : null;
    },

    async findSessionByHash(sessionTokenHash) {
      const [session] = await database
        .select()
        .from(schema.pagesSessions)
        .where(eq(schema.pagesSessions.sessionTokenHash, sessionTokenHash))
        .limit(1);

      return session ?? null;
    },

    async findSiteByHost(host) {
      const hostedSlug = hostedSlugFromHost(host);
      const [site] = await database
        .select()
        .from(schema.pageSites)
        .where(
          and(
            hostedSlug ? eq(schema.pageSites.slug, hostedSlug) : eq(schema.pageSites.defaultHostname, host),
            eq(schema.pageSites.status, "active"),
          ),
        )
        .limit(1);

      if (site) return site;

      const [customHostnameSite] = await database
        .select({
          id: schema.pageSites.id,
          organizationId: schema.pageSites.organizationId,
          projectId: schema.pageSites.projectId,
          defaultHostname: schema.pageSites.defaultHostname,
          defaultVisibility: schema.pageSites.defaultVisibility,
          status: schema.pageSites.status,
        })
        .from(schema.pageDomainBindings)
        .innerJoin(schema.domainBindings, eq(schema.pageDomainBindings.domainBindingId, schema.domainBindings.id))
        .innerJoin(schema.pageSites, eq(schema.pageDomainBindings.pageSiteId, schema.pageSites.id))
        .where(
          and(
            eq(schema.pageDomainBindings.hostname, host),
            eq(schema.domainBindings.product, "pages"),
            eq(schema.domainBindings.status, "active"),
            eq(schema.pageSites.status, "active"),
          ),
        )
        .limit(1);

      return customHostnameSite ?? null;
    },

    async insertAudit(input) {
      await database.insert(schema.auditEvents).values({
        organizationId: input.organizationId ?? null,
        projectId: input.projectId ?? null,
        actorType: input.actorType,
        actorId: input.actorId,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        action: input.action,
        requestId: input.requestId ?? null,
        metadataJson: input.metadataJson,
      });
    },

    async insertClaimCode(input) {
      const [claimCode] = await database
        .insert(schema.pagesClaimCodes)
        .values({
          codeHash: input.codeHash,
          organizationId: input.organizationId,
          projectId: input.projectId,
          siteId: input.siteId,
          userId: input.userId,
          returnUrl: input.returnUrl,
          lineageId: input.lineageId ?? null,
          requestedHost: input.requestedHost,
          requestedPath: input.requestedPath,
          status: "active",
          expiresAt: input.expiresAt,
          metadataJson: input.metadataJson,
        })
        .returning();

      if (!claimCode) throw new Error("Failed to create Pages claim code.");
      return claimCode;
    },

    async insertSession(input) {
      const [session] = await database
        .insert(schema.pagesSessions)
        .values({
          sessionTokenHash: input.sessionTokenHash,
          organizationId: input.organizationId,
          projectId: input.projectId,
          siteId: input.siteId,
          userId: input.userId,
          status: "active",
          issuedForHost: input.issuedForHost,
          issuedFromClaimCodeId: input.issuedFromClaimCodeId,
          lineageId: input.lineageId ?? null,
          expiresAt: input.expiresAt,
          metadataJson: input.metadataJson ?? {},
        })
        .returning();

      if (!session) throw new Error("Failed to create Pages session.");
      return session;
    },

    async markSessionExpired(sessionId, now, requestId) {
      await database
        .update(schema.pagesSessions)
        .set({
          status: "expired",
          lastUsedAt: now,
          lastRequestId: requestId,
          updatedAt: now,
        })
        .where(eq(schema.pagesSessions.id, sessionId));
    },

    async touchSession(sessionId, now, requestId) {
      await database
        .update(schema.pagesSessions)
        .set({
          lastUsedAt: now,
          lastRequestId: requestId,
          updatedAt: now,
        })
        .where(eq(schema.pagesSessions.id, sessionId));
    },
  };
}

type MemberSignIn = "own" | "represented" | "unknown";

// Only the Console's authenticated server state can establish a direct member sign-in.
// No provider identifiers, claim payload or impersonator details travel to Pages.
function memberSignIn(auth: ConsoleAuthState | undefined, workspace: PagesAuthWorkspace): MemberSignIn {
  if (!auth || auth.mode !== workspace.mode) return "unknown";
  if (auth.initialAuth?.impersonator != null) return "represented";
  if (auth.mode === "workos" && auth.initialAuth?.user?.id?.trim() && auth.initialAuth.sessionId?.trim()) {
    return "own";
  }
  if (
    auth.mode === "oidc" &&
    auth.oidc?.emailVerified === true &&
    auth.oidc.issuer?.trim() &&
    auth.oidc.subject?.trim() &&
    auth.oidc.userId === workspace.user.id
  ) {
    return "own";
  }
  return "unknown";
}

function claimMemberSignIn(claim: PagesClaimCodeRecord): MemberSignIn {
  const { source, access, memberSignIn } = claim.metadataJson;
  if (source !== "pages.private_auth.start" || access !== undefined) return "unknown";
  return memberSignIn === "own" || memberSignIn === "represented" ? memberSignIn : "unknown";
}

/** Additional provenance check only. The caller must still verify the active session, site and member access. */
export function isOwnMemberPagesSession(session: PagesSessionRecord): boolean {
  return pagesSessionActorKind(session) === "human_viewer" && session.metadataJson.memberSignIn === "own";
}

export async function createPagesClaimCode({
  auth,
  canReadProject = canAccessProject,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  returnTo,
  workspace,
}: {
  auth?: ConsoleAuthState;
  canReadProject?: typeof canAccessProject;
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  returnTo: string;
  workspace: PagesAuthWorkspace;
}) {
  const target = await resolvePagesReturnTarget(returnTo, repository);
  if (!target) {
    await repository.insertAudit({
      actorId: workspace.user.id,
      actorType: actorTypeForWorkspace(workspace),
      action: "pages.private_auth.return_target_rejected",
      metadataJson: { requestId, returnTo: safeReturnToForAudit(returnTo) },
      organizationId: workspace.organization.id,
      requestId,
      targetType: "page_site",
    });
    throw new ConsoleApiError(400, { error: "invalid_return_to" });
  }

  const reason =
    target.site.organizationId !== workspace.organization.id
      ? "org_forbidden"
      : !(await canReadProject(workspace, target.site.projectId, "read"))
        ? "project_forbidden"
        : null;

  if (reason) {
    await repository.insertAudit({
      actorId: workspace.user.id,
      actorType: actorTypeForWorkspace(workspace),
      action: "pages.private_auth.denied",
      metadataJson: {
        host: target.host,
        path: target.url.pathname,
        reason,
        requestId,
      },
      organizationId: target.site.organizationId,
      projectId: target.site.projectId,
      requestId,
      targetId: target.site.id,
      targetType: "page_site",
    });
    throw new ConsoleApiError(403, { error: "pages_access_denied", reason });
  }

  return issuePagesClaimCode(repository, target, {
    actorId: workspace.user.id,
    actorType: actorTypeForWorkspace(workspace),
    memberSignIn: memberSignIn(auth, workspace),
    lineageId: auth?.oidc?.lineageId ?? null,
    requestId,
  });
}

/**
 * Sign-in for someone outside the site's organization who was given access
 * to the requested page (or the whole site). Members keep using
 * `createPagesClaimCode`; this path never admits on membership.
 */
export async function createPagesGuestClaimCode({
  canViewPath,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  returnTo,
  userId,
  lineageId = null,
}: {
  canViewPath: PagesGuestPathAccess;
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  returnTo: string;
  userId: string;
  lineageId?: string | null;
}) {
  const target = await resolvePagesReturnTarget(returnTo, repository);
  if (!target) throw new ConsoleApiError(400, { error: "invalid_return_to" });

  if (!(await canViewPath({ path: target.url.pathname, site: target.site, userId }))) {
    await repository.insertAudit({
      actorId: userId,
      actorType: "user",
      action: "pages.private_auth.denied",
      metadataJson: { host: target.host, path: target.url.pathname, reason: "no_access_grant", requestId },
      organizationId: target.site.organizationId,
      projectId: target.site.projectId,
      requestId,
      targetId: target.site.id,
      targetType: "page_site",
    });
    throw new ConsoleApiError(403, { error: "pages_access_denied", reason: "org_forbidden" });
  }

  return issuePagesClaimCode(repository, target, {
    access: "guest",
    memberSignIn: "unknown",
    actorId: userId,
    actorType: "user",
    lineageId,
    requestId,
  });
}

async function issuePagesClaimCode(
  repository: PagesPrivateAuthRepository,
  target: { host: string; site: PagesAuthSite; url: URL },
  input: { access?: "guest"; memberSignIn: MemberSignIn; actorId: string; actorType: "anonymous" | "user";
    lineageId?: string | null; requestId: string },
) {
  const { requestId } = input;
  const code = opaqueToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + claimCodeTtlSeconds() * 1000);
  const claimCode = await repository.insertClaimCode({
    codeHash: hashSecret("pages-claim-code", code),
    lineageId: input.lineageId ?? null,
    expiresAt,
    metadataJson: {
      requestId,
      source: "pages.private_auth.start",
      memberSignIn: input.memberSignIn,
      ...(input.access ? { access: input.access } : {}),
    },
    organizationId: target.site.organizationId,
    projectId: target.site.projectId,
    requestedHost: target.host,
    requestedPath: `${target.url.pathname}${target.url.search}`,
    returnUrl: target.url.toString(),
    siteId: target.site.id,
    userId: input.actorId,
  });

  await repository.insertAudit({
    actorId: input.actorId,
    actorType: input.actorType,
    action: "pages.claim_code.created",
    metadataJson: {
      ...(input.access ? { access: input.access } : {}),
      expiresAt: expiresAt.toISOString(),
      host: target.host,
      path: target.url.pathname,
      requestId,
    },
    organizationId: target.site.organizationId,
    projectId: target.site.projectId,
    requestId,
    targetId: claimCode.id,
    targetType: "pages_claim_code",
  });

  const claimUrl = new URL(`${target.url.protocol}//${target.url.host}${PAGES_AUTH_CLAIM_PATH}`);
  claimUrl.searchParams.set(PAGES_CLAIM_CODE_QUERY_PARAM, code);

  return {
    claimCodeId: claimCode.id,
    claimUrl: claimUrl.toString(),
    expiresAt,
  };
}

export async function resolvePagesReturnTargetForAuthStart({
  repository = pagesPrivateAuthRepositoryForDb(),
  returnTo,
}: {
  repository?: PagesPrivateAuthRepository;
  returnTo: string;
}) {
  const target = await resolvePagesReturnTarget(returnTo, repository);
  if (!target) return null;

  return {
    host: target.host,
    organizationId: target.site.organizationId,
    projectId: target.site.projectId,
    siteId: target.site.id,
  };
}

export async function consumePagesClaimCode({
  code,
  host,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
}: {
  code: string;
  host: string;
  repository?: PagesPrivateAuthRepository;
  requestId: string;
}) {
  const normalizedHost = normalizeHostname(host);
  if (!normalizedHost || !isOpaqueTokenShape(code)) {
    return null;
  }

  const now = new Date();
  const claimCode = await repository.consumeClaimCode({
    codeHash: hashSecret("pages-claim-code", code),
    host: normalizedHost,
    now,
    requestId,
  });
  if (!claimCode) return null;
  // The code inherits the sign-in's lineage: a revoked or unconfirmed one issues no Pages session, and in OIDC mode a code
  // with no lineage (issued before the lineage existed) issues none either.
  if ((await pagesLineageCutoff({ lineageId: claimCode.lineageId, personBound: true })) === null) {
    await repository.insertAudit({
      actorId: claimCode.userId, actorType: "user", action: "pages.claim_code.denied",
      metadataJson: { host: normalizedHost, reason: "lineage_refused", requestId },
      organizationId: claimCode.organizationId, projectId: claimCode.projectId, requestId,
      targetId: claimCode.id, targetType: "pages_claim_code",
    });
    return null;
  }

  const sessionToken = opaqueToken();
  const expiresAt = new Date(now.getTime() + sessionTtlSeconds() * 1000);
  const session = await repository.insertSession({
    expiresAt,
    issuedForHost: normalizedHost,
    issuedFromClaimCodeId: claimCode.id,
    lineageId: claimCode.lineageId ?? null,
    metadataJson: { memberSignIn: claimMemberSignIn(claimCode) },
    organizationId: claimCode.organizationId,
    projectId: claimCode.projectId,
    sessionTokenHash: hashSecret("pages-session", sessionToken),
    siteId: claimCode.siteId,
    userId: claimCode.userId,
  });

  await repository.insertAudit({
    actorId: claimCode.userId,
    actorType: "user",
    action: "pages.claim_code.consumed",
    metadataJson: {
      host: normalizedHost,
      requestId,
      sessionId: session.id,
    },
    organizationId: claimCode.organizationId,
    projectId: claimCode.projectId,
    requestId,
    targetId: claimCode.id,
    targetType: "pages_claim_code",
  });

  await repository.insertAudit({
    actorId: claimCode.userId,
    actorType: "user",
    action: "pages.session.created",
    metadataJson: {
      expiresAt: expiresAt.toISOString(),
      host: normalizedHost,
      requestId,
    },
    organizationId: claimCode.organizationId,
    projectId: claimCode.projectId,
    requestId,
    targetId: session.id,
    targetType: "pages_session",
  });

  return {
    expiresAt,
    returnTo: claimCode.returnUrl,
    sessionId: session.id,
    sessionToken,
  };
}

export async function verifyPagesSessionForSite({
  host,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  sessionToken,
  site,
}: {
  host?: string | null;
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  sessionToken: string | null | undefined;
  site: PagesAuthSite;
}): Promise<ProjectAccessWorkspace | null> {
  const active = await activePagesSessionForSite({ host, repository, requestId, sessionToken, site });
  if (!active) return null;
  const { now, normalizedHost, session } = active;

  const membership = await repository.findOrganizationMembership({
    organizationId: session.organizationId,
    userId: session.userId,
  });
  if (!membership || membership.status !== "active") {
    await auditPagesSessionAccess(repository, session, {
      action: "pages.private_route.denied",
      host: normalizedHost,
      reason: "membership_inactive",
      requestId,
      site,
    });
    return null;
  }

  const workspace = {
    user: { id: session.userId },
    organization: { id: session.organizationId },
    membership: { role: membership.role },
  };
  if (!(await canAccessProject(workspace, site.projectId, "read"))) {
    await auditPagesSessionAccess(repository, session, {
      action: "pages.private_route.denied",
      host: normalizedHost,
      reason: "project_forbidden",
      requestId,
      site,
    });
    return null;
  }

  await repository.touchSession(session.id, now, requestId);
  await auditPagesSessionAccess(repository, session, {
    action: "pages.private_route.allowed",
    host: normalizedHost,
    reason: "project_read_allowed",
    requestId,
    site,
  });
  return workspace;
}

/**
 * A session of someone outside the org, admitted only on a grant for this
 * route or the whole site. It never yields a workspace: guests get no Pages
 * bar, no Page Chat, no connectors and no live data.
 */
export async function verifyPagesGuestSessionForRoute({
  canViewRoute,
  host,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  routeId,
  sessionToken,
  site,
}: {
  canViewRoute: PagesGuestRouteAccess;
  host?: string | null;
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  routeId: string;
  sessionToken: string | null | undefined;
  site: PagesAuthSite;
}): Promise<boolean> {
  // Resolve checks the member path first, which already audits and expires
  // an invalid session; checking it again stays quiet.
  const active = await activePagesSessionForSite({ host, quiet: true, repository, requestId, sessionToken, site });
  if (!active) return false;
  const { now, normalizedHost, session } = active;
  if (pagesSessionActorKind(session) !== "human_viewer") return false;

  if (!(await canViewRoute({ routeId, siteId: site.id, userId: session.userId }))) {
    await auditPagesSessionAccess(repository, session, {
      action: "pages.private_route.denied",
      host: normalizedHost,
      reason: "no_access_grant",
      requestId,
      site,
    });
    return false;
  }

  await repository.touchSession(session.id, now, requestId);
  await auditPagesSessionAccess(repository, session, {
    action: "pages.private_route.allowed",
    host: normalizedHost,
    reason: "access_grant_allowed",
    requestId,
    site,
  });
  return true;
}

/**
 * The person behind an active `human_viewer` session for this site, for the
 * guest paths that are not about one served route (Page Chat and its
 * `ravi.knowledge.search` built-in). Same session checks as
 * `verifyPagesGuestSessionForRoute`, minus the route grant, which each caller
 * checks for the routes it serves. It never builds a workspace or a role.
 */
export async function resolvePagesGuestViewer({
  host,
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  sessionToken,
  site,
}: {
  host?: string | null;
  site: PagesAuthSite;
  sessionToken: string | null | undefined;
  requestId: string;
  repository?: PagesPrivateAuthRepository;
}): Promise<{ userId: string; sessionId: string } | null> {
  // The member check runs first and already audits an invalid session.
  const active = await activePagesSessionForSite({ host, quiet: true, repository, requestId, sessionToken, site });
  if (!active) return null;
  if (pagesSessionActorKind(active.session) !== "human_viewer") return null;
  return { userId: active.session.userId, sessionId: active.session.id };
}

async function activePagesSessionForSite({
  host,
  quiet = false,
  repository,
  requestId,
  sessionToken,
  site,
}: {
  host?: string | null;
  quiet?: boolean;
  repository: PagesPrivateAuthRepository;
  requestId: string;
  sessionToken: string | null | undefined;
  site: PagesAuthSite;
}): Promise<{ normalizedHost: string; now: Date; session: PagesSessionRecord } | null> {
  if (!sessionToken || !isOpaqueTokenShape(sessionToken)) return null;

  const session = await repository.findSessionByHash(hashSecret("pages-session", sessionToken));
  if (!session) return null;

  const normalizedHost = normalizeHostname(host ?? site.defaultHostname);
  const now = new Date();
  if (
    !normalizedHost ||
    session.status !== "active" ||
    session.revokedAt ||
    session.organizationId !== site.organizationId ||
    session.projectId !== site.projectId ||
    session.siteId !== site.id ||
    session.issuedForHost !== normalizedHost
  ) {
    if (quiet) return null;
    await auditPagesSessionAccess(repository, session, {
      action: "pages.private_route.denied",
      host: normalizedHost ?? host ?? site.defaultHostname,
      reason: "session_scope_invalid",
      requestId,
      site,
    });
    return null;
  }

  if (session.expiresAt.getTime() <= now.getTime()) {
    if (quiet) return null;
    await repository.markSessionExpired(session.id, now, requestId);
    await auditPagesSessionAccess(repository, session, {
      action: "pages.session.expired",
      host: normalizedHost,
      reason: "session_expired",
      requestId,
      site,
    });
    return null;
  }

  if ((await pagesSessionLineageCutoff(session)) === null) {
    if (quiet) return null;
    await auditPagesSessionAccess(repository, session, {
      action: "pages.private_route.denied",
      host: normalizedHost,
      reason: "lineage_refused",
      requestId,
      site,
    });
    return null;
  }

  return { normalizedHost, now, session };
}

/**
 * A Pages credential of an OIDC sign-in is accepted only while its login lineage is (`oidc-lineage.ts`). In OIDC mode a
 * person's credential without a lineage is refused: no session predating the lineage keeps working. Returns the last
 * instant (epoch ms) the credential may be accepted at, `Infinity` when no lineage applies (a capture session, or a mode
 * without OIDC), or null when it is refused. `renew: "background"` never waits for the IdP: it reads the stored deadline
 * and, inside the refresh window, starts the renewal without awaiting it (a Salas room check must answer within its lease).
 */
let lineageCutoffOverride: ((lineageId: string) => Promise<number | null>) | undefined;
/** Tests without a database stand in for the lineage read of a credential that has one. */
export function setPagesLineageCutoffForTests(override: ((lineageId: string) => Promise<number | null>) | undefined) {
  lineageCutoffOverride = override;
}

async function pagesLineageCutoff(input: { lineageId?: string | null; personBound: boolean; renew?: "await" | "background" }):
  Promise<number | null> {
  const { getOidcConfig, oidcModeEnabled } = await import("@/lib/auth/oidc-config");
  if (!input.lineageId) return input.personBound && oidcModeEnabled() ? null : Number.POSITIVE_INFINITY;
  if (lineageCutoffOverride) return lineageCutoffOverride(input.lineageId);
  const lineage = await import("@/lib/auth/oidc-lineage");
  try {
    if (input.renew !== "background") return (await lineage.confirmLoginLineage(input.lineageId, getOidcConfig())).getTime();
    const deadline = await lineage.readUsableLineageDeadline(input.lineageId);
    if (deadline.getTime() - Date.now() < lineage.LINEAGE_REFRESH_WINDOW_SECONDS * 1000) {
      const lineageId = input.lineageId;
      void lineage.confirmLoginLineage(lineageId, getOidcConfig()).catch(() => undefined);
    }
    return deadline.getTime();
  } catch (error) {
    if (error instanceof lineage.OidcLineageRefusedError) return null;
    throw error;
  }
}

/**
 * `pagesLineageCutoff` for a stored Pages session: every use of it (route, Salas, Page Chat turn) asks this. A Salas room
 * check passes `renew: "background"`, so a slow IdP never outlasts its lease; the next check reads the renewed deadline.
 */
export function pagesSessionLineageCutoff(
  session: Pick<PagesSessionRecord, "lineageId" | "issuedFromClaimCodeId" | "metadataJson">,
  options: { renew?: "await" | "background" } = {},
) {
  return pagesLineageCutoff({ lineageId: session.lineageId, personBound: pagesSessionActorKind(session) === "human_viewer",
    renew: options.renew });
}

export async function findPagesSessionByToken({
  repository = pagesPrivateAuthRepositoryForDb(),
  sessionToken,
}: {
  repository?: PagesPrivateAuthRepository;
  sessionToken: string;
}): Promise<PagesSessionRecord | null> {
  if (!sessionToken || !isOpaqueTokenShape(sessionToken)) return null;
  return repository.findSessionByHash(hashSecret("pages-session", sessionToken));
}

export function pagesSessionActorKind(
  session: Pick<PagesSessionRecord, "issuedFromClaimCodeId" | "metadataJson">,
) {
  const source = session.metadataJson.source;
  if (source === "pages.capture") return "capture" as const;
  if (typeof source === "string" && source.length > 0) return "unscoped" as const;
  if (session.issuedFromClaimCodeId) return "human_viewer" as const;
  return "unscoped" as const;
}

export async function createPagesCaptureSession({
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  site,
  userId,
}: {
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  site: PagesAuthSite;
  userId: string;
}) {
  const now = new Date();
  const sessionToken = opaqueToken();
  const expiresAt = new Date(now.getTime() + CAPTURE_SESSION_TTL_SECONDS * 1000);
  const session = await repository.insertSession({
    expiresAt,
    issuedForHost: site.defaultHostname,
    issuedFromClaimCodeId: null,
    metadataJson: { requestId, source: "pages.capture" },
    organizationId: site.organizationId,
    projectId: site.projectId,
    sessionTokenHash: hashSecret("pages-session", sessionToken),
    siteId: site.id,
    userId,
  });

  await repository.insertAudit({
    actorId: userId,
    actorType: "user",
    action: "pages.capture_session.created",
    metadataJson: {
      expiresAt: expiresAt.toISOString(),
      host: site.defaultHostname,
      requestId,
    },
    organizationId: site.organizationId,
    projectId: site.projectId,
    requestId,
    targetId: session.id,
    targetType: "pages_session",
  });

  return { expiresAt, sessionId: session.id, sessionToken };
}

export async function expirePagesCaptureSession({
  repository = pagesPrivateAuthRepositoryForDb(),
  requestId,
  sessionId,
}: {
  repository?: PagesPrivateAuthRepository;
  requestId: string;
  sessionId: string;
}) {
  await repository.markSessionExpired(sessionId, new Date(), requestId);
}

export function pagesSessionCookie(sessionToken: string, expiresAt: Date) {
  const maxAgeSeconds = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  return `${PAGES_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearPagesSessionCookies() {
  return [`${PAGES_SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`];
}

export function getPagesControlToken() {
  return process.env.RAVI_PAGES_CONTROL_TOKEN?.trim() || null;
}

export function isPagesControlRequestAuthorized(request: Request, expectedToken = getPagesControlToken()) {
  const token = expectedToken?.trim();
  if (!token) return false;

  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  const bearerToken = match?.[1]?.trim();
  if (!bearerToken) return false;

  return bearerToken.length === token.length && timingSafeStringEqual(bearerToken, token);
}

export function normalizeHostname(host: string): string | null {
  if (typeof host !== "string") return null;

  const withoutPort = host.trim().toLowerCase().replace(/\.$/, "").replace(/:\d+$/, "");
  if (!withoutPort || withoutPort.includes("/") || withoutPort.includes("@")) return null;

  return withoutPort;
}

async function resolvePagesReturnTarget(returnTo: string, repository: PagesPrivateAuthRepository) {
  let url: URL;

  try {
    url = new URL(returnTo);
  } catch {
    return null;
  }

  const host = normalizeHostname(url.hostname);
  if (!host || url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname === PAGES_AUTH_CLAIM_PATH || url.pathname.startsWith(`${PAGES_AUTH_CLAIM_PATH}/`)) return null;
  if (url.searchParams.has(PAGES_CLAIM_CODE_QUERY_PARAM)) return null;

  const site = await repository.findSiteByHost(host);
  if (!site || site.status !== "active") return null;

  return { host, site, url };
}

function hostedSlugFromHost(host: string) {
  const domain = hostedPagesDomain();
  const suffix = `.${domain}`;
  if (!host.endsWith(suffix) || host === domain) return null;

  const slug = host.slice(0, -suffix.length);
  return slug && !slug.includes(".") ? slug : null;
}

function hashSecret(kind: string, rawValue: string) {
  const secret = pagesAuthSecret();
  return createHmac("sha256", secret).update(kind).update(":").update(rawValue).digest("hex");
}

function pagesAuthSecret() {
  const value = process.env.RAVI_PAGES_AUTH_SESSION_SECRET ?? process.env.RAVI_PAGES_AUTH_TOKEN_SECRET;
  if (!value || value.length < 32) {
    throw new ConsoleApiError(503, { error: "pages_auth_not_configured" });
  }
  return value;
}

function claimCodeTtlSeconds() {
  return boundedSeconds(process.env.RAVI_PAGES_CLAIM_CODE_TTL_SECONDS, DEFAULT_CLAIM_CODE_TTL_SECONDS, {
    min: 10,
    max: MAX_CLAIM_CODE_TTL_SECONDS,
  });
}

function sessionTtlSeconds() {
  return boundedSeconds(process.env.RAVI_PAGES_SESSION_TTL_SECONDS, DEFAULT_SESSION_TTL_SECONDS, {
    min: 60,
    max: MAX_SESSION_TTL_SECONDS,
  });
}

function boundedSeconds(value: string | undefined, fallback: number, bounds: { min: number; max: number }) {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, parsed));
}

function opaqueToken() {
  return randomBytes(32).toString("base64url");
}

function isOpaqueTokenShape(token: string) {
  return OPAQUE_TOKEN_PATTERN.test(token);
}

async function auditPagesSessionAccess(
  repository: PagesPrivateAuthRepository,
  session: PagesSessionRecord,
  input: {
    action: string;
    host: string;
    reason: string;
    requestId: string;
    site: PagesAuthSite;
  },
) {
  await repository.insertAudit({
    actorId: session.userId,
    actorType: "user",
    action: input.action,
    metadataJson: {
      host: input.host,
      reason: input.reason,
      requestId: input.requestId,
      siteId: input.site.id,
    },
    organizationId: session.organizationId,
    projectId: session.projectId ?? input.site.projectId,
    requestId: input.requestId,
    targetId: session.id,
    targetType: "pages_session",
  });
}

function actorTypeForWorkspace(workspace: Pick<PagesAuthWorkspace, "mode">) {
  return workspace.mode === "anonymous" ? "anonymous" : "user";
}

function safeReturnToForAudit(returnTo: string) {
  try {
    const url = new URL(returnTo);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "invalid";
  }
}

function timingSafeStringEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
