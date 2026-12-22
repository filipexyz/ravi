import {
  findBridgeByToken,
  insertBridgeEvent,
  openMcpDb,
  updateBridgeLastUsed,
  type BridgeRecord,
  type McpBridgeEventStatusClass,
  type McpBridgeEventType,
  type McpDb,
} from "./db";
import { runDailyJobs } from "./daily-jobs";
import { handleConsoleJsonRpc, requireConsoleScope } from "./console-mode";
import { CONSOLE_TASK_METHODS, handleModernConsoleRequest, routeConsoleMessage, type ConsoleRoute } from "./console-modern";
import type { McpWorkerEnv } from "./env";
import { jsonError, jsonSuccess, McpHttpError } from "./errors";
import {
  authorizeRedirect,
  accessTokenAllowsScope,
  authenticateAccessToken,
  bridgeCapabilities,
  CONSOLE_SCOPES,
  discovery,
  exchangeToken,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  registerClient,
  revokeToken,
  type McpAccessTokenContext,
  type McpResourceKind,
  type OAuthBridgeLimiter,
} from "./oauth";
import {
  checkRateLimit,
  CIMD_FETCHES_PER_MINUTE,
  OAUTH_REGISTRATIONS_PER_MINUTE,
  retryAfterSeconds,
  SlidingWindowRateLimitDO,
} from "./rate-limit";

// The entry module of the Worker (`main` in wrangler.mcp.toml). workerd refuses to start an entry module that exports anything
// but the default handler, classes (the Durable Objects) and functions: two exported constants once kept the whole Worker
// from starting ("Incorrect type for map entry"). Constants and helpers live in other modules; `entry-exports.test.ts` fails on any other
// export, and `bun run mcp:worker:start-check` starts this module in workerd.

export default {
  async fetch(request: Request, env: McpWorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const db = openMcpDb(env.RAVI_CONSOLE_DB);
    const response = await handleMcpRequest({ request, env, db, requestId: crypto.randomUUID() });
    ctx.waitUntil(db.close().catch(() => {}));
    return response;
  },

  async scheduled(_event: ScheduledEvent, env: McpWorkerEnv, ctx: ExecutionContext) {
    const db = openMcpDb(env.RAVI_CONSOLE_DB);
    ctx.waitUntil(runDailyJobs(db).finally(() => db.close()));
  },
} satisfies ExportedHandler<McpWorkerEnv>;

// The Durable Object classes of the `[[durable_objects.bindings]]` of wrangler.mcp.toml: workerd finds them by these names.
export class BridgeRateLimitDO extends SlidingWindowRateLimitDO {}
export class ClientRateLimitDO extends SlidingWindowRateLimitDO {}

type RouteContext = {
  request: Request;
  url: URL;
  env: McpWorkerEnv;
  db: McpDb;
  requestId: string;
  /** Console calls; injectable for tests. */
  fetchImpl?: typeof fetch;
};

/**
 * The Worker's request handler, with its database (and Console fetch) passed in. Exported for the tests (a function, which
 * workerd accepts); `legacy-golden.test.ts` imports it from here and stays byte for byte as recorded.
 */
