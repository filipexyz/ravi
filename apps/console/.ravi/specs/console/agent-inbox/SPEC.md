---
id: console/agent-inbox
title: "Ravi Console Agent Inbox"
kind: capability
domain: console
capability: agent-inbox
tags:
  - inbox
  - agents
  - cli
  - events
  - triggers
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Console Agent Inbox

## Intent

Ravi Console Agent Inbox is the durable bridge from Console information to local
Ravi agents.

The Console MUST be able to turn selected product facts into inbox items, expose
those items to a linked local Ravi installation through the CLI API, and let the
local Ravi daemon publish a normalized internal NATS event that existing Ravi
triggers can consume.

The first target flow is:

```text
Console source event -> Console inbox item -> local Ravi global subscription
-> poll/lease -> local durable inbox mirror -> NATS event
-> ravi triggers -> agent session
```

## Product Boundary

The Console owns product policy, item creation, authorization, retention,
redaction, and subscription access.

Open-source `ravi.bot` MAY implement the generic CLI client, local subscription
runner, local cursor/receipt storage, NATS publish, replay, and trigger
integration.

Open-source `ravi.bot` MUST NOT own Ravi Console product rules such as which
Console events become inbox items, what payload is safe to disclose, who can
subscribe to an organization, or how customer data is redacted.

## Existing Foundations

The current Console model already has several primitives this capability SHOULD
reuse:

- `local_installations` identifies the linked local Ravi runtime.
- `cli_sessions` authenticates CLI requests and carries scopes.
- `audit_events` records security and product mutations.
- `usage_events`, `quota_usage`, and billing tables can produce quota/billing
  items.
- `page_sites`, `page_routes`, `page_publishes`, and releases can produce Pages
  items.
- `mailboxes`, `mail_messages`, and `mail_delivery_events` can produce Mail
  items without exposing encrypted body/plaintext by default.
- Mail ingest already emits safe internal hooks for `mail.message.ingest` and
  usage after a new encrypted inbound message is recorded.
- Project authorization already distinguishes organization-wide project access
  from project-scoped memberships.

These are sources. They are not the inbox queue itself.

## Core Concepts

An `agent_inbox_item` is an immutable Console fact selected for agent attention.

An `agent_inbox_subscription` represents one authorized consumer of inbox items.
The default v1 subscription SHOULD be a global subscription for a
`local_installation` inside one organization.

An `agent_inbox_receipt` records delivery/read state for a subscription and an
item. Receipts are mutable; items are not.

Delivery to local Ravi and human/agent read state MUST be separate concepts.
Polling MUST fetch pending delivery work. It MUST NOT treat a NATS publish as a
human read.

## Data Model

The server model SHOULD include:

```text
agent_inbox_items
  id
  sequence
  organization_id
  project_id nullable
  source_type
  source_id nullable
  event_type
  category
  severity
  sensitivity
  title
  summary nullable
  actor_type nullable
  actor_id nullable
  target_type
  target_id nullable
  dedupe_key
  payload_json
  links_json
  occurred_at
  expires_at nullable
  created_at

agent_inbox_subscriptions
  id
  organization_id
  user_id
  local_installation_id
  name
  status
  delivery_mode
  filters_json
  capabilities_json
  last_poll_at nullable
  last_delivered_sequence
  metadata_json
  created_at
  updated_at

agent_inbox_watermarks
  organization_id
  generation
  latest_sequence
  latest_item_at nullable
  cache_key
  updated_at

agent_inbox_receipts
  id
  subscription_id
  item_id
  status
  lease_id nullable
  lease_expires_at nullable
  delivered_at nullable
  read_at nullable
  resolved_at nullable
  failed_at nullable
  failure_count
  last_error_code nullable
  local_event_id nullable
  created_at
  updated_at
```

`agent_inbox_items.sequence` MUST be monotonically increasing and stable. It MAY
be globally increasing across all organizations, but queries MUST always scope
by organization and authorization.

`agent_inbox_items.dedupe_key` MUST be unique per organization. Producers MUST
be idempotent.

When `target_type` is `local_installation`, poll/lease MUST deliver the item
only to that `target_id` installation. Other installations in the same
organization MUST NOT receive it. Org-wide items (`target_type` other than
`local_installation`) keep current organization-scoped poll behavior.

`agent_inbox_watermarks` is the cheap change detector. It MUST be updated in the
same durable transaction as inbox item creation, or by a transactional outbox
that is guaranteed to run after the source write commits.

