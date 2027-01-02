import { describe, expect, test } from "bun:test";

import { type OidcUnauthenticatedAction, oidcRequestIsDocumentNavigation, oidcUnauthenticatedAction } from "./oidc-request-policy";

const START = "/api/pages/auth/start";
const SEARCH = "?returnTo=https%3A%2F%2Fsite.example.test%2Fe2e";
const HTML = "text/html,application/xhtml+xml,*/*;q=0.8";
const NAVIGATION: Record<string, string> = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const h = (init: Record<string, string>) => new Headers(init);

function act(over: Partial<{ method: string; pathname: string; search: string; headers: Headers }> = {}): OidcUnauthenticatedAction {
  return oidcUnauthenticatedAction({ method: "GET", pathname: START, search: SEARCH, headers: h(NAVIGATION), ...over });
}
const redirect: OidcUnauthenticatedAction = { kind: "login-redirect", returnTo: `${START}${SEARCH}` };
const json401: OidcUnauthenticatedAction = { kind: "json-401" };

const CASES: Array<[string, Record<string, string>, boolean]> = [
  ["navigate to a document", NAVIGATION, true],
  ["navigate to a document, with Accept HTML and a user gesture", { ...NAVIGATION, accept: HTML, "sec-fetch-user": "?1" }, true],
  ["navigate with no destination", { "sec-fetch-mode": "navigate" }, false],
  ["cors with no destination", { "sec-fetch-mode": "cors" }, false],
  ["same-origin fetch", { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty" }, false],
  ["no-cors image", { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, false],
  ["iframe navigation", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, false],
  ["document destination without a mode", { "sec-fetch-dest": "document" }, false],
  ["only Sec-Fetch-Site and Accept HTML", { "sec-fetch-site": "none", accept: HTML }, false],
  ["no Fetch Metadata, Accept HTML", { accept: HTML }, false],
  ["no Fetch Metadata, Accept JSON and HTML", { accept: "application/json, text/html" }, false],
  ["no Fetch Metadata, Accept JSON", { accept: "application/json" }, false],
  ["no Fetch Metadata, no Accept", {}, false],
];

describe("oidcRequestIsDocumentNavigation", () => {
  test.each(CASES)("%s", (_name, headers, expected) => {
    expect(oidcRequestIsDocumentNavigation(h(headers))).toBe(expected);
  });
});

describe("oidcUnauthenticatedAction", () => {
  test("a browser navigation to the Pages auth start goes to login and comes back to the same URL", () => {
    expect(act()).toEqual(redirect);
  });

  test("a script, or a client that does not say it is a browser, keeps the JSON 401", () => {
    const scripts: Array<Record<string, string>> = [{ "sec-fetch-mode": "cors" }, { accept: "application/json" }, { accept: HTML }, {}];
    for (const headers of scripts) expect(act({ headers: h(headers) })).toEqual(json401);
  });

  test("a format=json inside the page URL is data in returnTo; it does not change the decision", () => {
    const search = `?returnTo=${encodeURIComponent("https://site.example.test/e2e?format=json")}`;
    expect(act({ search })).toEqual({ kind: "login-redirect", returnTo: `${START}${search}` });
  });

  test("format=json on the start query keeps the JSON 401 for a navigation, however it is written", () => {
    expect(act({ search: `${SEARCH}&format=json` })).toEqual(json401);
    expect(act({ search: `?format=json&${SEARCH.slice(1)}` })).toEqual(json401);
    expect(act({ search: `${SEARCH}&format=%6Ason` })).toEqual(json401);
    expect(act({ search: `${SEARCH}&format=html` })).toEqual({ kind: "login-redirect", returnTo: `${START}${SEARCH}&format=html` });
  });

  // `format` counts by one rule: the FIRST value of the exact, lower-case key `format`, percent-decoded, equal to the
  // lower-case word `json`. Nothing else is guessed, so the SPEC says exactly this and no more.
  test("format counts by its first decoded value, exact key and exact lower-case value", () => {
    const login = (query: string): OidcUnauthenticatedAction => ({ kind: "login-redirect", returnTo: `${START}${SEARCH}${query}` });
    expect(act({ search: `${SEARCH}&format=json` })).toEqual(json401);
    expect(act({ search: `${SEARCH}&format=%6Ason` })).toEqual(json401);
    expect(act({ search: `${SEARCH}&format=json&format=html` })).toEqual(json401);
    expect(act({ search: `${SEARCH}&format=JSON` })).toEqual(login("&format=JSON"));
    expect(act({ search: `${SEARCH}&Format=json` })).toEqual(login("&Format=json"));
    expect(act({ search: `${SEARCH}&format=html&format=json` })).toEqual(login("&format=html&format=json"));
    expect(act({ search: `${SEARCH}&xformat=json` })).toEqual(login("&xformat=json"));
  });

  test("a navigation is decided by its Fetch Metadata alone, whatever Accept it carries", () => {
    for (const accept of ["application/json", HTML, "*/*", "text/html;q=0"]) {
      expect(act({ headers: h({ ...NAVIGATION, accept }) })).toEqual(redirect);
    }
    expect(act({ headers: h(NAVIGATION) })).toEqual(redirect);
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
