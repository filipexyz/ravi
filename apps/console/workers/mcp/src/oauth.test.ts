import { describe, expect, it } from "bun:test";

import type { BridgeRecord, McpDb, OAuthAccessTokenRecord } from "./db";
import { pkceS256, sha256Hex } from "./crypto";
import { CIMD_REREAD_COOLDOWN_MS } from "./cimd";
import { McpHttpError } from "./errors";
import {
  authenticateAccessToken,
  authorizeRedirect,
  bearerTokenFromAuthorization,
  discovery,
  exchangeToken,
  normalizeRequestedScopes,
  parseResourceTarget,
  registerClient,
  scopesForResource,
  scopesSupported,
} from "./oauth";
import { BRIDGE_TOKEN, makeBridge as makeSupportBridge, makeEnv, makeFakeDb } from "./test-support";

describe("MCP OAuth access token handling", () => {
  it("extracts bearer tokens without accepting other auth schemes", () => {
    expect(bearerTokenFromAuthorization("Bearer mcp_at_123")).toBe("mcp_at_123");
    expect(bearerTokenFromAuthorization("bearer   mcp_at_123  ")).toBe("mcp_at_123");
    expect(bearerTokenFromAuthorization("Basic abc")).toBeNull();
    expect(bearerTokenFromAuthorization(null)).toBeNull();
  });

  it("normalizes scopes and always includes connect", () => {
    expect(normalizeRequestedScopes(["mcp.bridge.tools.read", "mcp.bridge.tools.read"])).toEqual([
      "mcp.bridge.connect",
      "mcp.bridge.tools.read",
    ]);
    expect(normalizeRequestedScopes(undefined)).toEqual(["mcp.bridge.connect"]);
    expect(() => normalizeRequestedScopes(["admin"])).toThrow(McpHttpError);
  });

  it("resolves a valid access token to the OAuth client identity", async () => {
    const bridge = makeBridge();
    const token = makeToken();
    const db = makeDb(token);

    const auth = await authenticateAccessToken({
      db,
      bridge,
      authorizationHeader: "Bearer mcp_at_secret",
      now: new Date("2026-05-21T12:00:00Z"),
    });

    expect(auth).toMatchObject({
      oauthClientId: "client-row-1",
      clientId: "mcp_client_1",
      clientName: "Claude Desktop",
      subjectUserId: "user-1",
      scopes: ["mcp.bridge.connect", "mcp.bridge.tools.read"],
    });
    expect(db.queries.some((query) => query.includes("from mcp_oauth_tokens token"))).toBe(true);
    expect(db.queries.filter((query) => query.includes("last_used_at = now()"))).toHaveLength(2);
  });

  it("rejects access tokens for a different bridge", async () => {
    const db = makeDb({ ...makeToken(), bridgeId: "other-bridge" });

    await expect(
      authenticateAccessToken({
        db,
        bridge: makeBridge(),
        authorizationHeader: "Bearer mcp_at_secret",
        now: new Date("2026-05-21T12:00:00Z"),
      }),
    ).rejects.toMatchObject({ status: 403, code: "mcp_forbidden" });
  });

  it("rejects revoked or expired access tokens", async () => {
    const expired = makeDb({
      ...makeToken(),
      accessTokenExpiresAt: new Date("2026-05-21T11:59:59Z"),
    });
    await expect(
      authenticateAccessToken({
        db: expired,
        bridge: makeBridge(),
        authorizationHeader: "Bearer mcp_at_secret",
        now: new Date("2026-05-21T12:00:00Z"),
      }),
    ).rejects.toMatchObject({ status: 401, code: "mcp_unauthorized" });

    const revoked = makeDb({ ...makeToken(), revokedAt: new Date("2026-05-21T11:00:00Z") });
    await expect(
      authenticateAccessToken({
        db: revoked,
        bridge: makeBridge(),
        authorizationHeader: "Bearer mcp_at_secret",
        now: new Date("2026-05-21T12:00:00Z"),
      }),
    ).rejects.toMatchObject({ status: 401, code: "mcp_unauthorized" });
  });
});

function makeBridge(): BridgeRecord {
  return {
    id: "bridge-1",
    organizationId: "org-1",
    projectId: "project-1",
    name: "Default bridge",
    status: "active",
    allowedCapabilityClassesJson: ["read"],
    rateLimitOverridesJson: null,
    cachedToolsJson: null,
    expiresAt: null,
  };
}

function makeToken(): OAuthAccessTokenRecord {
  return {
    id: "token-1",
    bridgeId: "bridge-1",
    oauthClientId: "client-row-1",
    organizationId: "org-1",
    projectId: "project-1",
    subjectUserId: "user-1",
    scopesJson: ["mcp.bridge.tools.read"],
    accessTokenExpiresAt: new Date("2026-05-21T13:00:00Z"),
    revokedAt: null,
    clientId: "mcp_client_1",
    clientName: "Claude Desktop",
    softwareId: "claude",
    softwareVersion: "1.0.0",
  };
}

function makeDb(token: OAuthAccessTokenRecord | null): McpDb & { queries: string[] } {
  const queries: string[] = [];
  const sql = ((strings: TemplateStringsArray) => {
    const query = strings.join("?");
    queries.push(query);
    if (query.includes("from mcp_oauth_tokens token")) return Promise.resolve(token ? [token] : []);
    return Promise.resolve([]);
  }) as unknown as McpDb["sql"];

  return {
    sql,
    queries,
    async close() {},
  };
}

