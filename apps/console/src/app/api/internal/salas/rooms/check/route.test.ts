import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ORDER_HEADER, sealRef, signOrder, type CheckRefBody } from "@/server/console/salas/remote/protocol";
import { CHECK_PATH } from "@/server/console/salas/remote/server";
import { POST } from "./route";

const consoleKeys = generateKeyPairSync("ed25519");
const hostKeys = generateKeyPairSync("ed25519");
const REF_KEY = randomBytes(32);
const pem = (key: { export(o: object): string | Buffer }, type: "pkcs8" | "spki") =>
  Buffer.from(key.export({ type, format: "pem" }) as string).toString("base64");
const NAMES = ["RAVI_SALAS_ROOM_HOST_URL", "RAVI_SALAS_ORDER_PRIVATE_KEY", "RAVI_SALAS_HOST_PUBLIC_KEY",
  "RAVI_SALAS_REF_KEY", "RAVI_SALAS_ROOM_HOST_SITES", "RAVI_SALAS_MEDIA_URL"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of NAMES) saved[name] = process.env[name];
  Object.assign(process.env, {
    RAVI_SALAS_ROOM_HOST_URL: "https://media.example.test/rooms",
    RAVI_SALAS_ORDER_PRIVATE_KEY: pem(consoleKeys.privateKey, "pkcs8"),
    RAVI_SALAS_HOST_PUBLIC_KEY: pem(hostKeys.publicKey, "spki"),
    RAVI_SALAS_REF_KEY: REF_KEY.toString("base64"),
    RAVI_SALAS_ROOM_HOST_SITES: "pilot.example.test",
    RAVI_SALAS_MEDIA_URL: "wss://media.example.test",
  });
});
afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const ref = (host: string): CheckRefBody => ({ entryId: "ravi.salas.rooms.enter", purpose: "action", sessionId: "s",
  userId: "u", host, tokenHash: "h", initialReleaseId: "r", organizationId: "o", projectId: "p", pageSiteId: "site",
  requestId: "q", exp: Date.now() + 60_000 });
const scope = { organizationId: "o", projectId: "p", pageSiteId: "site", pagesSessionId: "s", userId: "u",
  requestId: "q", runId: null };

function call(body: string, signer = hostKeys.privateKey) {
  return POST(new Request("https://console.example.test" + CHECK_PATH, {
    method: "POST", body, headers: { [ORDER_HEADER]: signOrder(signer, "room-host", "console", CHECK_PATH, body) },
  }));
}

describe("POST /api/internal/salas/rooms/check", () => {
  test("refuses a call not signed by the room host identity", async () => {
    const body = JSON.stringify({ ref: sealRef(REF_KEY, ref("pilot.example.test")), scope });
    expect((await call(body, consoleKeys.privateKey)).status).toBe(401);
  });

  test("refuses a reference for a Pages host outside RAVI_SALAS_ROOM_HOST_SITES, before any check", async () => {
    const response = await call(JSON.stringify({ ref: sealRef(REF_KEY, ref("other.example.test")), scope }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ decision: null });
  });

  test("refuses a reference sealed under another key", async () => {
    const response = await call(JSON.stringify({ ref: sealRef(randomBytes(32), ref("pilot.example.test")), scope }));
    expect(response.status).toBe(400);
  });

  test("is off when the room host is not configured", async () => {
    delete process.env.RAVI_SALAS_ROOM_HOST_SITES;
    const response = await call(JSON.stringify({ ref: sealRef(REF_KEY, ref("pilot.example.test")), scope }));
    expect(response.status).toBe(503);
  });
});
