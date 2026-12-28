import { afterAll, describe, expect, test } from "bun:test";
import * as Sentry from "@sentry/nextjs";

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";

import { captureConsoleApiException } from "@/server/console/capture-exception";
import { sanitizeErrorForCapture, scrubRequestIdFromEvent } from "./sentry-scrub";

// The converter the Next SDK itself uses: `@sentry/core` as resolved FROM `@sentry/nextjs` (a nested copy; the root copy can be another version).
const nextjsRequire = createRequire(`${dirname(createRequire(import.meta.url).resolve("@sentry/nextjs/package.json"))}/`);
const { httpHeadersToSpanAttributes } = nextjsRequire("@sentry/core") as typeof import("@sentry/core");

const MARKER = "tenant-SECRET-<script>alert(1)</script>-marker";

describe("the caller's x-request-id never reaches a Sentry event", () => {
  test("removes the header in any case and keeps the others", () => {
    const event = scrubRequestIdFromEvent({ request: { headers: { "x-request-id": MARKER, "X-Request-Id": MARKER, "X-REQUEST-ID": MARKER, accept: "*/*" } } });
    expect((event.request as { headers?: unknown }).headers).toEqual({ accept: "*/*" });
    expect(scrubRequestIdFromEvent({ request: {} })).toEqual({ request: {} });
    expect(scrubRequestIdFromEvent({})).toEqual({});
  });

  // The event as the transport receives it: real client, real integrations, a local transport that keeps the envelope.
  // One client for the file (the SDK initializes once); the scrub is switched to compare with a control.
  const sent: string[] = [];
  let scrub = false;
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.requestDataIntegration({ include: { headers: true } }), Sentry.linkedErrorsIntegration({ limit: 5 })],
    sendDefaultPii: false,
    tracesSampleRate: 1,
    beforeSend: (event) => (scrub ? scrubRequestIdFromEvent(event) : event),
    beforeSendTransaction: (event) => (scrub ? scrubRequestIdFromEvent(event) : event),
    transport: () => ({
      send: async (envelope: unknown) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
  });

  // The client is global to the process (`test:console` runs every Console file in one): close it so later files do not see it.
  afterAll(async () => {
    await Sentry.close();
  });

  async function sentEnvelopeText() {
    sent.length = 0;
    Sentry.withScope((scope) => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: { method: "POST", url: "https://console.invalid/api/cli/artifacts/publish", headers: { "x-request-id": MARKER, accept: "*/*" } },
      });
      Sentry.captureMessage("Ravi Pages publish operation failed", { level: "error", contexts: { ravi_pages_publish: { requestRef: "sha256:0123456789ab" } } });
    });
    await Sentry.flush(2000);
    return sent.join("\n");
  }

  test("control: without the scrub the SDK copies the header into the event", async () => {
    scrub = false;
    expect(await sentEnvelopeText()).toContain("SECRET");
  });

  test("with the scrub the final event has the reference and not the marker", async () => {
    scrub = true;
    const text = await sentEnvelopeText();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("alert(1)");
    expect(text).toContain("sha256:0123456789ab");
    expect(text).toContain("accept");
  });

  // The error Drizzle raises for a failed statement, wrapped by the caller, with the driver error as `cause`.
  class DrizzleLikeQueryError extends Error {
    constructor(message: string, readonly params: unknown[], options?: { cause?: unknown }) {
      super(message, options);
      this.name = "DrizzleQueryError";
    }
  }
  const statementError = () => {
    const driver = new Error("index row size 3120 exceeds btree version 4 maximum 2704 for index \"audit_events_request_idx\"");
    const query = new DrizzleLikeQueryError(`Failed query: insert into "audit_events" ("request_id") values ($1)\nparams: ${MARKER}`, [MARKER], { cause: driver });
    return new Error(`audit failed\nparams: ${MARKER}`, { cause: query });
  };

  async function exceptionEnvelopeText() {
    sent.length = 0;
    Sentry.withScope((scope) => {
      scope.setSDKProcessingMetadata({ normalizedRequest: { method: "POST", url: "https://console.invalid/api/console/pages/upload-sessions", headers: { "x-request-id": MARKER } } });
      scope.setExtra("params", [MARKER]);
      Sentry.captureException(statementError(), { contexts: { consoleApi: { requestRef: "sha256:0123456789ab" } } });
    });
    await Sentry.flush(2000);
    return sent.join("\n");
  }

  test("control: captureException sends the statement parameters, also from chained causes, without the scrub", async () => {
    scrub = false;
    const text = await exceptionEnvelopeText();
    expect(text).toContain("SECRET");
    expect(text).toContain("index row size");
  });

  test("with the scrub, an exception and its causes reach the transport without the marker", async () => {
    scrub = true;
    const text = await exceptionEnvelopeText();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("alert(1)");
    expect(text).toContain("Failed query: insert into");
    expect(text).toContain("index row size");
    expect(text).toContain("sha256:0123456789ab");
  });

  test("span and trace attributes named like the header are dropped", () => {
    const event = scrubRequestIdFromEvent({
      request: {},
      spans: [{ data: { "http.request.header.x-request-id": MARKER, "http.method": "POST" } }],
      contexts: { trace: { data: { "http.request.header.X-Request-Id": MARKER } } },
    });
    expect(JSON.stringify(event)).not.toContain("SECRET");
    expect(JSON.stringify(event)).toContain("http.method");
  });

  test("the Console capture path sanitizes before the SDK: the marker is absent even with the scrub off, causes included", async () => {
    sent.length = 0;
    scrub = false;
    const eventId = await captureConsoleApiException(statementError(), { contexts: { consoleApi: { requestRef: "sha256:0123456789ab" } } });
    const text = sent.join("\n");
    expect(eventId).toBeTruthy();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("alert(1)");
    expect(text).toContain("sha256:0123456789ab");
    expect(text).toContain("audit failed");
  });

  test("sanitizeErrorForCapture drops cause, params and the parameters from message and stack", () => {
    const clean = sanitizeErrorForCapture(statementError());
    expect(clean.message).toBe("audit failed");
    expect(clean).not.toHaveProperty("cause");
    expect(clean.stack ?? "").not.toContain("SECRET");
    expect(sanitizeErrorForCapture("text").message).toBe("non-error value thrown");
  });

  // A sampled request: the Next SDK puts the request headers on the root span as `http.request.header.<name>` attributes.
  async function transactionEnvelopeText() {
    sent.length = 0;
    const attributes = httpHeadersToSpanAttributes({ "x-request-id": MARKER, accept: "*/*" }, false);
    Sentry.startSpan({ name: "POST /api/console/pages/publishes", op: "http.server", attributes }, () => {
      Sentry.startSpan({ name: "child", attributes }, () => undefined);
    });
    await Sentry.flush(2000);
    return sent.join("\n");
  }

  test("control: a span carrying the attributes the SDK's own converter produces has http.request.header.x_request_id in the envelope", async () => {
    scrub = false;
    const text = await transactionEnvelopeText();
    expect(text).toContain("http.request.header.x_request_id");
    expect(text).toContain("SECRET");
  });

  test("with the scrub the transaction envelope has no trace of the header, in either spelling", async () => {
    scrub = true;
    const text = await transactionEnvelopeText();
    expect(text).toContain("POST /api/console/pages/publishes");
    expect(text).toContain("http.request.header.accept");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("x_request_id");
    expect(text).not.toContain("x-request-id");
  });

  test("a line of a parameter that looks like a stack frame is not copied into the sanitized stack", () => {
    const error = new Error(`Failed query: insert into "t" values ($1)\nparams: x\n    at injected (/tmp/${MARKER}.ts:1:1)`);
    error.name = "DrizzleQueryError";
    const clean = sanitizeErrorForCapture(error);
    expect(clean.stack ?? "").not.toContain("SECRET");
    expect(clean.stack ?? "").not.toContain("injected");
    expect(clean.stack ?? "").toContain("at ");
  });

  test("the converter resolved from @sentry/nextjs writes the attribute this filter targets", () => {
    const attributes = httpHeadersToSpanAttributes({ "x-request-id": "m" }, false);
    expect(Object.keys(attributes)).toContain("http.request.header.x_request_id");
  });

  test("neighbouring fields are somebody else's and stay", () => {
    const event = scrubRequestIdFromEvent({
      request: { headers: { "x-request-id": MARKER, "x-request-id-source": "edge", "x-correlation-id": "c" } },
      spans: [{ data: { "http.request.header.x_request_id": MARKER, "http.request.header.x_request_id_source": "edge", prefix_x_request_id: "p" } }],
      contexts: { trace: { data: { "http.request.header.X_Request_Id": MARKER, "http.request.header.x-correlation-id": "c" } } },
    } as never) as never as { request: { headers: Record<string, string> }; spans: Array<{ data: Record<string, string> }>; contexts: { trace: { data: Record<string, string> } } };
    expect(event.request.headers).toEqual({ "x-request-id-source": "edge", "x-correlation-id": "c" });
    expect(event.spans[0]?.data).toEqual({ "http.request.header.x_request_id_source": "edge", prefix_x_request_id: "p" });
    expect(event.contexts.trace.data).toEqual({ "http.request.header.x-correlation-id": "c" });
  });

  test("frames survive an empty message and a renamed error, and none survive a multi-line message we cannot align", () => {
    const empty = new Error("");
    expect(sanitizeErrorForCapture(empty).stack ?? "").toContain("at ");
    const renamed = new Error("boom");
    renamed.name = "DrizzleQueryError";
    expect(sanitizeErrorForCapture(renamed).stack ?? "").toContain("at ");
    const multi = new Error(`Failed query: x\nparams: ${MARKER}\n    at injected (/tmp/x.ts:1:1)`);
    multi.name = "DrizzleQueryError";
    const out = sanitizeErrorForCapture(multi).stack ?? "";
    expect(out).not.toContain("injected");
    expect(out).not.toContain("SECRET");
  });
});

// Read from the files, not by loading the modules: this proves the wiring is written, not that the SDK honours it.
describe("every Sentry.init of the Console server wires both scrub hooks", () => {
  const root = resolve(import.meta.dir, "../..");
  for (const file of ["sentry.server.config.ts", "sentry.edge.config.ts", "src/server/console/capture-exception.ts", "src/server/console/domains.ts"]) {
    test(file, () => {
      const source = readFileSync(resolve(root, file), "utf8");
      expect(source).toMatch(/beforeSend:\s*scrubRequestIdFromEvent/);
      expect(source).toMatch(/beforeSendTransaction:\s*scrubRequestIdFromEvent/);
    });
  }
});