describe("MCP OAuth resource binding (RFC 8707)", () => {
  const env = makeEnv();

  it("parses only this host's bridge and Console MCP servers", () => {
    expect(parseResourceTarget(env, `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`)).toEqual({
      kind: "console",
      bridgeToken: BRIDGE_TOKEN,
      resource: `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`,
    });
    expect(parseResourceTarget(env, `https://mcp.borda.example.test/${BRIDGE_TOKEN}/mcp/`)?.kind).toBe("bridge");
    expect(parseResourceTarget(env, `https://evil.example/${BRIDGE_TOKEN}/mcp`)).toBeNull();
    expect(parseResourceTarget(env, `https://mcp.borda.example.test/${BRIDGE_TOKEN}/other`)).toBeNull();
    expect(parseResourceTarget(env, `https://mcp.borda.example.test/${BRIDGE_TOKEN}/mcp?x=1`)).toBeNull();
    expect(parseResourceTarget(env, "not a url")).toBeNull();
  });

  it("keeps Console scopes off daemon tokens and daemon scopes off Console tokens", () => {
    const all = ["mcp.bridge.connect", "mcp.bridge.tools.invoke", "mcp.console.tools.read", "mcp.console.tools.write"];
    expect(scopesForResource("console", all)).toEqual(["mcp.bridge.connect", "mcp.console.tools.read", "mcp.console.tools.write"]);
    expect(scopesForResource("bridge", all)).toEqual(["mcp.bridge.connect", "mcp.bridge.tools.invoke"]);
  });

  it("accepts the skills scope and keeps it on Console tokens only", () => {
    expect(normalizeRequestedScopes(["mcp.console.skills.read"])).toEqual(["mcp.bridge.connect", "mcp.console.skills.read"]);
    const all = ["mcp.bridge.connect", "mcp.bridge.tools.read", "mcp.console.tools.read", "mcp.console.skills.read"];
    expect(scopesForResource("console", all)).toEqual(["mcp.bridge.connect", "mcp.console.tools.read", "mcp.console.skills.read"]);
    expect(scopesForResource("bridge", all)).toEqual(["mcp.bridge.connect", "mcp.bridge.tools.read"]);
  });

  it("narrows the issued token to the requested resource and rejects another bridge's resource", async () => {
    const verifier = "verifier-abcdefghij-abcdefghij-abcdefghij";
    const authorization = {
      id: "auth-1",
      bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      oauthClientId: "client-row-1",
      organizationId: "org-1",
      projectId: "project-1",
      codeChallenge: await pkceS256(verifier),
      codeChallengeMethod: "S256",
      scopesJson: ["mcp.bridge.connect", "mcp.bridge.tools.read", "mcp.console.tools.read"],
      redirectUri: "https://client.example/callback",
      subjectUserId: "user-1",
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    };
    const client = { id: "client-row-1", clientId: "mcp_client_1", tokenEndpointAuthMethod: "none", clientSecretHash: null };
    const makeTokenDb = (bridge: BridgeRecord) =>
      makeFakeDb([
        { match: "from mcp_oauth_clients", rows: [client] },
        { match: "from mcp_oauth_authorizations", rows: [authorization] },
        { match: "from mcp_bridges", rows: [bridge] },
      ]);
    const body = {
      grant_type: "authorization_code",
      client_id: "mcp_client_1",
      code: "code-1",
      redirect_uri: "https://client.example/callback",
      code_verifier: verifier,
      resource: `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`,
    };

    const db = makeTokenDb(makeSupportBridge());
    const tokens = await exchangeToken({ db, env, body, authorizationHeader: null });
    expect(tokens.scope).toBe("mcp.bridge.connect mcp.console.tools.read");
    const insert = db.queries.find((query) => query.query.includes("insert into mcp_oauth_tokens"));
    expect(JSON.stringify(insert?.values)).toContain("mcp.console.tools.read");
    expect(JSON.stringify(insert?.values)).not.toContain("mcp.bridge.tools.read");

    const otherBridgeDb = makeTokenDb(makeSupportBridge({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }));
    await expect(exchangeToken({ db: otherBridgeDb, env, body, authorizationHeader: null })).rejects.toMatchObject({
      status: 400,
      code: "invalid_target",
    });
    expect(otherBridgeDb.queries.some((query) => query.query.includes("insert into mcp_oauth_tokens"))).toBe(false);
  });

  it("forwards a valid resource to the consent page and defaults a Console resource to read scope", async () => {
    const db = makeFakeDb([
      {
        match: "from mcp_oauth_clients",
        rows: [
          {
            id: "client-row-1",
            bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            clientId: "mcp_client_1",
            redirectUrisJson: ["https://client.example/callback"],
          },
        ],
      },
      { match: "from mcp_bridges", rows: [makeSupportBridge()] },
    ]);
    const url = new URL("https://mcp.borda.example.test/oauth/mcp/authorize");
    url.searchParams.set("client_id", "mcp_client_1");
    url.searchParams.set("redirect_uri", "https://client.example/callback");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("code_challenge", "challenge-abcdefghij-abcdefghij");
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("resource", `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`);

    const response = await authorizeRedirect({ db, env, url });
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://console.plataforma.example.test/mcp/authorize");
    expect(location.searchParams.get("scope")).toBe("mcp.bridge.connect mcp.console.tools.read");
    expect(location.searchParams.get("resource")).toBe(`https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`);

    // Naming the skills scope asks for it; the default without a scope stays read-only.
    url.searchParams.set("scope", "mcp.console.tools.read mcp.console.skills.read");
    const withSkills = new URL((await authorizeRedirect({ db, env, url })).headers.get("location")!);
    expect(withSkills.searchParams.get("scope")).toBe("mcp.bridge.connect mcp.console.tools.read mcp.console.skills.read");
    url.searchParams.delete("scope");

    url.searchParams.set("resource", "https://mcp.borda.example.test/elsewhere");
    await expect(authorizeRedirect({ db, env, url })).rejects.toMatchObject({ status: 400, code: "invalid_target" });
  });
});

