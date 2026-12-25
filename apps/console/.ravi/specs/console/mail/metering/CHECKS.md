# Checks

- Metric keys use `mail.` namespace.
- Usage events do not include raw email content.
- Usage events do not include provider credentials or raw provider payloads.
- Inbound and outbound idempotency keys prevent duplicate billing.
- Attachment storage usage is counted separately from message count.
- Decrypt operations are audit/cost signals, not content exposure.
