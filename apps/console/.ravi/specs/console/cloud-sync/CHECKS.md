---
id: console/cloud-sync
title: "Cloud Sync Checks"
kind: checks
domain: console
capability: cloud-sync
owners:
  - ravi-console
status: draft
normative: true
---

# Checks

- Sync is opt-in per linked local installation.
- Local-only and cloud-owned classes cannot be uploaded as syncable events.
- Every sync write has event id and idempotency key.
- Upload retries are deduped.
- Download is cursor-based and paginated.
- Conflict handling is domain-specific.
- CRM append-only events can rebuild current projections.
