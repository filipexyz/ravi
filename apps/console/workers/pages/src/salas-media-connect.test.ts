import { afterEach, describe, expect, mock, test } from "bun:test";

import worker, { type PagesWorkerEnv } from "./index";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const session = "sessionabcdefghijklmnopqrstuvwxyz123456";
const SITE = "https://demo.pages.example.test";

function env(): PagesWorkerEnv {
  return {
    RAVI_CONSOLE_API_URL: "https://console.example.test",
    RAVI_PAGES_CONTROL_TOKEN: "control_token",
    RAVI_PAGES_ASSETS: { async get() { return null; }, async put() { return null; } },
  } as unknown as PagesWorkerEnv;
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${SITE}/_ravi/salas/connect`, {
    method: "POST",
    headers: { cookie: `__Host-ravi_page_session=${session}`, "content-type": "application/json", origin: SITE, ...headers },
    body: JSON.stringify(body),
  });
}

describe("salas media connect", () => {
  test("forwards to the Console with the control token, host, origin, session and the strict body", async () => {
    const body = { requestId: "a", runId: "b", admissionId: "c" };
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json({ runId: "b", url: "wss://media.example.test" });
    }) as unknown as typeof fetch;
    const response = await worker.fetch(post(body), env());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ runId: "b", url: "wss://media.example.test" });
    expect(calls).toEqual([{
      url: "https://console.example.test/api/internal/salas/connect",
      auth: "Bearer control_token",
      body: { host: "demo.pages.example.test", origin: SITE, pagesSession: session, body },
    }]);
  });

  test("refuses another origin, a missing origin or session, other methods and big bodies before any fetch", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const cross = await worker.fetch(post({}, { origin: "https://evil.example" }), env());
    const missingOrigin = await worker.fetch(new Request(`${SITE}/_ravi/salas/connect`, {
      method: "POST", headers: { cookie: `__Host-ravi_page_session=${session}` }, body: "{}",
    }), env());
    const noSession = await worker.fetch(new Request(`${SITE}/_ravi/salas/connect`, {
      method: "POST", headers: { origin: SITE }, body: "{}",
    }), env());
    const get = await worker.fetch(new Request(`${SITE}/_ravi/salas/connect`), env());
    const big = await worker.fetch(post({ pad: "x".repeat(2000) }), env());
    expect([cross.status, missingOrigin.status, noSession.status, get.status, big.status]).toEqual([403, 403, 403, 405, 400]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("never follows a redirect, so the Pages session goes nowhere but the Console", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
      globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(input), redirect: init?.redirect });
        // A redirecting fetch would call again with the Location; a manual one returns the 3xx as is.
        return new Response(null, { status, headers: { location: "https://login.example.test/authorize" } });
      }) as unknown as typeof fetch;
      const response = await worker.fetch(post({ requestId: "a", runId: "b", admissionId: "c" }), env());
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
      expect(seen).toEqual([{ url: "https://console.example.test/api/internal/salas/connect", redirect: "manual" }]);
    }
  });

  test("with the real fetch, a 307 from the Console reaches no other server", async () => {
    globalThis.fetch = originalFetch;
    let sinkHits = 0;
    const sink = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { sinkHits++; return new Response("ok"); } });
    const consoleServer = Bun.serve({ port: 0, hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${sink.port}/authorize` } }) });
    try {
      const response = await worker.fetch(post({ requestId: "a", runId: "b", admissionId: "c" }),
        { ...env(), RAVI_CONSOLE_API_URL: `http://127.0.0.1:${consoleServer.port}` } as PagesWorkerEnv);
      expect(response.status).toBe(503);
      expect(sinkHits).toBe(0);
    } finally {
      sink.stop(true);
      consoleServer.stop(true);
    }
  });

  test("never passes the Console's error body to the Page", async () => {
    for (const [upstream, expected] of [[403, 403], [503, 503], [500, 503], [401, 503]] as const) {
      globalThis.fetch = mock(async () => new Response("detalhe interno", { status: upstream })) as unknown as typeof fetch;
      const response = await worker.fetch(post({}), env());
      expect(response.status).toBe(expected);
      expect(await response.text()).toBe("");
    }
  });
});
