---
id: console/data-plane
title: "Console Data Plane Checks"
kind: checks
domain: console
capability: data-plane
owners:
  - ravi-console
status: draft
normative: true
---

# Checks

- Worker database access uses Hyperdrive binding, not direct runtime database
  credentials exposed to sandboxes or browsers.
- Every write endpoint has idempotency and request hash validation.
- Large payloads produce R2 blob refs and bounded Postgres previews.
- Queue consumers can retry without duplicating product rows.
- Sentry and logs contain request ids and hashes, not secrets or raw payloads.
- Runtime/event writes can be accepted while Postgres ingest is temporarily
  delayed by queue backpressure.
- Local-first sync endpoints can page by cursor and do not require full dataset
  downloads.
