import * as Sentry from "@sentry/nextjs";

import { scrubRequestIdFromEvent } from "@/lib/sentry-scrub";

const dsn = process.env.SENTRY_DSN;
const tracesSampleRate = Number.parseFloat(
  process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.1",
);

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
    tracesSampleRate,
    enableLogs: true,
    beforeSend: scrubRequestIdFromEvent,
    beforeSendTransaction: scrubRequestIdFromEvent,
  });
}
