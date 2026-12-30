import { getOidcConfig, oidcModeEnabled } from "@/lib/auth/oidc-config";
import { confirmLoginLineage, OidcLineageRefusedError, readUsableLineageDeadline } from "@/lib/auth/oidc-lineage";
import { and, eq, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  findActiveWorkspaceForProviderOrganization,
  ConsoleMembershipRemovedError,
  syncConsoleIdentity,
  syncConsoleUserIdentity,
  type ConsoleIdentity,
} from "@/server/console/workspace";
import {
  workosOrganizationRoleDeniedMessage,
  type WorkosOrganizationAccessDiagnostics,
} from "@/server/console/workos-role";
import { withRole } from "@/server/console/authorization/roles";
import { db, schema } from "@/server/db";

import {
  resolveCliActor,
  type CliActorDelegation,
  type CliActorDeps,
  type CliRequestAccess,
} from "./actor";
import { DEFAULT_CLI_SCOPES } from "./config";
import {
  consumeCliDeviceAuthorization,
  resolveApprovedCliDeviceAuthorizationForExchange,
} from "./device-auth";
import { CliApiError, cliApiError } from "./errors";
import { refreshInstallationCredential } from "./installation-auth";
import type { InstallationCredentialResponse } from "./installations";
import {
  assertCliRecordsActive,
  cliCredentialResponse,
  cliMeResponse,
  type CliAuthRecords,
  type CliCredentialResponse,
  type CliMeResponse,
} from "./state";
import {
  generateCliCredentials,
  getCliAccessTokenSecret,
  hashMachineFingerprint,
  hashToken,
  signCliAccessToken,
  verifyCliAccessToken,
} from "./tokens";
import { validateWorkosCliToken } from "./workos";

const exchangeBodySchema = z.object({
  workosAccessToken: z.string().min(1).optional(),
  providerAccessToken: z.string().min(1).optional(),
  accessToken: z.string().min(1).optional(),
  deviceCode: z.string().min(1).optional(),
  installationId: z.string().min(1).optional(),
  installation: z
    .object({
      name: z.string().optional(),
      hostname: z.string().optional(),
      platform: z.string().optional(),
      machineFingerprint: z.string().optional(),
      machineFingerprintHash: z.string().optional(),
      raviVersion: z.string().optional(),
    })
    .optional(),
});

const refreshBodySchema = z.object({
  refreshToken: z.string().min(1),
});

const CLI_REFRESH_REUSE_RACE_GRACE_MS = 2 * 60 * 1000;
const CLI_REFRESH_REUSE_RACE_MESSAGE =
  "CLI credentials were already refreshed by another local process. Retry with the latest stored credentials.";

export type CliAuthContext = CliAuthRecords & {
  accessTokenJti: string;
  /**
   * Set when the request named the turn's author (`x-ravi-actor-contact`) and
   * Console resolved that person: `user` and `membership` are then theirs
   * (role capped to the executor's), and this keeps the `ravi login` owner.
   */
  delegation?: CliActorDelegation | null;
};

export type CliAuthOptions = {
  touch?: boolean;
  /**
   * `contact` (default): act as the person `x-ravi-actor-contact` names, when
   * their binding allows it. `executor`: always the `ravi login` session user,
   * for installation plumbing and routes with their own actor model.
   */
  actor?: "contact" | "executor";
  /**
   * Replaces the method test for the delegated actor: a POST that only reads
   * (a query) passes `read`, so it is treated as a read (no delegation audit).
   */
  access?: CliRequestAccess;
  actorDeps?: CliActorDeps;
};

