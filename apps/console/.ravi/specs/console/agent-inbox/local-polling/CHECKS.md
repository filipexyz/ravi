---
id: console/agent-inbox/local-polling
mode: checks
---

# Local Polling Checks

- The runner uses existing Ravi Cloud credentials and auto-refresh behavior.
- The runner pauses on revoked installation or expired credentials.
- A paused runner retries on the bounded recheck interval and resumes after a
  valid login or explicit enable.
- Only one poll loop owns a subscription in a local state dir.
- A renewable SQLite lease blocks a concurrent daemon/foreground poll and
  permits takeover after release or expiry.
- The normal interval loop calls pulse first.
- The lease endpoint is skipped when pulse reports no changes.
- Items are persisted locally before NATS publish.
- NATS publish is confirmed with a server flush before local delivery state is
  advanced.
- The runner renews and verifies poll-lease ownership before Console ack.
- Console `delivered` ack happens after local persistence and NATS publish.
- Ack failures retry without creating new Console items.
- Polling uses bounded batch size, backoff, and jitter.
- The NATS subject is exactly `ravi.console.inbox.item`.
- Payload follows `console/agent-inbox/event-contract`.
- Local replay preserves original event identity and marks replay metadata.
- Trigger examples work with existing `ravi triggers` filter syntax.
- The local mirror does not duplicate refresh token storage.
