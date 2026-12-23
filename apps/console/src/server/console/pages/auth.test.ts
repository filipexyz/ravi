import { afterEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { handlePagesAuthOptionalGet } from "@/app/api/pages/auth/optional/handler";
import { handlePagesAuthStartGet } from "@/app/api/pages/auth/start/handler";
import type { ConsoleAuthState } from "@/lib/auth/session";
import type { ConsoleWorkspace } from "@/server/console/workspace";
import type { SalasCaller } from "@/server/console/salas";
import {
  BASES_VIEWS_VERSION_ACTION_ID,
  LIVE_ROOM_ACTIONS,
  SALAS_CONNECTOR_ACTION_IDS,
  snapshotConnectorUsesFromManifest,
} from "./connectors/catalog";
import { execPagesConnector, getPagesConnectorCatalog, type PagesConnectorHostDeps } from "./connectors/host";

import {
  clearPagesSessionCookies,
  consumePagesClaimCode,
  createPagesClaimCode,
  createPagesGuestClaimCode,
  isOwnMemberPagesSession,
  pagesSessionCookie,
  PAGES_AUTH_CLAIM_PATH,
  PAGES_CLAIM_CODE_QUERY_PARAM,
  PAGES_SESSION_COOKIE_NAME,
  resolvePagesGuestViewer,
  resolvePagesReturnTargetForAuthStart,
  verifyPagesGuestSessionForRoute,
  verifyPagesSessionForSite,
  type PagesAuthSite,
} from "./auth";
import { inMemoryPagesPrivateAuthRepository } from "./auth.test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

const originalSecret = process.env.RAVI_PAGES_AUTH_SESSION_SECRET;

afterEach(() => {
  if (originalSecret === undefined) {
    delete process.env.RAVI_PAGES_AUTH_SESSION_SECRET;
  } else {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = originalSecret;
  }
});

describe("Ravi Pages private auth", () => {
  test("a hostile sibling cannot redeem a claim or reuse a host-bound session, including same-site aliases", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository({ customHosts: ["irmao.example.test"] });
    const claim = await createPagesClaimCode({ repository, requestId: "claim-a", returnTo: "https://privado.example.test/", workspace: ownerWorkspace() });
    const code = new URL(claim.claimUrl).searchParams.get("code")!;
    expect(await consumePagesClaimCode({ code, host: "irmao.example.test", repository, requestId: "redeem-b" })).toBeNull();
    const session = await consumePagesClaimCode({ code, host: "privado.example.test", repository, requestId: "redeem-a" });
    expect(session).not.toBeNull();
    expect(await verifyPagesSessionForSite({ host: "irmao.example.test", repository, requestId: "reuse-b", sessionToken: session!.sessionToken, site: repository.site })).toBeNull();
    expect(await verifyPagesSessionForSite({ host: "privado.example.test", repository, requestId: "reuse-site-b", sessionToken: session!.sessionToken, site: { ...repository.site, id: "site_2" } })).toBeNull();
    expect(await verifyPagesSessionForSite({ host: "privado.example.test", repository, requestId: "legit-a", sessionToken: session!.sessionToken, site: repository.site })).not.toBeNull();
    const cookie = pagesSessionCookie(session!.sessionToken, session!.expiresAt);
    expect(cookie).toContain("Secure"); expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax"); expect(cookie).not.toMatch(/domain=/i);
  });
  test("creates one-time claim codes without putting session material in the URL", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository();

    const claim = await createPagesClaimCode({
      repository,
      requestId: "req_claim",
      returnTo: "https://privado.example.test/private-test?view=1",
      workspace: ownerWorkspace(),
    });

    const claimUrl = new URL(claim.claimUrl);
    expect(claimUrl.origin).toBe("https://privado.example.test");
    expect(claimUrl.pathname).toBe(PAGES_AUTH_CLAIM_PATH);
    expect(claimUrl.searchParams.get(PAGES_CLAIM_CODE_QUERY_PARAM)).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
    expect(repository.claimCodes).toHaveLength(1);
    expect(repository.claimCodes[0]?.returnUrl).toBe("https://privado.example.test/private-test?view=1");
    expect(repository.claimCodes[0]?.codeHash).not.toContain(claimUrl.searchParams.get(PAGES_CLAIM_CODE_QUERY_PARAM) ?? "");
  });

  test("accepts active custom Pages hostnames as return targets", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository({ customHosts: ["cliente-1.example.test"] });

    const claim = await createPagesClaimCode({
      repository,
      requestId: "req_custom_claim",
      returnTo: "https://cliente-1.example.test/term-sheet?view=private",
      workspace: ownerWorkspace(),
    });

    const claimUrl = new URL(claim.claimUrl);
    expect(claimUrl.origin).toBe("https://cliente-1.example.test");
    expect(claimUrl.pathname).toBe(PAGES_AUTH_CLAIM_PATH);
    expect(repository.claimCodes[0]?.returnUrl).toBe("https://cliente-1.example.test/term-sheet?view=private");
    expect(repository.claimCodes[0]?.requestedHost).toBe("cliente-1.example.test");
  });

  test("resolves the target organization before Console workspace selection", async () => {
    const repository = inMemoryPagesPrivateAuthRepository({ customHosts: ["cliente-1.example.test"] });

    await expect(
      resolvePagesReturnTargetForAuthStart({
        repository,
        returnTo: "https://cliente-1.example.test/term-sheet?view=private",
      }),
    ).resolves.toEqual({
      host: "cliente-1.example.test",
      organizationId: "org_1",
      projectId: "proj_1",
      siteId: "site_1",
    });

    await expect(
      resolvePagesReturnTargetForAuthStart({
        repository,
        returnTo: "https://evil.example/private-test",
      }),
    ).resolves.toBeNull();
  });

  test("consumes a claim code once and verifies the resulting revocable Pages session", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository();
    const claim = await createPagesClaimCode({
      repository,
      requestId: "req_claim",
      returnTo: "https://privado.example.test/private-test",
      workspace: ownerWorkspace(),
    });
    const code = new URL(claim.claimUrl).searchParams.get(PAGES_CLAIM_CODE_QUERY_PARAM);
    if (!code) throw new Error("Expected claim code.");

    const session = await consumePagesClaimCode({
      code,
      host: "privado.example.test",
      repository,
      requestId: "req_consume",
    });
    const replay = await consumePagesClaimCode({
      code,
      host: "privado.example.test",
      repository,
      requestId: "req_replay",
    });

    expect(session).toMatchObject({
      returnTo: "https://privado.example.test/private-test",
    });
    expect(session?.sessionToken).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
    expect(replay).toBeNull();
    expect(repository.sessions).toHaveLength(1);
    expect(pagesSessionCookie(session?.sessionToken ?? "", session?.expiresAt ?? new Date())).toContain(
      `${PAGES_SESSION_COOKIE_NAME}=`,
    );

    const verified = await verifyPagesSessionForSite({
      host: "privado.example.test",
      repository,
      requestId: "req_verify",
      sessionToken: session?.sessionToken,
      site: repository.site,
    });

    expect(verified).toMatchObject({
      user: { id: "user_1" },
      organization: { id: "org_1" },
    });
    expect(repository.sessions[0]?.lastRequestId).toBe("req_verify");
  });

  test("rejects org mismatch as pages_access_denied/org_forbidden", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository();

    await expect(
      createPagesClaimCode({
        repository,
        requestId: "req_org_denied",
        returnTo: "https://privado.example.test/private-test",
        workspace: {
          ...ownerWorkspace(),
          organization: { id: "org_other" },
        },
      }),
    ).rejects.toMatchObject({
      payload: { error: "pages_access_denied", reason: "org_forbidden" },
      status: 403,
    });
    expect(repository.claimCodes).toHaveLength(0);
  });

  test("rejects project read denial as pages_access_denied/project_forbidden", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository();

    await expect(
      createPagesClaimCode({
        canReadProject: async () => false,
        repository,
        requestId: "req_project_denied",
        returnTo: "https://privado.example.test/private-test",
        workspace: ownerWorkspace(),
      }),
    ).rejects.toMatchObject({
      payload: { error: "pages_access_denied", reason: "project_forbidden" },
      status: 403,
    });
    expect(repository.claimCodes).toHaveLength(0);
  });

  test("rejects arbitrary return targets before creating a claim code", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository();

    await expect(
      createPagesClaimCode({
        repository,
        requestId: "req_bad",
        returnTo: "https://evil.example/private-test",
        workspace: ownerWorkspace(),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(repository.claimCodes).toHaveLength(0);
  });

  test("clear cookies include the Pages cookie name", () => {
    expect(clearPagesSessionCookies()).toEqual([
      "__Host-ravi_page_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    ]);
  });
});

describe("Ravi Pages sign-in for people given a page", () => {
  test("a guest signs in only on the page given to them and gets no workspace", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository({ membership: null });
    const allowedPaths = new Set(["/deck"]);

    expect(
      await errorPayload(
        createPagesGuestClaimCode({
          canViewPath: async ({ path }) => allowedPaths.has(path),
          repository,
          requestId: "req_guest",
          returnTo: "https://privado.example.test/plan",
          userId: "user_guest",
        }),
      ),
    ).toEqual({ error: "pages_access_denied", reason: "org_forbidden" });

    const claim = await createPagesGuestClaimCode({
      canViewPath: async ({ path, userId }) => allowedPaths.has(path) && userId === "user_guest",
      repository,
      requestId: "req_guest",
      returnTo: "https://privado.example.test/deck",
      userId: "user_guest",
    });
    expect(repository.claimCodes[0]).toMatchObject({ metadataJson: { access: "guest" }, userId: "user_guest" });

    const code = new URL(claim.claimUrl).searchParams.get(PAGES_CLAIM_CODE_QUERY_PARAM) ?? "";
    const session = await consumePagesClaimCode({ code, host: "privado.example.test", repository, requestId: "req_consume" });
    if (!session) throw new Error("Expected a guest session.");
    expect(isOwnMemberPagesSession(repository.sessions[0]!)).toBe(false);

    // The member path refuses: a guest is not in the organization.
    expect(
      await verifyPagesSessionForSite({
        host: "privado.example.test",
        repository,
        requestId: "req_member",
        sessionToken: session.sessionToken,
        site: repository.site,
      }),
    ).toBeNull();

    const canViewRoute = async ({ routeId, userId }: { routeId: string; userId: string }) =>
      routeId === "route_deck" && userId === "user_guest";
    const verify = (routeId: string, sessionToken = session.sessionToken) =>
      verifyPagesGuestSessionForRoute({
        canViewRoute,
        host: "privado.example.test",
        repository,
        requestId: "req_guest_verify",
        routeId,
        sessionToken,
        site: repository.site,
      });
    expect(await verify("route_deck")).toBe(true);
    expect(await verify("route_plan")).toBe(false);
    expect(await verify("route_deck", "not-a-session-token-but-long-enough-0000")).toBe(false);

    const otherSite = { ...repository.site, id: "site_2" };
    expect(
      await verifyPagesGuestSessionForRoute({
        canViewRoute: async () => true,
        host: "privado.example.test",
        repository,
        requestId: "req_other_site",
        routeId: "route_deck",
        sessionToken: session.sessionToken,
        site: otherSite,
      }),
    ).toBe(false);
  });
});

describe("Ravi Pages guest viewer for Page Chat", () => {
  test("names the guest behind a human_viewer session of this site and never a workspace", async () => {
    process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
    const repository = inMemoryPagesPrivateAuthRepository({ membership: null });
    const claim = await createPagesGuestClaimCode({
      canViewPath: async () => true,
      repository,
      requestId: "req_guest",
      returnTo: "https://privado.example.test/deck",
      userId: "user_guest",
    });
    const code = new URL(claim.claimUrl).searchParams.get(PAGES_CLAIM_CODE_QUERY_PARAM) ?? "";
    const session = await consumePagesClaimCode({ code, host: "privado.example.test", repository, requestId: "req_consume" });
    if (!session) throw new Error("Expected a guest session.");

    const resolve = (overrides: { sessionToken?: string | null; site?: PagesAuthSite; host?: string } = {}) =>
      resolvePagesGuestViewer({
        host: overrides.host ?? "privado.example.test",
        requestId: "req_guest_viewer",
        repository,
        sessionToken: overrides.sessionToken === undefined ? session.sessionToken : overrides.sessionToken,
        site: overrides.site ?? repository.site,
      });

    expect(await resolve()).toEqual({ userId: "user_guest", sessionId: repository.sessions[0]!.id });
    expect(await resolve({ sessionToken: null })).toBeNull();
    expect(await resolve({ sessionToken: "not-a-session-token-but-long-enough-0000" })).toBeNull();
    expect(await resolve({ site: { ...repository.site, id: "site_2" } })).toBeNull();
    expect(await resolve({ host: "outro.example.test" })).toBeNull();

    // A capture or other non-viewer session is never a guest viewer.
    repository.sessions[0]!.metadataJson = { source: "pages.capture" };
    expect(await resolve()).toBeNull();
    repository.sessions[0]!.metadataJson = {};

    repository.sessions[0]!.expiresAt = new Date(Date.now() - 1000);
    expect(await resolve()).toBeNull();
  });
});

describe.each(["start", "optional"])("Salas member sign-in via %s to the Pages host", (route) => {
  const signIn = route === "start" ? handlePagesAuthStartGet : handlePagesAuthOptionalGet;
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const key = "synthetic-key";
  const inputs: Record<string, object> = {
    "ravi.salas.agents.list": {},
    "ravi.salas.agents.create": { name: "Agent", voice: "Voice", idempotencyKey: key },
    "ravi.salas.agents.update": { agentId: id, expectedVersion: 1, name: "Edit", idempotencyKey: key },
    "ravi.salas.rooms.request": { title: "Room", idempotencyKey: key },
    "ravi.salas.rooms.requests.get": { requestId: id },
  };
  const direct = { user: { id: "provider_user" }, sessionId: "provider_session" };
  const oidc = { issuer: "https://issuer.example.test", userId: "user_1", subject: "member", emailVerified: true };

  for (const [label, auth, expected] of [
    ["member", { mode: "workos", initialAuth: direct }, "own"],
    ["verified OIDC", { mode: "oidc", oidc }, "own"],
    ["represented", { mode: "workos", initialAuth: { ...direct, impersonator: { email: "pessoa-5@example.test" } } }, "represented"],
    ["incomplete identity", { mode: "workos", initialAuth: { user: direct.user } }, "unknown"],
    ["different OIDC user", { mode: "oidc", oidc: { ...oidc, userId: "other" } }, "unknown"],
    ["unverified OIDC", { mode: "oidc", oidc: { ...oidc, emailVerified: false } }, "unknown"],
    ["anonymous", { mode: "anonymous" }, "unknown"],
    ["workspace mode mismatch", { mode: "workos", initialAuth: direct }, "unknown"],
    ["guest marker on claim", { mode: "workos", initialAuth: direct }, "unknown"],
    ["unknown source", { mode: "workos", initialAuth: direct }, "unknown"],
    ["old claim", { mode: "workos", initialAuth: direct }, "unknown"],
    ["old session", { mode: "workos", initialAuth: direct }, "unknown"],
  ] as const) {
    test(label + " — catalog and exec agree for every Salas action, Bases stays independent", async () => {
      process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
      const repository = inMemoryPagesPrivateAuthRepository();
      const host = repository.site.defaultHostname;
      const start = new URL(`https://console.example.test/api/pages/auth/${route}?memberSignIn=own`);
      start.searchParams.set("returnTo", `https://${host}/private?memberSignIn=own`);
      const login = () => signIn(new NextRequest(start), {
        getAuthState: async () => auth as ConsoleAuthState,
        getWorkspace: async () => ({
          ...ownerWorkspace(),
          mode: label === "workspace mode mismatch" ? "oidc" : auth.mode,
        }) as ConsoleWorkspace,
        rateLimited: () => false,
        resolveTarget: (input) => resolvePagesReturnTargetForAuthStart({ ...input, repository }),
        createClaimCode: (input) => createPagesClaimCode({ ...input, repository }),
      });
      const response = await login();
      expect(response.status).toBe(307);
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
      if (label === "guest marker on claim") repository.claimCodes[0]!.metadataJson.access = "guest";
      if (label === "unknown source") repository.claimCodes[0]!.metadataJson.source = "other";
      if (label === "old claim") delete repository.claimCodes[0]!.metadataJson.memberSignIn;
      const result = await consumePagesClaimCode({ code, host, repository, requestId: "consume" });
      if (!result) throw new Error("Expected a Pages session.");
      const session = repository.sessions[0]!;
      if (label === "old session") session.metadataJson = {};
      expect(session.metadataJson).toEqual(label === "old session" ? {} : { memberSignIn: expected });
      const calls: SalasCaller[] = [];
      const profile = { agentId: id, version: 1 };
      const deps: PagesConnectorHostDeps = {
        authRepository: repository,
        findSiteByHost: async () => ({ ...repository.site, activeReleaseId: "release" }),
        loadUsesSnapshot: async () => snapshotConnectorUsesFromManifest([...SALAS_CONNECTOR_ACTION_IDS, BASES_VIEWS_VERSION_ACTION_ID])!,
        insertAudit: async () => {},
        isRateLimited: () => false,
        findUserEmail: async () => "pessoa-6@example.test",
        basesFeatureEnabled: async () => true,
        bases: { viewVersion: async () => ({ fingerprint: "0123456789abcdef" }) },
        salasFeatureEnabled: async () => true,
        salas: {
          async listAgentProfiles(caller) {
            calls.push(caller);
            return { items: [{ ...profile, name: "private", persona: "private", voice: "private" }] };
          },
          async createAgentProfile(caller) { calls.push(caller); return profile; },
          async updateAgentProfile(caller) { calls.push(caller); return profile; },
          async requestRoom(caller) {
            calls.push(caller);
            return { requestId: id, status: "requested", link: `https://${host}/salas/${id}` };
          },
          async getRoomRequest(caller) {
            calls.push(caller);
            return { requestId: id, status: "requested", title: "Room", createdAt: 1 };
          },
        },
      };
      const request = { host, origin: `https://${host}`, pagesSession: result.sessionToken, requestId: "exec" };
      const catalog = await getPagesConnectorCatalog(request, deps);
      for (const action of SALAS_CONNECTOR_ACTION_IDS) {
        if (LIVE_ROOM_ACTIONS.has(action)) {
          expect(catalog.actions.find((item) => item.id === action)?.executable).toBe(false);
          if (expected !== "own") {
            await expect(execPagesConnector({ ...request, id: action }, deps)).rejects.toMatchObject({ status: 403 });
          }
          continue;
        }
        expect(catalog.actions.find((item) => item.id === action)?.executable).toBe(expected === "own");
        const exec = execPagesConnector({ ...request, id: action, input: inputs[action] }, deps);
        if (expected === "own") {
          const response = await exec;
          expect(response.ok).toBe(true);
          if (action === "ravi.salas.agents.list") expect(response.output).toEqual({ items: [profile] });
        } else {
          await expect(exec).rejects.toMatchObject({ status: 403, payload: { error: "connector_permission_required" } });
        }
      }
      expect(calls).toHaveLength(expected === "own" ? SALAS_CONNECTOR_ACTION_IDS.size - LIVE_ROOM_ACTIONS.size : 0);
      for (const caller of calls) expect(caller).toMatchObject({ userId: "user_1", pageSiteId: "site_1", pagesSessionId: session.id });
      const bases = await execPagesConnector({ ...request, id: BASES_VIEWS_VERSION_ACTION_ID, input: { viewId: id } }, deps);
      expect(bases.ok).toBe(true);

      if (label === "old session") {
        const freshCode = new URL((await login()).headers.get("location")!).searchParams.get("code")!;
        const fresh = await consumePagesClaimCode({ code: freshCode, host, repository, requestId: "renew" });
        if (!fresh) throw new Error("Expected a fresh Pages session");
        const id = "ravi.salas.agents.list";
        const renewed = await execPagesConnector({ ...request, id, pagesSession: fresh.sessionToken }, deps);
        expect(renewed.output).toEqual({ items: [profile] });
        await expect(execPagesConnector({ ...request, id }, deps)).rejects.toMatchObject({ status: 403 });
      }
    });
  }
});

async function errorPayload(promise: Promise<unknown>) {
  try {
    await promise;
    return null;
  } catch (error) {
    return (error as { payload?: unknown }).payload ?? error;
  }
}

function ownerWorkspace() {
  return {
    mode: "workos" as const,
    user: { id: "user_1" },
    organization: { id: "org_1" },
    membership: { role: testRole("owner") },
  };
}