export async function exchangeCliAuth(input: {
  body: unknown;
  requestId: string;
  userAgent?: string | null;
  /** Total time for this request, below the CLI's 30 s client deadline. Tests shorten it. */
  budgetMs?: number;
}): Promise<CliCredentialResponse> {
  // One deadline from the request's entry bounds every wait: the lookups, the IdP and the commit.
  const deadline = new CliDeadline(input.budgetMs ?? CLI_LINEAGE_BUDGET_MS);
  const parsed = parseExchangeBody(input.body);

  // Reads and an idempotent identity sync only; the approval is consumed in the bounded transaction below.
  const resolved = await deadline.run(resolveExchangeWorkspace(parsed, input.requestId));
  const workspace = resolved.workspace;
  const secret = getCliAccessTokenSecret();
  if (!secret) {
    throw cliApiError(503, "SERVER_UNAVAILABLE", "CLI token issuer is not configured.");
  }

  const scopes = [...resolved.scopes];
  // A CLI session approved from an OIDC sign-in inherits that sign-in's lineage and never outlives its deadline.
  await refuseCliWithoutLineage(deadline, resolved.lineageId, input.requestId, "cli.auth.exchange.denied");
  const lineageDeadline = resolved.lineageId
    ? await confirmCliLineage(resolved.lineageId, deadline, input.requestId, "cli.auth.exchange.denied")
    : null;
  const now = new Date();
  const sessionId = randomUUID();

  // The approval is consumed and the session issued only while the answer can still reach the CLI in time.
  const result = await beforeCliDeadline(deadline, async (tx) => {
    if (resolved.deviceAuthorizationId) {
      await consumeCliDeviceAuthorization({
        tx,
        authorizationId: resolved.deviceAuthorizationId,
        now,
      });
    }

    const { installation, installationAction } = await upsertLocalInstallation({
      tx,
      input: parsed.installation,
      organizationId: workspace.organization.id,
      userId: workspace.user.id,
      scopes,
      userAgent: input.userAgent,
      now,
    });

    const credentials = await generateCliCredentials({
      secret,
      sessionId,
      localInstallationId: installation.id,
      organizationId: workspace.organization.id,
      userId: workspace.user.id,
      scopes,
      now,
      notAfter: lineageDeadline,
    });

    const [session] = await tx
      .insert(schema.cliSessions)
      .values({
        id: sessionId,
        lineageId: resolved.lineageId,
        localInstallationId: installation.id,
        organizationId: workspace.organization.id,
        userId: workspace.user.id,
        refreshTokenHash: credentials.refreshTokenHash,
        accessTokenJti: credentials.accessTokenJti,
        scopesJson: scopes,
        status: "active",
        expiresAt: credentials.refreshTokenExpiresAt,
        lastUsedAt: now,
      })
      .returning();

    if (!session) throw new Error("Failed to create CLI session.");

    if (installationAction) {
      await tx.insert(schema.auditEvents).values({
        organizationId: workspace.organization.id,
        actorType: "cli",
        actorId: workspace.user.id,
        targetType: "local_installation",
        targetId: installation.id,
        action: installationAction,
        requestId: input.requestId,
        metadataJson: {
          localInstallationId: installation.id,
          source: "cli-auth",
        },
      });
    }

    await tx.insert(schema.auditEvents).values({
      organizationId: workspace.organization.id,
      actorType: "cli",
      actorId: workspace.user.id,
      targetType: "cli_session",
      targetId: session.id,
      action: "cli_session.created",
      requestId: input.requestId,
      metadataJson: {
        ...(resolved.deviceAuthorizationId
          ? { cliDeviceAuthorizationId: resolved.deviceAuthorizationId }
          : {}),
        localInstallationId: installation.id,
        scopes,
        source: "cli-auth",
      },
    });

    return {
      credentials,
      records: await recordsFromJoined(
        {
          user: workspace.user,
          organization: workspace.organization,
          membership: workspace.membership,
          localInstallation: installation,
          cliSession: {
            ...session,
            subjectType: "user" as const,
          },
        },
        tx,
      ),
    };
  });

  return cliCredentialResponse(result.records, result.credentials);
}