describe("MCP OAuth refresh rotation", () => {
  const env = makeEnv();
  const parent = {
    id: "token-1",
    bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    oauthClientId: "client-row-1",
    organizationId: "org-1",
    projectId: "project-1",
    subjectUserId: "user-1",
    refreshTokenHash: "hash",
    scopesJson: ["mcp.bridge.connect", "mcp.console.tools.read"],
    refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
    revokedAt: null,
  };
  const refreshDb = (clientId: string, rotated: boolean) =>
    makeFakeDb([
      { match: "from mcp_oauth_clients", rows: [{ id: "client-row-1", clientId, tokenEndpointAuthMethod: "none", clientSecretHash: null }] },
      { match: "where refresh_token_hash", rows: [parent] },
      { match: "with parent as", rows: rotated ? [{ id: "token-2" }] : [] },
    ]);
  const body = (clientId: string) => ({ grant_type: "refresh_token", client_id: clientId, refresh_token: "mcp_rt_old" });

  it("revokes and issues in one statement; a cloud run client keeps the parent's expiry", async () => {
    const db = refreshDb("ravi-cloud-agents.bridge-1", true);
    const tokens = await exchangeToken({ db, env, body: body("ravi-cloud-agents.bridge-1"), authorizationHeader: null });
    expect(tokens.refresh_token).toStartWith("mcp_rt_");
    const rotation = db.queries.filter((query) => query.query.includes("with parent as"));
    expect(rotation).toHaveLength(1);
    expect(rotation[0]!.query).toContain("revoked_at is null");
    expect(rotation[0]!.values).toContain(true);
    // No separate revoke or insert.
    expect(db.queries.filter((query) => !query.query.includes("with parent as") && query.query.includes("mcp_oauth_tokens") && /update|insert/.test(query.query))).toHaveLength(0);

    const person = refreshDb("mcp_client_1", true);
    await exchangeToken({ db: person, env, body: body("mcp_client_1"), authorizationHeader: null });
    expect(person.queries.find((query) => query.query.includes("with parent as"))!.values).toContain(false);
  });

  it("a refresh token whose parent was revoked meanwhile issues nothing", async () => {
    const db = refreshDb("mcp_client_1", false);
    await expect(exchangeToken({ db, env, body: body("mcp_client_1"), authorizationHeader: null })).rejects.toMatchObject({
      status: 401,
      code: "mcp_unauthorized",
    });
  });
});

