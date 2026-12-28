// The caller's own `x-request-id` is free text, and it is a parameter of every audit insert. Two ways it reaches Sentry:
// the request headers the SDK copies into the event, and the message of a failed statement (Drizzle writes
// `Failed query: <sql>\nparams: <values>`), which `captureException` sends as the exception value, also for each
// chained `cause` (linked errors). `beforeSend` runs after every integration, so this is the last stop before the transport.
//
// Limits: a database driver message that repeats a rejected value outside `params:` (for example an invalid uuid
// literal) is not rewritten here; the publish service validates the ids it forwards. Span attributes named like the
// header are dropped by exact name: the Next SDK (10.52.0, `addHeadersAsAttributes`) sets `http.request.header.x_request_id`
// on the root span of a sampled request, and the tests cover it with attributes produced by the SDK's own converter.
// The browser client (`instrumentation-client.ts`) never sees the header and is not covered.
// Evidence and its limits: the tests take the attributes from the converter resolved from `@sentry/nextjs` (the copy of
// `@sentry/core` nested under it, 10.52.0, which Next uses), not from the root `@sentry/core` (10.55.0, brought by
// `@sentry/cloudflare`); both write `http.request.header.x_request_id`. The tests set the attributes by hand
// (`defaultIntegrations: false`): that the SDK writes them on the root span comes from reading its source
// (`handleOnSpanStart` -> `addHeadersAsAttributes`), not from running it. If a later SDK changes the normalization, the
// literal assertion on the control test is the alarm.

import { withoutStatementParams } from "@/lib/statement-params";

type Loose = Record<string, unknown>;

// Exact names, case-insensitive, never a substring: a neighbouring key such as `x-request-id-source` or a custom
// `prefix_x_request_id` is somebody else's field and stays. The header itself, and the span attribute the Next SDK
// derives from it (`http.request.header.x_request_id`, dashes turned into underscores; the dashed form is kept for
// events built by hand).
const HEADER_NAME = "x-request-id";
const ATTRIBUTE_NAMES = new Set(["http.request.header.x_request_id", "http.request.header.x-request-id"]);

function dropRequestIdKeys(bag: unknown, isRequestIdKey: (lowerKey: string) => boolean) {
  if (!bag || typeof bag !== "object") return;
  for (const key of Object.keys(bag as Loose)) {
    if (isRequestIdKey(key.toLowerCase())) delete (bag as Loose)[key];
  }
}

const isHeader = (lowerKey: string) => lowerKey === HEADER_NAME;
const isAttribute = (lowerKey: string) => ATTRIBUTE_NAMES.has(lowerKey);

export function scrubRequestIdFromEvent<T extends { request?: unknown }>(event: T): T {
  const loose = event as unknown as {
    request?: { headers?: unknown };
    message?: unknown;
    exception?: { values?: Array<{ value?: unknown }> };
    extra?: Loose;
    spans?: Array<{ data?: unknown }>;
    contexts?: { trace?: { data?: unknown } };
  };
  dropRequestIdKeys(loose.request && typeof loose.request === "object" ? loose.request.headers : undefined, isHeader);
  if (typeof loose.message === "string") loose.message = withoutStatementParams(loose.message);
  for (const value of Array.isArray(loose.exception?.values) ? loose.exception.values : []) {
    if (typeof value?.value === "string") value.value = withoutStatementParams(value.value);
  }
  if (loose.extra && typeof loose.extra === "object") {
    delete loose.extra.params;
    delete loose.extra.query;
  }
  for (const span of Array.isArray(loose.spans) ? loose.spans : []) dropRequestIdKeys(span?.data, isAttribute);
  dropRequestIdKeys(loose.contexts?.trace?.data, isAttribute);
  return event;
}

/**
 * An error safe to hand to `Sentry.captureException`: name, message cut before the statement parameters and a stack whose
 * first line matches; no `cause`, `params` or `query` (a driver error repeats the values it was given). The SDK's own
 * output is scrubbed again in `scrubRequestIdFromEvent`, so this is the first of two lines of defense, not the only one.
 */
export function sanitizeErrorForCapture(error: unknown): Error {
  if (!(error instanceof Error)) return new Error("non-error value thrown");
  const message = withoutStatementParams(error.message);
  const clean = new Error(message);
  clean.name = error.name;
  // Frames only from after the whole original `Name: message` header: a parameter with a line that looks like a frame
  // lives inside the message, before this point, and is not copied.
  const header = `${error.name}: ${error.message}`;
  const stack = typeof error.stack === "string" ? error.stack : "";
  const atLines = (text: string) => text.split("\n").filter((line) => /^\s+at /.test(line));
  // When the stack does not start with that header (an empty message prints just the name, a name changed after the
  // stack was captured keeps the old one), a message WITHOUT line breaks cannot hide a frame-shaped line, so every
  // frame line is safe to keep; a message with line breaks and a stack we cannot align keeps none (fails closed).
  const frames = stack.startsWith(header) ? atLines(stack.slice(header.length)) : /[\r\n]/.test(error.message) ? [] : atLines(stack);
  clean.stack = [`${error.name}: ${message}`, ...frames].join("\n");
  return clean;
}
