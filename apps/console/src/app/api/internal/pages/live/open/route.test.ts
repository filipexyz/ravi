import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { POST } from "./route";

// `console/pages/live-views`: the open route answers `payload_invalid` for every body that is not an object with a host
// and a view id, before anything is read, and refuses a caller without the Pages control token.
const TOKEN = "live-open-route-token";
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.RAVI_PAGES_CONTROL_TOKEN;
  process.env.RAVI_PAGES_CONTROL_TOKEN = TOKEN;
});
afterEach(() => {
  if (saved === undefined) delete process.env.RAVI_PAGES_CONTROL_TOKEN;
  else process.env.RAVI_PAGES_CONTROL_TOKEN = saved;
});

function post(body: string, token: string | null = TOKEN) {
  return POST(
    new Request("https://console.example.test/api/internal/pages/live/open", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
    }),
  );
}

describe("POST /api/internal/pages/live/open: bodies", () => {
  test("a body that is not an object is a 400 payload_invalid, never an exception", async () => {
    for (const body of ["null", "7", '"text"', "[]", "[1]", "true", "{not json"]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "payload_invalid" });
    }
  });

  test("an object without a host, or with a view id that is not an id, is a 400 before anything is read", async () => {
    for (const body of ["{}", '{"host":""}', '{"host":7}', '{"viewId":"6e0b4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f"}', '{"host":"demo.example.test"}', '{"host":"demo.example.test","viewId":"nope"}']) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "payload_invalid" });
    }
  });

  test("without the control token, or with another one, the body is not read: 401", async () => {
    expect((await post("null", null)).status).toBe(401);
    expect((await post("null", "another-token")).status).toBe(401);
  });
});
