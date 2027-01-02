import { describe, expect, test } from "bun:test";

import { oidcUnauthenticatedAction } from "./oidc-request-policy";

const navigation = new Headers({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" });
const START = "/api/pages/auth/start";
const SEARCH = "?returnTo=https%3A%2F%2Fsite.example.test%2Fe2e";

function act(over: Partial<{ method: string; pathname: string; search: string; headers: Headers }> = {}) {
  return oidcUnauthenticatedAction({ method: "GET", pathname: START, search: SEARCH, headers: navigation, ...over });
}

describe("oidcUnauthenticatedAction", () => {
  test("a browser navigation to the Pages auth start goes to login and comes back to the same URL", () => {
    expect(act()).toEqual({ kind: "login-redirect", returnTo: `${START}${SEARCH}` });
  });

  test("older browsers without Fetch Metadata still navigate to login", () => {
    expect(act({ headers: new Headers() })).toEqual({ kind: "login-redirect", returnTo: `${START}${SEARCH}` });
  });

  test("a fetch, iframe or image request to the same route stays a JSON 401", () => {
    expect(act({ headers: new Headers({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }) })).toEqual({ kind: "json-401" });
    expect(act({ headers: new Headers({ "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }) })).toEqual({ kind: "json-401" });
    expect(act({ headers: new Headers({ "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors" }) })).toEqual({ kind: "json-401" });
  });

  test("only GET and HEAD navigate; a POST stays a JSON 401", () => {
    expect(act({ method: "POST" })).toEqual({ kind: "json-401" });
    expect(act({ method: "head" }).kind).toBe("login-redirect");
  });

  test("every other /api route without a session stays a JSON 401", () => {
    for (const pathname of ["/api/console/projects", "/api/pages/auth/start/extra", "/api/pages/auth", "/api/pages/auth/start2", "/api/internal/x"]) {
      expect(act({ pathname })).toEqual({ kind: "json-401" });
    }
  });

  test("returnTo is always a path on this Console, never an external target", () => {
    for (const pathname of ["//evil.test/api/pages/auth/start", "/api/pages/auth/start\\..\\x"]) {
      expect(act({ pathname })).toEqual({ kind: "json-401" });
    }
    const action = act({ search: "?returnTo=https%3A%2F%2Fevil.test%2F" });
    expect(action.kind).toBe("login-redirect");
    if (action.kind === "login-redirect") {
      expect(action.returnTo.startsWith("/api/pages/auth/start?")).toBe(true);
      expect(action.returnTo.startsWith("//")).toBe(false);
    }
  });
});
