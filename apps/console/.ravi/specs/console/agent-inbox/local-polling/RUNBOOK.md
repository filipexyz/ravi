---
id: console/agent-inbox/local-polling
mode: runbook
---

# Runbook

## Local Status

Use the future command:

```bash
ravi inbox status --json
```

Expected fields:

- console URL;
- organization;
- subscription id;
- enabled/disabled state;
- lock owner;
- last known generation;
- last known sequence;
- last poll time;
- last successful delivery time;
- last error code;
- local stored item count;
- pending ack count.

## Cheap Poll Verification

When no inbox item has changed, the daemon should show pulse checks without
lease calls.

Expected behavior:

- pulse returns `304 Not Modified` or `204 No Content`;
- no new `agent_inbox_receipts` rows are created;
- `last_generation` remains unchanged locally;
- Console Postgres does not scan `agent_inbox_items`.

When a new Mail message arrives, the next pulse should report a newer
generation, then one lease poll should fetch `mail.message.received`.

## NATS Debug

Subscribe to the canonical subject:

```bash
ravi events stream --filter "ravi.console.inbox.item"
```

or use the NATS CLI when available:

```bash
nats sub 'ravi.console.inbox.item'
```

Check trigger config:

```bash
ravi triggers list
ravi triggers show <trigger-id>
```

Filters should reference `data.eventType`, `data.category`, `data.severity`,
and `data.project.slug`.

## Common Failures

- `AUTH_REQUIRED`: no cloud credentials; run `ravi login`.
- `AUTH_EXPIRED`: refresh failed; run `ravi login`.
- `INSTALLATION_REVOKED`: Console revoked this local installation.
- `ORG_ACCESS_DENIED`: linked user lost organization or project access.
- `SERVER_UNAVAILABLE`: Console CLI API is down or unreachable.
- `NATS_UNAVAILABLE`: local daemon cannot connect to NATS.
- `LOCK_HELD`: another local runner owns the subscription lock.

## Recovery

If Console shows delivered but no trigger fired, replay locally:

```bash
ravi inbox replay <item-id>
```

If an item was leased but never delivered, wait for lease expiry and poll again:

```bash
ravi inbox poll --once
```

If credentials are invalid, do not edit credential files manually. Run:

```bash
ravi logout
ravi login
```
