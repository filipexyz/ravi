import { describe, expect, mock, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { RoomEntryError } from "@/server/console/salas/room-entry";
import { remoteSalasRooms, remoteSalasRoomsFor } from "./client";
import { ORDER_HEADER, consoleRoomHostConfig, openRef, replayGuard, sealRef, signOrder, verifyOrder,
  type CheckRefBody } from "./protocol";
import { decisionFrom } from "./server";

const consoleKeys = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const REF_KEY = randomBytes(32);
const NOW = 1_800_000_000_000;
const ref: CheckRefBody = { entryId: "ravi.salas.rooms.enter", purpose: "action", sessionId: "s", userId: "u",
  host: "site.example.test", tokenHash: "stored-token-hash-0123", initialReleaseId: "r", organizationId: "o", projectId: "p",
  pageSiteId: "site", requestId: "q", exp: NOW + 60_000 };
const RUN = "11111111-1111-4111-8111-111111111111";
const caller = { organizationId: "o", projectId: "p", userId: "u", surface: "page" as const, requestId: "q",
  pageSiteId: "site", pagesSessionId: "s" };
const pem = (key: { export(o: object): string | Buffer }, type: "pkcs8" | "spki") =>
  Buffer.from(key.export({ type, format: "pem" }) as string).toString("base64");

describe("salas room host orders", () => {
  test("an order binds sender, audience, path, body and its time window", () => {
    const header = signOrder(consoleKeys.privateKey, "console", "room-host", "/v1/enter", "{}", NOW);
    const ok = (path: string, body: string, at: number, key = consoleKeys.publicKey,
      from: "console" | "room-host" = "console", to: "console" | "room-host" = "room-host") =>
      verifyOrder(key, from, to, path, body, header, at) !== null;
    expect(ok("/v1/enter", "{}", NOW)).toBe(true);
    expect(ok("/v1/enter", "{}", NOW + 29_000)).toBe(true);
    expect(ok("/v1/enter", "{}", NOW + 31_000)).toBe(false);
    expect(ok("/v1/enter", "{}", NOW - 6_000)).toBe(false);
    expect(ok("/v1/end", "{}", NOW)).toBe(false);
    expect(ok("/v1/enter", "{ }", NOW)).toBe(false);
    expect(ok("/v1/enter", "{}", NOW, otherKeys.publicKey)).toBe(false);
    expect(ok("/v1/enter", "{}", NOW, consoleKeys.publicKey, "room-host", "console")).toBe(false);
    expect(verifyOrder(consoleKeys.publicKey, "console", "room-host", "/v1/enter", "{}", null, NOW)).toBeNull();
  });

  test("an order acts once", () => {
    const header = signOrder(consoleKeys.privateKey, "console", "room-host", "/v1/end", "{}", NOW);
    const order = verifyOrder(consoleKeys.publicKey, "console", "room-host", "/v1/end", "{}", header, NOW)!;
    const once = replayGuard(() => NOW);
    expect(once(order)).toBe(true);
    expect(once(order)).toBe(false);
  });

  test("a full replay guard refuses new orders until old ones expire", () => {
    let t = NOW;
    const once = replayGuard(() => t, 2);
    const order = (jti: string, exp: number) => ({ jti, exp });
    expect(once(order("a", NOW + 1000))).toBe(true);
    expect(once(order("b", NOW + 5000))).toBe(true);
    expect(once(order("c", NOW + 5000))).toBe(false);
    t = NOW + 2000;
    expect(once(order("c", NOW + 5000))).toBe(true);
    expect(once(order("b", NOW + 5000))).toBe(false);
  });

  test("a sealed reference opens only unchanged, unexpired and under the Console key", () => {
    const sealed = sealRef(REF_KEY, ref);
    expect(sealed).not.toContain("stored-token-hash");
    expect(Buffer.from(sealed.split(".")[2]!, "base64url").toString("latin1")).not.toContain("stored-token-hash");
    expect(openRef(REF_KEY, sealed, NOW)).toEqual(ref);
    expect(openRef(REF_KEY, sealed, NOW + 61_000)).toBeNull();
    expect(openRef(randomBytes(32), sealed, NOW)).toBeNull();
    const parts = sealed.split(".");
    const flipped = Buffer.from(parts[2]!, "base64url");
    flipped[0] = flipped[0]! ^ 1;
    expect(openRef(REF_KEY, [parts[0], parts[1], flipped.toString("base64url"), parts[3]].join("."), NOW)).toBeNull();
    expect(openRef(REF_KEY, 42, NOW)).toBeNull();
  });

  test("the host accepts only well-formed decisions", () => {
    const decision = { organizationId: "o", projectId: "p", pageSiteId: "site", pagesSessionId: "s", userId: "u",
      requestId: "q", runId: null, releaseId: "r", requestedByUserId: "u", expiresAt: 1 };
    expect(decisionFrom({ decision })).toEqual(decision);
    expect(decisionFrom({ decision: null })).toBeNull();
    expect(decisionFrom({ decision: { ...decision, expiresAt: "1" } })).toBeNull();
    expect(decisionFrom({ decision: { ...decision, runId: 3 } })).toBeNull();
    expect(decisionFrom({ decision: { ...decision, releaseId: undefined } })).toBeNull();
    expect(decisionFrom(null)).toBeNull();
  });
});

describe("Console client of the room host", () => {
  test("signs each call and never sends a check without a sealed reference", async () => {
    const calls: Array<{ url: string; order: string | null; body: string }> = [];
    const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), order: new Headers(init?.headers).get(ORDER_HEADER), body: String(init?.body) });
      return Response.json({ ok: true, output: { admissionId: "a" } });
    });
    const reservations = {
      reservationFor: async () => ({ requestId: "q", runId: RUN, host: "https://media.example.test", status: "live" as const }),
      reserveRun: async () => { throw new Error("must not reserve an existing run"); },
    };
    const rooms = remoteSalasRooms({ url: "https://media.example.test/rooms", orderKey: consoleKeys.privateKey,
      host: "https://media.example.test", capacity: 3, fetch: fetchMock as never, reservations: reservations as never });
    const check = Object.assign(async () => null, { ref: sealRef(REF_KEY, ref) });
    expect(await rooms.entries.enter(caller, { requestId: RUN }, check as never)).toEqual({ admissionId: "a" } as never);
    expect(JSON.parse(calls[0]!.body).run).toEqual({ runId: RUN, start: false });
    expect(calls[0]!.url).toBe("https://media.example.test/rooms/v1/enter");
    expect(verifyOrder(consoleKeys.publicKey, "console", "room-host", "/v1/enter", calls[0]!.body, calls[0]!.order)).not.toBeNull();
    await expect(rooms.entries.enter(caller, { requestId: RUN }, (async () => null) as never)).rejects.toThrow(RoomEntryError);
    expect(calls).toHaveLength(1);
  });

  test("keeps only known room errors and hides the rest", async () => {
    for (const [status, payload, expected] of [
      [409, { ok: false, error: "not_found" }, "not_found"],
      [409, { ok: false, error: "idempotency_conflict" }, "idempotency_conflict"],
      [503, { ok: false, error: "database exploded at host x" }, "unavailable"],
      [200, { ok: false }, "unavailable"],
      [502, null, "unavailable"],
    ] as const) {
      const rooms = remoteSalasRooms({ url: "https://media.example.test", orderKey: consoleKeys.privateKey,
        host: "https://media.example.test", capacity: 3,
        fetch: (async () => new Response(payload === null ? "<html>" : JSON.stringify(payload), { status })) as never });
      const check = Object.assign(async () => null, { ref: sealRef(REF_KEY, ref) });
      await expect(rooms.entries.end(caller, { requestId: RUN, runId: RUN }, check as never)).rejects.toThrow(expected);
    }
  });

  test("refuses a plain-http room host", () => {
    expect(() => remoteSalasRooms({ url: "http://media.example.test/rooms", orderKey: consoleKeys.privateKey,
      host: "http://media.example.test", capacity: 3 })).toThrow();
  });

  test("is off unless fully configured, and only for listed Pages hosts", () => {
    const full = {
      RAVI_SALAS_ROOM_HOST_URL: "https://media.example.test/rooms",
      RAVI_SALAS_ORDER_PRIVATE_KEY: pem(consoleKeys.privateKey, "pkcs8"),
      RAVI_SALAS_HOST_PUBLIC_KEY: pem(otherKeys.publicKey, "spki"),
      RAVI_SALAS_REF_KEY: REF_KEY.toString("base64"),
      RAVI_SALAS_ROOM_HOST_SITES: "site.example.test",
      RAVI_SALAS_MEDIA_URL: "wss://media.example.test",
    } as unknown as NodeJS.ProcessEnv;
    expect(consoleRoomHostConfig(full)).not.toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", full)).not.toBeNull();
    expect(remoteSalasRoomsFor("SITE.example.test ", full)).not.toBeNull();
    expect(remoteSalasRoomsFor("other.example.test", full)).toBeNull();
    for (const missing of Object.keys(full)) {
      expect(remoteSalasRoomsFor("site.example.test", { ...full, [missing]: "" })).toBeNull();
    }
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_ROOM_HOST_URL: "http://media.example.test" })).toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_ORDER_PRIVATE_KEY: pem(otherKeys.publicKey, "spki") })).toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_REF_KEY: randomBytes(16).toString("base64") })).toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_MEDIA_URL: "https://media.example.test" })).toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_MEDIA_URL: "wss://media.example.test/x" })).toBeNull();
    expect(remoteSalasRoomsFor("site.example.test", { ...full, RAVI_SALAS_ROOM_HOST_CAPACITY: "0" })).toBeNull();
  });
});
