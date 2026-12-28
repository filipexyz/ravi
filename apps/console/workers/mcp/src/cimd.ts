// Client ID metadata documents (CIMD): a client whose `client_id` is an https
// URL with a path, where the document at that URL describes the client
// (client_id, client_name, redirect_uris). The Worker reads the document on
// the first authorize of that client on a bridge and again once a day. The
// fetch goes to a URL the caller chooses, so it is bounded: https on port 443,
// no IP literal or local host, no redirects, 3 s, 16 KiB, JSON.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Client metadata documents).

import { McpHttpError } from "./errors";

export const CIMD_FETCH_TIMEOUT_MS = 3_000;
export const CIMD_MAX_BYTES = 16 * 1024;
/** A stored document is read again when it is older than this. */
export const CIMD_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
/**
 * A stored document that does not list the requested redirect is read again (the app may have added it), but not more often
 * than this per bridge and client: a redirect the copy does not list is refused without a fetch until then.
 */
export const CIMD_REREAD_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * A client's self-given name as the Worker stores it: control, format (bidi overrides and isolates, zero-width characters)
 * and line or paragraph separator characters removed, then trimmed. The consent card prints the name inside sentences, where
 * a right-to-left override would reorder the words around it.
 */
export function cleanClientName(name: string) {
  return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
}

/** The longest `client_id` accepted anywhere (the Console approve route has the same bound). */
export const CLIENT_ID_MAX_LENGTH = 2048;

const MAX_REDIRECT_URIS = 20;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_NAME_LENGTH = 200;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
/**
 * Schemes a browser runs as script or reads as local content when navigated to. The Console's consent form sends the
 * person's browser to the redirect on the Console's origin, so these are never a redirect, whoever registered them.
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

export type ClientMetadata = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  softwareId: string | null;
  softwareVersion: string | null;
};

/**
 * A `client_id` written as a URL (`scheme://...`) names a metadata document.
 * Dynamic registration ids (`mcp_client_...`) and the cloud run clients
 * (`ravi-cloud-agents.<bridgeId>`) never contain `://`.
 */
export function isUrlClientId(clientId: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(clientId);
}

/**
 * The document URL a `client_id` names, or a 400 `payload_invalid`. The id
 * must already be in canonical form (what `new URL(id).href` gives back), so
 * it compares byte for byte with the document's own `client_id`.
 */
export function clientMetadataUrl(clientId: string): URL {
  if (clientId.length > CLIENT_ID_MAX_LENGTH) throw refused("client_id is too long");
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw refused("client_id is not a URL");
  }
  if (url.protocol !== "https:") throw refused("client_id must be an https URL");
  if (url.href !== clientId) throw refused("client_id must be a canonical URL");
  if (url.username || url.password) throw refused("client_id must not carry credentials");
  if (url.port !== "") throw refused("client_id must use port 443");
  if (url.hash) throw refused("client_id must not carry a fragment");
  if (url.pathname === "/" || url.pathname === "") throw refused("client_id must have a path");
  if (isIpLiteral(url.hostname) || isLocalHostname(url.hostname)) throw refused("client_id host is not allowed");
  return url;
}

/**
 * Reads and validates the document a URL `client_id` names. Every failure is a
 * 400 `payload_invalid`; the reason names the rule, never the document's body.
 */
export async function fetchClientMetadata(
  clientId: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<ClientMetadata> {
  const url = clientMetadataUrl(clientId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? CIMD_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CIMD_MAX_BYTES;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(refused("client metadata document took too long"));
    }, timeoutMs);
  });
  const loading = loadDocument({ url, fetchImpl, signal: controller.signal, maxBytes });
  // The losing side of the race must not surface as an unhandled rejection.
  loading.catch(() => {});
  let text: string;
  try {
    text = await Promise.race([loading, deadline]);
  } finally {
    clearTimeout(timer);
  }
  return parseClientMetadata(clientId, text);
}

