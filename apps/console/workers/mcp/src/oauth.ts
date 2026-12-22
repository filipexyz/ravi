import {
  consumeAuthorization,
  createOAuthClient,
  createOAuthToken,
  findAccessTokenByHash,
  findAuthorizationByCodeHash,
  findBridgeByToken,
  findClientByClientId,
  findClientById,
  findMetadataClient,
  findRefreshToken,
  markOAuthAccessTokenUsed,
  revokeTokenByHash,
  rotateOAuthToken,
  upsertMetadataClient,
  type BridgeRecord,
  type McpDb,
  type OAuthAccessTokenRecord,
  type OAuthAuthorizationRecord,
  type OAuthClientRecord,
} from "./db";
import type { McpWorkerEnv } from "./env";
import { McpHttpError } from "./errors";
import { pkceS256, randomBase64Url, sha256Hex } from "./crypto";
import {
  CIMD_REFRESH_AFTER_MS,
  CIMD_REREAD_COOLDOWN_MS,
  CLIENT_ID_MAX_LENGTH,
  cleanClientName,
  fetchClientMetadata,
  isUrlClientId,
  redirectUriAllowed,
  redirectUriRegistrable,
} from "./cimd";

/** Scopes of the daemon bridge resource (`/{bridge_token}/mcp`). */
export const BRIDGE_RESOURCE_SCOPES = [
  "mcp.bridge.connect",
  "mcp.bridge.tools.read",
  "mcp.bridge.tools.invoke",
  "mcp.bridge.tools.invoke_destructive",
  "mcp.bridge.resources.read",
  "mcp.bridge.prompts.read",
] as const;

/**
 * Scopes of the Console mode resource (`/{bridge_token}/console/mcp`): the
 * Console operation registry as the signed-in person. `read` lists tools and
 * runs read operations; `write` also runs write operations, each only after
 * the person confirmed it; `skills` offers the organization's published
 * Library skills (2026-07-28 generation only). The Console keeps the same list
 * in its scope catalog (`src/server/mcp/scopes.ts`), and its `scopes.test.ts`
 * keeps the two equal.
 */
export const CONSOLE_SCOPES = {
  read: "mcp.console.tools.read",
  write: "mcp.console.tools.write",
  skills: "mcp.console.skills.read",
} as const;
export const CONSOLE_RESOURCE_SCOPES = [CONSOLE_SCOPES.read, CONSOLE_SCOPES.write, CONSOLE_SCOPES.skills] as const;

const SUPPORTED_SCOPES: string[] = [...BRIDGE_RESOURCE_SCOPES, ...CONSOLE_RESOURCE_SCOPES];
const SUPPORTED_SCOPE_SET = new Set(SUPPORTED_SCOPES);
const MANDATORY_CONNECT_SCOPE = "mcp.bridge.connect";

/** The two MCP servers one bridge URL token serves. */
export type McpResourceKind = "bridge" | "console";
export type McpResourceTarget = { kind: McpResourceKind; bridgeToken: string; resource: string };

export type McpAccessTokenContext = {
  tokenId: string;
  oauthClientId: string;
  clientId: string;
  clientName: string;
  softwareId: string | null;
  softwareVersion: string | null;
  subjectUserId: string;
  scopes: string[];
};

export function baseUrl(env: McpWorkerEnv) {
  return env.RAVI_MCP_BASE_URL.replace(/\/$/, "");
}

/**
 * RFC 8414 metadata. Without a bridge token it is the shared issuer. With one
 * (`/.well-known/oauth-authorization-server/{bridge_token}`) the issuer is
 * `{base}/{bridge_token}` and the registration and authorization endpoints
 * carry the bridge, so a standard MCP client can register (RFC 7591) without
 * knowing Ravi's `bridge_token` query parameter, and every authorization
 * response can name its issuer (RFC 9207). Only the per-bridge document
 * advertises `iss` and client metadata documents: the shared one cannot know
 * the issuer of an authorize request that names no bridge.
 */
