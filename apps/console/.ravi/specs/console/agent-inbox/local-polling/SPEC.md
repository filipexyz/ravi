---
id: console/agent-inbox/local-polling
title: "Agent Inbox Local Polling"
kind: feature
domain: console
capability: agent-inbox
feature: local-polling
tags:
  - inbox
  - cli
  - daemon
  - nats
  - triggers
owners:
  - ravi-console
status: draft
normative: true
---

# Agent Inbox Local Polling

## Intent

The local Ravi runtime MUST be able to maintain a global Console inbox
subscription, poll for pending delivery items, persist them locally, publish a
NATS event, and let existing `ravi triggers` react.

This feature is the local half of `console/agent-inbox`.

## Boundary

Console owns the remote API and product policy.

Local Ravi owns:

- credential reuse and refresh through existing `ravi login`;
- daemon runner lifecycle;
- local durable mirror;
- NATS publish;
- replay/status commands;
- integration with existing trigger filters.

Local Ravi MUST NOT implement Console-side event selection or redaction policy.

## Commands

The CLI SHOULD expose:

```text
ravi inbox status
ravi inbox enable
ravi inbox disable
ravi inbox poll --once
ravi inbox watch
ravi inbox replay <item-id|--since ...>
```

`ravi daemon` SHOULD start the inbox runner automatically when:

- cloud credentials exist;
- the credentials include inbox scopes;
- the local setting is enabled;
- NATS is available.

`ravi inbox watch` MAY run the same loop in foreground for debugging, but it
MUST respect the same local lock unless explicitly forced.

## Local State

Local Ravi SHOULD persist a mirror in SQLite:

```text
console_inbox_subscriptions
  id
  console_url
  organization_id
  subscription_id
  installation_id
  status
  enabled
  last_generation nullable
  last_sequence nullable
  poll_token_expires_at nullable
  last_poll_at nullable
  last_success_at nullable
  last_error_code nullable
  created_at
  updated_at

console_inbox_items
  id
  console_url
  organization_id
  subscription_id
  item_id
  sequence
  event_type
  category
  severity
  dedupe_key
  nats_subject
  nats_payload_json
  delivered_at nullable
  acked_at nullable
  replay_count
  created_at
  updated_at
```

The local mirror is for delivery durability and replay. The Console remains the
source of truth for authorization, item content, and remote receipt state.

Local storage MUST NOT contain refresh tokens outside the existing cloud-auth
credential store.

## Poll Loop

The runner MUST:

1. Read existing cloud credentials.
2. Refresh credentials through the existing auth client when needed.
3. Upsert or load the global inbox subscription.
4. Acquire a local lock so only one runner polls the subscription at a time.
5. Call the cheap pulse endpoint with the last known generation/ETag.
6. Skip the lease endpoint when pulse reports no new information.
7. Call `POST /api/cli/inbox/poll` with a bounded limit only when the generation
   changed or an operator explicitly requests a poll.
8. Persist each returned item locally before NATS publish.
9. Publish the canonical event to `ravi.console.inbox.item`.
10. Flush the NATS connection and require server confirmation.
11. Mark the local item delivered after confirmation.
12. Renew and verify ownership of the local poll lease.
13. Send an idempotent `delivered` ack to Console.
14. Repeat after the configured interval or immediately when `hasMore` is true.

The normal no-change path MUST be pulse-only. It MUST NOT lease rows, write
receipts, or cause Console to scan inbox items.

The runner MUST NOT acknowledge `delivered` to Console before local persistence,
NATS publish confirmation, and verification that it still owns the poll lease.

If the Console ack fails after local NATS publish, the runner SHOULD retry the
ack. Duplicate future delivery is acceptable and MUST carry the same `eventId`
and `dedupeKey`.

## Scheduling

Default polling interval SHOULD be 15 seconds.

The interval applies to the cheap pulse endpoint, not to the lease endpoint.

When a batch returns `hasMore: true`, the next poll MAY run immediately after
the previous batch is processed.

On server/network failure, the runner SHOULD use exponential backoff with jitter,
starting near 5 seconds and capping near 5 minutes.

On `AUTH_REQUIRED`, `AUTH_EXPIRED`, or `INSTALLATION_REVOKED`, the runner MUST
pause and surface a status that tells the user to run `ravi login`.

A paused subscription MUST re-check credentials on the bounded paused interval
instead of becoming permanently inert. A successful authenticated tick or an
explicit `ravi inbox enable` MUST return it to `active` and clear the stale
authentication error. Re-login with a rotated installation MUST also clear the
remote subscription pointer and local cursor before resubscription.

## Cheap Pulse Handling

The runner SHOULD send cache validators from its local subscription row:

```text
If-None-Match: "inbox:<organization_id>:<generation>"
X-Ravi-Inbox-Generation: <generation>
X-Ravi-Inbox-Latest-Sequence: <sequence>
```

When the pulse response is `304 Not Modified` or `204 No Content`, the runner
SHOULD update only local timing/error state. It MUST NOT call the lease endpoint.

When pulse returns a newer generation, the runner MUST persist the new
generation locally and then call the lease endpoint.