describe("MCP OAuth discovery: iss and client metadata documents", () => {
  const env = makeEnv();

  it("the per-bridge document names the bridge in its authorize endpoint and advertises both flags", () => {
    expect(discovery(env, BRIDGE_TOKEN)).toMatchObject({
      issuer: `https://mcp.borda.example.test/${BRIDGE_TOKEN}`,
      authorization_endpoint: `https://mcp.borda.example.test/oauth/mcp/authorize?bridge_token=${BRIDGE_TOKEN}`,
      registration_endpoint: `https://mcp.borda.example.test/oauth/mcp/register?bridge_token=${BRIDGE_TOKEN}`,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  });

  it("the shared document is unchanged and advertises neither flag", () => {
    expect(discovery(env)).toEqual({
      issuer: "https://mcp.borda.example.test",
      authorization_endpoint: "https://mcp.borda.example.test/oauth/mcp/authorize",
      token_endpoint: "https://mcp.borda.example.test/oauth/mcp/token",
      registration_endpoint: "https://mcp.borda.example.test/oauth/mcp/register",
      revocation_endpoint: "https://mcp.borda.example.test/oauth/mcp/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      scopes_supported: scopesSupported(),
    });
  });
});

// A small stand-in for the two tables the authorize and token flows touch: bridges found by token hash, and OAuth
// clients stored per (bridge, client_id), with the registration kind. Every write is recorded.
const CIMD_CLIENT_ID = "https://app.example.com/oauth/client.json";
const OTHER_BRIDGE_TOKEN = "abcdefghijklmnopqrstuvwxyz765432abcdefghijklmnopqrst";

type StoredClient = {
  id: string;
  bridgeId: string;
  organizationId: string;
  projectId: string;
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  softwareId: string | null;
  softwareVersion: string | null;
  redirectUrisJson: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_basic";
  registrationKind: "dcr" | "cimd";
  metadataFetchedAt: Date | null;
};

async function oauthWorld(input: { clients?: StoredClient[]; authorizations?: unknown[]; refreshTokens?: unknown[] } = {}) {
  const bridges = new Map<string, BridgeRecord>([
    [await sha256Hex(BRIDGE_TOKEN), makeSupportBridge()],
    [await sha256Hex(OTHER_BRIDGE_TOKEN), makeSupportBridge({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff" })],
  ]);
  const clients: StoredClient[] = [...(input.clients ?? [])];
  const writes: string[] = [];
  const db = makeFakeDb([
    { match: "from mcp_bridges", rows: (values) => [bridges.get(values[0] as string)].filter(Boolean) },
    {
      match: "insert into mcp_oauth_clients",
      rows: (values) => {
        const [organizationId, projectId, bridgeId, clientId, clientName, softwareId, softwareVersion, redirects] = values as [
          string,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          { json: string[] },
        ];
        writes.push(clientId);
        const existing = clients.find((client) => client.bridgeId === bridgeId && client.clientId === clientId);
        if (existing) {
          if (existing.registrationKind !== "cimd") return [];
          Object.assign(existing, { clientName, softwareId, softwareVersion, redirectUrisJson: redirects.json, metadataFetchedAt: new Date() });
          return [existing];
        }
        const row: StoredClient = {
          id: `client-row-${clients.length + 1}`,
          bridgeId,
          organizationId,
          projectId,
          clientId,
          clientSecretHash: null,
          clientName,
          softwareId,
          softwareVersion,
          redirectUrisJson: redirects.json,
          tokenEndpointAuthMethod: "none",
          registrationKind: "cimd",
          metadataFetchedAt: new Date(),
        };
        clients.push(row);
        return [row];
      },
    },
    {
      match: "and registration_kind = 'cimd'",
      rows: ([bridgeId, clientId]) =>
        clients.filter((client) => client.bridgeId === bridgeId && client.clientId === clientId && client.registrationKind === "cimd"),
    },
    {
      match: "and registration_kind = 'dcr'",
      rows: ([clientId]) => clients.filter((client) => client.clientId === clientId && client.registrationKind === "dcr"),
    },
    { match: "from mcp_oauth_clients\n    where id =", rows: ([id]) => clients.filter((client) => client.id === id) },
    { match: "from mcp_oauth_authorizations", rows: input.authorizations ?? [] },
    { match: "where refresh_token_hash", rows: input.refreshTokens ?? [] },
    { match: "with parent as", rows: [{ id: "token-2" }] },
  ]);
  return { db, clients, writes };
}

function dcrClient(overrides: Partial<StoredClient> = {}): StoredClient {
  return {
    id: "client-row-dcr",
    bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    organizationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    projectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    clientId: "mcp_client_1",
    clientSecretHash: null,
    clientName: "Claude Desktop",
    softwareId: null,
    softwareVersion: null,
    redirectUrisJson: ["https://client.example/callback"],
    tokenEndpointAuthMethod: "none",
    registrationKind: "dcr",
    metadataFetchedAt: null,
    ...overrides,
  };
}

function metadataFetch(document: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    return Response.json({
      client_id: CIMD_CLIENT_ID,
      client_name: "Example App",
      redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback", "https://app.example.com/callback"],
      ...document,
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function authorizeUrl(params: Record<string, string>) {
  const url = new URL("https://mcp.borda.example.test/oauth/mcp/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", "challenge-abcdefghij-abcdefghij");
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", "state-1");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

async function consentLocation(promise: Promise<Response>) {
  const response = await promise;
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location")!);
}

describe("MCP OAuth authorize: client metadata documents (CIMD)", () => {
  const env = makeEnv();
  const issuer = `https://mcp.borda.example.test/${BRIDGE_TOKEN}`;

  it("reads the document, stores the client on the bridge and sends the person to consent with iss", async () => {
    const { db, clients } = await oauthWorld();
    const { fetchImpl, calls } = metadataFetch({ software_id: "example" });
    const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });

    const location = await consentLocation(authorizeRedirect({ db, env, url, fetchImpl }));
    expect(location.origin + location.pathname).toBe("https://console.plataforma.example.test/mcp/authorize");
    expect(location.searchParams.get("client_id")).toBe(CIMD_CLIENT_ID);
    expect(location.searchParams.get("bridge_id")).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(location.searchParams.get("iss")).toBe(issuer);
    expect(location.searchParams.get("state")).toBe("state-1");
    // The bridge token travels inside iss only.
    expect(location.searchParams.has("bridge_token")).toBe(false);
    expect(calls).toEqual([CIMD_CLIENT_ID]);
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({
      bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientId: CIMD_CLIENT_ID,
      clientName: "Example App",
      registrationKind: "cimd",
      tokenEndpointAuthMethod: "none",
      softwareId: "example",
    });
    expect(clients[0]!.metadataFetchedAt).toBeInstanceOf(Date);
  });

  it("finds the bridge from resource alone, and iss is that resource's issuer", async () => {
    const { db, clients } = await oauthWorld();
    const url = authorizeUrl({
      client_id: CIMD_CLIENT_ID,
      redirect_uri: "https://app.example.com/callback",
      resource: `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`,
    });
    const location = await consentLocation(authorizeRedirect({ db, env, url, fetchImpl: metadataFetch().fetchImpl }));
    expect(location.searchParams.get("iss")).toBe(issuer);
    expect(location.searchParams.get("resource")).toBe(`https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`);
    expect(location.searchParams.get("scope")).toBe("mcp.bridge.connect mcp.console.tools.read");
    expect(clients).toHaveLength(1);
  });

  it("authorizes a loopback redirect that carries a port when the document lists it without one", async () => {
    for (const redirect of ["http://127.0.0.1:53121/callback", "http://localhost:8080/callback"]) {
      const { db } = await oauthWorld();
      const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: redirect, bridge_token: BRIDGE_TOKEN });
      const location = await consentLocation(authorizeRedirect({ db, env, url, fetchImpl: metadataFetch().fetchImpl }));
      expect(location.searchParams.get("redirect_uri")).toBe(redirect);
    }
  });

  it("uses a stored document for a day, then reads it again", async () => {
    const now = new Date("2026-11-25T12:00:00Z");
    const stored = dcrClient({
      id: "client-row-cimd",
      clientId: CIMD_CLIENT_ID,
      clientName: "Old name",
      registrationKind: "cimd",
      redirectUrisJson: ["https://app.example.com/callback"],
      metadataFetchedAt: new Date(now.getTime() - 60 * 60 * 1000),
    });
    const fresh = await oauthWorld({ clients: [{ ...stored }] });
    const freshFetch = metadataFetch();
    const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });
    await consentLocation(authorizeRedirect({ db: fresh.db, env, url, fetchImpl: freshFetch.fetchImpl, now }));
    expect(freshFetch.calls).toHaveLength(0);
    expect(fresh.writes).toHaveLength(0);

    const stale = await oauthWorld({ clients: [{ ...stored, metadataFetchedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000) }] });
    const staleFetch = metadataFetch();
    await consentLocation(authorizeRedirect({ db: stale.db, env, url, fetchImpl: staleFetch.fetchImpl, now }));
    expect(staleFetch.calls).toHaveLength(1);
    expect(stale.clients).toHaveLength(1);
    expect(stale.clients[0]).toMatchObject({ id: "client-row-cimd", clientName: "Example App" });

    // A fresh copy that does not list the redirect is read again once, in case the app added it.
    const added = await oauthWorld({ clients: [{ ...stored }] });
    const addedFetch = metadataFetch();
    const loopback = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "http://127.0.0.1:4000/callback", bridge_token: BRIDGE_TOKEN });
    await consentLocation(authorizeRedirect({ db: added.db, env, url: loopback, fetchImpl: addedFetch.fetchImpl, now }));
    expect(addedFetch.calls).toHaveLength(1);
  });

  it("reads a recent copy again for an unlisted redirect at most once per cooldown, and refuses without a fetch meanwhile", async () => {
    const now = new Date("2026-11-25T12:00:00Z");
    const stored = dcrClient({
      id: "client-row-cimd",
      clientId: CIMD_CLIENT_ID,
      registrationKind: "cimd",
      redirectUrisJson: ["https://app.example.com/callback"],
      metadataFetchedAt: new Date(now.getTime() - 60 * 1000),
    });
    const unlisted = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://evil.example.net/callback", bridge_token: BRIDGE_TOKEN });
    const recent = await oauthWorld({ clients: [{ ...stored }] });
    const recentFetch = metadataFetch();
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await expect(authorizeRedirect({ db: recent.db, env, url: unlisted, fetchImpl: recentFetch.fetchImpl, now })).rejects.toMatchObject({
        status: 400,
        code: "payload_invalid",
      });
    }
    expect(recentFetch.calls).toHaveLength(0);
    expect(recent.writes).toHaveLength(0);

    // Past the cooldown the copy is read once more; a document that still does not list the redirect is refused.
    const older = await oauthWorld({ clients: [{ ...stored, metadataFetchedAt: new Date(now.getTime() - CIMD_REREAD_COOLDOWN_MS - 1000) }] });
    const olderFetch = metadataFetch();
    await expect(authorizeRedirect({ db: older.db, env, url: unlisted, fetchImpl: olderFetch.fetchImpl, now })).rejects.toMatchObject({ status: 400 });
    expect(olderFetch.calls).toHaveLength(1);
  });

  it("refreshes a stored copy on a refused re-read, so repeated refusals past the cooldown cost one read per cooldown", async () => {
    // The fake store stamps a refresh with the wall clock, as Postgres stamps it with now().
    const start = new Date();
    const stored = dcrClient({
      id: "client-row-cimd",
      clientId: CIMD_CLIENT_ID,
      clientName: "Old Name",
      registrationKind: "cimd",
      redirectUrisJson: ["https://app.example.com/callback"],
      metadataFetchedAt: new Date(start.getTime() - CIMD_REREAD_COOLDOWN_MS - 1000),
    });
    const world = await oauthWorld({ clients: [{ ...stored }] });
    const { fetchImpl, calls } = metadataFetch();
    const unlisted = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://evil.example.net/callback", bridge_token: BRIDGE_TOKEN });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const now = new Date(start.getTime() + attempt * 1000);
      await expect(authorizeRedirect({ db: world.db, env, url: unlisted, fetchImpl, now })).rejects.toMatchObject({
        status: 400,
        code: "payload_invalid",
      });
    }
    expect(calls).toHaveLength(1);
    // The one read refreshed the stored row (the same row, not a new one) with the document as it is now.
    expect(world.clients).toHaveLength(1);
    expect(world.clients[0]).toMatchObject({ id: "client-row-cimd", clientName: "Example App" });
    expect(world.clients[0]!.redirectUrisJson).toContain("http://127.0.0.1/callback");
  });

  it("spends the metadata_fetch bucket on every read and stores no row for a URL the bridge does not know", async () => {
    const { db, writes, clients } = await oauthWorld();
    const buckets: string[] = [];
    const limitBridge = async (bridgeId: string, bucket: string) => {
      buckets.push(`${bridgeId}:${bucket}`);
    };
    const calls: string[] = [];
    const missing = (async (url: string) => {
      calls.push(url);
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(authorizeRedirect({ db, env, url, fetchImpl: missing, limitBridge })).rejects.toMatchObject({ status: 400 });
    }
    // A URL that is not stored has no cooldown: each read is bounded only by the bucket.
    expect(calls).toHaveLength(3);
    expect(buckets).toEqual(Array.from({ length: 3 }, () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:metadata_fetch"));
    const unlisted = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://evil.example.net/callback", bridge_token: BRIDGE_TOKEN });
    await expect(authorizeRedirect({ db, env, url: unlisted, fetchImpl: metadataFetch().fetchImpl, limitBridge })).rejects.toMatchObject({
      status: 400,
    });
    expect(writes).toHaveLength(0);
    expect(clients).toHaveLength(0);
  });

  it("spends the metadata_fetch bucket before reading a document and the registration bucket before writing a client row", async () => {
    const { db, writes } = await oauthWorld();
    const { fetchImpl, calls } = metadataFetch();
    const limited: string[] = [];
    const limitBridge = async (bridgeId: string, bucket: string) => {
      limited.push(`${bridgeId}:${bucket}`);
      throw new McpHttpError(429, "mcp_rate_limited", "Rate limit exceeded");
    };
    const cimd = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });
    await expect(authorizeRedirect({ db, env, url: cimd, fetchImpl, limitBridge })).rejects.toMatchObject({ status: 429, code: "mcp_rate_limited" });
    await expect(
      registerClient({ db, bridgeToken: BRIDGE_TOKEN, body: { redirect_uris: ["https://app.example.com/callback"] }, limitBridge }),
    ).rejects.toMatchObject({ status: 429 });
    expect(limited).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:metadata_fetch", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:registration"]);
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("spends nothing on a refused registration or on an authorize that reads no document", async () => {
    const now = new Date("2026-11-25T12:00:00Z");
    const storedCimd = dcrClient({
      id: "client-row-cimd",
      clientId: CIMD_CLIENT_ID,
      registrationKind: "cimd",
      redirectUrisJson: ["https://app.example.com/callback"],
      metadataFetchedAt: new Date(now.getTime() - 60 * 60 * 1000),
    });
    const { db } = await oauthWorld({ clients: [dcrClient(), storedCimd] });
    const { fetchImpl, calls } = metadataFetch();
    const limited: string[] = [];
    const limitBridge = async (_bridgeId: string, bucket: string) => {
      limited.push(bucket);
      throw new McpHttpError(429, "mcp_rate_limited", "Rate limit exceeded");
    };
    for (const body of [{}, { redirect_uris: ["javascript:alert(1)"] }, { redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "x" }]) {
      await expect(registerClient({ db, bridgeToken: BRIDGE_TOKEN, body, limitBridge })).rejects.toMatchObject({ status: 400 });
    }
    // A registered client and a stored, current document sign in even while both buckets are spent.
    await consentLocation(
      authorizeRedirect({ db, env, url: authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "https://client.example/callback" }), limitBridge }),
    );
    await consentLocation(
      authorizeRedirect({
        db,
        env,
        url: authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN }),
        fetchImpl,
        limitBridge,
        now,
      }),
    );
    expect(limited).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("one URL used on two bridges gives two rows, one per bridge", async () => {
    const { db, clients } = await oauthWorld();
    const { fetchImpl } = metadataFetch();
    for (const token of [BRIDGE_TOKEN, OTHER_BRIDGE_TOKEN]) {
      const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: token });
      const location = await consentLocation(authorizeRedirect({ db, env, url, fetchImpl }));
      expect(location.searchParams.get("iss")).toBe(`https://mcp.borda.example.test/${token}`);
    }
    expect(clients.map((client) => client.bridgeId).sort()).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "ffffffff-ffff-4fff-8fff-ffffffffffff",
    ]);
  });

  it("refuses without a known bridge, and never reads the document then", async () => {
    const { db, writes } = await oauthWorld();
    const { fetchImpl, calls } = metadataFetch();
    const noBridge = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback" });
    await expect(authorizeRedirect({ db, env, url: noBridge, fetchImpl })).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
    const unknownToken = authorizeUrl({
      client_id: CIMD_CLIENT_ID,
      redirect_uri: "https://app.example.com/callback",
      bridge_token: "unknownunknownunknownunknown",
    });
    await expect(authorizeRedirect({ db, env, url: unknownToken, fetchImpl })).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
    const unknownResource = authorizeUrl({
      client_id: CIMD_CLIENT_ID,
      redirect_uri: "https://app.example.com/callback",
      resource: "https://mcp.borda.example.test/unknownunknownunknownunknown/console/mcp",
    });
    await expect(authorizeRedirect({ db, env, url: unknownResource, fetchImpl })).rejects.toMatchObject({ status: 400 });
    // bridge_token and resource naming two bridges.
    const split = authorizeUrl({
      client_id: CIMD_CLIENT_ID,
      redirect_uri: "https://app.example.com/callback",
      bridge_token: BRIDGE_TOKEN,
      resource: `https://mcp.borda.example.test/${OTHER_BRIDGE_TOKEN}/console/mcp`,
    });
    await expect(authorizeRedirect({ db, env, url: split, fetchImpl })).rejects.toMatchObject({ status: 400, code: "invalid_target" });
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("refuses a bad document or an unlisted redirect, and stores nothing", async () => {
    const cases: { label: string; url: Record<string, string>; fetchImpl: typeof fetch }[] = [
      {
        label: "document names another client_id",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback" },
        fetchImpl: metadataFetch({ client_id: "https://evil.example.com/oauth/client.json" }).fetchImpl,
      },
      {
        label: "redirect_uri not listed",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "https://evil.example.com/callback" },
        fetchImpl: metadataFetch().fetchImpl,
      },
      {
        label: "loopback on another path",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "http://127.0.0.1:5000/steal" },
        fetchImpl: metadataFetch().fetchImpl,
      },
      {
        label: "http client_id",
        url: { client_id: "http://app.example.com/oauth/client.json", redirect_uri: "https://app.example.com/callback" },
        fetchImpl: metadataFetch().fetchImpl,
      },
      {
        label: "IP literal",
        url: { client_id: "https://203.0.113.7/oauth/client.json", redirect_uri: "https://app.example.com/callback" },
        fetchImpl: metadataFetch().fetchImpl,
      },
      {
        // A document listing a script redirect never reaches the consent page, whose Allow button would navigate to it.
        label: "javascript: redirect listed and requested",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "javascript:alert(document.domain)//" },
        fetchImpl: metadataFetch({ redirect_uris: ["javascript:alert(document.domain)//"] }).fetchImpl,
      },
      {
        label: "3xx answer",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback" },
        fetchImpl: (async () =>
          new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } })) as unknown as typeof fetch,
      },
      {
        label: "oversize body",
        url: { client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback" },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              client_id: CIMD_CLIENT_ID,
              client_name: "Big",
              redirect_uris: ["https://app.example.com/callback"],
              padding: "x".repeat(17 * 1024),
            }),
          )) as unknown as typeof fetch,
      },
      {
        label: "client_id over 2048 characters",
        url: { client_id: `https://app.example.com/${"a".repeat(2100)}`, redirect_uri: "https://app.example.com/callback" },
        fetchImpl: metadataFetch().fetchImpl,
      },
    ];
    for (const testCase of cases) {
      const { db, writes } = await oauthWorld();
      const url = authorizeUrl({ ...testCase.url, bridge_token: BRIDGE_TOKEN });
      await expect(authorizeRedirect({ db, env, url, fetchImpl: testCase.fetchImpl })).rejects.toMatchObject({
        status: 400,
        code: "payload_invalid",
      });
      expect({ label: testCase.label, writes }).toEqual({ label: testCase.label, writes: [] });
    }
  });

  it("refuses a slow document after 3 s and stores nothing", async () => {
    const { db, writes } = await oauthWorld();
    const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });
    const hanging = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const started = Date.now();
    await expect(authorizeRedirect({ db, env, url, fetchImpl: hanging })).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(4_500);
    expect(writes).toEqual([]);
  }, 10_000);

  it("never overwrites a dynamically registered row that shares the id", async () => {
    // Not reachable with Ravi's own ids (registration ids are never URLs), but the upsert is guarded all the same.
    const { db, clients } = await oauthWorld({ clients: [dcrClient({ clientId: CIMD_CLIENT_ID })] });
    const url = authorizeUrl({ client_id: CIMD_CLIENT_ID, redirect_uri: "https://app.example.com/callback", bridge_token: BRIDGE_TOKEN });
    await expect(authorizeRedirect({ db, env, url, fetchImpl: metadataFetch().fetchImpl })).rejects.toMatchObject({ status: 400 });
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ registrationKind: "dcr", clientName: "Claude Desktop" });
  });
});

