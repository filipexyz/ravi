import * as Sentry from "@sentry/nextjs";

import { sanitizeErrorForCapture, scrubRequestIdFromEvent } from "@/lib/sentry-scrub";

/**
 * Captures an unexpected Console API failure. The error is sanitized before the SDK sees it (a failed statement repeats
 * its parameters, and the request id is one) and the lazy client, used when the instrumentation did not initialize one,
 * carries the same scrub as the configured clients.
 */
export async function captureConsoleApiException(error: unknown, context: Parameters<typeof Sentry.captureException>[1]) {
  ensureSentryServerClient();
  const eventId = Sentry.captureException(sanitizeErrorForCapture(error), context);
  await Sentry.flush(2000);
  return eventId;
}

function ensureSentryServerClient() {
  if (Sentry.getClient()) return;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
    tracesSampleRate: Number.parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.1"),
    enableLogs: true,
    beforeSend: scrubRequestIdFromEvent,
    beforeSendTransaction: scrubRequestIdFromEvent,
  });
}