`payload_json` MUST contain only safe, redacted, trigger-friendly metadata. Raw
secrets, bearer tokens, cookies, signed upload URLs, WorkOS tokens, R2 keys, raw
email bodies, raw MIME, decrypted attachments, or provider credentials MUST NOT
be stored in inbox payloads.

## Sources

Inbox items MAY be produced from:

- selected `audit_events`;
- Pages publish/release/visibility events;
- Mail receive/delivery/send events;
- quota and billing threshold events;
- security events such as CLI refresh token reuse;
- provider connection status events;
- automation run events;
- future Project Lens or GitHub integration events;
- Console bug-report status changes for installations that subscribed to that
  exact `bugId` (`watch.console.bug.status`).

Producers MUST be curated. The system MUST NOT mirror every audit row into the
agent inbox by default.

High-volume usage events SHOULD be summarized before they create inbox items.

## Initial V1 Producer: New Mail

The first inbox producer SHOULD be inbound Ravi Mail.

When a new encrypted inbound `mail_messages` row is created with
`direction = inbound` and `status = received`, the Console SHOULD create exactly
one inbox item with:

```text
event_type = mail.message.received
category = mail
severity = info
sensitivity = restricted
source_type = mail_message
source_id = mail_messages.id
target_type = mailbox
target_id = mailboxes.id
dedupe_key = mail:message:<organization_id>:<message_id>:received
```

The item MAY be created in the same transaction as the mail message or through a
transactional outbox. It MUST NOT depend on NATS, local Ravi, or any external
delivery system to accept the inbound email.

After an inbound email is durably persisted, a downstream inbox publication
failure MUST NOT turn the accepted email into an SMTP rejection or bounce.
Publication failures MUST be logged with safe ids and repaired through replay or
backfill.

Duplicate provider deliveries MUST reuse the existing `mail_messages` row and
MUST NOT create duplicate inbox items.

The Mail Worker MUST honor `created = false` and the canonical `messageId` from
the encrypted ingest response. It MUST NOT enqueue a parse job for its discarded
temporary message id, because parsed ingest intentionally does not carry the
provider reference and would otherwise create a second Mail row and inbox item.

Duplicate or replayed ingest attempts MUST still attempt inbox item creation
idempotently. If the item already exists, the producer MUST return the existing
item and repair the organization watermark when the watermark is absent or
behind that item sequence.

The default new-mail payload MUST include only safe routing metadata such as:

```json
{
  "mailboxId": "box_...",
  "mailboxAddress": "agent@example.com",
  "messageId": "msg_...",
  "threadId": "thr_...",
  "projectId": "proj_...",
  "direction": "inbound",
  "status": "received",
  "receivedAt": "2026-05-14T12:00:00.000Z",
  "sizeBytes": 12345,
  "hasEncryptedSubject": true,
  "hasEncryptedBody": true
}
```

The default payload MUST NOT include subject plaintext, body plaintext, raw MIME,
headers plaintext, attachment content, or sender/recipient plaintext. Agents
that need content MUST call an authorized Mail read API after receiving the
inbox event.

Creating a new-mail inbox item MUST bump the organization inbox watermark so the
next local poll detects new information without scanning the inbox table.

## Implementation Priorities

### P0: Cheap New-Mail Signal

P0 MUST prove the core loop with the smallest useful product event: a new
inbound email.

P0 scope:

1. Add Console inbox schema for items, subscriptions, receipts, and watermarks.
2. Create a `mail.message.received` inbox item when a new encrypted inbound mail
   message is durably inserted.
3. Make inbox item creation idempotent by mail message id.
4. Bump the organization watermark in the same transaction or through a
   transactional outbox.
5. Expose the cache-backed pulse endpoint.
6. Expose the lease-based poll endpoint for changed watermarks.
7. Expose idempotent delivered/failure ack.
8. Keep the payload restricted and free of Mail plaintext.

P0 is complete when repeated no-change pulse checks do not scan inbox rows, and
a new inbound email causes exactly one leased `mail.message.received` item.

### P1: Local Ravi Delivery

P1 connects the Console inbox to local Ravi automation.

P1 scope:

1. Add local `ravi inbox` CLI commands.
2. Add local SQLite mirror for subscriptions and delivered items.
3. Add daemon runner that calls pulse first and poll/lease only when changed.
4. Publish `ravi.console.inbox.item` to NATS after local persistence.
5. Ack delivered to Console after NATS publish.
6. Add a trigger example and smoke test for `mail.message.received`.
7. Add local replay from the mirror.

P1 is complete when a new Console Mail message can wake an existing Ravi trigger
without exposing email plaintext in the NATS payload.