describe("MCP OAuth dynamic registration: redirect URIs", () => {
  async function registrationWorld() {
    const bridge = makeSupportBridge();
    const bridgeHash = await sha256Hex(BRIDGE_TOKEN);
    const inserted: unknown[] = [];
    const db = makeFakeDb([
      { match: "from mcp_bridges", rows: (values) => (values[0] === bridgeHash ? [bridge] : []) },
      {
        match: "insert into mcp_oauth_clients",
        rows: (values) => {
          const redirects = values[8] as { json: string[] };
          inserted.push(redirects.json);
          return [{ clientId: values[3], clientName: values[5], redirectUrisJson: redirects.json }];
        },
      },
    ]);
    return { db, inserted };
  }

  it("registers https, loopback http and a native app's own scheme", async () => {
    const { db, inserted } = await registrationWorld();
    const redirectUris = ["https://app.example.com/callback", "http://127.0.0.1/callback", "cursor://anysphere.cursor-retrieval/oauth/cb"];
    const answer = await registerClient({ db, bridgeToken: BRIDGE_TOKEN, body: { client_name: "App", redirect_uris: redirectUris } });
    expect(answer.redirect_uris).toEqual(redirectUris);
    expect(inserted).toEqual([redirectUris]);
  });

  it("stores the client_name without control, format or separator characters, and the default name when nothing is left", async () => {
    const names: unknown[] = [];
    for (const clientName of ["Claude\u202eedoc\u200b", "\u202e\u2066 \u2069"]) {
      const { db } = await registrationWorld();
      const answer = await registerClient({
        db,
        bridgeToken: BRIDGE_TOKEN,
        body: { client_name: clientName, redirect_uris: ["https://app.example.com/callback"] },
      });
      names.push(answer.client_name);
      const insert = db.queries.find((query) => query.query.includes("insert into mcp_oauth_clients"));
      expect(insert?.values[5]).toBe(answer.client_name);
    }
    expect(names).toEqual(["Claudeedoc", "MCP Client"]);
  });

  it("refuses a redirect that would run script where the consent form navigates, and plain http off loopback", async () => {
    for (const uri of [
      "javascript:alert(document.domain)//",
      "data:text/html,hi",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://app.example.com/x",
      "http://app.example.com/callback",
      "not a url",
    ]) {
      const { db, inserted } = await registrationWorld();
      await expect(
        registerClient({ db, bridgeToken: BRIDGE_TOKEN, body: { client_name: "App", redirect_uris: ["https://app.example.com/cb", uri] } }),
      ).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
      expect({ uri, inserted }).toEqual({ uri, inserted: [] });
    }
  });
});

