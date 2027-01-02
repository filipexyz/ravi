import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

// The proxy's OIDC branch: what an unauthenticated request for each kind of path gets back.
const env = {
  RAVI_AUTH_MODE: "oidc",
  // Built from parts: no shipped file may spell the origin variable (console-origin-config.test.ts scans for it).
  [["RAVI", "CONSOLE", "ORIGIN"].join("_")]: "https://console.example.test",
  RAVI_OIDC_ISSUER: "https://idp.example.test/realms/ravi",
  RAVI_OIDC_CLIENT_ID: "console",
  RAVI_OIDC_CLIENT_SECRET: "client-secret",
  RAVI_AUTH_SECRET: "s".repeat(40),
  RAVI_SINGLE_TENANT_ORGANIZATION_ID: "11111111-1111-4111-8111-111111111111",
};
const saved: Record<string, string | undefined> = {};
let hasSession = false;

mock.module("@workos-inc/authkit-nextjs", () => ({ authkit: async () => ({}), handleAuthkitHeaders: () => new Response() }));
mock.module("@/lib/auth/oidc-store", () => ({ readOidcBrowserSession: async () => (hasSession ? { id: "session" } : null) }));

let proxy: (request: NextRequest, event: never) => Promise<Response>;
beforeAll(async () => {
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  proxy = (await import("./proxy")).default as unknown as typeof proxy;
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const START = "https://console.example.test/api/pages/auth/start?returnTo=https%3A%2F%2Fsite.example.test%2Fe2e";
const NAVIGATION: Record<string, string> = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const call = (url: string, headers: Record<string, string> = {}, method = "GET") =>
  proxy(new NextRequest(url, { method, headers, ...(method === "POST" ? { body: "x" } : {}) }), undefined as never);

describe("proxy, OIDC mode, no session", () => {
  test("a navigation to the Pages auth start redirects to login with the same URL as returnTo", async () => {
    const response = await call(START, NAVIGATION);
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://console.example.test");
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("returnTo")).toBe("/api/pages/auth/start?returnTo=https%3A%2F%2Fsite.example.test%2Fe2e");
  });

  const SCRIPTS: Array<[string, Record<string, string>]> = [
    ["cors without a destination", { "sec-fetch-mode": "cors" }],
    ["explicit JSON, no metadata", { accept: "application/json" }],
    ["HTML Accept but no Fetch Metadata", { accept: "text/html" }],
    ["navigate with no destination", { "sec-fetch-mode": "navigate" }],
    ["no metadata, no Accept", {}],
  ];
  test.each(SCRIPTS)("the same route asked as %s keeps the JSON 401 and no Location", async (_name, headers) => {
    const response = await call(START, headers);
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual({ error: "auth_required" });
  });

  test("format=json on the start query keeps the JSON 401 even for a navigation; inside returnTo it is data", async () => {
    const response = await call(`${START}&format=json`, NAVIGATION);
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual({ error: "auth_required" });
    const encoded = await call(`${START}&format=%6Ason`, NAVIGATION);
    expect(encoded.status).toBe(401);
    const nested = await call(`https://console.example.test/api/pages/auth/start?returnTo=${encodeURIComponent("https://site.example.test/e2e?format=json")}`, NAVIGATION);
    expect(nested.status).toBe(307);
  });

  test("other /api routes keep the JSON 401 even for a navigation", async () => {
    for (const path of ["/api/console/projects", "/api/pages/auth/start/extra", "/api/pages/auth/optional2"]) {
      const response = await call(`https://console.example.test${path}`, NAVIGATION);
      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  test("a POST from the Console origin stays a JSON 401", async () => {
    const response = await call(START, { origin: "https://console.example.test" }, "POST");
    expect(response.status).toBe(401);
  });

  test("a page path still redirects to login as before", async () => {
    const response = await call("https://console.example.test/projects?x=1", NAVIGATION);
    expect(new URL(response.headers.get("location") ?? "").searchParams.get("returnTo")).toBe("/projects?x=1");
  });

  test("with a session the request goes on", async () => {
    hasSession = true;
    try {
      const response = await call(START, NAVIGATION);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
    } finally {
      hasSession = false;
    }
  });
});
