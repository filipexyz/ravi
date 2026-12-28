# Runbook

## Prepare Cloudflare Resources

1. Confirm `ravi.bot` is managed by the target Cloudflare account.
2. Onboard `ravi.bot` or the selected mail domain into Email Service.
3. Verify Email Sending DNS records.
4. Verify Email Routing DNS records.
5. Enable catch-all routing to the Mail Worker for `ravi.bot`.
6. Enable subaddressing if required.
7. Create R2 bucket for encrypted mail payloads.
8. Create parse, send, usage, and DLQ queues.
9. Create Secrets Store entry for mail root wrapping material.
10. Bind R2, queues, Secrets Store secret, and `send_email` to the Mail Worker.
11. Deploy the Worker.
12. Expose the Worker outbound HTTP endpoint on an internal route and set
    `RAVI_MAIL_WORKER_URL` in Console to that route.

## Cloudflare Token Boundaries

Ravi Mail uses two different Cloudflare credential classes:

- Console runtime routing token: only for provider setup that Console performs
  at request time, such as reading, creating, and deleting Email Routing rules
  for managed mail zones.
- Operator/deploy token: only for Wrangler resource creation, Worker deploys,
  Worker routes, R2 buckets, Queues, Secrets Store, and Worker secrets.

The Console runtime token currently needs `Email Routing Rules Read/Edit` on
the managed mail zone, currently `ravi.bot`. It needs `Zone Read` only if the
zone id is not configured through `CLOUDFLARE_ZONE_ID_<DOMAIN>`.

The Console runtime token MUST NOT carry Worker deploy, R2, Queue, Secrets
Store, or DNS write permissions unless a later spec adds a concrete runtime API
path that requires them.

## Validate Inbound Smoke

1. Create mailbox in Console for a `ravi.bot` address (e.g. `agent-<orgSlug>@ravi.bot`).
2. Send a test email to that address.
3. Confirm Worker receives the message.
4. Confirm raw MIME is encrypted before R2 write.
5. Confirm metadata exists in Console.
6. Confirm parse job is queued without plaintext.
7. Confirm message list shows metadata only.
8. Confirm read/decrypt requires policy and emits audit.

## Validate Outbound Smoke

1. Configure an agent/user default mailbox.
2. Send with `ravi mail send` without `--from`.
3. Confirm default mailbox is selected.
4. Send with explicit `--from`.
5. Confirm send permission is checked.
6. Confirm encrypted outgoing copy is stored.
7. Confirm delivery event and usage event are recorded.
8. Confirm message list shows `fromHash` only, and plaintext sender/recipient
   details require explicit `messages read --payload headers` or
   `--payload raw_mime`.

## Validate Failure Modes

1. Send to unconfigured catch-all address and confirm no expensive parse.
2. Send oversized message and confirm policy rejection.
3. Send attachment and confirm encrypted storage with `unscanned`/`unknown`.
4. Disable Console route lookup and validate chosen failure behavior.
5. Tamper ciphertext and confirm decrypt fails.
6. Revoke mailbox access and confirm decrypt/send fail immediately.
