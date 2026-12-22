# Runbook

## A plan or spec exit that left no `approval_requests` row

A refused exit (`not_owner`, `owner_unreachable`) is decided before anything is created, and a job with no chat passes without
asking: neither writes a row in `approval_requests`. Look at the event instead: `ravi.approval.exit`, fields `outcome` and `reason`
(`refused/not_owner`, `refused/owner_unreachable`, `auto_approved/no_source`, `undeliverable/delivery_failed`, `expired/timeout`,
`rejected/owner_rejected`, `failed/caller_ended` when the turn ended first, `failed/wait_failed` when the wait itself broke). A refusal also ends with a `ravi.approval.response` (`approved: false`, the fixed text with its code) for whoever follows the session; that response carries the fixed reason, not the hash. The audit event `ravi.approval.exit` carries the hash of the text and never the text.

## Inspect recent approval requests

```bash
sqlite3 ~/.ravi/ravi.db "SELECT id, type, channel, message_id, status, permission, object_type, object_id, expires_at FROM approval_requests ORDER BY created_at DESC LIMIT 5;"
```

## Confirm Slack delivery used buttons

Approval cards of this mechanism on Slack (plan and spec approvals) MUST
include `blocks` with
`ravi.approval.v1.approve` / `ravi.approval.v1.reject` and MUST NOT include
“Reaja com 👍”. The card of `ravi permissions request` is built elsewhere,
with its own buttons, and an MCP question (`type` `elicitation` in this table)
opens its own Slack flow.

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

A runtime turn that lacks a capability never creates a Slack approval request
(`permissions/provider-runtime`). A request is created `pending` before its
cards are sent, so it can have no cards while they are going out.

When the reason says nobody on this Slack can approve it, Ravi could not
identify an eligible linked approver for this request: check the approver's
identity link, their effective permission, and whether the permission source
answered (a source that cannot answer counts as no approver). When the reason
says the request could not be delivered, delivery was not confirmed to the
caller: a card may still have reached someone, so check the gateway result and
the delivery rows for this request id before retrying. Other reasons (an
expired or revoked caller, a timeout, a typed rejection) mean what they say.

## Confirm grantor failure

If someone without the permission clicks Approve, they get a private
"you don't have the permission" answer and the row stays `pending` until an
authorized grantor decides or the request window ends. The default request
window is five minutes. Plan and spec requests are not linked to a caller
context (`src/runtime/host-hooks.ts` passes none): revoking the turn's context
does not expire them, and they keep the full request window.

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