describe("MCP OAuth authorize: iss and dynamically registered clients", () => {
  const env = makeEnv();

  it("adds iss with bridge_token or resource, and none without either (the shared-issuer flow is unchanged)", async () => {
    const { db } = await oauthWorld({ clients: [dcrClient()] });
    const withToken = await consentLocation(
      authorizeRedirect({ db, env, url: authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "https://client.example/callback", bridge_token: BRIDGE_TOKEN }) }),
    );
    expect(withToken.searchParams.get("iss")).toBe(`https://mcp.borda.example.test/${BRIDGE_TOKEN}`);
    expect(withToken.searchParams.has("bridge_token")).toBe(false);

    const withResource = await consentLocation(
      authorizeRedirect({
        db,
        env,
        url: authorizeUrl({
          client_id: "mcp_client_1",
          redirect_uri: "https://client.example/callback",
          resource: `https://mcp.borda.example.test/${BRIDGE_TOKEN}/mcp`,
        }),
      }),
    );
    expect(withResource.searchParams.get("iss")).toBe(`https://mcp.borda.example.test/${BRIDGE_TOKEN}`);

    const shared = await consentLocation(
      authorizeRedirect({ db, env, url: authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "https://client.example/callback" }) }),
    );
    expect(shared.searchParams.has("iss")).toBe(false);
    expect(Object.fromEntries(shared.searchParams)).toEqual({
      response_type: "code",
      code_challenge: "challenge-abcdefghij-abcdefghij",
      code_challenge_method: "S256",
      state: "state-1",
      client_id: "mcp_client_1",
      redirect_uri: "https://client.example/callback",
      bridge_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      scope: "mcp.bridge.connect",
    });
  });

  it("drops an iss the client put on the request", async () => {
    const { db } = await oauthWorld({ clients: [dcrClient()] });
    const forged = await consentLocation(
      authorizeRedirect({
        db,
        env,
        url: authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "https://client.example/callback", iss: "https://evil.example.com" }),
      }),
    );
    expect(forged.searchParams.has("iss")).toBe(false);
  });

  it("refuses a bridge_token that is not the client's bridge", async () => {
    const { db } = await oauthWorld({ clients: [dcrClient()] });
    const url = authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "https://client.example/callback", bridge_token: OTHER_BRIDGE_TOKEN });
    await expect(authorizeRedirect({ db, env, url })).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
  });

  it("keeps the exact redirect match and finds registered clients among dynamic registrations only", async () => {
    const { db } = await oauthWorld({
      clients: [dcrClient({ redirectUrisJson: ["http://127.0.0.1/callback"] })],
    });
    const url = authorizeUrl({ client_id: "mcp_client_1", redirect_uri: "http://127.0.0.1:5000/callback" });
    await expect(authorizeRedirect({ db, env, url })).rejects.toMatchObject({ status: 400, code: "payload_invalid" });
    expect(db.queries.find((query) => query.query.includes("where client_id = ?"))!.query).toContain("registration_kind = 'dcr'");
  });
});