export async function handleMcpRequest(input: {
  request: Request;
  env: McpWorkerEnv;
  db: McpDb;
  requestId: string;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  try {
    return await route({ ...input, url: new URL(input.request.url) });
  } catch (error) {
    return handleError(error, input.requestId);
  }
}

async function route(ctx: RouteContext): Promise<Response> {
  const segments = ctx.url.pathname.split("/").filter(Boolean);
  if (ctx.url.pathname === "/.well-known/oauth-authorization-server") {
    return jsonSuccess(discovery(ctx.env), ctx.requestId);
  }

  if (segments[0] === ".well-known") return routeWellKnown(ctx, segments.slice(1));

  if (segments[0] === "oauth" && segments[1] === "mcp") {
    return routeOAuth(ctx, segments.slice(2));
  }

  if (segments.length === 2 && segments[1] === "mcp") {
    return routeMcpTransport(ctx, segments[0]!);
  }

  if (segments.length === 3 && segments[1] === "console" && segments[2] === "mcp") {
    return routeConsoleTransport(ctx, segments[0]!);
  }

  if (segments.length === 0) {
    return jsonSuccess({ ok: true, service: "ravi-mcp" }, ctx.requestId);
  }

  throw new McpHttpError(404, "not_found", "Unknown route");
}

/**
 * RFC 9728 protected resource metadata (host-wide and per MCP server, path
 * inserted) and RFC 8414 metadata of a bridge's issuer. Static: no lookup, so
 * the answer says nothing about whether a bridge token exists.
 */
function routeWellKnown(ctx: RouteContext, segments: string[]) {
  if (ctx.request.method !== "GET") throw new McpHttpError(405, "method_not_allowed", "Method not allowed");
  const [kind, token, ...rest] = segments;
  if (kind === "oauth-protected-resource") {
    if (!token) return jsonSuccess(protectedResourceMetadata(ctx.env), ctx.requestId);
    const resource = resourceKindFromPath(rest);
    if (resource) return jsonSuccess(protectedResourceMetadata(ctx.env, { kind: resource, bridgeToken: token }), ctx.requestId);
  }
  if (kind === "oauth-authorization-server" && token && rest.length === 0) {
    return jsonSuccess(discovery(ctx.env, token), ctx.requestId);
  }
  throw new McpHttpError(404, "not_found", "Unknown well-known route");
}

function resourceKindFromPath(rest: string[]): McpResourceKind | null {
  if (rest.length === 1 && rest[0] === "mcp") return "bridge";
  if (rest.length === 2 && rest[0] === "console" && rest[1] === "mcp") return "console";
  return null;
}

async function routeOAuth(ctx: RouteContext, segments: string[]) {
  if (matches(ctx, segments, "POST", ["register"])) {
    const body = await readJsonBody(ctx.request);
    const bridgeToken = bridgeTokenFromRequest(ctx);
    return jsonSuccess(await registerClient({ db: ctx.db, bridgeToken, body, limitBridge: oauthLimiter(ctx) }), ctx.requestId, {
      status: 201,
    });
  }

  if (matches(ctx, segments, "GET", ["authorize"])) {
    return authorizeRedirect({ db: ctx.db, env: ctx.env, url: ctx.url, fetchImpl: ctx.fetchImpl, limitBridge: oauthLimiter(ctx) });
  }

  if (matches(ctx, segments, "POST", ["token"])) {
    const body = await readFormOrJson(ctx.request);
    return jsonSuccess(
      await exchangeToken({
        db: ctx.db,
        env: ctx.env,
        body,
        authorizationHeader: ctx.request.headers.get("authorization"),
      }),
      ctx.requestId,
    );
  }

  if (matches(ctx, segments, "POST", ["revoke"])) {
    const body = await readFormOrJson(ctx.request);
    return jsonSuccess(await revokeToken({ db: ctx.db, body }), ctx.requestId);
  }

  throw new McpHttpError(404, "not_found", "Unknown OAuth route");
}

async function routeMcpTransport(ctx: RouteContext, bridgeToken: string) {
  const startedAt = Date.now();
  if (!["GET", "POST", "DELETE"].includes(ctx.request.method)) {
    throw new McpHttpError(405, "method_not_allowed", "Method not allowed");
  }

  const bridge = await findBridgeByToken(ctx.db, bridgeToken);
  if (!bridge) throw new McpHttpError(404, "not_found", "Bridge not found");

  const resourceMetadata = protectedResourceMetadataUrl(ctx.env, "bridge", bridgeToken);
  const auth = await authenticateWithChallenge(ctx, bridge, resourceMetadata);

  await enforceRateLimits(ctx, bridge, auth, startedAt);
  await updateBridgeLastUsed(ctx.db, bridge.id);
  const requireScope = (scope: string) => requireBridgeScope(auth, scope, resourceMetadata);

  if (ctx.request.method === "GET") {
    requireScope("mcp.bridge.connect");
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "connect",
      statusClass: "ok",
      startedAt,
    });
    return sseFallback(ctx, bridge);
  }

  if (ctx.request.method === "DELETE") {
    requireScope("mcp.bridge.connect");
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "disconnect",
      statusClass: "ok",
      startedAt,
    });
    return new Response(null, { status: 204, headers: { "X-Ravi-Request-Id": ctx.requestId } });
  }

  const body = await readJsonBody(ctx.request);
  const method = typeof body.method === "string" ? body.method : "";
  const id = body.id ?? null;
  requireScope(requiredScopeForMcpMethod(method));

  if (method === "initialize") {
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "initialize",
      statusClass: "ok",
      startedAt,
    });
    return mcpJson(ctx, {
      jsonrpc: "2.0",
      id,
      result: {
        ...bridgeCapabilities(bridge),
        instructions: "Ravi MCP Bridges Phase 1 transport is online. Daemon-side routing lands in Phase 2.",
      },
    });
  }

  if (method === "ping") {
    return mcpJson(ctx, { jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "tools_list",
      statusClass: "ok",
      startedAt,
    });
    return mcpJson(ctx, {
      jsonrpc: "2.0",
      id,
      result: { tools: toolsFromCache(bridge) },
    });
  }

  await recordTransportEvent(ctx, bridge, auth, {
    eventType: eventTypeForMcpMethod(method),
    statusClass: "upstream_unavailable",
    startedAt,
    toolName: toolNameFromBody(body),
  });
  return mcpJson(ctx, {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32004,
      message: "MCP bridge daemon is not connected yet.",
    },
  });
}