export function discovery(env: McpWorkerEnv, bridgeToken?: string | null) {
  const base = baseUrl(env);
  const issuer = bridgeToken ? `${base}/${bridgeToken}` : base;
  const bridgeQuery = bridgeToken ? `?bridge_token=${encodeURIComponent(bridgeToken)}` : "";
  return {
    issuer,
    authorization_endpoint: `${base}/oauth/mcp/authorize${bridgeQuery}`,
    token_endpoint: `${base}/oauth/mcp/token`,
    registration_endpoint: `${base}/oauth/mcp/register${bridgeQuery}`,
    revocation_endpoint: `${base}/oauth/mcp/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    scopes_supported: SUPPORTED_SCOPES,
    ...(bridgeToken
      ? { authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true }
      : {}),
  };
}

/** The canonical resource URL (RFC 8707) of one of a bridge's MCP servers. */
export function resourceUrl(env: McpWorkerEnv, kind: McpResourceKind, bridgeToken: string) {
  return kind === "console" ? `${baseUrl(env)}/${bridgeToken}/console/mcp` : `${baseUrl(env)}/${bridgeToken}/mcp`;
}

/** Where the RFC 9728 metadata of that resource lives (path-inserted well-known URI). */
export function protectedResourceMetadataUrl(env: McpWorkerEnv, kind: McpResourceKind, bridgeToken: string) {
  const path = kind === "console" ? `${bridgeToken}/console/mcp` : `${bridgeToken}/mcp`;
  return `${baseUrl(env)}/.well-known/oauth-protected-resource/${path}`;
}

/**
 * RFC 9728 protected resource metadata. With a target it describes that MCP
 * server; without one (`/.well-known/oauth-protected-resource`) it describes
 * the host and points at the shared issuer.
 */
export function protectedResourceMetadata(env: McpWorkerEnv, target?: Omit<McpResourceTarget, "resource"> | null) {
  const base = baseUrl(env);
  if (!target) {
    return {
      resource: base,
      authorization_servers: [base],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "Ravi MCP",
    };
  }
  return {
    resource: resourceUrl(env, target.kind, target.bridgeToken),
    authorization_servers: [`${base}/${target.bridgeToken}`],
    scopes_supported: target.kind === "console" ? [...CONSOLE_RESOURCE_SCOPES] : [...BRIDGE_RESOURCE_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: target.kind === "console" ? "Ravi Console" : "Ravi MCP Bridge",
  };
}

/** Parses a `resource` value (RFC 8707) into one of this host's MCP servers, or null. */
export function parseResourceTarget(env: McpWorkerEnv, resource: string): McpResourceTarget | null {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }
  if (url.origin !== new URL(baseUrl(env)).origin || url.search || url.hash) return null;
  const match = url.pathname.match(/^\/([A-Za-z0-9_-]{16,128})\/(console\/)?mcp\/?$/);
  if (!match) return null;
  const bridgeToken = match[1]!;
  const kind: McpResourceKind = match[2] ? "console" : "bridge";
  return { kind, bridgeToken, resource: resourceUrl(env, kind, bridgeToken) };
}

/**
 * Binds a request to a resource (RFC 8707): the resource must be one of the
 * MCP servers of the bridge the client registered on, else `invalid_target`.
 */
export async function resolveResourceForBridge(input: {
  db: McpDb;
  env: McpWorkerEnv;
  resource: string;
  bridgeId: string;
}): Promise<McpResourceTarget> {
  const target = parseResourceTarget(input.env, input.resource);
  if (!target) throw new McpHttpError(400, "invalid_target", "resource is not an MCP server of this host");
  const bridge = await findBridgeByToken(input.db, target.bridgeToken);
  if (!bridge || bridge.id !== input.bridgeId) {
    throw new McpHttpError(400, "invalid_target", "resource does not belong to this client's bridge");
  }
  return target;
}

/**
 * The scopes a token for `kind` keeps: Console scopes stay off daemon bridge
 * tokens and daemon scopes off Console tokens, so a token minted for one MCP
 * server cannot be replayed against the other (audience binding by scope).
 */
export function scopesForResource(kind: McpResourceKind, scopes: string[]): string[] {
  const allowed = new Set<string>(kind === "console" ? [MANDATORY_CONNECT_SCOPE, ...CONSOLE_RESOURCE_SCOPES] : BRIDGE_RESOURCE_SCOPES);
  return normalizeRequestedScopes(scopes.filter((scope) => allowed.has(scope)));
}

/**
 * The OAuth budgets of a bridge, one bucket each: `registration` is spent by a valid dynamic registration just before its
 * client row is written, `metadata_fetch` just before a client metadata document is read from its URL. An authorize request
 * that reads no document (a registered client, or a stored copy of a document read in the last day) spends nothing, so
 * neither bucket can keep a member from signing in with such a client. Throws `429 mcp_rate_limited` when the bucket is spent. The
 * Worker's entry wires it to the rate-limit Durable Objects (`index.ts`); without it nothing is limited (unit tests).
 */
export type OAuthBucket = "registration" | "metadata_fetch";
export type OAuthBridgeLimiter = (bridgeId: string, bucket: OAuthBucket) => Promise<void>;

export async function registerClient(input: {
  db: McpDb;
  bridgeToken: string | null;
  body: Record<string, unknown>;
  limitBridge?: OAuthBridgeLimiter;
}) {
  if (!input.bridgeToken) throw new McpHttpError(400, "payload_invalid", "bridge token required");
  const bridge = await findBridgeByToken(input.db, input.bridgeToken);
  if (!bridge) throw new McpHttpError(404, "not_found", "bridge not found");

  const redirectUris = stringArray(input.body.redirect_uris);
  const clientName = cleanClientName(stringField(input.body, "client_name") ?? "") || "MCP Client";
  if (redirectUris.length === 0) throw new McpHttpError(400, "payload_invalid", "redirect_uris required");
  // https, loopback http or a native app's own scheme; never a scheme that runs script where the consent form navigates.
  if (!redirectUris.every(redirectUriRegistrable)) {
    throw new McpHttpError(400, "payload_invalid", "redirect_uris must be https, loopback http or a private-use scheme");
  }

  const authMethod = stringField(input.body, "token_endpoint_auth_method") ?? "none";
  if (authMethod !== "none" && authMethod !== "client_secret_basic") {
    throw new McpHttpError(400, "payload_invalid", "unsupported auth method");
  }

  // Only a valid registration spends the budget: an empty or refused body writes nothing and costs nothing.
  await input.limitBridge?.(bridge.id, "registration");

  const clientId = `mcp_client_${randomBase64Url(24)}`;
  const clientSecret = authMethod === "client_secret_basic" ? randomBase64Url(32) : null;
  const client = await createOAuthClient({
    db: input.db,
    bridge,
    clientId,
    clientSecretHash: clientSecret ? await sha256Hex(clientSecret) : null,
    clientName,
    softwareId: stringField(input.body, "software_id"),
    softwareVersion: stringField(input.body, "software_version"),
    redirectUris,
    grantTypes: stringArray(input.body.grant_types, ["authorization_code", "refresh_token"]),
    tokenEndpointAuthMethod: authMethod,
  });

  return {
    client_id: client.clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: client.clientName,
    redirect_uris: client.redirectUrisJson,
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: authMethod,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
  };
}

/**
 * `GET /oauth/mcp/authorize`: checks the request, resolves the client and its
 * bridge, and sends the person to the Console consent page.
 *
 * The bridge comes from `bridge_token` (the per-bridge `authorization_endpoint`
 * carries it, and it must name the client's bridge) or from `resource`. When
 * either is present the issuer `{base}/{token}` is passed on as `iss`, which
 * the Console checks against the bridge and appends to the authorization
 * response (RFC 9207), except on a plain http redirect off loopback. A client whose `client_id` is a URL is a client
 * metadata document client: it needs a known bridge, and its document is read
 * and stored per bridge before the consent page sees it.
 */
export async function authorizeRedirect(input: {
  db: McpDb;
  env: McpWorkerEnv;
  url: URL;
  fetchImpl?: typeof fetch;
  now?: Date;
  limitBridge?: OAuthBridgeLimiter;
}) {
  const clientId = input.url.searchParams.get("client_id");
  const redirectUri = input.url.searchParams.get("redirect_uri");
  const responseType = input.url.searchParams.get("response_type");
  const codeChallenge = input.url.searchParams.get("code_challenge");
  const codeChallengeMethod = input.url.searchParams.get("code_challenge_method");

  if (
    !clientId ||
    !redirectUri ||
    responseType !== "code" ||
    !codeChallenge ||
    codeChallengeMethod !== "S256" ||
    clientId.length > CLIENT_ID_MAX_LENGTH
  ) {
    throw new McpHttpError(400, "payload_invalid", "invalid authorization request");
  }

  const bridgeToken = input.url.searchParams.get("bridge_token");
  const bridgeFromToken = bridgeToken ? await findBridgeByToken(input.db, bridgeToken) : null;
  if (bridgeToken && !bridgeFromToken) throw unknownClient();
  const resource = input.url.searchParams.get("resource");

  let client: OAuthClientRecord;
  let target: McpResourceTarget | null;
  if (isUrlClientId(clientId)) {
    const resourceTarget = resource ? parseResourceTarget(input.env, resource) : null;
    if (resource && !resourceTarget) throw new McpHttpError(400, "invalid_target", "resource is not an MCP server of this host");
    // A metadata document client is stored per bridge, so the bridge must be known before anything is read or written.
    const bridge = bridgeFromToken ?? (resourceTarget ? await findBridgeByToken(input.db, resourceTarget.bridgeToken) : null);
    if (!bridge) throw unknownClient();
    target = resource
      ? await resolveResourceForBridge({ db: input.db, env: input.env, resource, bridgeId: bridge.id })
      : null;
    client = await resolveMetadataClient({
      db: input.db,
      bridge,
      clientId,
      redirectUri,
      fetchImpl: input.fetchImpl,
      limitBridge: input.limitBridge,
      now: input.now ?? new Date(),
    });
  } else {
    const registered = await findClientByClientId(input.db, clientId);
    if (!registered || !redirectUriAllowed(registered, redirectUri)) throw unknownClient();
    if (bridgeFromToken && bridgeFromToken.id !== registered.bridgeId) throw unknownClient();
    client = registered;
    target = resource
      ? await resolveResourceForBridge({ db: input.db, env: input.env, resource, bridgeId: client.bridgeId })
      : null;
  }

  const scopeParam = input.url.searchParams.get("scope")?.split(/\s+/).filter(Boolean);
  // A client that names the Console resource but no scope gets the read-only Console set.
  const requestedScopes = normalizeRequestedScopes(
    scopeParam?.length ? scopeParam : target?.kind === "console" ? [CONSOLE_SCOPES.read] : undefined,
  );
  // The issuer the client discovered: the per-bridge `authorization_endpoint` names it with `bridge_token`, and a client
  // that sends `resource` found it through that resource's metadata. Without either the client holds the shared
  // metadata, which never advertised `iss`.
  const issuerToken = bridgeToken ?? target?.bridgeToken ?? null;

  const consoleUrl = new URL(`${input.env.RAVI_CONSOLE_BASE_URL.replace(/\/$/, "")}/mcp/authorize`);
  input.url.searchParams.forEach((value, key) => {
    // `iss` is the Worker's to set, never the client's; the bridge token travels inside `iss`.
    if (key !== "iss" && key !== "bridge_token") consoleUrl.searchParams.set(key, value);
  });
  consoleUrl.searchParams.set("bridge_id", client.bridgeId);
  consoleUrl.searchParams.set("scope", requestedScopes.join(" "));
  if (target) consoleUrl.searchParams.set("resource", target.resource);
  if (issuerToken) consoleUrl.searchParams.set("iss", `${baseUrl(input.env)}/${issuerToken}`);
  return Response.redirect(consoleUrl.toString(), 302);
}

/**
 * The stored metadata document client of a bridge, read again from its URL
 * when the stored copy is older than a day, or when it does not list the
 * redirect and was read more than `CIMD_REREAD_COOLDOWN_MS` ago (a redirect
 * the recent copy does not list is refused without a fetch). Every read
 * spends the bridge's `metadata_fetch` budget first.
 *
 * A new client is stored only when its document lists the redirect, so a
 * refused request for a URL the bridge does not know writes no row. A stored
 * client is refreshed with the document just read even when the redirect is
 * refused, so the read restarts its cooldown: refusals of a stored client
 * cost one read per cooldown. A URL that is not stored, or whose document
 * cannot be read, has no cooldown; its reads are bounded by the budget.
 */
async function resolveMetadataClient(input: {
  db: McpDb;
  bridge: BridgeRecord;
  clientId: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  limitBridge?: OAuthBridgeLimiter;
  now: Date;
}): Promise<OAuthClientRecord> {
  const stored = await findMetadataClient(input.db, input.bridge.id, input.clientId);
  const age = stored?.metadataFetchedAt ? input.now.getTime() - new Date(stored.metadataFetchedAt).getTime() : null;
  if (stored && age !== null && age < CIMD_REFRESH_AFTER_MS) {
    if (redirectUriAllowed(stored, input.redirectUri)) return stored;
    if (age < CIMD_REREAD_COOLDOWN_MS) throw unknownClient();
  }
  await input.limitBridge?.(input.bridge.id, "metadata_fetch");
  const metadata = await fetchClientMetadata(input.clientId, { fetchImpl: input.fetchImpl });
  const listed = redirectUriAllowed({ registrationKind: "cimd", redirectUrisJson: metadata.redirectUris }, input.redirectUri);
  if (!listed && !stored) throw unknownClient();
  const client = await upsertMetadataClient({
    db: input.db,
    bridge: input.bridge,
    clientId: metadata.clientId,
    clientName: metadata.clientName,
    softwareId: metadata.softwareId,
    softwareVersion: metadata.softwareVersion,
    redirectUris: metadata.redirectUris,
  });
  if (!client || !listed) throw unknownClient();
  return client;
}

function unknownClient() {
  return new McpHttpError(400, "payload_invalid", "unknown client or redirect_uri");
}

export async function exchangeToken(input: {
  db: McpDb;
  env: McpWorkerEnv;
  body: Record<string, unknown>;
  authorizationHeader: string | null;
}) {
  const grantType = stringField(input.body, "grant_type");
  if (grantType === "authorization_code") return exchangeAuthorizationCode(input);
  if (grantType === "refresh_token") return refreshAccessToken(input);
  throw new McpHttpError(400, "payload_invalid", "unsupported grant_type");
}

export async function revokeToken(input: { db: McpDb; body: Record<string, unknown> }) {
  const token = stringField(input.body, "token");
  if (!token) throw new McpHttpError(400, "payload_invalid", "token required");
  await revokeTokenByHash(input.db, await sha256Hex(token));
  return { revoked: true };
}

export async function authenticateAccessToken(input: {
  db: McpDb;
  bridge: BridgeRecord;
  authorizationHeader: string | null;
  now?: Date;
}): Promise<McpAccessTokenContext> {
  const bearerToken = bearerTokenFromAuthorization(input.authorizationHeader);
  if (!bearerToken) throw new McpHttpError(401, "mcp_unauthorized", "Bearer access token required");

  const token = await findAccessTokenByHash(input.db, await sha256Hex(bearerToken));
  assertAccessTokenUsableForBridge(token, input.bridge, input.now ?? new Date());
  await markOAuthAccessTokenUsed(input.db, token);

  return {
    tokenId: token.id,
    oauthClientId: token.oauthClientId,
    clientId: token.clientId,
    clientName: token.clientName,
    softwareId: token.softwareId,
    softwareVersion: token.softwareVersion,
    subjectUserId: token.subjectUserId,
    scopes: normalizeRequestedScopes(token.scopesJson),
  };
}

async function exchangeAuthorizationCode(input: {
  db: McpDb;
  env: McpWorkerEnv;
  body: Record<string, unknown>;
  authorizationHeader: string | null;
}) {
  // A metadata document client (URL client_id) is registered per bridge, so its row is found through the code.
  const metadataClientId = presentedMetadataClientId(input);
  const registered = metadataClientId ? null : await authenticatedClient(input);
  const code = stringField(input.body, "code");
  const redirectUri = stringField(input.body, "redirect_uri");
  const codeVerifier = stringField(input.body, "code_verifier");
  if (!code || !redirectUri || !codeVerifier) {
    throw new McpHttpError(400, "payload_invalid", "code exchange requires code, redirect_uri and code_verifier");
  }

  const authorization = await findAuthorizationByCodeHash(input.db, await sha256Hex(code));
  const client = registered ?? (await metadataClientOfGrant(input.db, metadataClientId!, authorization?.oauthClientId));
  assertAuthorizationUsable(authorization, client, redirectUri);

  const verifierChallenge = await pkceS256(codeVerifier);
  if (verifierChallenge !== authorization.codeChallenge) {
    throw new McpHttpError(401, "mcp_unauthorized", "PKCE mismatch");
  }

  const scopesJson = await scopesForRequestedResource(input, authorization.bridgeId, authorization.scopesJson);
  const tokens = await issueTokens(input.db, { ...authorization, scopesJson });
  await consumeAuthorization(input.db, authorization.id);
  return tokens;
}

async function refreshAccessToken(input: {
  db: McpDb;
  env: McpWorkerEnv;
  body: Record<string, unknown>;
  authorizationHeader: string | null;
}) {
  const metadataClientId = presentedMetadataClientId(input);
  const registered = metadataClientId ? null : await authenticatedClient(input);
  const refreshToken = stringField(input.body, "refresh_token");
  if (!refreshToken) throw new McpHttpError(400, "payload_invalid", "refresh_token required");
  const existing = await findRefreshToken(input.db, await sha256Hex(refreshToken));
  const client = registered ?? (await metadataClientOfGrant(input.db, metadataClientId!, existing?.oauthClientId));
  if (
    !existing ||
    existing.revokedAt ||
    existing.refreshTokenExpiresAt.getTime() <= Date.now() ||
    existing.oauthClientId !== client.id
  ) {
    throw new McpHttpError(401, "mcp_unauthorized", "refresh token rejected");
  }

  const scopesJson = normalizeRequestedScopes(await scopesForRequestedResource(input, existing.bridgeId, existing.scopesJson));
  const accessToken = `mcp_at_${randomBase64Url(32)}`;
  const nextRefreshToken = `mcp_rt_${randomBase64Url(32)}`;
  const rotated = await rotateOAuthToken({
    db: input.db,
    parentTokenId: existing.id,
    scopesJson,
    accessTokenHash: await sha256Hex(accessToken),
    refreshTokenHash: await sha256Hex(nextRefreshToken),
    accessTokenExpiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    // A cloud run's token chain never outlives the run's hard end.
    capToParent: client.clientId.startsWith(CLOUD_RUN_CLIENT_PREFIX),
  });
  if (!rotated) throw new McpHttpError(401, "mcp_unauthorized", "refresh token rejected");
  return {
    token_type: "Bearer",
    access_token: accessToken,
    expires_in: ACCESS_TOKEN_TTL_MS / 1000,
    refresh_token: nextRefreshToken,
    scope: scopesJson.join(" "),
  };
}

/** With a `resource` (RFC 8707) the token is narrowed to the scopes that resource accepts. */
async function scopesForRequestedResource(
  input: { db: McpDb; env: McpWorkerEnv; body: Record<string, unknown> },
  bridgeId: string,
  scopes: string[],
) {
  const resource = stringField(input.body, "resource");
  if (!resource) return scopes;
  const target = await resolveResourceForBridge({ db: input.db, env: input.env, resource, bridgeId });
  return scopesForResource(target.kind, scopes);
}

async function authenticatedClient(input: {
  db: McpDb;
  body: Record<string, unknown>;
  authorizationHeader: string | null;
}) {
  const clientIdFromBody = stringField(input.body, "client_id");
  const basic = parseBasic(input.authorizationHeader);
  const clientId = basic?.clientId ?? clientIdFromBody;
  if (!clientId) throw new McpHttpError(401, "mcp_unauthorized", "client_id required");
  const client = await findClientByClientId(input.db, clientId);
  if (!client) throw new McpHttpError(401, "mcp_unauthorized", "client rejected");

  if (client.tokenEndpointAuthMethod === "client_secret_basic") {
    const secret = basic?.clientSecret ?? stringField(input.body, "client_secret");
    if (!secret || !client.clientSecretHash || (await sha256Hex(secret)) !== client.clientSecretHash) {
      throw new McpHttpError(401, "mcp_unauthorized", "client secret rejected");
    }
  }
  return client;
}

/** The `client_id` a token request presents, when it is a client metadata document URL. */
function presentedMetadataClientId(input: { body: Record<string, unknown>; authorizationHeader: string | null }) {
  const clientId = parseBasic(input.authorizationHeader)?.clientId ?? stringField(input.body, "client_id");
  if (!clientId) throw new McpHttpError(401, "mcp_unauthorized", "client_id required");
  return isUrlClientId(clientId) ? clientId : null;
}

/**
 * A metadata document client is public (no secret) and one URL may be stored
 * on several bridges, so its row is the one the grant (code or refresh token)
 * was issued to, and the URL presented must be that row's `client_id`.
 */
async function metadataClientOfGrant(db: McpDb, clientId: string, oauthClientId: string | undefined) {
  const client = oauthClientId ? await findClientById(db, oauthClientId) : null;
  if (!client || client.registrationKind !== "cimd" || client.clientId !== clientId) {
    throw new McpHttpError(401, "mcp_unauthorized", "client rejected");
  }
  return client;
}

function assertAuthorizationUsable(
  authorization: OAuthAuthorizationRecord | null,
  client: OAuthClientRecord,
  redirectUri: string,
): asserts authorization is OAuthAuthorizationRecord {
  if (
    !authorization ||
    authorization.oauthClientId !== client.id ||
    authorization.redirectUri !== redirectUri ||
    authorization.consumedAt ||
    authorization.expiresAt.getTime() <= Date.now()
  ) {
    throw new McpHttpError(401, "mcp_unauthorized", "authorization rejected");
  }
}

const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** OAuth clients the Console mints for cloud agent runs (`ravi-cloud-agents.<bridgeId>`). */
const CLOUD_RUN_CLIENT_PREFIX = "ravi-cloud-agents.";

async function issueTokens(db: McpDb, authorization: OAuthAuthorizationRecord) {
  const accessToken = `mcp_at_${randomBase64Url(32)}`;
  const refreshToken = `mcp_rt_${randomBase64Url(32)}`;
  const accessTokenExpiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_MS);
  const refreshTokenExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  const normalizedScopes = normalizeRequestedScopes(authorization.scopesJson);
  await createOAuthToken({
    db,
    authorization: { ...authorization, scopesJson: normalizedScopes },
    accessTokenHash: await sha256Hex(accessToken),
    refreshTokenHash: await sha256Hex(refreshToken),
    accessTokenExpiresAt,
    refreshTokenExpiresAt,
  });
  return {
    token_type: "Bearer",
    access_token: accessToken,
    expires_in: 3600,
    refresh_token: refreshToken,
    scope: normalizedScopes.join(" "),
  };
}

export function bearerTokenFromAuthorization(value: string | null): string | null {
  const match = value?.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token || null;
}

export function normalizeRequestedScopes(scopes: string[] | undefined): string[] {
  const requested = scopes?.length ? scopes : [MANDATORY_CONNECT_SCOPE];
  const normalized: string[] = [];

  for (const scope of requested) {
    const value = scope.trim();
    if (!value) continue;
    if (!SUPPORTED_SCOPE_SET.has(value)) {
      throw new McpHttpError(400, "payload_invalid", `unsupported OAuth scope: ${value}`);
    }
    if (!normalized.includes(value)) normalized.push(value);
  }

  if (!normalized.includes(MANDATORY_CONNECT_SCOPE)) normalized.unshift(MANDATORY_CONNECT_SCOPE);
  return normalized.length ? normalized : [MANDATORY_CONNECT_SCOPE];
}

export function accessTokenAllowsScope(auth: McpAccessTokenContext, scope: string): boolean {
  return auth.scopes.includes(scope);
}

function assertAccessTokenUsableForBridge(
  token: OAuthAccessTokenRecord | null,
  bridge: BridgeRecord,
  now: Date,
): asserts token is OAuthAccessTokenRecord {
  if (!token || token.revokedAt || token.accessTokenExpiresAt.getTime() <= now.getTime()) {
    throw new McpHttpError(401, "mcp_unauthorized", "access token rejected");
  }
  if (
    token.bridgeId !== bridge.id ||
    token.organizationId !== bridge.organizationId ||
    token.projectId !== bridge.projectId
  ) {
    throw new McpHttpError(403, "mcp_forbidden", "access token is not valid for this bridge");
  }
}

function parseBasic(value: string | null) {
  if (!value?.startsWith("Basic ")) return null;
  const decoded = atob(value.slice("Basic ".length));
  const separator = decoded.indexOf(":");
  if (separator < 0) return null;
  return {
    clientId: decoded.slice(0, separator),
    clientSecret: decoded.slice(separator + 1),
  };
}

function stringField(payload: Record<string, unknown>, key: string) {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArray(value: unknown, fallback: string[] = []) {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function scopesSupported() {
  return SUPPORTED_SCOPES;
}

export function bridgeCapabilities(_bridge: BridgeRecord) {
  return {
    protocolVersion: "2025-06-18",
    capabilities: {
      tools: { listChanged: true },
      resources: {},
      prompts: {},
    },
    serverInfo: {
      name: "Ravi MCP Bridge",
      version: "0.1.0",
    },
  };
}