If the pulse endpoint returns a short-lived poll token, the runner MAY store it
beside the local subscription metadata. It MUST NOT store it in the cloud-auth
credential file, and it MUST refresh it through the authenticated subscription
endpoint before expiry.

If pulse is temporarily unavailable, the runner MAY fall back to the lease
endpoint with conservative backoff. The fallback MUST be observable in
`ravi inbox status` so expensive polling does not become invisible.

If the local mirror has a remote subscription id but the Console pulse returns
`subscribed = false`, the runner MUST treat the remote subscription as stale.
It MUST re-upsert the global subscription, clear the cached ETag, and compare
the new subscription cursor with the current watermark in the same tick. If the
watermark is ahead, it MUST lease and ack items instead of marking the
generation as caught up.

## Locking And Multi-Daemon Behavior

There MUST be at most one active poll loop per local state directory, Console
origin, organization, and subscription.

The P1 bridge MUST enforce this with a renewable SQLite lease scoped by
normalized Console origin plus organization id. The lease MUST have a bounded
TTL, MUST be released after each tick, and MUST permit takeover after owner
termination or expiry. A second daemon or foreground poller that cannot acquire
the lease MUST skip remote pulse/poll/ack work.

The daemon SHOULD use existing Ravi leadership/lock primitives or a dedicated
SQLite lock. Foreground `watch` MUST fail clearly when another runner owns the
lock unless `--force` is explicitly supported.

Triggers may run per daemon, but the inbox poller SHOULD be singleton for the
subscription to avoid noisy duplicate NATS events.

## NATS Publish

The runner MUST publish exactly one canonical event per delivered item:

```text
ravi.console.inbox.item
```

Publish completion means the local NATS server has answered a flush/round-trip,
not merely that bytes were appended to the client buffer. The runner MUST NOT
set `delivered_at` or ACK Console until every canonical/normalized subject for
the item has published and that confirmation succeeds.

The payload MUST follow `console/agent-inbox/event-contract`.

The local Ravi event stream SHOULD capture `ravi.console.>` so operators can
inspect/replay recent events.

For Ravi Mail `mail.message.received` items, Console SHOULD return remote inbox
metadata only. The local OSS runner MAY then enrich the local NATS payload by
calling the explicit authorized Mail read endpoints for `subject`,
`address_summary`, `parsed_body`, and attachment metadata before
persistence/publish. When this local enrichment succeeds, trigger prompts MUST
receive the complete parsed email content at `payload.mail.content.text` and
`payload.mail.content.html` without truncation, and MAY receive attachment
metadata at `payload.mail.attachments`. Attachment metadata MUST NOT include raw
bytes, signed object URLs, R2 keys, or decrypted attachment objects. This
plaintext/content enrichment is local operator state: Console remains
authoritative for auth, audit, decryption, remote redaction, and event
selection.

The runner SHOULD include delivery metadata:

```json
{
  "delivery": {
    "subscriptionId": "sub_...",
    "installationId": "ins_...",
    "pollId": "poll_...",
    "leaseId": "lease_...",
    "localDeliveredAt": "2026-05-14T12:00:02.000Z"
  }
}
```

## Trigger Integration

Users SHOULD be able to create triggers like:

```bash
ravi triggers add "New Ravi Mail email" \
  --topic "ravi.console.inbox.item" \
  --filter 'data.eventType == "mail.message.received"' \
  --message "A new email arrived. Inspect the inbox item and decide the next action."
```

```bash
ravi triggers add "Pages publish failed" \
  --topic "ravi.console.inbox.item" \
  --filter 'data.eventType == "pages.publish.failed"' \
  --message "Investigate the failed Pages publish and propose the next action."
```

and:

```bash
ravi triggers add "High severity Console item" \
  --topic "ravi.console.inbox.item" \
  --filter 'data.severity == "action_required"' \
  --message "Handle this Console inbox item."
```

Trigger prompts MUST receive the normalized payload, not raw Console API
responses.

## Replay

Because NATS core delivery is not a durable work queue for triggers, local Ravi
SHOULD support replay from the local mirror.

Replay MUST preserve the original `eventId`, `sequence`, `dedupeKey`,
`eventType`, and source timestamps. It SHOULD add replay metadata such as:

```json
{
  "delivery": {
    "replayed": true,
    "replayCount": 2,
    "replayedAt": "2026-05-14T12:05:00.000Z"
  }
}
```

Replay MUST NOT create a new Console inbox item.

## Acceptance Criteria

- `ravi daemon` can start an inbox runner from existing cloud credentials.
- A leased Console item is not lost if local Ravi crashes before NATS publish.
- No-change polling uses the pulse endpoint and does not lease rows.
- Repeated no-change polls hit Console's hot cache path rather than Postgres.
- Local duplicate delivery is idempotent by `eventId` and `dedupeKey`.
- A trigger can fire from `ravi.console.inbox.item`.
- `ravi inbox status` shows subscription, last poll, last success, last error,
  and local pending/replayable counts.
- `ravi inbox replay` can republish a locally stored item without calling
  Console.
