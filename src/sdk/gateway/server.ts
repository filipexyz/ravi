/**
 * SDK gateway HTTP handler.
 *
 * Pure request handler that the daemon's webhook HTTP server mounts at
 * `/api/v1/*`. The gateway is NOT a separate listener — it shares the daemon's
 * single `Bun.serve` so we expose one port (`RAVI_HTTP_PORT`) for callbacks,
 * tool bridge, and the SDK API.
 *
 * The transport layer never emits audit events — that lives in the dispatcher
 * so the CLI and gateway share a single audit code path.
 */

import { logger } from "../../utils/logger.js";
import { getRegistry, type RegistrySnapshot } from "../../cli/registry-snapshot.js";
import { emitJson } from "../openapi/emit.js";
import { buildRouteTable, buildMetaPayload, type RouteTable, API_PREFIX } from "./route-table.js";
import { resolveAuth, type AuthFailureReason, type GatewayAuthConfig } from "./auth.js";
import { currentConsoleInvocation } from "./console-context.js";
import { DETACHED_JOB_HEADER, detachedJobId } from "../../cli/caller-job.js";
import { CALLER_CWD_HEADER, parseCallerCwd } from "../../cli/caller-cwd.js";
import { parseCallerDeclaredProcessCost, type CliProcessCost } from "../../cli/audit.js";
import { dispatch } from "./dispatcher.js";
import { CONSOLE_CONTROL_KIND } from "../../console-control/kind.js";
import { consoleControlGatewayRead } from "../../console-control/gateway-boundary.js";
import { errorResponse, internalError, json, methodNotAllowed, notFound, unauthorized } from "./errors.js";
import { preflightHeaders, withCorsHeaders } from "./cors.js";
import { extendRequestIdle, gatewayRequestIdleTimeoutSeconds, raviHttpServeOptions } from "./http-serve.js";
import { handleStreamingRequest } from "./streaming/handler.js";
import type { StreamingGatewayConfig } from "./streaming/types.js";

import { gatewayRequestContext, withGatewayRequest } from "./request-context.js";
import { logGatewayFailure } from "./diagnostics.js";

const log = logger.child("sdk:gateway");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7777;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_WARN_THROTTLE_MS = 60_000;
const loggedRequestWarnings = new Map<string, number>();

interface ServeLike {
  port: number;
  hostname: string;
  stop(force?: boolean): void;
}

declare const Bun: {
  serve(options: {
    hostname: string;
    port: number;
    idleTimeout?: number;
    fetch(request: Request): Response | Promise<Response>;
  }): ServeLike;
};

export interface GatewayConfig {
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  allowSuperadmin?: boolean;
  auth?: GatewayAuthConfig;
  registry?: RegistrySnapshot;
  streaming?: StreamingGatewayConfig;
}

export interface GatewayHandle {
  url: string;
  host: string;
  port: number;
  registryHash: string;
  stop(): Promise<void>;
}

/**
 * Per-request context shared across all gateway operations. Built once at
 * server startup via {@link createGatewayHandlerContext} and threaded into
 * {@link handleGatewayRequest}.
 */
export interface GatewayHandlerContext {
  table: RouteTable;
  auth: GatewayAuthConfig;
  allowSuperadmin: boolean;
  maxBodyBytes: number;
  streaming?: StreamingGatewayConfig;
}

export const GATEWAY_VERSION = "0.1.0";

/** Build the per-server context the request handler needs. */
export function createGatewayHandlerContext(config: GatewayConfig = {}): GatewayHandlerContext {
  const registry = config.registry ?? getRegistry();
  return {
    table: buildRouteTable(registry),
    auth: config.auth ?? {},
    allowSuperadmin: Boolean(config.allowSuperadmin),
    maxBodyBytes: config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    streaming: config.streaming,
  };
}

/**
 * Handle a request that targets the gateway namespace. Returns `null` if the
 * URL does not start with `/api/v1` so the caller can fall through to other
 * routes; otherwise returns a `Response`. Any path under `/api/v1/*` that does
 * not match a known route still resolves here (with 404), since that namespace
 * belongs to the gateway.
 */
