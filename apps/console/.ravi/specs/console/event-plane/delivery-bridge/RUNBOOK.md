---
id: console/event-plane/delivery-bridge
mode: runbook
---

# Delivery Bridge Runbook

## Missing Item

Inspect canonical product transaction, outbox row, inbox item, subscription,
watermark/cache, and selection policy before inspecting relay state.

## Online But Not Woken

Inspect installation presence, organization grant, wake-up policy, stream
authorization, last watermark signaled, sequence/ack, and safe close reason.
Then run pulse. If pulse finds the item, delivery correctness is intact and the
relay issue is latency-only.

## Woken But Not Delivered

Inspect poll/connected offer, lease owner/expiry, local SQLite state, local NATS
flush, Console receipt, and current installation version. Do not resend a new
item id to work around a stuck attempt.

## Duplicate Delivery

Compare inbox item id, event id, idempotency key, delivery attempt, relay
message id, and local dedupe state. Confirm irreversible handlers use durable
idempotency rather than transport sequence alone.

## Relay Outage

Keep accepting durable inbox work. Disable repeated wake-up attempts through a
bounded breaker, preserve watermarks, and let installations poll. After
recovery, signal the latest watermark rather than replaying every historical
wake-up.

## Replay

Authorize the item/subscription range, preserve ids, create an audited replay
attempt, and observe local dedupe and outcome. Never replay arbitrary raw relay
frames as product work.
