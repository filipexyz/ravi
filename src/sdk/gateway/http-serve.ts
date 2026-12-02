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
   * Seconds this request may stay idle, when it needs longer than `idleTimeout`
   * (0 = no idle cut; the client's own deadline bounds it). `null` keeps the default.
   */
  requestIdleTimeoutSeconds?: (request: Request) => number | null;
}

/**
 * Bun's per-connection idle limit. A value above it cannot be set reliably, so a
 * command that waits longer turns the idle cut off and its CLI deadline bounds the wait.
 */
export const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255;
/** Room for the daemon to write the answer after the command's own wait ends. */
const REMOTE_WAIT_MARGIN_SECONDS = 15;

/**
 * Shared Bun.serve options for the daemon HTTP listener and the test-only
 * standalone gateway. Always sets `idleTimeout` so long-lived SSE is not
 * closed by Bun's 10s default before {@link DEFAULT_KEEPALIVE_MS}.
 *
 * A gateway command that declares a longer wait (`remoteTimeoutMs`, e.g. `apps run`)
 * gets that wait on its own request: without it the listener closed the connection
 * after 30 s idle while the command still ran, and a CLI over TCP saw a reset
 * (02/12, review of #1221 N1).
 */
export function raviHttpServeOptions(options: RaviHttpServeOptions) {
  const resolve = options.requestIdleTimeoutSeconds;
  return {
    hostname: options.hostname,
    port: options.port,
    fetch: resolve
      ? (request: Request, server?: RequestTimeoutServer) => {
          const seconds = resolve(request);
          if (seconds !== null) server?.timeout(request, seconds);
          return options.fetch(request);
        }
      : options.fetch,
    idleTimeout: options.idleTimeout ?? DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS,
  };
}

/** Idle seconds for a declared command wait: the wait plus a margin, or 0 when Bun cannot hold it. */
export function idleSecondsForRemoteWait(remoteTimeoutMs: number): number {
  const seconds = Math.ceil(remoteTimeoutMs / 1000) + REMOTE_WAIT_MARGIN_SECONDS;
  return seconds > BUN_MAX_IDLE_TIMEOUT_SECONDS ? 0 : seconds;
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
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return null;
  }
  const cmd = table.byPath.get(pathname);
  if (!cmd) return null;
  const meta = getCommandsMetadata(cmd.cls).find((entry) => entry.method === cmd.method);
  const wait = meta?.remoteTimeoutMs;
  if (typeof wait !== "number" || wait <= defaultSeconds * 1000) return null;
  return idleSecondsForRemoteWait(wait);
}