export async function refreshCliAuth(input: {
  body: unknown;
  requestId: string;
  /** Total time for this request, below the CLI's 30 s client deadline. Tests shorten it. */
  budgetMs?: number;
}): Promise<CliCredentialResponse | InstallationCredentialResponse> {
  // One deadline from the request's entry bounds every wait of a person's refresh: the lookups, the IdP, the commit and
  // the conflict and refusal paths. A read past it answers 503 with nothing written; a write whose outcome is already
  // decided (an audit, a revocation) is waited for until the deadline and then left to finish.
  const deadline = new CliDeadline(input.budgetMs ?? CLI_LINEAGE_BUDGET_MS);
  const { refreshToken } = parseRefreshBody(input.body);
  const refreshTokenHash = hashToken(refreshToken);
  const now = new Date();

  // An installation session has no person and no membership; it rotates on its own path, outside this deadline. Which
  // kind of session the token belongs to is read first, inside it, so a person's refresh never waits for that path.
  if ((await deadline.run(findRefreshSubjectType(refreshTokenHash))) === "installation") {
    const installationCredential = await refreshInstallationCredential({
      refreshToken,
      requestId: input.requestId,
      now,
    });
    if (installationCredential) return installationCredential;
  }

  const row = await deadline.run(findSessionByRefreshTokenHash(refreshTokenHash));

  if (!row) {
    await deadline.settle(auditCliDenial({
      action: "cli.auth.refresh.denied",
      requestId: input.requestId,
      reason: "invalid_refresh_token",
    }));
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  const reused = row.cliSession.previousRefreshTokenHash === refreshTokenHash;
  const records = await deadline.run(recordsFromJoined(row));

  if (reused) {
    if (isRefreshReuseRace(row.cliSession.updatedAt, now)) {
      await deadline.settle(auditCliEvent({
        records,
        action: "cli_session.refresh_reuse_race_ignored",
        requestId: input.requestId,
        metadata: { reason: "refresh_token_recently_rotated" },
      }));
      throw cliApiError(409, "AUTH_PENDING", CLI_REFRESH_REUSE_RACE_MESSAGE);
    }

    await deadline.settle(db.update(schema.cliSessions).set({ status: "revoked", revokedAt: now, updatedAt: now })
      .where(eq(schema.cliSessions.id, row.cliSession.id)));
    await deadline.settle(auditCliEvent({
      records,
      action: "cli_session.refresh_reuse_detected",
      requestId: input.requestId,
      metadata: { reason: "refresh_token_reuse" },
    }));
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  await assertActiveAndAudit(records, input.requestId, "cli.auth.refresh.denied", now, deadline);
  await refuseCliWithoutLineage(deadline, row.cliSession.lineageId, input.requestId, "cli.auth.refresh.denied",
    row.user.id, row.cliSession.id);
  const lineageDeadline = row.cliSession.lineageId
    ? await confirmCliLineage(row.cliSession.lineageId, deadline, input.requestId, "cli.auth.refresh.denied", row.user.id,
      row.cliSession.id)
    : null;
  // The rotation is stamped after the lineage check (which may wait for the IdP): a concurrent refresh of the same
  // token is then compared with a time no older than its own.
  const rotatedAt = new Date();

  const secret = getCliAccessTokenSecret();
  if (!secret) {
    throw cliApiError(503, "SERVER_UNAVAILABLE", "CLI token issuer is not configured.");
  }

  const refresh = await generateCliCredentials({
    secret,
    sessionId: row.cliSession.id,
    localInstallationId: row.localInstallation.id,
    organizationId: row.organization.id,
    userId: row.user.id,
    scopes: row.cliSession.scopesJson,
    now: rotatedAt,
    notAfter: lineageDeadline,
  });

  // The rotation commits only while the answer can still reach the CLI in time; otherwise the CLI gets 503 with its
  // refresh token unrotated. Everything the response needs is read in the same transaction.
  const rotated = await beforeCliDeadline(deadline, async (tx) => {
    // Same lock order as revoking an installation (installation, then session): no deadlock with a revocation.
    await tx.execute(sql`select 1 from ${schema.localInstallations} where ${schema.localInstallations.id} = ${row.localInstallation.id} for update`);
    const [session] = await tx
      .update(schema.cliSessions)
      .set({
        refreshTokenHash: refresh.refreshTokenHash,
        previousRefreshTokenHash: row.cliSession.refreshTokenHash,
        accessTokenJti: refresh.accessTokenJti,
        expiresAt: refresh.refreshTokenExpiresAt,
        lastUsedAt: rotatedAt,
        updatedAt: rotatedAt,
      })
      .where(
        and(
          eq(schema.cliSessions.id, row.cliSession.id),
          eq(schema.cliSessions.refreshTokenHash, refreshTokenHash),
          eq(schema.cliSessions.status, "active"),
        ),
      )
      .returning();
    if (!session) return null;
    await tx
      .update(schema.localInstallations)
      .set({ lastSeenAt: now, updatedAt: now })
      .where(eq(schema.localInstallations.id, row.localInstallation.id));
    const refreshedRecords = await recordsFromJoined({
      ...row,
      cliSession: session,
      localInstallation: { ...row.localInstallation, lastSeenAt: now },
    }, tx);
    await auditCliEvent({
      records: refreshedRecords,
      action: "cli_session.refreshed",
      requestId: input.requestId,
      metadata: { source: "cli-auth" },
      executor: tx,
    });
    return refreshedRecords;
  });

  if (!rotated) {
    // Another request rotated or revoked this session first; this one wrote nothing.
    const latest = await deadline.run(findSessionByRefreshTokenHash(refreshTokenHash));
    if (
      latest?.cliSession.id === row.cliSession.id &&
      latest.cliSession.status === "active" &&
      latest.cliSession.previousRefreshTokenHash === refreshTokenHash &&
      isRefreshReuseRace(latest.cliSession.updatedAt, new Date())
    ) {
      const latestRecords = await deadline.run(recordsFromJoined(latest));
      await deadline.settle(auditCliEvent({
        records: latestRecords,
        action: "cli_session.refresh_reuse_race_ignored",
        requestId: input.requestId,
        metadata: { reason: "refresh_token_race" },
      }));
      throw cliApiError(409, "AUTH_PENDING", CLI_REFRESH_REUSE_RACE_MESSAGE);
    }

    await deadline.settle(db
      .update(schema.cliSessions)
      .set({ status: "revoked", revokedAt: now, updatedAt: now })
      .where(eq(schema.cliSessions.id, row.cliSession.id)));
    await deadline.settle(auditCliEvent({
      records,
      action: "cli_session.refresh_reuse_detected",
      requestId: input.requestId,
      metadata: { reason: "refresh_token_race_or_reuse" },
    }));
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  return cliCredentialResponse(rotated, refresh);
}

export async function logoutCliAuth(input: {
  request: Request;
  requestId: string;
}): Promise<{ ok: true }> {
  const context = await authenticateCliRequest(input.request, input.requestId, { actor: "executor" });
  const now = new Date();

  await db
    .update(schema.cliSessions)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(eq(schema.cliSessions.id, context.cliSession.id));

  await auditCliEvent({
    records: context,
    action: "cli_session.revoked",
    requestId: input.requestId,
    metadata: { source: "cli-logout" },
  });

  return { ok: true };
}

export async function getCliMe(input: {
  request: Request;
  requestId: string;
}): Promise<CliMeResponse> {
  const context = await authenticateCliRequest(input.request, input.requestId, { actor: "executor" });
  return cliMeResponse(context);
}

export async function authenticateCliRequest(
  request: Request,
  requestId: string,
  options: CliAuthOptions = {},
): Promise<CliAuthContext> {
  const bearerToken = bearerTokenFromRequest(request);
  if (!bearerToken) {
    throw cliApiError(401, "AUTH_REQUIRED");
  }

  const secret = getCliAccessTokenSecret();
  if (!secret) {
    throw cliApiError(503, "SERVER_UNAVAILABLE", "CLI token issuer is not configured.");
  }

  let claims: Awaited<ReturnType<typeof verifyCliAccessToken>>;
  try {
    claims = await verifyCliAccessToken(bearerToken, secret);
  } catch {
    await auditCliDenial({
      action: "cli.auth.access.denied",
      requestId,
      reason: "invalid_access_token",
    });
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  // Installation credentials are not people: they authenticate only the
  // `console/installations` routes, which verify their own subject below.
  if (claims.subjectType !== "user" || !claims.userId) {
    await auditCliDenial({
      action: "cli.auth.access.denied",
      requestId,
      reason: "installation_subject_on_user_route",
      actorId: claims.localInstallationId,
      targetId: claims.sessionId,
    });
    throw cliApiError(401, "AUTH_REQUIRED");
  }

  const row = await findSessionByAccessClaims(claims);
  if (!row) {
    await auditCliDenial({
      action: "cli.auth.access.denied",
      requestId,
      reason: "session_not_found",
      actorId: claims.userId,
      targetId: claims.sessionId,
    });
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  const records = await recordsFromJoined(row);
  await assertActiveAndAudit(records, requestId, "cli.auth.access.denied");
  // Per request the lineage is read, never refreshed at the IdP: the access token already ends at its deadline.
  await refuseCliWithoutLineage(null, row.cliSession.lineageId, requestId, "cli.auth.access.denied", claims.userId,
    claims.sessionId);
  if (row.cliSession.lineageId) {
    try { await readUsableLineageDeadline(row.cliSession.lineageId); } catch (error) {
      if (!(error instanceof OidcLineageRefusedError)) throw error;
      await auditCliDenial({ action: "cli.auth.access.denied", requestId, reason: `lineage_${error.reason}`,
        actorId: claims.userId, targetId: claims.sessionId });
      throw cliApiError(401, "AUTH_EXPIRED", CLI_LINEAGE_REFUSED_MESSAGE);
    }
  }

  if (options.touch === false) {
    return withCliActor({ ...records, accessTokenJti: claims.jti }, request, requestId, options);
  }

  const now = new Date();
  await db.update(schema.cliSessions).set({ lastUsedAt: now, updatedAt: now }).where(eq(schema.cliSessions.id, records.cliSession.id));
  await db.update(schema.localInstallations).set({ lastSeenAt: now, updatedAt: now }).where(eq(schema.localInstallations.id, records.localInstallation.id));
  return withCliActor(
    {
      ...records,
      cliSession: {
        ...records.cliSession,
        lastUsedAt: now,
      },
      localInstallation: {
        ...records.localInstallation,
        lastSeenAt: now,
      },
      accessTokenJti: claims.jti,
    },
    request,
    requestId,
    options,
  );
}

/** The session as the person of the turn (see `./actor.ts`), unless the route asks for the executor. */
async function withCliActor(
  context: CliAuthContext,
  request: Request,
  requestId: string,
  options: CliAuthOptions,
): Promise<CliAuthContext> {
  if (options.actor === "executor") return { ...context, delegation: null };
  return resolveCliActor(context, request, requestId, options.actorDeps, {
    access: options.access,
  });
}

function parseExchangeBody(body: unknown) {
  const result = exchangeBodySchema.safeParse(body);
  if (!result.success) {
    throw cliApiError(400, "PAYLOAD_INVALID");
  }

  const workosAccessToken =
    result.data.workosAccessToken ??
    result.data.providerAccessToken ??
    result.data.accessToken;
  const deviceCode = cleanText(result.data.deviceCode, 512);
  if (!workosAccessToken && !deviceCode) {
    throw cliApiError(400, "PAYLOAD_INVALID");
  }

  return {
    workosAccessToken: cleanText(workosAccessToken, 8192),
    deviceCode,
    installation: {
      name: cleanText(result.data.installation?.name, 120),
      hostname: cleanText(result.data.installation?.hostname, 120),
      platform: cleanText(result.data.installation?.platform, 80),
      machineFingerprint: cleanText(
        result.data.installation?.machineFingerprint ?? result.data.installation?.machineFingerprintHash,
        512,
      ),
      raviVersion: cleanText(result.data.installation?.raviVersion, 80),
    },
  };
}

async function resolveExchangeWorkspace(
  parsed: ReturnType<typeof parseExchangeBody>,
  requestId: string,
): Promise<{
  deviceAuthorizationId: string | null;
  lineageId: string | null;
  scopes: string[];
  workspace: {
    user: typeof schema.users.$inferSelect;
    organization: typeof schema.organizations.$inferSelect;
    membership: typeof schema.organizationMemberships.$inferSelect;
  };
}> {
  if (parsed.deviceCode) {
    const resolved = await resolveApprovedCliDeviceAuthorizationForExchange({
      deviceCode: parsed.deviceCode,
      requestId,
    });
    return {
      deviceAuthorizationId: resolved.authorization.id,
      lineageId: resolved.authorization.lineageId ?? null,
      scopes: resolved.scopes,
      workspace: {
        user: resolved.user,
        organization: resolved.organization,
        membership: resolved.membership,
      },
    };
  }

  if (!parsed.workosAccessToken) {
    throw cliApiError(400, "PAYLOAD_INVALID");
  }

  let workosIdentity: Awaited<ReturnType<typeof validateWorkosCliToken>>;
  try {
    workosIdentity = await validateWorkosCliToken(parsed.workosAccessToken);
  } catch (error) {
    if (error instanceof CliApiError) {
      await auditCliDenial({
        action: "cli.auth.exchange.denied",
        requestId,
        reason: error.code,
      });
    }
    throw error;
  }

  return {
    deviceAuthorizationId: null,
    lineageId: null,
    scopes: [...DEFAULT_CLI_SCOPES],
    workspace: await resolveCliExchangeWorkspace({
      identity: workosIdentity.identity,
      organizationRoleMapped: workosIdentity.organizationRoleMapped,
      diagnostics: workosIdentity.diagnostics,
    }),
  };
}

function parseRefreshBody(body: unknown) {
  const result = refreshBodySchema.safeParse(body);
  if (!result.success) {
    throw cliApiError(400, "PAYLOAD_INVALID");
  }
  return result.data;
}

/** Exported for the database tests of the sign-in; the route reaches it through exchangeCliAuth. */
export async function resolveCliExchangeWorkspace(input: {
  identity: ConsoleIdentity;
  organizationRoleMapped: boolean;
  diagnostics: WorkosOrganizationAccessDiagnostics;
}) {
  const user = await syncConsoleUserIdentity(input.identity);

  if (input.identity.providerOrganizationId) {
    const existing = await findActiveWorkspaceForProviderOrganization({
      provider: input.identity.provider,
      providerOrganizationId: input.identity.providerOrganizationId,
      userId: user.id,
    });
    if (existing) {
      if (!input.organizationRoleMapped) {
        console.info("WorkOS CLI org access resolved from Ravi membership", {
          ...input.diagnostics,
          resolution: "existing_ravi_membership",
        });
      }
      return { user, organization: existing.organization, membership: existing.membership };
    }

    if (input.organizationRoleMapped) {
      try {
        return await syncConsoleIdentity(input.identity);
      } catch (error) {
        // The organization removed (or suspended) this person in the Console: the WorkOS role does not bring them back.
        if (error instanceof ConsoleMembershipRemovedError) {
          throw cliApiError(403, "ORG_ACCESS_DENIED", "You do not have access to this organization. Contact an organization admin.");
        }
        throw error;
      }
    }

    throw cliApiError(403, "ORG_ACCESS_DENIED", workosOrganizationRoleDeniedMessage(input.diagnostics));
  }

  return resolveExistingCliWorkspace({ user });
}

async function resolveExistingCliWorkspace(input: {
  user: typeof schema.users.$inferSelect;
}) {
  const predicates = [
    eq(schema.organizationMemberships.userId, input.user.id),
    eq(schema.organizationMemberships.status, "active"),
    eq(schema.organizations.status, "active"),
  ];

  const rows = await db
    .select({
      organization: schema.organizations,
      membership: schema.organizationMemberships,
    })
    .from(schema.organizationMemberships)
    .innerJoin(schema.organizations, eq(schema.organizationMemberships.organizationId, schema.organizations.id))
    .where(and(...predicates));

  if (rows.length !== 1) {
    throw cliApiError(
      403,
      "ORG_ACCESS_DENIED",
      rows.length === 0
        ? "No Ravi organization is available for this user."
        : "Multiple Ravi organizations are available. Approve the CLI login in Console and choose an organization there.",
    );
  }

  return { user: input.user, organization: rows[0]!.organization, membership: rows[0]!.membership };
}

async function upsertLocalInstallation(input: {
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0];
  input: ReturnType<typeof parseExchangeBody>["installation"];
  organizationId: string;
  userId: string;
  scopes: string[];
  userAgent?: string | null;
  now: Date;
}) {
  const machineFingerprintHash = input.input.machineFingerprint
    ? hashMachineFingerprint(input.input.machineFingerprint)
    : null;
  const name = input.input.name ?? input.input.hostname ?? "Local Ravi CLI";
  const safeUserAgent = cleanText(input.userAgent ?? undefined, 180);

  if (machineFingerprintHash) {
    const [existing] = await input.tx
      .select()
      .from(schema.localInstallations)
      .where(
        and(
          eq(schema.localInstallations.organizationId, input.organizationId),
          eq(schema.localInstallations.userId, input.userId),
          eq(schema.localInstallations.machineFingerprintHash, machineFingerprintHash),
        ),
      )
      .limit(1);

    if (existing) {
      const installationAction = existing.status === "revoked" ? "local_installation.relinked" : null;
      const [installation] = await input.tx
        .update(schema.localInstallations)
        .set({
          name,
          hostname: input.input.hostname,
          platform: input.input.platform,
          raviVersion: input.input.raviVersion,
          status: "active",
          capabilitiesJson: input.scopes,
          // Merge, so keys other writers keep here (knowledgeInstances) survive a re-login.
          metadataJson: sql`${schema.localInstallations.metadataJson} || ${JSON.stringify({ source: "cli-auth", userAgent: safeUserAgent })}::jsonb`,
          lastSeenAt: input.now,
          revokedAt: null,
          updatedAt: input.now,
        })
        .where(eq(schema.localInstallations.id, existing.id))
        .returning();

      if (!installation) throw new Error("Failed to update local installation.");
      return { installation, installationAction };
    }
  }

  const [installation] = await input.tx
    .insert(schema.localInstallations)
    .values({
      organizationId: input.organizationId,
      userId: input.userId,
      subjectType: "user",
      name,
      hostname: input.input.hostname,
      platform: input.input.platform,
      machineFingerprintHash,
      raviVersion: input.input.raviVersion,
      status: "active",
      capabilitiesJson: input.scopes,
      metadataJson: { source: "cli-auth", userAgent: safeUserAgent },
      firstSeenAt: input.now,
      lastSeenAt: input.now,
    })
    .returning();

  if (!installation) throw new Error("Failed to create local installation.");
  return { installation, installationAction: "local_installation.created" };
}

async function findSessionByRefreshTokenHash(refreshTokenHash: string) {
  const [row] = await db
    .select({
      cliSession: schema.cliSessions,
      localInstallation: schema.localInstallations,
      user: schema.users,
      organization: schema.organizations,
      membership: schema.organizationMemberships,
    })
    .from(schema.cliSessions)
    .innerJoin(schema.localInstallations, eq(schema.cliSessions.localInstallationId, schema.localInstallations.id))
    .innerJoin(schema.users, eq(schema.cliSessions.userId, schema.users.id))
    .innerJoin(schema.organizations, eq(schema.cliSessions.organizationId, schema.organizations.id))
    .innerJoin(
      schema.organizationMemberships,
      and(
        eq(schema.organizationMemberships.organizationId, schema.cliSessions.organizationId),
        eq(schema.organizationMemberships.userId, schema.cliSessions.userId),
      ),
    )
    .where(
      or(
        eq(schema.cliSessions.refreshTokenHash, refreshTokenHash),
        eq(schema.cliSessions.previousRefreshTokenHash, refreshTokenHash),
      ),
    )
    .limit(1);

  return row ?? null;
}

async function findSessionByAccessClaims(claims: Awaited<ReturnType<typeof verifyCliAccessToken>>) {
  const [row] = await db
    .select({
      cliSession: schema.cliSessions,
      localInstallation: schema.localInstallations,
      user: schema.users,
      organization: schema.organizations,
      membership: schema.organizationMemberships,
    })
    .from(schema.cliSessions)
    .innerJoin(schema.localInstallations, eq(schema.cliSessions.localInstallationId, schema.localInstallations.id))
    .innerJoin(schema.users, eq(schema.cliSessions.userId, schema.users.id))
    .innerJoin(schema.organizations, eq(schema.cliSessions.organizationId, schema.organizations.id))
    .innerJoin(
      schema.organizationMemberships,
      and(
        eq(schema.organizationMemberships.organizationId, schema.cliSessions.organizationId),
        eq(schema.organizationMemberships.userId, schema.cliSessions.userId),
      ),
    )
    .where(
      and(
        eq(schema.cliSessions.id, claims.sessionId),
        eq(schema.cliSessions.accessTokenJti, claims.jti),
        eq(schema.cliSessions.localInstallationId, claims.localInstallationId),
        eq(schema.cliSessions.organizationId, claims.organizationId),
        eq(schema.cliSessions.userId, claims.userId ?? ""),
        eq(schema.cliSessions.subjectType, "user"),
      ),
    )
    .limit(1);

  return row ?? null;
}

async function assertActiveAndAudit(
  records: CliAuthRecords,
  requestId: string,
  denialAction: string,
  now = new Date(),
  deadline?: CliDeadline,
) {
  try {
    assertCliRecordsActive(records, now);
  } catch (error) {
    if (error instanceof CliApiError) {
      // The refusal is decided: under a request deadline these writes are waited for only until it.
      const write = (work: PromiseLike<unknown>) => (deadline ? deadline.settle(work) : work);
      if (error.code === "AUTH_EXPIRED" && records.cliSession.status === "active" && records.cliSession.expiresAt <= now) {
        await write(db
          .update(schema.cliSessions)
          .set({ status: "expired", updatedAt: now })
          .where(eq(schema.cliSessions.id, records.cliSession.id)));
      }

      await write(auditCliEvent({
        records,
        action: denialAction,
        requestId,
        metadata: { reason: error.code },
      }));
    }
    throw error;
  }
}

/** Loads the membership's role on every call, so a role edit reaches the next CLI request. */
async function recordsFromJoined(
  row: {
    user: typeof schema.users.$inferSelect;
    organization: typeof schema.organizations.$inferSelect;
    membership: typeof schema.organizationMemberships.$inferSelect;
    localInstallation: typeof schema.localInstallations.$inferSelect;
    cliSession: typeof schema.cliSessions.$inferSelect;
  },
  executor: Parameters<typeof withRole>[1] = db,
): Promise<CliAuthRecords> {
  return {
    user: row.user,
    organization: row.organization,
    membership: await withRole(row.membership, executor),
    localInstallation: row.localInstallation,
    cliSession: row.cliSession,
    scopes: row.cliSession.scopesJson,
  };
}

async function auditCliEvent(input: {
  records: CliAuthRecords;
  action: string;
  requestId: string;
  metadata?: Record<string, unknown>;
  executor?: Pick<typeof db, "insert">;
}) {
  await (input.executor ?? db).insert(schema.auditEvents).values({
    organizationId: input.records.organization.id,
    actorType: "cli",
    actorId: input.records.user.id,
    targetType: "cli_session",
    targetId: input.records.cliSession.id,
    action: input.action,
    requestId: input.requestId,
    metadataJson: {
      ...input.metadata,
      localInstallationId: input.records.localInstallation.id,
      cliSessionId: input.records.cliSession.id,
    },
  });
}

async function auditCliDenial(input: {
  action: string;
  requestId: string;
  reason: string;
  actorId?: string;
  targetId?: string;
}) {
  await db.insert(schema.auditEvents).values({
    actorType: "cli",
    actorId: input.actorId,
    targetType: "cli_auth",
    targetId: input.targetId,
    action: input.action,
    requestId: input.requestId,
    metadataJson: {
      reason: input.reason,
    },
  });
}

function bearerTokenFromRequest(request: Request) {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function isRefreshReuseRace(rotatedAt: Date | null, now: Date) {
  if (!rotatedAt) return false;
  const ageMs = now.getTime() - rotatedAt.getTime();
  return ageMs >= -5_000 && ageMs <= CLI_REFRESH_REUSE_RACE_GRACE_MS;
}

function cleanText(value: string | undefined, maxLength: number) {
  if (!value) return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}

const CLI_LINEAGE_UNCONFIRMED_MESSAGE =
  "The Console could not confirm this sign-in with the identity provider right now. Retry shortly; nothing was revoked.";
const CLI_DEADLINE_UNCERTAIN_MESSAGE =
  "The Console could not confirm in time whether your Ravi login was renewed. Try again; if it still fails, run `ravi login`.";
const CLI_DEADLINE_MESSAGE =
  "The Console could not finish this sign-in in time; your Ravi login is unchanged. Try again.";
const CLI_LINEAGE_REFUSED_MESSAGE =
  "The Console sign-in behind this Ravi login was revoked or could not be confirmed with the identity provider. Run `ravi login` again.";

/**
 * In OIDC mode every person's CLI login comes from an OIDC sign-in and carries its lineage. One without a lineage (an
 * approval or a session made before the lineage existed) is refused, so no CLI login escapes the deadline.
 */
async function refuseCliWithoutLineage(deadline: CliDeadline | null, lineageId: string | null | undefined,
  requestId: string, action: string, actorId?: string, targetId?: string) {
  if (lineageId || !oidcModeEnabled()) return;
  const audit = auditCliDenial({ action, requestId, reason: "lineage_missing", ...(actorId ? { actorId } : {}),
    ...(targetId ? { targetId } : {}) });
  await (deadline ? deadline.settle(audit) : audit);
  throw cliApiError(401, "AUTH_EXPIRED", CLI_LINEAGE_REFUSED_MESSAGE);
}

/**
 * Total time a person's CLI exchange or refresh may take, counted from the request's entry (lookups, the lineage and its
 * IdP renewal, the commit), below the CLI's 30 s client deadline: past it the CLI gets an answer (503 with its token
 * unrotated) and can retry.
 */
export const CLI_LINEAGE_BUDGET_MS = 25_000;
/** Kept before the deadline for the commit and the response to leave. */
const CLI_COMMIT_MARGIN_MS = 1_000;

class CliDeadlinePassedError extends Error {}

/** One deadline for one CLI exchange or refresh, fixed at the request's entry on the monotonic clock. */
class CliDeadline {
  readonly at: number;
  constructor(budgetMs: number) { this.at = performance.now() + budgetMs; }
  left() { return this.at - performance.now(); }

  /**
   * A read the answer depends on. Past the deadline the CLI gets 503 and this request has written nothing; the read is
   * left to finish, and nothing after it runs. One native promise: a query builder runs again on every `then`.
   */
  run<T>(work: PromiseLike<T>): Promise<T> {
    if (this.left() <= 0) return Promise.reject(cliApiError(503, "SERVER_UNAVAILABLE", CLI_DEADLINE_MESSAGE));
    const settled = Promise.resolve(work);
    settled.catch(() => undefined);
    return untilDeadline(settled, this.at, () => { throw cliApiError(503, "SERVER_UNAVAILABLE", CLI_DEADLINE_MESSAGE); });
  }

  /**
   * A write whose outcome does not change the answer (an audit, a revocation already decided): it always starts, is
   * waited for until the deadline, then left to finish while the decided answer goes out. An error before the deadline
   * still propagates.
   */
  settle(work: PromiseLike<unknown>): Promise<void> {
    const settled = Promise.resolve(work).then(() => undefined);
    settled.catch(() => undefined);
    return untilDeadline(settled, this.at, () => undefined);
  }
}

/** `work`, or what `onLate` returns (or throws) once the monotonic `at` passes; `work` itself keeps running. */
function untilDeadline<T>(work: Promise<T>, at: number, onLate: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(onLate()); } catch (error) { reject(error); }
    }, Math.max(0, at - performance.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Which kind of session a refresh token belongs to (current or previous token), or null when it is unknown. */
async function findRefreshSubjectType(refreshTokenHash: string) {
  const [row] = await db.select({ subjectType: schema.cliSessions.subjectType }).from(schema.cliSessions)
    .where(or(eq(schema.cliSessions.refreshTokenHash, refreshTokenHash),
      eq(schema.cliSessions.previousRefreshTokenHash, refreshTokenHash)))
    .limit(1);
  return row?.subjectType ?? null;
}

/**
 * Runs `work` in one transaction that commits only before `deadline` (monotonic, less the commit margin). Each statement
 * is bounded by the time left (`statement_timeout`, `lock_timeout`), the transaction re-checks the clock before it
 * commits, and the caller gets its 503 at the deadline even if a statement is still waiting: that transaction then rolls
 * back. A commit that started in time is the only way to finish late (`CLI_COMMIT_MARGIN_MS`).
 */
async function beforeCliDeadline<T>(cliDeadline: CliDeadline,
  work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>) {
  const deadline = cliDeadline.at;
  const commitBy = deadline - CLI_COMMIT_MARGIN_MS;
  const late = () => cliApiError(503, "SERVER_UNAVAILABLE", CLI_DEADLINE_MESSAGE);
  if (commitBy - performance.now() <= 0) throw late();
  // Once the work returned in time, the commit is in flight: a deadline after that cannot promise a rollback.
  let committing = false;
  const run = db.transaction(async (tx) => {
    const left = Math.floor(commitBy - performance.now());
    if (left <= 0) throw new CliDeadlinePassedError();
    await tx.execute(sql.raw(`set local statement_timeout = ${left}`));
    await tx.execute(sql.raw(`set local lock_timeout = ${left}`));
    const value = await work(tx);
    if (performance.now() >= commitBy) throw new CliDeadlinePassedError();
    committing = true;
    return value;
  });
  run.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CliDeadlinePassedError()), Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([run, timedOut]);
  } catch (error) {
    if (error instanceof CliDeadlinePassedError && committing) {
      throw cliApiError(503, "SERVER_UNAVAILABLE", CLI_DEADLINE_UNCERTAIN_MESSAGE);
    }
    if (error instanceof CliDeadlinePassedError || isPostgresTimeout(error)) throw late();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** `statement_timeout` (57014) or `lock_timeout` (55P03), as the driver reports it, possibly wrapped by the ORM. */
function isPostgresTimeout(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "57014" || code === "55P03") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Confirms the login lineage of a CLI credential before issuing one, mapping a refusal to the CLI error contract. The
 * credential carries the deadline it returns, so a renewal that was due must have an IdP answer recorded first
 * (`requireAnswer`): without one, nothing is issued or rotated and the CLI gets 503.
 */
async function confirmCliLineage(lineageId: string, deadline: CliDeadline, requestId: string, action: string,
  actorId?: string, targetId?: string) {
  try {
    return await confirmLoginLineage(lineageId, getOidcConfig(), new Date(),
      { budgetMs: Math.max(0, deadline.left()), requireAnswer: true });
  } catch (error) {
    if (!(error instanceof OidcLineageRefusedError)) throw error;
    const audit = auditCliDenial({ action, requestId, reason: `lineage_${error.reason}`, ...(actorId ? { actorId } : {}),
      ...(targetId ? { targetId } : {}) });
    // Not confirmed in time (the IdP or the database did not answer within the budget): the sign-in is not revoked and
    // a later confirmation recovers it, so the CLI keeps its login and retries. The answer does not wait for the audit
    // write, which may be as slow as what ran out of time.
    if (error.reason === "expired") {
      audit.catch(() => undefined);
      throw cliApiError(503, "SERVER_UNAVAILABLE", CLI_LINEAGE_UNCONFIRMED_MESSAGE);
    }
    await deadline.settle(audit);
    throw cliApiError(401, "AUTH_EXPIRED", CLI_LINEAGE_REFUSED_MESSAGE);
  }
}
