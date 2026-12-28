# Ravi Mail Custom Domains / RUNBOOK

## Debug Flow

Use this flow when a custom-domain mailbox does not receive or send mail.

## Domain Does Not Receive Mail

1. Confirm the domain belongs to the expected organization and is not suspended,
   disabled, or deleted.
2. Check ownership verification state. If ownership is not verified, do not
   debug provider routes yet.
3. Check inbound readiness separately from outbound readiness.
4. Inspect the sanitized DNS check state for MX/routing records. Do not paste raw
   provider payloads or verification tokens into chats/logs.
5. Confirm the provider adapter reports a domain-level route to the Mail Worker,
   not a mailbox-level rule.
6. Confirm the target mailbox exists, is active, and has an active Ravi route.
7. Confirm route matching order: exact/local-part/subaddress/pattern/catch-all.
8. If multiple routes match at the same highest priority, expect fail-closed
   behavior and sanitized audit.
9. Confirm unmatched mail was rejected or dropped before parse/guardrail work.
10. Only after routing succeeds, debug Worker ingest, encrypted storage, parse,
    inbox projection, and triggers.

## Domain Cannot Send Mail

1. Confirm outbound readiness, not just ownership or inbound readiness.
2. Check DKIM/SPF/DMARC/bounce setup state.
3. Confirm the mailbox is authorized for outbound sending.
4. Confirm organization/domain/mailbox quotas allow the send.
5. Confirm suppression and bounce policy do not block the recipient.
6. Confirm provider adapter declares outbound support for this domain mode.

## Safe Evidence

Allowed debug evidence:

- Ravi domain id;
- organization id;
- sanitized lifecycle state;
- expected DNS record type/name/value shape with secrets redacted when needed;
- observed DNS status category;
- mailbox id/address when the requester is authorized;
- route id/match type/action/status;
- provider adapter capability status.

Do not log or paste:

- provider API tokens;
- provider zone/rule ids in user-facing surfaces;
- raw provider payloads;
- raw email bodies;
- raw attachment bytes;
- raw verification tokens after creation;
- cross-organization ownership details.
