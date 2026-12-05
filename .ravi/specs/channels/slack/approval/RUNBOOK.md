# Runbook

## Inspect a pending approval

```bash
sqlite3 ~/.ravi/ravi.db "SELECT id, channel, message_id, status, permission, object_type, object_id, expires_at FROM approval_requests ORDER BY created_at DESC LIMIT 5;"
```

## Confirm Slack delivery used buttons

Approval outbound payloads on Slack MUST include `blocks` with
`ravi.approval.v1.approve` / `ravi.approval.v1.reject` and MUST NOT include
“Reaja com 👍”.

## Confirm no runtime turn from a click

Socket Mode publishes `ravi.inbound.interaction` and does not call
`publishPrompt` for `block_actions`.

## See who received a card

```bash
sqlite3 ~/.ravi/ravi.db "SELECT request_id, user_id, kind, chat_id FROM approval_request_deliveries ORDER BY created_at DESC LIMIT 10;"
```

This lists who received a card, one row per person. It does not say why an
attempt was refused: start from the refusal reason the caller got. With a
request id, read the request and then its cards:

```bash
sqlite3 ~/.ravi/ravi.db "SELECT id, status, reason FROM approval_requests WHERE id = '<request-id>';"
sqlite3 ~/.ravi/ravi.db "SELECT user_id, kind, chat_id FROM approval_request_deliveries WHERE request_id = '<request-id>';"
```

A runtime turn that lacks a capability never creates a request
(`permissions/provider-runtime`). A request is created `pending` before its
cards are sent, so it can have no cards while they are going out. A reason
that says nobody on this Slack can approve it means no linked person holds the
permission; a reason that says the request could not be delivered means the
send failed. Other reasons (an expired or revoked caller, a timeout, a typed
rejection) mean what they say.

## Confirm grantor failure

If someone without the permission clicks Approve, they get a private
"you don't have the permission" answer and the row stays `pending` until an
authorized grantor decides or the 5-minute window expires.

## Validation commands

```bash
bun test src/approval/service.test.ts
bun test src/approval/grantor.test.ts
bun test src/approval/decision.test.ts
bun test src/approval/store.test.ts
bun test src/approval/slack-blocks.test.ts
bun test src/channels/slack/inbound-reaction.test.ts
bun test src/channels/slack/text-send.test.ts
bun test src/approval/slack-click-feedback.test.ts
bun test src/runtime/host-services.approval.test.ts
bun run typecheck
```
