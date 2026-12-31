import { expect, test } from "bun:test";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { loginBinding } from "./credential.js";
import {
  ControlEndedError,
  ControlSupersededError,
  HttpConsoleRelayLink,
  LoginChangedError,
  LoginRequiredError,
  RELAY_ACTIVATE_PATH,
  RELAY_ANSWER_PATH,
  RELAY_NEXT_PATH,
} from "./console-link.js";

const login = (token: string, loginId = "login-1"): CloudCredentials => ({
  loginId,
  version: 1,
  consoleUrl: "https://console.example.test/",
  installationId: "inst-1",
  accessToken: token,
  refreshToken: `r-${token}`,
  accessTokenExpiresAt: null,
  scopes: [],
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
});

const binding = loginBinding(login("t1"));

function fakeFetch(responses: Response[], seen: { url: string; auth: string | null; method: string; body?: string }[]) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(url),
      auth: headers.get("authorization"),
      method: init?.method ?? "GET",
      body: init?.body ? String(init.body) : undefined,
    });
    return responses.shift() ?? new Response(null, { status: 500 });
  }) as unknown as typeof fetch;
}

test("next waits on the Console with the installation login and returns null when nothing is queued", async () => {
  const seen: { url: string; auth: string | null; method: string }[] = [];
  const link = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([new Response(null, { status: 204 })], seen),
  });
  expect(await link.next(new AbortController().signal, "ctx_1", 1, binding)).toBeNull();
  expect(seen[0]).toMatchObject({ auth: "Bearer t1", method: "GET" });
  expect(seen[0]!.url).toBe(`https://console.example.test${RELAY_NEXT_PATH}?wait=25&control=ctx_1&generation=1`);
});

test("next parses a call; an expired login is renewed once and the call repeated", async () => {
  const seen: { url: string; auth: string | null; method: string }[] = [];
  const call = {
    id: "c1",
    controlId: "ctx_1",
    generation: 1,
    createdAt: 1,
    method: "POST",
    path: "/api/v1/context/whoami",
    body: "{}",
    member: "m1",
    extra: "x",
  };
  let refreshed = 0;
  const link = new HttpConsoleRelayLink({
    credentials: () => login("old"),
    fetch: fakeFetch([new Response(null, { status: 401 }), Response.json(call)], seen),
    refresh: async () => {
      refreshed += 1;
      return login("new");
    },
  });
  expect(await link.next(new AbortController().signal, "ctx_1", 1, binding)).toEqual({
    id: "c1",
    controlId: "ctx_1",
    generation: 1,
    createdAt: 1,
    method: "POST",
    path: "/api/v1/context/whoami",
    body: "{}",
    member: "m1",
  });
  expect(refreshed).toBe(1);
  expect(seen.map((s) => s.auth)).toEqual(["Bearer old", "Bearer new"]);
});

test("answer posts the status and body back; a refused answer is an error", async () => {
  const seen: { url: string; auth: string | null; method: string; body?: string }[] = [];
  const link = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([new Response(null, { status: 204 }), new Response(null, { status: 500 })], seen),
  });
  await link.answer("c1", { status: 200, body: "{}" }, binding, new AbortController().signal);
  expect(seen[0]).toMatchObject({ method: "POST", url: `https://console.example.test${RELAY_ANSWER_PATH}` });
  expect(JSON.parse(seen[0]!.body!)).toEqual({ id: "c1", status: 200, body: "{}" });
  await expect(link.answer("c2", { status: 200, body: "{}" }, binding, new AbortController().signal)).rejects.toThrow(
    "HTTP 500",
  );
});

test("without a Console login the link refuses before any network call", async () => {
  const seen: { url: string; auth: string | null; method: string }[] = [];
  const link = new HttpConsoleRelayLink({ credentials: () => null, fetch: fakeFetch([], seen) });
  await expect(link.next(new AbortController().signal, "ctx_1", 1, binding)).rejects.toBeInstanceOf(LoginRequiredError);
  expect(seen).toEqual([]);
});