export async function handleGatewayRequest(request: Request, ctx: GatewayHandlerContext): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(`${API_PREFIX}/`) && url.pathname !== API_PREFIX) {
    return null;
  }
  const origin = request.headers.get("origin");
  const requestedHeaders = request.headers.get("access-control-request-headers");
  // Shared CORS wrapper: OPTIONS preflight and every /api/v1 response, including SSE.
  if (request.method === "OPTIONS") {
    const requestPrivateNetwork = request.headers.get("access-control-request-private-network");
    return new Response(null, {
      status: 204,
      headers: preflightHeaders(origin, requestedHeaders, requestPrivateNetwork),
    });
  }
  const startedAt = Date.now();
  const cmd = ctx.table.byPath.get(url.pathname);
  const op = cmd ? [...cmd.groupSegments, cmd.command].join(" ") : "gateway";
  return withGatewayRequest(op, async () => {
    let response: Response;
    try {
      response = await processGatewayRequest(request, url, ctx);
    } catch (error) {
      logGatewayFailure(error, "UNHANDLED_ERROR");
      response = internalError("Gateway processing failed.");
    }
    // Binary handlers may return fetch() responses with immutable headers.
    const headers = new Headers(response.headers);
    headers.set("x-request-id", gatewayRequestContext().requestId);
    response = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    return logged(request, url, response.status, startedAt, withCorsHeaders(response, origin, requestedHeaders));
  });
}

/**
 * Test-only helper. Spins up an isolated `Bun.serve` so unit tests can hit the
 * gateway with `fetch()`. Production deployments mount the gateway inside the
 * daemon's webhook HTTP server (single listener) — see
 * `src/webhooks/http-server.ts`.
 */
export function startGateway(config: GatewayConfig = {}): GatewayHandle {
  const host = config.host ?? DEFAULT_HOST;
  const port = config.port ?? DEFAULT_PORT;
  const ctx = createGatewayHandlerContext(config);

  const server = Bun.serve(
    raviHttpServeOptions({
      hostname: host,
      port,
      fetch: async (request) => {
        const gatewayResponse = await handleGatewayRequest(request, ctx);
        if (gatewayResponse) return gatewayResponse;
        const url = new URL(request.url);
        if (url.pathname === "/health") {
          return json(200, { ok: true, service: "ravi-sdk-gateway" });
        }
        return notFound(url.pathname);
      },
      allowRequestIdleExtension: true,
    }),
  ) as ServeLike;

  const url = `http://${host}:${server.port}`;
  log.info("SDK gateway started (test-only standalone listener)", {
    url,
    commandCount: ctx.table.byPath.size,
    registryHash: ctx.table.registryHash,
    allowSuperadmin: ctx.allowSuperadmin,
  });

  return {
    url,
    host,
    port: server.port,
    registryHash: ctx.table.registryHash,
    async stop() {
      server.stop(true);
      log.info("SDK gateway stopped", { url });
    },
  };
}

