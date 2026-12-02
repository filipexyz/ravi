import { getCommandsMetadata } from "../../cli/decorators.js";
import type { RouteTable } from "./route-table.js";
import { DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS } from "./streaming/sse.js";

/** The part of Bun's server the per-request wait needs. */
export interface RequestTimeoutServer {
  timeout(request: Request, seconds: number): void;
}

export interface RaviHttpServeOptions {
  hostname: string;
  port: number;
  fetch: (request: Request) => Response | Promise<Response>;
  idleTimeout?: number;
  /**
   * Let a handler give one request a longer idle wait with {@link extendRequestIdle}, after it has
   * checked who is asking. Off by default.
   */
  allowRequestIdleExtension?: boolean;
}

/** Bun's per-connection idle limit, in seconds. */
export const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255;
/** Room for the daemon to write the answer after the command's own wait ends. */
const REMOTE_WAIT_MARGIN_SECONDS = 15;

/** The server that received each request, kept only while the request lives. */
const requestServers = new WeakMap<Request, RequestTimeoutServer>();

/**
 * Shared Bun.serve options for the daemon HTTP listener and the test-only
 * standalone gateway. Always sets `idleTimeout` so long-lived SSE is not
 * closed by Bun's 10s default before {@link DEFAULT_KEEPALIVE_MS}.
 *
 * With `allowRequestIdleExtension`, the server that received a request is remembered so a
 * handler can extend that request's idle wait. The listener itself never extends it: the gateway
 * does, and only after the caller's credential was accepted (review of #1237, B1). An unauthenticated
 * request keeps the default cut.
 */
export function raviHttpServeOptions(options: RaviHttpServeOptions) {
  return {
    hostname: options.hostname,
    port: options.port,
    fetch: options.allowRequestIdleExtension
      ? (request: Request, server?: RequestTimeoutServer) => {
          if (server) requestServers.set(request, server);
          return options.fetch(request);
        }
      : options.fetch,
    idleTimeout: options.idleTimeout ?? DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS,
  };
}

/**
 * Give `request` a longer idle wait on the server that received it. Call it only after the caller
 * is authenticated. No-op without a wait, or when the listener did not opt in.
 */
export function extendRequestIdle(request: Request, seconds: number | null): void {
  if (seconds === null) return;
  requestServers.get(request)?.timeout(request, seconds);
}

/** Idle seconds for a declared command wait: the wait plus a margin, capped at what Bun can hold. */
export function idleSecondsForRemoteWait(remoteTimeoutMs: number): number {
  const seconds = Math.ceil(remoteTimeoutMs / 1000) + REMOTE_WAIT_MARGIN_SECONDS;
  return Math.min(seconds, BUN_MAX_IDLE_TIMEOUT_SECONDS);
}

/**
 * The idle wait of a gateway request: the command's declared `remoteTimeoutMs` when it is
 * longer than the listener's default, otherwise `null` (keep the default).
 */
export function gatewayRequestIdleTimeoutSeconds(
  table: RouteTable,
  request: Request,
  defaultSeconds: number = DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS,
): number | null {
  if (request.method !== "POST") return null;
  if (!URL.canParse(request.url)) return null;
  const cmd = table.byPath.get(new URL(request.url).pathname);
  if (!cmd) return null;
  const meta = getCommandsMetadata(cmd.cls).find((entry) => entry.method === cmd.method);
  const wait = meta?.remoteTimeoutMs;
  if (typeof wait !== "number" || wait <= defaultSeconds * 1000) return null;
  return idleSecondsForRemoteWait(wait);
}
