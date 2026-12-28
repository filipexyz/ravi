// The Console half of the bridge OAuth consent (`/mcp/authorize` and the approve route): which redirect a client may use,
// how the consent card names it, and the issuer (RFC 9207) the authorization response carries. The Worker applies the same
// redirect rule before it sends the person here (`workers/mcp/src/cimd.ts`); `oauth-clients.test.ts` keeps the two equal.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Client metadata documents; Issuer in the authorization response).

import { timingSafeEqual } from "node:crypto";

import { mcpRedirectSchemeSafe, mcpRedirectUriRegistrable } from "@/lib/mcp-redirect-uri";

import { sha256Hex } from "./crypto";

/** The longest `client_id` the consent accepts: a client metadata document URL (the Worker has the same bound). */
export const MCP_CLIENT_ID_MAX_LENGTH = 2048;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const BRIDGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export type McpOAuthClientKind = "dcr" | "cimd";

/**
 * Whether `redirectUri` is one the client registered. Dynamically registered clients need an exact match. A client
 * metadata document client may also use a loopback redirect on any port when the same scheme, host, path and query are
 * listed (RFC 8252 section 7.3). A redirect whose scheme would run script or read local content in the browser
 * (`javascript:`, `data:` and the like, `mcpRedirectSchemeSafe`) is never allowed, even when a client registered it.
 */
export function mcpRedirectUriAllowed(
  client: { registrationKind: McpOAuthClientKind; redirectUrisJson: string[] },
  redirectUri: string,
): boolean {
  if (!mcpRedirectSchemeSafe(redirectUri)) return false;
  if (client.redirectUrisJson.includes(redirectUri)) return true;
  if (client.registrationKind !== "cimd") return false;
  const requested = loopbackParts(redirectUri);
  if (!requested) return false;
  return client.redirectUrisJson.some((listed) => {
    const candidate = loopbackParts(listed);
    return (
      candidate !== null &&
      candidate.hostname === requested.hostname &&
      candidate.pathname === requested.pathname &&
      candidate.search === requested.search
    );
  });
}

function loopbackParts(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
  if (url.username || url.password || url.hash) return null;
  return { hostname: url.hostname, pathname: url.pathname, search: url.search };
}

/**
 * How the consent card names a client. A client metadata document client is named by the host of its `client_id` URL,
 * which the Worker read the document from; a dynamically registered client only has the name it gave itself.
 */
export function mcpConsentClientHost(client: { registrationKind: McpOAuthClientKind; clientId: string }): string | null {
  if (client.registrationKind !== "cimd") return null;
  try {
    return new URL(client.clientId).host || null;
  } catch {
    return null;
  }
}

/**
 * The full address a client metadata document client's document was read from (scheme, host and path), for the consent card's
 * App row: on a host many people publish under (a code host, a gist), the host alone vouches for nothing, while the address is
 * what the document was actually read from. Null for a dynamically registered client.
 */
export function mcpConsentClientAddress(client: { registrationKind: McpOAuthClientKind; clientId: string }): string | null {
  if (mcpConsentClientHost(client) === null) return null;
  try {
    const url = new URL(client.clientId);
    return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** The public base URL of the MCP Worker, the prefix of every per-bridge issuer. */
export function mcpIssuerBaseUrl(env: NodeJS.ProcessEnv = process.env) {
  return (env.RAVI_MCP_BASE_URL?.trim() || "https://mcp.ravi.so").replace(/\/+$/, "");
}

/**
 * The `iss` (RFC 9207) the Worker passed for a bridge, when it is that bridge's issuer: `{base}/{token}` where the
 * token's hash is the bridge's current or previous token hash (rotation keeps the previous one valid). Anything else is
 * null: the caller refuses the request rather than send a client an issuer the bridge does not have.
 */
export function verifiedBridgeIssuer(input: {
  iss: string;
  bridge: { bridgeTokenHash: string; previousBridgeTokenHash: string | null };
  baseUrl?: string;
}): string | null {
  const prefix = `${input.baseUrl ?? mcpIssuerBaseUrl()}/`;
  if (!input.iss.startsWith(prefix)) return null;
  const token = input.iss.slice(prefix.length);
  if (!BRIDGE_TOKEN_PATTERN.test(token)) return null;
  const hash = sha256Hex(token);
  const known = [input.bridge.bridgeTokenHash, input.bridge.previousBridgeTokenHash].filter(
    (value): value is string => typeof value === "string" && value.length === hash.length,
  );
  return known.some((value) => timingSafeEqual(Buffer.from(value), Buffer.from(hash))) ? input.iss : null;
}

/**
 * The URL the consent sends the browser to after the person allows: the client's redirect with `code`, `state` (when the
 * client sent one) and the verified `iss` (RFC 9207). A redirect that is not registrable (plain `http` off loopback, kept
 * from before the registration rule) gets no `iss`: it carries the bridge token, which never crosses plain http.
 */
export function mcpAuthorizationResponseUrl(input: { redirectUri: string; code: string; state?: string | null; iss: string | null }): string {
  const url = new URL(input.redirectUri);
  url.searchParams.set("code", input.code);
  if (input.state) url.searchParams.set("state", input.state);
  if (input.iss && mcpRedirectUriRegistrable(input.redirectUri)) url.searchParams.set("iss", input.iss);
  return url.toString();
}
