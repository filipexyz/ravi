---
id: console/event-plane/delivery-bridge
mode: checks
---

# Delivery Bridge Checks

- Product transaction/outbox and Agent Inbox remain canonical.
- Watermark/cache bump occurs when a relevant item becomes available.
- Relay wake-up is metadata-only, idempotent, and optional.
- Missed/duplicate/reordered wake-ups do not lose or duplicate canonical work.
- Durable Delivery P1 can use wake-up plus existing poll/lease rather than a
  second delivery path.
- Any connected delivery preserves subscription, redaction, lease, receipt,
  local persistence, retry, and fallback semantics.
- Local SQLite persistence precedes local NATS publish.
- Console `delivered` ack follows local persistence and NATS confirmation.
- Transport, delivered, handled, read, and resolved states remain distinct.
- Stable inbox/event/idempotency ids survive poll, relay, reconnect, and replay.
- Relay outage falls back to pulse/poll without rejecting accepted work.
- Crash boundaries and duplicate side effects have focused regressions.
- Unsupported schemas quarantine without a tight retry loop.
- Local NATS subjects are not confused with cloud relay routing.
