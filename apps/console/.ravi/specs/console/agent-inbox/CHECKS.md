---
id: console/agent-inbox
mode: checks
---

# Agent Inbox Checks

Before implementing or changing Agent Inbox, verify:

- Console specs stay under `apps/console`; the core runtime contains only generic
  client/runtime mechanics.
- Inbox items are curated and idempotent; `audit_events` are not mirrored
  wholesale.
- Items, subscriptions, and receipts are separate tables/concepts.
- Delivery, read, and resolution are separate states.
- Polling leases work and expire; polling alone does not mark items delivered.
- The no-change path uses a cache-backed pulse/watermark and does not scan
  Postgres.
- Pulse does not update `cli_sessions`, `local_installations`, receipts, or
  inbox rows on every interval.
- New inbound Mail creates exactly one `mail.message.received` inbox item and
  bumps the organization watermark.
- A post-persist inbox publication error does not reject/bounce an already
  persisted inbound email.
- Replayed inbound Mail attempts are idempotent and repair a stale or missing
  organization watermark instead of returning a silent `null`.
- Re-delivering the same SMTP `Message-ID` produces one durable Mail row and
  exactly one `mail.message.received` inbox item; the Mail Worker must not parse
  a discarded temporary message id after Console resolves the canonical row.
- Local Ravi marks delivered only after durable local persistence and NATS emit.
- Relay wake-up/connected transport does not replace the Inbox
  item/subscription/receipt ledger or collapse transport/NATS acceptance into
  delivered/read state.
- Relay outage, disablement, or incompatibility falls back to the same cheap
  pulse plus poll/lease/ack contract.
- Any future connected-delivery optimization preserves authorization,
  redaction, lease, local persistence, idempotency, and acknowledgement.
- Project access is checked at poll time.
- Items with `target_type=local_installation` are delivered only to that
  installation. A `watch.console.bug.status` fanout for bug A MUST NOT appear
  on a poll for a different installation or a subscriber of bug B.
- Revoked `local_installations` and inactive `cli_sessions` cannot poll.
- Payloads exclude secrets, tokens, cookies, signed upload URLs, raw email body,
  raw MIME, decrypted attachments, and provider credentials.
- Trigger-friendly fields exist at stable top-level paths.
- Backoff and batch limits prevent Console or local daemon overload.
- Duplicate delivery carries stable `eventId` and `dedupeKey`.
- Security events such as refresh token reuse can produce high-severity items.
- Mail events follow `console/mail` encryption and isolation rules.
- Pages events follow `console/pages` publish, routing, and private-auth rules.
