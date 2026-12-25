import type { MemberRole } from "@/server/console/authorization";
import { testRole } from "@/server/console/authorization/test-helpers";
import type { PagesAuthSite, PagesClaimCodeRecord, PagesPrivateAuthRepository, PagesSessionRecord } from "./auth";

export function inMemoryPagesPrivateAuthRepository(
  options: {
    customHosts?: string[];
    membership?: { role: MemberRole; status: string } | null;
  } = {},
): PagesPrivateAuthRepository & {
  claimCodes: PagesClaimCodeRecord[];
  sessions: PagesSessionRecord[];
  site: PagesAuthSite;
} {
  const now = new Date("2026-05-10T21:00:00.000Z");
  const site: PagesAuthSite = {
    id: "site_1",
    organizationId: "org_1",
    projectId: "proj_1",
    defaultHostname: "privado.example.test",
    defaultVisibility: "private",
    status: "active",
  };
  const claimCodes: PagesClaimCodeRecord[] = [];
  const sessions: PagesSessionRecord[] = [];

  return {
    claimCodes,
    sessions,
    site,
    async consumeClaimCode(input) {
      const claimCode = claimCodes.find(
        (candidate) =>
          candidate.codeHash === input.codeHash &&
          candidate.requestedHost === input.host &&
          candidate.status === "active" &&
          candidate.expiresAt > input.now,
      );
      if (!claimCode) return null;
      Object.assign(claimCode, {
        status: "consumed",
        consumedAt: input.now,
        consumedRequestId: input.requestId,
        updatedAt: input.now,
      });
      return claimCode;
    },
    async findOrganizationMembership() {
      return options.membership === undefined ? { role: testRole("owner"), status: "active" } : options.membership;
    },
    async findSessionByHash(sessionTokenHash) {
      return sessions.find((session) => session.sessionTokenHash === sessionTokenHash) ?? null;
    },
    async findSiteByHost(host) {
      if (host === "privado.example.test") return site;
      return options.customHosts?.includes(host) ? site : null;
    },
    async insertAudit() {},
    async insertClaimCode(input) {
      const claimCode: PagesClaimCodeRecord = {
        id: `claim_${claimCodes.length + 1}`,
        routeId: null,
        artifactId: null,
        artifactVersionId: null,
        status: "active",
        consumedAt: null,
        consumedRequestId: null,
        createdAt: now,
        updatedAt: now,
        ...input,
      };
      claimCodes.push(claimCode);
      return claimCode;
    },
    async insertSession(input) {
      const session: PagesSessionRecord = {
        id: `session_${sessions.length + 1}`,
        status: "active",
        revokedAt: null,
        lastUsedAt: null,
        lastRequestId: null,
        metadataJson: {},
        createdAt: now,
        updatedAt: now,
        ...input,
      };
      sessions.push(session);
      return session;
    },
    async markSessionExpired(sessionId, updatedAt, requestId) {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (session) Object.assign(session, { status: "expired", lastRequestId: requestId, updatedAt });
    },
    async touchSession(sessionId, updatedAt, requestId) {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (session) Object.assign(session, { lastRequestId: requestId, lastUsedAt: updatedAt, updatedAt });
    },
  };
}
