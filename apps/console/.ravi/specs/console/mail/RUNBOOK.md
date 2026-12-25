# Runbook

## Inspect A Mailbox

1. Resolve the actor's organization and project access.
2. Load the mailbox by organization-scoped id or address.
3. Confirm the actor has current mailbox access through Ravi's
   agent/project permission service.
4. List metadata first; do not decrypt content for list views.
5. Decrypt only the requested message or attachment and emit audit.

## Implement A Mail Feature

1. Start with the server/service contract and a local test.
2. Validate tenant isolation, permission denial, and coarse public errors.
3. Add storage or provider adapter code only after the contract is explicit.
4. Add Console or Worker integration after the pure service test passes.
5. Add CLI behavior only after the SDK/service contract has been validated.
6. Do not place product rules, provider details, or crypto decisions inside CLI
   command handlers.

## Investigate Missing Inbound Mail

1. Check domain status and MX/routing status.
2. Check `mail_routes` for explicit address, subaddress, or catch-all match.
3. Check ingress adapter logs for rejected size, abuse, or provider errors.
4. Check queue/DLQ for parser jobs.
5. Check `mail_delivery_events` and `mail_audit_events`.
6. Do not inspect raw provider dashboards for message content unless an
   explicit break-glass policy exists.

## Investigate Outbound Failure

1. Check sender mailbox status and outbound send permission.
2. Check suppression/unsubscribe/bounce state.
3. Check provider adapter response and delivery events.
4. Check quota and abuse limits.
5. Retry only idempotent send requests with stable idempotency keys.

## Break-Glass

Break-glass access to encrypted customer mail is not part of the default product.

If enterprise support requires it later, it MUST require:

- customer approval or customer-provided decrypt authorization;
- time-bound access;
- dual control;
- full audit;
- post-incident report.
