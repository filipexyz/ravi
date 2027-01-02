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

/** A document navigation: every current browser sends `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`
 * when a person follows a link. Nothing else counts, and the request is never guessed from `Accept`: a script
 * (cors, same-origin fetch, iframe, image), a client with no Fetch Metadata and any other shape keeps the
 * JSON answer it can parse. */
export function oidcRequestIsDocumentNavigation(headers: Headers) {
  return headers.get("sec-fetch-mode") === "navigate" && headers.get("sec-fetch-dest") === "document";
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
    // The route answers in JSON when the caller asks for it on its own query; without a session that is the
    // proxy's answer too. A `format=json` inside the page URL in `returnTo` is data and does not count.
    if (new URLSearchParams(input.search).get("format") === "json") return { kind: "json-401" };
    const returnTo = safeAuthReturnTo(`${input.pathname}${input.search}`);
    if (returnTo) return { kind: "login-redirect", returnTo };
  }
  return { kind: "json-401" };
}
