---
id: console/billing/metering
title: "Console Usage Metering Checks"
kind: feature
domain: console
capability: billing
feature: metering
owners:
  - ravi-console
status: draft
---

# Checks

- Public product/API vocabulary uses Ravi usage concepts, not provider names.
- Raw usage events are append-only and include request/idempotency context.
- Asset usage can be queried by organization, project, site, publish, artifact
  version, and asset.
- Served object usage records request counts and bytes without blocking the
  Worker response path.
- Production served-traffic metering uses async queue delivery when the queue
  binding is configured.
- Queue consumers flush usage to Console in chunks no larger than the ingest
  endpoint batch limit.
- Queue retries preserve idempotency keys and do not duplicate billable usage
  after successful retries.
- Validation failures are isolated so one invalid queue message cannot block an
  entire batch indefinitely.
- A dead-letter queue is configured before queue-backed metering is used for
  billing enforcement.
- Control-plane fallback and private route serving create their own metrics.
- Control-plane fallback metrics include only coarse edge-miss reasons when
  available.
- Internal ingest rejects provider-specific keys and unauthenticated requests.
- Provider evidence is internal, redacted, and never contains credentials,
  signed URLs, or raw object keys.
- Billing summaries are clearly usage signals, not invoices.
- Knowledge usage (`knowledge.searches`, `knowledge.chunks_stored`,
  `knowledge.page_chat_searches`) is recorded once per run or document
  (`src/server/console/knowledge/usage.test.ts`,
  `src/server/console/knowledge/e2e.db.test.ts`) and stays out of
  `BILLABLE_METRICS`.