/** Default of the task polling bucket, per bridge and OAuth client and minute (`rateLimitOverridesJson.tasksPerMinute`). */
const TASK_POLLS_PER_MINUTE = 60;

/**
 * The bridge's minute budget, then one client budget: the hourly one, or for a 2026-07-28 `tasks/*` request the task polling
 * bucket (`bucket: "tasks"`), so polling a task never spends the hourly budget. Both client budgets live in the client Durable
 * Object namespace, under different keys. Each key is one clock minute or hour, so a refused request may retry when the
 * exceeded window turns: a request of the 2026-07-28 generation (`modern`) gets that wait as `Retry-After` seconds; the
 * legacy generation and the daemon path answer as before. The `rate_limited` event carries the revision the request named.
 */
async function enforceRateLimits(
  ctx: RouteContext,
  bridge: BridgeRecord,
  auth: McpAccessTokenContext,
  startedAt: number,
  options: { bucket?: "client" | "tasks"; protocolVersion?: string | null; modern?: boolean } = {},
) {
  const bucket = options.bucket ?? "client";
  const bridgeLimit = rateLimitOverride(
    bridge,
    "bridgePerMinute",
    Number.parseInt(ctx.env.RAVI_MCP_DEFAULT_BRIDGE_RATE_LIMIT_PER_MINUTE, 10) || 120,
  );
  const clientLimit = rateLimitOverride(
    bridge,
    "clientPerHour",
    Number.parseInt(ctx.env.RAVI_MCP_DEFAULT_CLIENT_RATE_LIMIT_PER_HOUR, 10) || 600,
  );
  const bridgeAllowed = await checkRateLimit({
    namespace: ctx.env.RAVI_MCP_RATE_LIMIT_BRIDGE,
    key: `${bridge.id}:${Math.floor(Date.now() / 60_000)}`,
    limit: bridgeLimit,
    windowSeconds: 60,
  });
  const clientAllowed =
    bucket === "tasks"
      ? await checkRateLimit({
          namespace: ctx.env.RAVI_MCP_RATE_LIMIT_CLIENT,
          key: `${bridge.id}:${auth.oauthClientId}:tasks:${Math.floor(Date.now() / 60_000)}`,
          limit: rateLimitOverride(bridge, "tasksPerMinute", TASK_POLLS_PER_MINUTE),
          windowSeconds: 60,
        })
      : await checkRateLimit({
          namespace: ctx.env.RAVI_MCP_RATE_LIMIT_CLIENT,
          key: `${bridge.id}:${auth.oauthClientId}:${Math.floor(Date.now() / 3_600_000)}`,
          limit: clientLimit,
          windowSeconds: 3600,
        });
  if (!bridgeAllowed || !clientAllowed) {
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "rate_limited",
      statusClass: "client_error",
      startedAt,
      ...(options.protocolVersion ? { protocolVersion: options.protocolVersion } : {}),
    });
    const headers: Record<string, string> = options.modern
      ? { "Retry-After": String(retryAfterSeconds(Date.now(), !clientAllowed && bucket === "client" ? 3600 : 60)) }
      : {};
    throw new McpHttpError(429, "mcp_rate_limited", "Rate limit exceeded", headers);
  }
}