test("nothing is sent under another login, before or after a renewal", async () => {
  const seen: { url: string; auth: string | null; method: string }[] = [];
  const other = new HttpConsoleRelayLink({ credentials: () => login("t2", "login-2"), fetch: fakeFetch([], seen) });
  await expect(other.next(new AbortController().signal, "ctx_1", 1, binding)).rejects.toBeInstanceOf(LoginChangedError);
  await expect(
    other.answer("c1", { status: 200, body: "{}" }, binding, new AbortController().signal),
  ).rejects.toBeInstanceOf(LoginChangedError);
  expect(seen).toEqual([]);
  const renewedElsewhere = new HttpConsoleRelayLink({
    credentials: () => login("old"),
    fetch: fakeFetch([new Response(null, { status: 401 })], seen),
    refresh: async () => login("new", "login-2"),
  });
  await expect(renewedElsewhere.next(new AbortController().signal, "ctx_1", 1, binding)).rejects.toBeInstanceOf(
    LoginChangedError,
  );
  expect(seen.map((s) => s.auth)).toEqual(["Bearer old"]);
});

test("a 410 from the Console ends the generation: the link throws ControlEndedError, never a plain failure", async () => {
  const link = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([Response.json({ error: { code: "CONTROL_ENDED", message: "x" } }, { status: 410 })], []),
  });
  await expect(link.next(new AbortController().signal, "ctx_1", 4, binding)).rejects.toBeInstanceOf(ControlEndedError);
});

test("activate sends the control id and the expected generation; a 409 CONTROL_SUPERSEDED is its own error", async () => {
  const seen: { url: string; auth: string | null; method: string; body?: string }[] = [];
  const ok = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([Response.json({ generation: 8 })], seen),
  });
  expect(await ok.activate("ctx_9", 7, binding, new AbortController().signal)).toBe(8);
  expect(seen[0]).toMatchObject({ method: "POST", url: `https://console.example.test${RELAY_ACTIVATE_PATH}` });
  expect(JSON.parse(seen[0]!.body!)).toEqual({ control: "ctx_9", expected: 7 });
  const lost = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([Response.json({ error: { code: "CONTROL_SUPERSEDED", message: "x" } }, { status: 409 })], []),
  });
  await expect(lost.activate("ctx_9", 7, binding, new AbortController().signal)).rejects.toBeInstanceOf(
    ControlSupersededError,
  );
  // A Console that answers a generation other than expected + 1 is not believed.
  const wrong = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([Response.json({ generation: 12 })], []),
  });
  await expect(wrong.activate("ctx_9", 7, binding, new AbortController().signal)).rejects.toThrow(
    "unexpected generation",
  );
});

test("off names the exact generation", async () => {
  const seen: { url: string; auth: string | null; method: string; body?: string }[] = [];
  const link = new HttpConsoleRelayLink({
    credentials: () => login("t1"),
    fetch: fakeFetch([new Response(null, { status: 204 })], seen),
  });
  await link.off("ctx_9", 8, binding, new AbortController().signal);
  expect(JSON.parse(seen[0]!.body!)).toEqual({ control: "ctx_9", generation: 8 });
});

test("a renewal that outlasts the caller's deadline ends the caller's wait; the renewal itself runs on", async () => {
  const seen: { url: string; auth: string | null; method: string }[] = [];
  let finishRenewal!: (credentials: CloudCredentials) => void;
  let renewalSettled = false;
  const renewal = new Promise<CloudCredentials>((resolve) => {
    finishRenewal = resolve;
  }).finally(() => {
    renewalSettled = true;
  });
  const link = new HttpConsoleRelayLink({
    credentials: () => login("old"),
    fetch: fakeFetch([new Response(null, { status: 401 })], seen),
    refresh: () => renewal,
  });
  const started = Date.now();
  const outcome = await link.state(binding, AbortSignal.timeout(100)).then(
    () => "answered",
    (error: unknown) => (error as { name?: string }).name ?? "error",
  );
  expect(outcome).toBe("TimeoutError");
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(seen.length).toBe(1);
  // The shared renewal was not cancelled: it still settles on its own.
  expect(renewalSettled).toBe(false);
  finishRenewal(login("new"));
  await renewal;
  expect(renewalSettled).toBe(true);
});
