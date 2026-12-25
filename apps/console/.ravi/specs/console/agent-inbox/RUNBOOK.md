---
id: console/agent-inbox
mode: runbook
---

# Runbook

## Missing Local Trigger From Console Event

1. Find the source event:

```sql
select id, action, organization_id, project_id, target_type, target_id, created_at
from audit_events
where request_id = :request_id
order by created_at desc;
```

2. Confirm the source was promoted into an inbox item:

```sql
select id, sequence, event_type, category, severity, dedupe_key, created_at
from agent_inbox_items
where organization_id = :organization_id
  and (source_id = :source_id or dedupe_key = :dedupe_key)
order by sequence desc;
```

3. Confirm the local installation has an active subscription:

```sql
select id, status, local_installation_id, last_poll_at, last_delivered_sequence
from agent_inbox_subscriptions
where organization_id = :organization_id
order by updated_at desc;
```

4. Inspect the receipt:

```sql
select status, lease_id, lease_expires_at, delivered_at, read_at,
       failed_at, failure_count, last_error_code, local_event_id
from agent_inbox_receipts
where subscription_id = :subscription_id
  and item_id = :item_id;
```

5. If no receipt exists, the item has not been leased by that subscription.

6. If the receipt is leased and `lease_expires_at` is in the future, wait for
   lease expiry or inspect the local daemon.

7. If the receipt is delivered, debug local Ravi NATS/trigger state rather than
   Console delivery.

## Common Causes

- CLI credentials expired or the local installation was revoked.
- The linked user lost access to the project.
- The producer did not create an inbox item because the source event is not
  configured as inbox-worthy.
- The item payload was redacted or suppressed by sensitivity policy.
- The local runner emitted NATS but no trigger matched `ravi.console.inbox.item`.
- A trigger filter references the wrong path; use `data.eventType`,
  `data.category`, `data.severity`, and `data.project.slug`.

## Safe Retry

For retryable local delivery failures, prefer clearing or expiring the receipt
lease instead of creating a duplicate inbox item.

Never update `agent_inbox_items.sequence`.

Never delete source audit/security events to force replay.

## Security Incident

If an inbox payload contains sensitive plaintext:

1. Revoke or pause affected subscriptions.
2. Redact/tombstone the sensitive payload fields in `agent_inbox_items`.
3. Identify producer code by `source_type`, `event_type`, and `dedupe_key`.
4. Add a regression check for that payload shape.
5. Rotate any exposed token/secret if the payload included credential material.