/**
 * The OAuth budgets of a bridge (`OAuthBridgeLimiter`): valid registrations, which write client rows, and metadata document
 * reads, which go to URLs the caller chooses, each count in their own per-bridge minute bucket of the bridge namespace, never
 * in the bridge's MCP request budget and never in each other's. A spent bucket is `429 mcp_rate_limited` with `Retry-After`.
 */
function oauthLimiter(ctx: RouteContext): OAuthBridgeLimiter {
  return async (bridgeId, bucket) => {
    const allowed = await checkRateLimit({
      namespace: ctx.env.RAVI_MCP_RATE_LIMIT_BRIDGE,
      key: `${bridgeId}:oauth:${bucket}:${Math.floor(Date.now() / 60_000)}`,
      limit: bucket === "registration" ? OAUTH_REGISTRATIONS_PER_MINUTE : CIMD_FETCHES_PER_MINUTE,
      windowSeconds: 60,
    });
    if (!allowed) {
      throw new McpHttpError(429, "mcp_rate_limited", "Rate limit exceeded", {
        "Retry-After": String(retryAfterSeconds(Date.now(), 60)),
      });
    }
  };
}

/**
 * Console mode: `/{bridge_token}/console/mcp`. Same bridge, OAuth token, rate
 * limits and telemetry as the daemon path; tools come from the Console
 * operation registry and need the `mcp.console.*` scopes. No server-initiated
 * stream (GET is 405); every answer is a single JSON response.
 *
 * Two generations share the URL: each POST is sorted by `routeConsoleMessage`.
 * The legacy generation (`initialize`, `Mcp-Session-Id`) answers byte for
 * byte as before; the 2026-07-28 generation is stateless and sends no
 * `Mcp-Session-Id` (`console-modern.ts`).
 */
