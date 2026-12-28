---
id: console/data-plane
title: "Console Data Plane Runbook"
kind: runbook
domain: console
capability: data-plane
owners:
  - ravi-console
status: draft
normative: true
---

# Runbook

## Provisioning Checklist

1. Create a least-privilege Postgres role for Data Plane Workers.
2. Create a Hyperdrive binding that points at the Console Postgres instance.
3. Bind R2 buckets for encrypted blobs.
4. Bind Queues for ingest and dead-letter handling.
5. Bind Durable Objects for live runtime sessions.
6. Configure service credentials in Cloudflare Secrets Store.
7. Ensure Vercel does not hold Postgres ingest credentials for Worker-only
   paths.

## Incident Checks

If Data Plane writes fail:

1. Check Worker errors and request ids.
2. Check Queue backlog and dead-letter counts.
3. Check Hyperdrive health and Postgres connection limits.
4. Check Postgres locks and slow queries.
5. Check R2 write failures for blob-backed events.
6. Verify idempotency conflicts are not masking bad retry payloads.

## Safe Debugging

Do not dump raw payloads to logs. Use:

- event id;
- organization id;
- project id;
- lease id or installation id;
- request id;
- payload hash;
- blob ref;
- safe preview.

Never log plaintext tokens, provider credentials, raw authorization headers,
QR payloads, full customer messages, or full tool outputs.