### P2: Console UI And Operator Visibility

P2 makes the system inspectable and safe to operate.

P2 scope:

1. Show inbox items and delivery/read state in Console.
2. Show local installation subscription health.
3. Add filters by category, severity, project, mailbox, and status.
4. Add runbook-friendly request ids, poll ids, lease ids, and local event ids.
5. Add metrics for pulse hit rate, lease count, ack failures, and item latency.
6. Add admin controls to pause a subscription or category.

P2 is complete when an operator can answer whether an email item was created,
leased, delivered to local Ravi, emitted on NATS, and acknowledged.

### P3: More Producers And Routing Policy

P3 expands beyond new email after the cheap path and delivery loop are stable.

P3 scope MAY include:

- Pages publish failed/completed;
- Pages visibility changed;
- security events such as CLI refresh token reuse;
- quota/billing warnings;
- provider connection expired;
- automation run failed;
- Project Lens or GitHub events.

Every new producer MUST define event type, category, severity, sensitivity,
dedupe key, redaction, and acceptance tests before implementation.

### P4: Push And Advanced Delivery

P4 MAY add lower-latency or richer delivery after polling semantics are proven.

P4 scope MAY include:

- long-polling;
- SSE/WebSocket for managed runtimes;
- category-specific subjects after trigger dedupe exists;
- server-side routing policies;
- agent-specific read/resolution workflows.

P4 MUST NOT remove the durable inbox/receipt model. Push is an optimization over
the same ledger, not a replacement for it.

## Authorization

CLI inbox endpoints MUST require an active `cli_session`, active
`local_installation`, active user membership, and explicit inbox scopes.

Initial scopes SHOULD be:

- `console.inbox.read`
- `console.inbox.deliver`
- `console.inbox.ack`
- `console.inbox.subscribe`

The default `ravi login` exchange MAY include these scopes only when the Console
is ready to serve the API safely.

Polling MUST re-evaluate organization and project access at poll time. A local
installation MUST NOT continue receiving project-scoped items after the linked
user loses access to that project.

Organization owner/admin roles MAY receive organization-wide items. Non-admin
members MUST receive only items for projects they can read, plus organization
items explicitly marked visible to their role.

## Subscription Semantics

The default global subscription MUST be scoped to:

- one Console origin;
- one organization;
- one local installation;
- one linked user.

A local installation SHOULD have at most one active global subscription per
organization unless the user explicitly creates additional named subscriptions.

Subscriptions MAY carry filters such as category, project, severity, or mailbox.
Filters MUST reduce what is delivered; they MUST NOT grant access to otherwise
unauthorized items.

Revoking a local installation MUST stop polling for its subscriptions.

## Cheap Change Detection

Local Ravi will poll frequently. The no-change path MUST be cache-backed and
MUST NOT perform a Postgres scan or per-request receipt mutation.

The Console SHOULD expose a lightweight pulse endpoint:

```text
GET  /api/cli/inbox/pulse?subscriptionId=...
HEAD /api/cli/inbox/pulse?subscriptionId=...
```

The pulse endpoint MUST answer whether the subscription's organization has a
new inbox watermark since the caller's last known watermark. It SHOULD return
`304 Not Modified` or `204 No Content` when there is no new information.

No-change pulse responses MUST be served from a hot cache such as edge cache,
Redis, KV, or process cache backed by a durable watermark. They MUST NOT query
`agent_inbox_items` or create/update `agent_inbox_receipts`.

The pulse endpoint MAY use a short-lived signed inbox poll token instead of the
full CLI auth database path. If it does, the token:

- MUST be scoped to one Console origin, organization, local installation, and
  subscription;
- MUST have a short TTL, recommended 5 to 15 minutes;
- MUST NOT authorize item content reads, leases, or acks;
- MUST be invalidated by cache state when the subscription or installation is
  revoked.

If the full CLI access token is used for pulse, auth checks MUST avoid writing
`cli_sessions.last_used_at` or `local_installations.last_seen_at` on every
no-change pulse. Those heartbeat writes SHOULD be debounced, sampled, or moved
to the lease/ack path.

The pulse response SHOULD include cache validators:

```text
ETag: "inbox:<organization_id>:<generation>"
X-Ravi-Inbox-Generation: <generation>
X-Ravi-Inbox-Latest-Sequence: <sequence>
Retry-After: <seconds>
```

Only when the generation changed SHOULD the local runner call the lease-based
poll endpoint.

## Polling And Lease Semantics

Polling MUST use pending-delivery semantics:

- items without a receipt for the subscription are pending;
- failed receipts are pending after backoff;
- leased receipts are pending again after `lease_expires_at`;
- delivered/read/resolved/skipped receipts are not pending for normal polling.

A poll request SHOULD lease a bounded batch and return:

```json
{
  "version": 1,
  "subscriptionId": "sub_...",
  "pollId": "poll_...",
  "leaseSeconds": 60,
  "items": [],
  "hasMore": false,
  "serverTime": "2026-05-14T12:00:00.000Z"
}
```

The Console MUST NOT mark an item delivered or read merely because it was
returned from a poll. The local Ravi runner marks `delivered` only after it has
persisted the item locally and emitted the NATS event.

Leases MUST expire automatically so a crash between poll and local emit does not
lose an item.

The lease-based poll endpoint is allowed to hit Postgres because it runs only
after the cheap pulse says the watermark changed or during explicit replay/debug
commands.

## CLI API Surface

The Console SHOULD expose versioned CLI endpoints:

```text
PUT  /api/cli/inbox/subscriptions/global
GET  /api/cli/inbox/subscriptions
GET  /api/cli/inbox/pulse
HEAD /api/cli/inbox/pulse
POST /api/cli/inbox/poll
POST /api/cli/inbox/ack
GET  /api/cli/inbox/items/:id
```

`PUT /api/cli/inbox/subscriptions/global` MUST upsert the default subscription
for the authenticated local installation.

`GET/HEAD /api/cli/inbox/pulse` MUST be the cheap cache-backed no-change path.

`POST /api/cli/inbox/poll` MUST lease pending items for the selected
subscription.

`POST /api/cli/inbox/ack` MUST accept idempotent receipt updates such as
`delivered`, `read`, `resolved`, or `failed`.

`GET /api/cli/inbox/items/:id` MAY return item detail, but it MUST preserve the
same authorization and redaction rules as polling.

## Read And Resolution Semantics

`delivered` means local Ravi durably accepted the item and emitted or queued the
NATS event.

`read` means a human or authorized agent intentionally consumed the item.

`resolved` means the underlying issue no longer requires action.

When project-scoped authorization hides newer items from a subscription, the
Console MAY advance that subscription's delivery cursor past the hidden range
after a poll proves there is no visible pending work. This prevents inaccessible
organization watermarks from forcing a local runner to poll forever. Access
granted later does not imply retroactive delivery of older hidden items.

An item MAY be delivered to local Ravi and still appear unread in Console UI.
The Console UI MUST NOT collapse delivery and read state.

## Relationship To Remote Control Relay

Agent Inbox remains the canonical curated item, subscription, lease, receipt,
read, and resolution ledger when the Event Plane relay is introduced.

The default local integration MUST continue to use authenticated Console
polling or a controlled bridge, durable local persistence, and the private local
NATS subject `ravi.console.inbox.item`.

An online relay session MAY emit a metadata-only wake-up so local Ravi polls
immediately. A future connected-delivery optimization MAY carry leased items,
but it MUST preserve the same authorization, redaction, lease, idempotency,
delivery acknowledgement, and human-read semantics. Relay transport ack or
local NATS acceptance alone MUST NOT mark an Inbox item delivered or read.

When the relay is disconnected, disabled, incompatible, or degraded, the cheap
pulse plus poll/lease/ack flow remains authoritative. Accepted Inbox work MUST
not depend on live relay availability.

Event Plane transport rules live in `console/event-plane/delivery-bridge`.

## Retention

Items SHOULD have a default retention of at least 90 days unless a product area
requires longer audit retention.

Receipts SHOULD be retained at least as long as their item.

Sensitive payload fields MAY be redacted or tombstoned before item retention
ends, but the item id, event type, source, timestamps, and audit provenance
SHOULD remain available when safe.

## Acceptance Criteria

- A Pages publish failure creates one idempotent inbox item and can trigger a
  local Ravi automation.
- A Mail received event can notify agents without exposing raw email body or
  attachments in the inbox payload.
- A new inbound email bumps the inbox watermark and causes the local runner to
  call the lease endpoint on the next loop.
- When no new email or other inbox item exists, repeated local polls return from
  cache without scanning Postgres or mutating receipts.
- Revoking a local installation prevents further inbox polling.
- Removing project access prevents future delivery of that project's items.
- A crash after polling but before NATS publish causes redelivery after lease
  expiry.
- A crash after NATS publish may duplicate delivery, but the duplicate carries
  the same stable `eventId` and `dedupeKey`.
- Trigger filters can match `eventType`, `category`, `severity`, and
  `project.slug` without parsing provider-specific payloads.