async function loadDocument(input: { url: URL; fetchImpl: typeof fetch; signal: AbortSignal; maxBytes: number }) {
  let response: Response;
  try {
    response = await input.fetchImpl(input.url.href, {
      method: "GET",
      redirect: "manual",
      signal: input.signal,
      headers: { accept: "application/json" },
    });
  } catch {
    throw refused("client metadata document could not be read");
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    throw refused("client metadata document answered with a redirect");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw refused("client metadata document could not be read");
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > input.maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw refused("client metadata document is too large");
  }
  return readCapped(response, input.maxBytes);
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw refused("client metadata document is too large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof McpHttpError) throw error;
    throw refused("client metadata document could not be read");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw refused("client metadata document is not UTF-8");
  }
}

function parseClientMetadata(clientId: string, text: string): ClientMetadata {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw refused("client metadata document is not JSON");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw refused("client metadata document is not a JSON object");
  }
  const fields = document as Record<string, unknown>;
  if (fields.client_id !== clientId) throw refused("client metadata document names another client_id");

  const clientName = typeof fields.client_name === "string" ? cleanClientName(fields.client_name) : "";
  if (!clientName || clientName.length > MAX_NAME_LENGTH) throw refused("client metadata document needs a client_name");

  const redirectUris = fields.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every((uri) => typeof uri === "string" && uri.length <= MAX_REDIRECT_URI_LENGTH && redirectUriRegistrable(uri))
  ) {
    throw refused("client metadata document needs valid redirect_uris");
  }

  // A metadata document client is public: it has no secret here to authenticate with.
  const authMethod = fields.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== "none") {
    throw refused("client metadata document asks for an unsupported token_endpoint_auth_method");
  }

  return {
    clientId,
    clientName,
    redirectUris: redirectUris as string[],
    softwareId: optionalShortString(fields.software_id),
    softwareVersion: optionalShortString(fields.software_version),
  };
}

/**
 * Whether `redirectUri` is one the client registered. Dynamically registered
 * clients need an exact match, as always. A metadata document client may also
 * use a loopback redirect (`http://127.0.0.1`, `http://[::1]`,
 * `http://localhost`) on any port when the same scheme, host, path and query
 * are listed (RFC 8252 section 7.3): native apps publish loopback redirects
 * without the port they bind at run time.
 */
export function redirectUriAllowed(
  client: { registrationKind: "dcr" | "cimd"; redirectUrisJson: string[] },
  redirectUri: string,
): boolean {
  // Also for a client registered before the registration rule existed: a browser is never sent to such a scheme.
  if (!redirectSchemeSafe(redirectUri)) return false;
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

function parsedUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** An absolute URL whose scheme runs no script and reads no local content (the Console's `mcpRedirectSchemeSafe`). */
export function redirectSchemeSafe(uri: string): boolean {
  const url = parsedUrl(uri);
  return url !== null && !UNSAFE_REDIRECT_SCHEMES.has(url.protocol);
}

/**
 * A redirect a client may register, by dynamic registration or in a metadata document (the Console's
 * `mcpRedirectUriRegistrable`): `https`, `http` only on a loopback host (RFC 8252 section 7.3), or a private-use scheme of a
 * native app (`com.example.app:/cb`, `cursor://...`); never one of the unsafe schemes.
 */
export function redirectUriRegistrable(uri: string): boolean {
  const url = parsedUrl(uri);
  if (url === null || UNSAFE_REDIRECT_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}

function isIpLiteral(hostname: string) {
  // The WHATWG parser turns every IPv4 spelling (hex, octal, a bare number) into dotted decimal, and keeps IPv6 bracketed.
  return hostname.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function isLocalHostname(hostname: string) {
  const host = hostname.replace(/\.$/, "");
  return !host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

function optionalShortString(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_NAME_LENGTH ? value : null;
}

function refused(reason: string) {
  return new McpHttpError(400, "payload_invalid", reason);
}
