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
 * route stays a JSON 401, and so does this one when it is not a top-level navigation (fetch, iframe, image). */
const NAVIGATION_API_PATHS = ["/api/pages/auth/start"] as const;

export type OidcUnauthenticatedAction = { kind: "json-401" } | { kind: "login-redirect"; returnTo: string };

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
    oidcInteractiveNavigationAllowed(input.headers)
  ) {
    const returnTo = safeAuthReturnTo(`${input.pathname}${input.search}`);
    if (returnTo) return { kind: "login-redirect", returnTo };
  }
  return { kind: "json-401" };
}
