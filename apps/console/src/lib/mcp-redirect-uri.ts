// Which OAuth redirect URIs an MCP bridge client may use, shared by the consent page, the approve route and the consent
// form (a client component, so this module imports nothing from the server). The Worker applies the same rules when a client
// registers or names a metadata document (`workers/mcp/src/cimd.ts`); `src/server/mcp/oauth-clients.test.ts` keeps the two
// equal. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Redirect URIs).

/**
 * Schemes a browser runs as script or reads as local content when navigated to. The consent form sends the person's browser
 * to the redirect on the Console's origin, so one of these would run there: never a redirect, whoever registered it.
 */
const UNSAFE_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
  "filesystem:",
  "view-source:",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

function parsed(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

/**
 * Whether a browser may be sent to `uri`: an absolute URL whose scheme runs no script and reads no local content. The last
 * check before the consent form navigates, also for clients registered before the registration rule below existed.
 */
export function mcpRedirectSchemeSafe(uri: string): boolean {
  const url = parsed(uri);
  return url !== null && !UNSAFE_REDIRECT_SCHEMES.has(url.protocol);
}

/**
 * Whether a client may register `uri` (dynamic registration or a client metadata document): `https`, `http` only on a
 * loopback host (RFC 8252 section 7.3), or a private-use scheme of a native app (`com.example.app:/cb`, `cursor://...`),
 * never one of the unsafe schemes.
 */
export function mcpRedirectUriRegistrable(uri: string): boolean {
  const url = parsed(uri);
  if (url === null || UNSAFE_REDIRECT_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}
