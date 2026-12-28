import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { AUTHORITY_SIGNING_KEY_ENV, AUTHORITY_SIGNING_KEY_NEXT_ENV, resetAuthorityKeysForTests } from "@/server/console/authority/keys";

import { GET } from "./route";

const saved = { active: process.env[AUTHORITY_SIGNING_KEY_ENV], next: process.env[AUTHORITY_SIGNING_KEY_NEXT_ENV] };

afterEach(() => {
  for (const [name, value] of [
    [AUTHORITY_SIGNING_KEY_ENV, saved.active],
    [AUTHORITY_SIGNING_KEY_NEXT_ENV, saved.next],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetAuthorityKeysForTests();
});

describe("GET /api/cli/authority/jwks", () => {
  test("with no key it answers 503 and is not cached, so a key configured later is seen at once", async () => {
    delete process.env[AUTHORITY_SIGNING_KEY_ENV];
    delete process.env[AUTHORITY_SIGNING_KEY_NEXT_ENV];
    resetAuthorityKeysForTests();
    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("with a key it publishes the public half", async () => {
    process.env[AUTHORITY_SIGNING_KEY_ENV] = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    resetAuthorityKeysForTests();
    const response = await GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { keys: Array<Record<string, unknown>> };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).not.toHaveProperty("d");
  });
});
