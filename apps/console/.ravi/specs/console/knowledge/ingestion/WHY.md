---
id: console/knowledge/ingestion
title: "Knowledge Ingestion: Why"
kind: feature
domain: console
capability: knowledge
feature: ingestion
owners:
  - ravi-console
status: draft
---

# Why Knowledge Ingestion Works This Way

- **Idempotency lookup before writes.** Retries from the CLI and from capture
  hooks are normal. Answering the first result (or 409 while it runs) keeps a
  retry from creating a second version or surfacing a 500 from a unique index.
- **Per-source and per-origin advisory locks.** Two writers choosing
  `max(version)+1` at once would collide on the version index. Precedents:
  Library publish and Pages publish.
- **Raw vault after commit.** An R2 outage must not lose the transcript or page
  text: documents and chunks are the transcript store when the vault is unset.
- **Archiving instead of duplicating.** Readers join on document status, so an
  old version disappears from search the moment the new one commits, while a
  route mark can still pin the archived version it approved.
- **Ordinal in the chunk key.** Pages repeat heading paths and a long meeting
  segment splits into parts that keep their stable key; without the ordinal two
  identical sections would dead-letter the job on the unique index.
- **Producer path.** Every capture shares one transaction shape, so revocation,
  retention and deletion work the same for meetings, pages and notes.
