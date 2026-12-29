---
id: console/cloud-sync
title: "Cloud Sync Runbook"
kind: runbook
domain: console
capability: cloud-sync
owners:
  - ravi-console
status: draft
normative: true
---

# Runbook

## Sync Upload Debug

1. Verify local installation is active and linked to the organization.
2. Verify requested domain is allowed for the installation/project.
3. Check event id and idempotency key.
4. Check schema version and payload validation error.
5. Check Data Plane ingest logs by request id.
6. Check cloud sync event sequence.

## Sync Download Debug

1. Check cursor for installation + project + domain.
2. Check latest cloud sync event sequence for the organization.
3. Verify filters do not exclude project-scoped events.
4. Verify tombstones are included when needed.
5. Check ack path for stale local cursors.

## Conflict Debug

1. Identify domain and entity id.
2. Read all events for the entity ordered by sequence.
3. Inspect domain-specific conflict policy.
4. Rebuild projection from the ledger if current state is suspect.
