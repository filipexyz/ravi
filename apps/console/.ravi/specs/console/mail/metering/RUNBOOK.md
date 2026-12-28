# Runbook

## Inspect Mail Usage

1. Open Billing usage for the organization.
2. Filter metric keys with `mail.` prefix.
3. Group by mailbox/agent/project where needed.
4. Compare raw events against provider invoices only for reconciliation.

## Investigate Usage Gap

1. Confirm the mail message exists.
2. Check raw usage events by request id and message id.
3. Check queue/DLQ for delayed ingestion.
4. Check adapter delivery events.
5. Treat missing usage as operator incident before enforcing quotas.