async function routeConsoleTransport(ctx: RouteContext, bridgeToken: string) {
  const startedAt = Date.now();
  if (!["GET", "POST", "DELETE"].includes(ctx.request.method)) {
    throw new McpHttpError(405, "method_not_allowed", "Method not allowed");
  }

  const bridge = await findBridgeByToken(ctx.db, bridgeToken);
  if (!bridge) throw new McpHttpError(404, "not_found", "Bridge not found");

  const auth = await authenticateWithChallenge(
    ctx,
    bridge,
    protectedResourceMetadataUrl(ctx.env, "console", bridgeToken),
  );
  const consoleCtx = { env: ctx.env, requestId: ctx.requestId, bridge, bridgeToken, auth, fetchImpl: ctx.fetchImpl };
  requireConsoleScope(consoleCtx, CONSOLE_SCOPES.read);

  // A POST is read and sorted before the rate limits, since a task poll counts in its own bucket. Sorting is pure, and a
  // body that is not JSON is still refused after the limits, as before.
  let parsed: { body: Record<string, unknown>; route: ConsoleRoute } | { error: unknown } | null = null;
  if (ctx.request.method === "POST") {
    try {
      const body = await readJsonBody(ctx.request);
      parsed = { body, route: routeConsoleMessage({ headers: ctx.request.headers, body }) };
    } catch (error) {
      parsed = { error };
    }
  }
  const taskPoll = parsed !== null && "route" in parsed && parsed.route.kind === "modern" && CONSOLE_TASK_METHODS.has(parsed.route.message.method);
  const sorted = parsed !== null && "route" in parsed ? parsed.route : null;
  await enforceRateLimits(ctx, bridge, auth, startedAt, {
    bucket: taskPoll ? "tasks" : "client",
    protocolVersion: sorted?.protocolVersion ?? null,
    modern: sorted !== null && sorted.kind !== "legacy",
  });
  await updateBridgeLastUsed(ctx.db, bridge.id);

  if (ctx.request.method === "GET") {
    throw new McpHttpError(405, "method_not_allowed", "This server sends no server-initiated stream", {
      Allow: "POST, DELETE",
    });
  }
  if (ctx.request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { "X-Ravi-Request-Id": ctx.requestId } });
  }

  if (!parsed || "error" in parsed) throw parsed?.error ?? new McpHttpError(400, "payload_invalid", "Body is not valid JSON");
  const { body, route } = parsed;

  if (route.kind === "legacy") {
    const outcome = await handleConsoleJsonRpc(consoleCtx, body);
    if (outcome.event) {
      await recordTransportEvent(ctx, bridge, auth, { ...outcome.event, startedAt, protocolVersion: route.protocolVersion });
    }
    if (!outcome.body) return accepted(ctx);
    return mcpJson(ctx, outcome.body);
  }

  if (route.kind === "notification") return accepted(ctx);

  if (route.kind === "reject") {
    await recordTransportEvent(ctx, bridge, auth, {
      eventType: "error",
      statusClass: "client_error",
      startedAt,
      protocolVersion: route.protocolVersion,
    });
    return modernJson(ctx, route.body, route.httpStatus);
  }

  const outcome = await handleModernConsoleRequest(consoleCtx, route.message);
  if (outcome.event) {
    await recordTransportEvent(ctx, bridge, auth, { ...outcome.event, startedAt, protocolVersion: route.protocolVersion });
  }
  if (!outcome.body) return accepted(ctx);
  return modernJson(ctx, outcome.body, outcome.httpStatus ?? 200);
}

/** `202` with no body: a notification or a client response, in both generations. */
function accepted(ctx: RouteContext) {
  return new Response(null, { status: 202, headers: { "X-Ravi-Request-Id": ctx.requestId } });
}

/** Authenticates the bearer token; a 401 carries the RFC 9728 `resource_metadata` challenge. */
async function authenticateWithChallenge(ctx: RouteContext, bridge: BridgeRecord, resourceMetadata: string) {
  const authorizationHeader = ctx.request.headers.get("authorization");
  try {
    return await authenticateAccessToken({ db: ctx.db, bridge, authorizationHeader });
  } catch (error) {
    if (error instanceof McpHttpError && error.status === 401) {
      const tokenError = authorizationHeader ? ', error="invalid_token"' : "";
      throw error.withHeaders({
        "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}"${tokenError}`,
      });
    }
    throw error;
  }
}

function requireBridgeScope(auth: McpAccessTokenContext, scope: string, resourceMetadata: string): void {
  if (!accessTokenAllowsScope(auth, scope)) {
    throw new McpHttpError(403, "mcp_forbidden", `OAuth scope required: ${scope}`, {
      "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadata}"`,
    });
  }
}

function requiredScopeForMcpMethod(method: string): string {
  if (method === "tools/list") return "mcp.bridge.tools.read";
  if (method === "tools/call") return "mcp.bridge.tools.invoke";
  if (method.startsWith("resources/")) return "mcp.bridge.resources.read";
  if (method.startsWith("prompts/")) return "mcp.bridge.prompts.read";
  return "mcp.bridge.connect";
}

function eventTypeForMcpMethod(method: string): McpBridgeEventType {
  if (method === "tools/call") return "tools_call";
  if (method.startsWith("resources/")) return "resources_read";
  if (method.startsWith("prompts/")) return "prompts_get";
  return "daemon_offline";
}

/**
 * Writes one telemetry row. Never fails the request: a failed write (the
 * database away, or an event type the database does not know yet because the
 * Worker was deployed before the Console's migration) is logged with the
 * request id and event type only, and the client is answered as if it had
 * been written.
 */
async function recordTransportEvent(
  ctx: RouteContext,
  bridge: BridgeRecord,
  auth: McpAccessTokenContext,
  input: {
    eventType: McpBridgeEventType;
    statusClass: McpBridgeEventStatusClass;
    startedAt: number;
    toolName?: string | null;
    protocolVersion?: string | null;
  },
) {
  try {
    await insertBridgeEvent(ctx.db, {
      bridge,
      eventType: input.eventType,
      durationMs: Math.max(0, Date.now() - input.startedAt),
      statusClass: input.statusClass,
      requestId: ctx.requestId,
      oauthClientId: auth.oauthClientId,
      clientUserAgent: ctx.request.headers.get("user-agent"),
      toolName: input.toolName,
      protocolVersion: input.protocolVersion,
    });
  } catch (error) {
    // The error's text can quote the row's values; its name and code are enough to find it.
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : null;
    console.error("mcp telemetry write failed", {
      requestId: ctx.requestId,
      eventType: input.eventType,
      error: error instanceof Error ? error.name : "unknown",
      code,
    });
  }
}

function rateLimitOverride(bridge: BridgeRecord, key: string, fallback: number) {
  const value = bridge.rateLimitOverridesJson?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function mcpJson(ctx: RouteContext, body: unknown) {
  const sessionId = ctx.request.headers.get("mcp-session-id") ?? randomSessionId();
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Mcp-Session-Id": sessionId,
      "X-Ravi-Request-Id": ctx.requestId,
    },
  });
}

