import { describe, expect, test } from "bun:test";

import {
  PAGES_LIVE_PUBLISH_TIMEOUT_MS,
  pagesLiveEventsOrigin,
  publishBaseChanged,
  publishPagesLiveEvent,
  publishUserRevoked,
  publishViewChanged,
  type PagesLiveEvent,
} from "./live-events";

const BASE = "5a2c4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const VIEW = "6e0b4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const USER = "7f1c4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const ENV = { RAVI_PAGES_LIVE_EVENTS_ORIGIN: "https://pages.example.test/" };

type Call = { url: string; init: RequestInit };

function recorder(response: () => Promise<Response> | Response = () => new Response("{}")) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("Pages live notices", () => {
  test("the origin is the feature switch: unset, empty, or not an http(s) URL means off", () => {
    expect(pagesLiveEventsOrigin({})).toBeNull();
    expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: "  " })).toBeNull();
    expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: "not a url" })).toBeNull();
    expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: "ftp://pages.example.test" })).toBeNull();
    expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: "javascript:alert(1)" })).toBeNull();
    expect(pagesLiveEventsOrigin(ENV)).toBe("https://pages.example.test");
    expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: "http://localhost:8787/some/path?x=1" })).toBe("http://localhost:8787");
  });

  test("the control token never goes in the clear to another machine: plain http is for loopback only", () => {
    for (const origin of ["http://pages.example.test", "http://10.0.0.5:8787", "http://worker.internal", "http://localhost.example.test"]) {
      expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: origin })).toBeNull();
    }
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "https://pages.example.test"]) {
      expect(pagesLiveEventsOrigin({ RAVI_PAGES_LIVE_EVENTS_ORIGIN: origin })).not.toBeNull();
    }
  });

  test("a redirect is a failure, not a hop: the token goes to the configured origin and nowhere else", async () => {
    const { calls, fetchImpl } = recorder();
    await publishBaseChanged(BASE, { env: ENV, fetch: fetchImpl, token: "t" });
    expect(calls[0]?.init.redirect).toBe("error");
  });

  test("a transport that ignores its abort signal still releases the write at the deadline", async () => {
    const neverAnswers = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const warn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args);
    const started = Date.now();
    try {
      await publishBaseChanged(BASE, { env: ENV, fetch: neverAnswers, token: "t", timeoutMs: 30 });
    } finally {
      console.warn = warn;
    }
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(25);
    expect(waited).toBeLessThan(400);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toEqual({ type: "changed", error: "AbortError" });
  });

  test("with the feature off, or no control token, nothing is posted", async () => {
    const { calls, fetchImpl } = recorder();
    await publishBaseChanged(BASE, { env: {}, fetch: fetchImpl, token: "t" });
    await publishBaseChanged(BASE, { env: ENV, fetch: fetchImpl, token: null });
    await publishBaseChanged(BASE, { env: ENV, fetch: fetchImpl, token: "" });
    expect(calls).toEqual([]);
  });

  test("each notice goes to its own path with the token, and the body is the event and nothing else", async () => {
    const { calls, fetchImpl } = recorder();
    const deps = { env: ENV, fetch: fetchImpl, token: "control-token" };
    await publishBaseChanged(BASE, deps);
    await publishViewChanged({ baseId: BASE, viewId: VIEW }, deps);
    await publishUserRevoked(USER, deps);

    expect(calls.map((call) => call.url)).toEqual([
      `https://pages.example.test/_ravi/live/internal/bases/${BASE}/changed`,
      `https://pages.example.test/_ravi/live/internal/bases/${BASE}/changed`,
      `https://pages.example.test/_ravi/live/internal/users/${USER}/revoked`,
    ]);
    expect(calls.map((call) => JSON.parse(String(call.init.body)))).toEqual([
      { type: "changed", baseId: BASE },
      { type: "view.changed", baseId: BASE, viewId: VIEW },
      { type: "user.revoked", userId: USER },
    ]);
    for (const call of calls) {
      expect(call.init.method).toBe("POST");
      const headers = new Headers(call.init.headers);
      expect(headers.get("authorization")).toBe("Bearer control-token");
      expect(headers.get("content-type")).toBe("application/json");
      // A notice is a hint: no row, no value, no time, no person beyond the one being revoked, and well under the 4 KiB the Worker accepts.
      expect(String(call.init.body).length).toBeLessThan(200);
    }
  });

  test("an id is escaped into the path, never trusted to be a path", async () => {
    const { calls, fetchImpl } = recorder();
    await publishPagesLiveEvent({ type: "changed", baseId: "../../x?y=1#z" }, { env: ENV, fetch: fetchImpl, token: "t" });
    expect(calls[0]?.url).toBe("https://pages.example.test/_ravi/live/internal/bases/..%2F..%2Fx%3Fy%3D1%23z/changed");
  });

  test("a refusal, a network error and a post that never answers resolve without throwing", async () => {
    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      const refused = recorder(() => new Response("no", { status: 503 }));
      await publishBaseChanged(BASE, { env: ENV, fetch: refused.fetchImpl, token: "t" });
      expect(refused.calls).toHaveLength(1);

      const failing = (async () => {
        throw new TypeError("fetch failed: connect ECONNREFUSED 10.0.0.1:443 token=control-token");
      }) as unknown as typeof fetch;
      await publishUserRevoked(USER, { env: ENV, fetch: failing, token: "control-token" });

      const started = Date.now();
      const hanging = ((_: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })) as typeof fetch;
      await publishBaseChanged(BASE, { env: ENV, fetch: hanging, token: "t", timeoutMs: 40 });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      console.warn = warn;
    }
    expect(warnings).toHaveLength(3);
    // The log names the failure class and the event, never the message (which can carry a URL or a secret).
    expect(JSON.stringify(warnings)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(warnings)).not.toContain("control-token");
    expect(warnings[1]?.[1]).toEqual({ type: "user.revoked", error: "TypeError" });
    expect(warnings[2]?.[1]).toEqual({ type: "changed", error: "AbortError" });
  });

  test("the wait for the Worker is 500 ms by default, so a write is never held longer", async () => {
    expect(PAGES_LIVE_PUBLISH_TIMEOUT_MS).toBe(500);
    let signal: AbortSignal | undefined;
    const hanging = ((_: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as typeof fetch;
    const warn = console.warn;
    console.warn = () => {};
    const started = Date.now();
    try {
      await publishBaseChanged(BASE, { env: ENV, fetch: hanging, token: "t" });
    } finally {
      console.warn = warn;
    }
    const waited = Date.now() - started;
    expect(signal?.aborted).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(PAGES_LIVE_PUBLISH_TIMEOUT_MS - 50);
    expect(waited).toBeLessThan(PAGES_LIVE_PUBLISH_TIMEOUT_MS + 1_500);
  });

  test("the event type is closed: only the three notices exist", () => {
    const events: PagesLiveEvent[] = [
      { type: "changed", baseId: BASE },
      { type: "view.changed", baseId: BASE, viewId: VIEW },
      { type: "user.revoked", userId: USER },
    ];
    expect(events.map((event) => event.type)).toEqual(["changed", "view.changed", "user.revoked"]);
  });
});