describe("MCP OAuth token endpoint: client metadata document clients", () => {
  const env = makeEnv();
  const verifier = "verifier-abcdefghij-abcdefghij-abcdefghij";
  const cimdRow = (overrides: Partial<StoredClient> = {}) =>
    dcrClient({
      id: "client-row-cimd",
      clientId: CIMD_CLIENT_ID,
      registrationKind: "cimd",
      redirectUrisJson: ["http://127.0.0.1/callback"],
      metadataFetchedAt: new Date(),
      ...overrides,
    });
  const authorizationFor = async (oauthClientId: string) => ({
    id: "auth-1",
    bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    oauthClientId,
    organizationId: "org-1",
    projectId: "project-1",
    codeChallenge: await pkceS256(verifier),
    codeChallengeMethod: "S256",
    scopesJson: ["mcp.bridge.connect", "mcp.console.tools.read"],
    redirectUri: "http://127.0.0.1:53121/callback",
    subjectUserId: "user-1",
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
  });
  const codeBody = (clientId: string) => ({
    grant_type: "authorization_code",
    client_id: clientId,
    code: "code-1",
    redirect_uri: "http://127.0.0.1:53121/callback",
    code_verifier: verifier,
  });

  it("resolves a URL client_id through the code and issues tokens", async () => {
    const { db } = await oauthWorld({ clients: [cimdRow()], authorizations: [await authorizationFor("client-row-cimd")] });
    const tokens = await exchangeToken({ db, env, body: codeBody(CIMD_CLIENT_ID), authorizationHeader: null });
    expect(tokens.access_token).toStartWith("mcp_at_");
    expect(tokens.scope).toBe("mcp.bridge.connect mcp.console.tools.read");
    const insert = db.queries.find((query) => query.query.includes("insert into mcp_oauth_tokens"));
    expect(insert?.values).toContain("client-row-cimd");
  });

  it("a code exchanged under another client_id fails", async () => {
    const other = cimdRow({ id: "client-row-other", clientId: "https://other.example.com/oauth/client.json" });
    // A code of the metadata document client presented with another document URL...
    const asOtherUrl = await oauthWorld({ clients: [cimdRow(), other], authorizations: [await authorizationFor("client-row-cimd")] });
    await expect(
      exchangeToken({ db: asOtherUrl.db, env, body: codeBody("https://other.example.com/oauth/client.json"), authorizationHeader: null }),
    ).rejects.toMatchObject({ status: 401, code: "mcp_unauthorized" });
    // ...or with a dynamically registered client's id...
    const asDcr = await oauthWorld({ clients: [cimdRow(), dcrClient()], authorizations: [await authorizationFor("client-row-cimd")] });
    await expect(exchangeToken({ db: asDcr.db, env, body: codeBody("mcp_client_1"), authorizationHeader: null })).rejects.toMatchObject({
      status: 401,
      code: "mcp_unauthorized",
    });
    // ...and a dynamically registered client's code presented with a document URL.
    const dcrCode = await oauthWorld({ clients: [cimdRow(), dcrClient()], authorizations: [await authorizationFor("client-row-dcr")] });
    await expect(exchangeToken({ db: dcrCode.db, env, body: codeBody(CIMD_CLIENT_ID), authorizationHeader: null })).rejects.toMatchObject({
      status: 401,
      code: "mcp_unauthorized",
    });
    // An unknown code with a URL client_id.
    const noCode = await oauthWorld({ clients: [cimdRow()] });
    await expect(exchangeToken({ db: noCode.db, env, body: codeBody(CIMD_CLIENT_ID), authorizationHeader: null })).rejects.toMatchObject({
      status: 401,
      code: "mcp_unauthorized",
    });
    for (const world of [asOtherUrl, asDcr, dcrCode, noCode]) {
      expect(world.db.queries.some((query) => query.query.includes("insert into mcp_oauth_tokens"))).toBe(false);
    }
  });

  it("refreshes through the refresh token's row, and refuses another client_id", async () => {
    const parent = {
      id: "token-1",
      bridgeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      oauthClientId: "client-row-cimd",
      organizationId: "org-1",
      projectId: "project-1",
      subjectUserId: "user-1",
      refreshTokenHash: "hash",
      scopesJson: ["mcp.bridge.connect", "mcp.console.tools.read"],
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
      revokedAt: null,
    };
    const body = (clientId: string) => ({ grant_type: "refresh_token", client_id: clientId, refresh_token: "mcp_rt_old" });
    const ok = await oauthWorld({ clients: [cimdRow()], refreshTokens: [parent] });
    expect((await exchangeToken({ db: ok.db, env, body: body(CIMD_CLIENT_ID), authorizationHeader: null })).refresh_token).toStartWith("mcp_rt_");

    const wrong = await oauthWorld({ clients: [cimdRow()], refreshTokens: [parent] });
    await expect(
      exchangeToken({ db: wrong.db, env, body: body("https://other.example.com/oauth/client.json"), authorizationHeader: null }),
    ).rejects.toMatchObject({ status: 401, code: "mcp_unauthorized" });
    expect(wrong.db.queries.some((query) => query.query.includes("with parent as"))).toBe(false);
  });
});
