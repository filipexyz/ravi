import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { CliApiError } from "./errors";
import { safeRequestRef } from "@/server/console/pages/stage-timings";
import { cliFailure, readJsonBody } from "./http";

describe("CLI HTTP helpers", () => {
  test("reads bounded JSON bodies", async () => {
    const body = await readJsonBody(
      new Request("https://console.plataforma.example.test/api/cli/test", {
        body: JSON.stringify({ ok: true }),
        method: "POST",
      }),
      "req_body",
      { maxBytes: 1024 },
    );

    expect(body).toEqual({ ok: true });
  });

  test("rejects bodies larger than the explicit byte limit", async () => {
    await expect(
      readJsonBody(
        new Request("https://console.plataforma.example.test/api/cli/test", {
          body: JSON.stringify({ value: "x".repeat(32) }),
          method: "POST",
        }),
        "req_too_large",
        { maxBytes: 16 },
      ),
    ).rejects.toThrow(CliApiError);
  });
});

afterEach(() => mock.restore());

test("an unexpected failure is logged with the request reference, never the caller's request id", async () => {
  const marker = "tenant-SECRET-<script>alert(1)</script>-marker";
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  const response = cliFailure(new TypeError("boom"), marker);
  expect(response.status).toBe(500);
  const [message, payload] = errors.mock.calls[0] as [string, Record<string, unknown>];
  expect(message).toBe("CLI API failed");
  expect(payload.requestRef).toBe(safeRequestRef(marker));
  expect(JSON.stringify(errors.mock.calls)).not.toContain("SECRET");
  expect(payload).not.toHaveProperty("requestId");
  // The response still carries the id the caller sent: it is the caller's own value, not a log.
  expect(JSON.stringify(await response.json())).toContain("SECRET");
});

test("a database error that repeats its parameters is logged without them", () => {
  const marker = "tenant-SECRET-<script>alert(1)</script>-marker";
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  const error = Object.assign(new Error(`Failed query: insert into "audit_events" ("request_id") values ($1)\nparams: ${marker}`), { name: "DrizzleQueryError", params: [marker] });
  cliFailure(error, marker);
  const text = JSON.stringify(errors.mock.calls);
  expect(text).not.toContain("SECRET");
  expect(text).toContain("Failed query: insert into");
});