async function processGatewayRequest(request: Request, url: URL, ctx: GatewayHandlerContext): Promise<Response> {
  const streamResponse = await handleStreamingRequest(request, url, {
    auth: ctx.auth,
    authFailureMessage,
    streaming: ctx.streaming,
  });
  if (streamResponse) return streamResponse;

  if (url.pathname === `${API_PREFIX}/_meta/registry`) {
    if (request.method !== "GET") return methodNotAllowed(request.method, url.pathname);
    return json(200, buildMetaPayload(ctx.table));
  }

  if (url.pathname === `${API_PREFIX}/_meta/version`) {
    if (request.method !== "GET") return methodNotAllowed(request.method, url.pathname);
    return json(200, { gateway: GATEWAY_VERSION, registryHash: ctx.table.registryHash });
  }

  if (url.pathname === `${API_PREFIX}/_meta/openapi.json`) {
    if (request.method !== "GET") return methodNotAllowed(request.method, url.pathname);
    const body = emitJson(ctx.table.registry);
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const cmd = ctx.table.byPath.get(url.pathname);
  if (!cmd) {
    return notFound(url.pathname);
  }

  if (request.method !== "POST") {
    return methodNotAllowed(request.method, url.pathname);
  }

  const isOpenRoute = cmd.scope === "open";
  const resolved = resolveAuth(request, ctx.auth);
  // Open routes may omit authentication, but an explicitly supplied invalid
  // credential must not fall through as an anonymous command-access denial.
  if (!resolved.authenticated && (!isOpenRoute || resolved.reason !== "missing")) {
    return resolved.reason === "expired"
      ? errorResponse(401, "ContextExpired")
      : unauthorized(authFailureMessage(resolved.reason));
  }

  if (cmd.access?.consoleOnly && !currentConsoleInvocation()) {
    return errorResponse(403, "ConsoleAuthorityRequired", {
      message: "This command requires signed authority on the dedicated Console listener.",
    });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > ctx.maxBodyBytes) {
    return errorResponse(413, "PayloadTooLarge", { limitBytes: ctx.maxBodyBytes });
  }

  let raw = "";
  try {
    raw = await request.text();
  } catch {
    return errorResponse(400, "BadRequest", { message: "Failed to read request body." });
  }

  if (raw.length > ctx.maxBodyBytes) {
    return errorResponse(413, "PayloadTooLarge", { limitBytes: ctx.maxBodyBytes });
  }

  let body: unknown;
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      return errorResponse(400, "BadRequest", { message: "Request body is not valid JSON." });
    }
  }

  const headerCwd = parseCallerCwd(request.headers.get(CALLER_CWD_HEADER));
  if (!headerCwd.ok) {
    return errorResponse(400, "BadRequest", { message: headerCwd.reason });
  }
  const run = async () => {
    const result = await dispatch(cmd, body, resolved.context, {
      allowSuperadmin: ctx.allowSuperadmin,
      contextRecord: resolved.contextRecord,
      cwd: headerCwd.cwd,
      callerJobId: resolved.authenticated ? detachedJobId(request.headers.get(DETACHED_JOB_HEADER)) : undefined,
      // Only a caller the gateway knows may leave its declaration in the audit event. A value it refuses is dropped
      // without an error: the request runs the same with or without these headers.
      ...(resolved.authenticated ? callerDeclaredProcessCostOption(request.headers) : {}),
      // The command's longer wait only for an authenticated caller the command accepts: before that the
      // socket keeps the listener's default idle cut (reviews of #1237, B1 and N1).
      ...(resolved.authenticated
        ? {
            onCommandAuthorized: () => extendRequestIdle(request, gatewayRequestIdleTimeoutSeconds(ctx.table, request)),
          }
        : {}),
    });
    return result.response;
  };
  // A Console control key gets the read contract here, whether it came through the relay or straight to the gateway.
  if (resolved.authenticated && resolved.contextRecord?.kind === CONSOLE_CONTROL_KIND) {
    return consoleControlGatewayRead(url.pathname, raw, run);
  }
  return run();
}

function callerDeclaredProcessCostOption(headers: Headers): { callerDeclaredProcessCost?: CliProcessCost } {
  const declared = parseCallerDeclaredProcessCost(headers);
  return declared ? { callerDeclaredProcessCost: declared } : {};
}

function authFailureMessage(reason: AuthFailureReason): string {
  switch (reason) {
    case "missing":
      return "missing Authorization header (expected 'Bearer rctx_*')";
    case "malformed":
      return "malformed Authorization header (expected 'Bearer rctx_*')";
    case "unknown":
      return "unknown context key";
    case "revoked":
      return "context has been revoked";
    case "expired":
      return "context has expired";
    default:
      return "authentication required";
  }
}

function logged(request: Request, url: URL, status: number, startedAt: number, response: Response): Response {
  const durationMs = Date.now() - startedAt;
  const level = gatewayLogLevel(request.method, url.pathname, status, Date.now());
  log[level]("gateway request", {
    method: request.method,
    operation: gatewayRequestContext().op,
    requestId: gatewayRequestContext().requestId,
    status,
    durationMs,
  });
  return response;
}

export function gatewayLogLevel(method: string, path: string, status: number, now: number): "debug" | "warn" | "error" {
  // Detailed failures are throttled by diagnostics.ts; access lines remain correlatable at debug.
  if (status >= 500) return "debug";
  if (status < 400) return "debug";

  const key = `${method}:${path}:${status}`;
  const previous = loggedRequestWarnings.get(key);
  if (previous === undefined || now - previous >= REQUEST_WARN_THROTTLE_MS) {
    if (!loggedRequestWarnings.has(key) && loggedRequestWarnings.size >= 256) {
      loggedRequestWarnings.delete(loggedRequestWarnings.keys().next().value!);
    }
    loggedRequestWarnings.set(key, now);
    return "warn";
  }
  return "debug";
}
