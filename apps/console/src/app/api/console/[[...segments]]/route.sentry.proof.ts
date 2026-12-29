// POST /api/console/pages/publishes, from the real handler to the serialized Sentry envelope. The handler's collaborators
// that need a session, a workspace and a database are replaced. The capture path is real: sanitize, the SDK with linked
// errors and a local transport. The output scrub is NOT configured for errors in this client (only the first line of
// defense is under test here; the scrub has its own test), and it IS configured for transactions. Module mocks outlive
// their file, so this file has no `.test.` in its name (the full suite would share a process) and runs by explicit path.
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/nextjs";
import { scrubRequestIdFromEvent } from "@/lib/sentry-scrub";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { NextRequest } from "next/server";

// The converter the Next SDK uses (resolved from @sentry/nextjs, not the root copy of @sentry/core).
const { httpHeadersToSpanAttributes } = createRequire(`${dirname(createRequire(import.meta.url).resolve("@sentry/nextjs/package.json"))}/`)("@sentry/core") as typeof import("@sentry/core");

const MARKER = "tenant-SECRET-<script>alert(1)</script>-marker";

class DrizzleLikeQueryError extends Error {
  constructor(message: string, readonly params: unknown[], options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DrizzleQueryError";
  }
}

const sent: string[] = [];
let failure: unknown;

const actualWorkspace = await import("@/server/console/workspace");
const actualPublish = await import("@/server/console/pages/publish");
const actualFeature = await import("@/server/console/feature-access");
const actualSession = await import("@/lib/auth/session");

mock.module("@/lib/auth/session", () => ({ ...actualSession, getConsoleApiAuthState: async () => ({ user: { id: "user_1" } }) }));
mock.module("@/server/console/workspace", () => ({
  ...actualWorkspace,
  getConsoleWorkspace: async () => ({ mode: "workos", user: { id: "user_1" }, organization: { id: "org_1" }, membership: { role: "owner" } }),
}));
mock.module("@/server/console/feature-access", () => ({ ...actualFeature, assertConsoleFeatureAccess: async () => undefined }));
mock.module("@/server/console/pages/publish", () => ({
  ...actualPublish,
  createPageSiteRelease: async () => {
    throw failure;
  },
}));

const { POST } = await import("./route");

beforeAll(() => {
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration({ limit: 5 })],
    tracesSampleRate: 1,
    // Errors are NOT scrubbed on the way out here (the sanitize step alone is under test); transactions are.
    beforeSendTransaction: scrubRequestIdFromEvent,
    transport: () => ({
      send: async (envelope: unknown) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
  });
});
afterAll(() => mock.restore());

describe("POST /api/console/pages/publishes: an unexpected database failure", () => {
  test("the response, the log and the Sentry envelope carry the reference, never the caller's request id text", async () => {
    const driver = new Error("index row size 3120 exceeds btree version 4 maximum 2704");
    failure = new DrizzleLikeQueryError(`Failed query: insert into "audit_events" ("request_id") values ($1)\nparams: ${MARKER}`, [MARKER], { cause: driver });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    sent.length = 0;

    // A sampled request: the SDK puts the header on the root span; the transaction goes through the same transport.
    const attributes = httpHeadersToSpanAttributes({ "x-request-id": MARKER, accept: "*/*" }, false);
    const response = await Sentry.startSpan({ name: "POST /api/console/pages/publishes", op: "http.server", attributes }, () => POST(
      new NextRequest("https://console.invalid/api/console/pages/publishes", {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": MARKER },
        body: JSON.stringify({ projectRef: "proj_1", siteRef: "site_1", routes: [] }),
      }),
      { params: Promise.resolve({ segments: ["pages", "publishes"] }) } as never,
    ));
    await Sentry.flush(2000);

    expect(response.status).toBe(500);
    const payload = (await response.json()) as { error: string; eventId?: string };
    expect(payload.error).toBe("internal_error");
    expect(payload.eventId).toBeTruthy();
    const envelope = sent.join("\n");
    expect(envelope).toContain("consoleApi");
    expect(envelope).toContain("requestRef");
    expect(envelope).toContain("Failed query: insert into");
    expect(envelope).not.toContain("SECRET");
    expect(envelope).not.toContain("alert(1)");
    expect(envelope).toContain('"type":"transaction"');
    expect(envelope).toContain("http.request.header.accept");
    expect(envelope).not.toContain("x_request_id");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("SECRET");
    errors.mockRestore();
  });
});
