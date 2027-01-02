import { safeAuthReturnTo } from "./return-to";

/** Public machine endpoints authenticate independently; this policy is for
 * requests using the Console's browser session, including internal approvals. */
export function oidcBrowserRequestAllowed(method: string, origin: string | null, consoleOrigin: string) {
  return ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) || origin === consoleOrigin;
}

/** Do not start or end authentication from an image, iframe, fetch or prefetch.
 * Older user agents without Fetch Metadata still rely on state/PKCE/cookie rules. */
export function oidcInteractiveNavigationAllowed(headers: Headers) {
  const destination = headers.get("sec-fetch-dest");
  return destination === null || (destination === "document" && headers.get("sec-fetch-mode") === "navigate");
}

/** Browser navigation endpoints under /api: people land on them from a link (a private Pages route),
 * so with no session they must be sent to the login screen, not shown a JSON 401. Every other /api
 * route stays a JSON 401, and so does this one unless the request is a top-level document navigation. */
const NAVIGATION_API_PATHS = ["/api/pages/auth/start"] as const;

export type OidcUnauthenticatedAction = { kind: "json-401" } | { kind: "login-redirect"; returnTo: string };

/** A document navigation: `Sec-Fetch-Mode: navigate` (and a document destination when one is sent), or, for
 * a browser that sends no Fetch Metadata at all, an Accept that asks for HTML and not JSON. Anything else
 * (cors, same-origin fetch, Accept JSON, no Accept) is a script and keeps the JSON answer it can parse. */
export function oidcRequestIsDocumentNavigation(headers: Headers) {
  const accept = (headers.get("accept") ?? "").toLowerCase();
  const wantsJson = accept.includes("application/json") && !accept.includes("text/html");
  if (wantsJson) return false;
  const mode = headers.get("sec-fetch-mode");
  const destination = headers.get("sec-fetch-dest");
  if (mode !== null) return mode === "navigate" && (destination === null || destination === "document");
  if (destination !== null || headers.get("sec-fetch-site") !== null) return false;
  return accept.includes("text/html");
}

export function oidcUnauthenticatedAction(input: {
  method: string;
  pathname: string;
  search: string;
  headers: Headers;
}): OidcUnauthenticatedAction {
  const method = input.method.toUpperCase();
  if (
    (method === "GET" || method === "HEAD") &&
    NAVIGATION_API_PATHS.includes(input.pathname as (typeof NAVIGATION_API_PATHS)[number]) &&
    oidcRequestIsDocumentNavigation(input.headers)
  ) {
    const returnTo = safeAuthReturnTo(`${input.pathname}${input.search}`);
    if (returnTo) return { kind: "login-redirect", returnTo };
  }
  return { kind: "json-401" };
}