/**
 * A 2026-07-28 answer: stateless, so no `Mcp-Session-Id`. Errors of the
 * protocol ladder carry their own HTTP status (`400`, `404`).
 */
function modernJson(ctx: RouteContext, body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Ravi-Request-Id": ctx.requestId,
    },
  });
}

function sseFallback(ctx: RouteContext, bridge: BridgeRecord) {
  const sessionId = ctx.request.headers.get("mcp-session-id") ?? randomSessionId();
  const body = [
    "event: endpoint",
    `data: ${JSON.stringify({ endpoint: `/${bridge.id}/mcp`, bridgeId: bridge.id })}`,
    "",
    "event: ping",
    `data: ${JSON.stringify({ ok: true })}`,
    "",
  ].join("\n");
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Mcp-Session-Id": sessionId,
      "X-Ravi-Request-Id": ctx.requestId,
    },
  });
}

function toolsFromCache(bridge: BridgeRecord) {
  const tools = bridge.cachedToolsJson?.tools;
  return Array.isArray(tools) ? tools : [];
}

function toolNameFromBody(body: Record<string, unknown>): string | null {
  const params = body.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const name = (params as Record<string, unknown>).name;
  return typeof name === "string" && name.trim() ? name : null;
}

function handleError(error: unknown, requestId: string) {
  if (error instanceof McpHttpError) return jsonError(error.status, error.code, requestId, error.headers);
  return jsonError(500, "internal_error", requestId);
}

function matches(ctx: RouteContext, segments: string[], method: string, pattern: string[]) {
  if (ctx.request.method !== method || segments.length !== pattern.length) return false;
  return pattern.every((part, index) => part === segments[index]);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new McpHttpError(400, "payload_invalid", "Body is not valid JSON");
  }
}

async function readFormOrJson(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    return Object.fromEntries(form.entries());
  }
  return readJsonBody(request);
}

function bridgeTokenFromRequest(ctx: RouteContext) {
  const direct = ctx.url.searchParams.get("bridge_token");
  if (direct) return direct;
  const segments = ctx.url.pathname.split("/").filter(Boolean);
  return segments.length === 3 && segments[2] === "register" ? ctx.url.searchParams.get("bridge") : null;
}

function randomSessionId() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

interface ScheduledEvent {
  scheduledTime: number;
  cron: string;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface ExportedHandler<Env> {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response;
  scheduled?(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> | void;
}
