import { describe, expect, test } from "bun:test";

import { oidcRequestIsDocumentNavigation, oidcUnauthenticatedAction } from "./oidc-request-policy";

const START = "/api/pages/auth/start";
const SEARCH = "?returnTo=https%3A%2F%2Fsite.example.test%2Fe2e";
const HTML = "text/html,application/xhtml+xml,*/*;q=0.8";
const h = (init: Record<string, string>) => new Headers(init);

function act(over: Partial<{ method: string; pathname: string; search: string; headers: Headers }> = {}) {
  return oidcUnauthenticatedAction({
    method: "GET",
    pathname: START,
    search: SEARCH,
    headers: h({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }),
    ...over,
  });
}
const redirect = { kind: "login-redirect", returnTo: `${START}${SEARCH}` };
const json401 = { kind: "json-401" };

describe("oidcRequestIsDocumentNavigation", () => {
  test.each([
    ["navigate with a document destination", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, true],
    ["navigate with no destination", { "sec-fetch-mode": "navigate" }, true],
    ["no Fetch Metadata, Accept asks for HTML", { accept: HTML }, true],
    ["cors with no destination", { "sec-fetch-mode": "cors" }, false],
    ["same-origin fetch", { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty" }, false],
    ["no-cors image", { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, false],
    ["iframe navigation", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, false],
    ["document destination without a mode", { "sec-fetch-dest": "document" }, false],
    ["only Sec-Fetch-Site", { "sec-fetch-site": "none", accept: HTML }, false],
    ["explicit JSON with no metadata", { accept: "application/json" }, false],
    ["explicit JSON even on a navigate request", { "sec-fetch-mode": "navigate", accept: "application/json" }, false],
    ["no metadata and no Accept", {}, false],
    ["no metadata, Accept */*", { accept: "*/*" }, false],
  ])("%s", (_name, headers, expected) => {
    expect(oidcRequestIsDocumentNavigation(h(headers as Record<string, string>))).toBe(expected);
  });
});

describe("oidcUnauthenticatedAction", () => {
  test("a browser navigation to the Pages auth start goes to login and comes back to the same URL", () => {
    expect(act()).toEqual(redirect);
    expect(act({ headers: h({ accept: HTML }) })).toEqual(redirect);
  });

  test("a script asking the same route keeps the JSON 401", () => {
    for (const headers of [{ "sec-fetch-mode": "cors" }, { accept: "application/json" }, {}]) {
      expect(act({ headers: h(headers) })).toEqual(json401);
    }
  });

  test("only GET and HEAD navigate; a POST stays a JSON 401", () => {
    expect(act({ method: "POST" })).toEqual(json401);
    expect(act({ method: "head" })).toEqual(redirect);
  });

  test("every other /api route without a session stays a JSON 401, even as a navigation", () => {
    for (const pathname of ["/api/console/projects", "/api/pages/auth/start/extra", "/api/pages/auth", "/api/pages/auth/start2", "/api/pages/auth/optional", "/api/internal/x", "//evil.test/api/pages/auth/start"]) {
      expect(act({ pathname })).toEqual(json401);
    }
  });

  test("the returnTo validator is what stops an unsafe query: a literal backslash or control character, not its encoded form", () => {
    expect(act({ search: "?returnTo=x\\evil" })).toEqual(json401);
    expect(act({ search: "?returnTo=x\u0000y" })).toEqual(json401);
    expect(act({ search: "?returnTo=x%5Cevil" })).toEqual({ kind: "login-redirect", returnTo: `${START}?returnTo=x%5Cevil` });
    expect(act({ search: "?returnTo=%2F%2Fevil.test" })).toEqual({ kind: "login-redirect", returnTo: `${START}?returnTo=%2F%2Fevil.test` });
  });
});
