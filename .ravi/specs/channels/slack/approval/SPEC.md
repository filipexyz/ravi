---
id: channels/slack/approval
title: Slack Authorized Approval
kind: feature
domain: channels
capability: slack
feature: approval
capabilities:
  - slack
  - block-kit
  - permissions
tags:
  - slack
  - approval
  - grantor
  - block-kit
applies_to:
  - src/approval/service.ts
  - src/approval/decision.ts
  - src/approval/grantor.ts
  - src/approval/store.ts
  - src/approval/slack-blocks.ts
  - src/approval/slack-click-feedback.ts
  - src/approval/timeouts.ts
  - src/bash/hook.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/tool-liveness.ts
  - src/channels/slack/text-send.ts
  - src/channels/slack/socket-mode.ts
  - src/gateway.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Slack Authorized Approval

## Intent

A runtime turn that lacks a capability is refused at once and asks nobody
(owner decision, 04/12/2026: "essas autorizações não podem mais chegar. ou
passa, ou falha"; see `permissions/provider-runtime`): it never produces a
permission card. Leaving plan or spec mode asks only the verified installation owner, in the owner's own private chat (on Slack, a card only the owner sees: in their DM when Ravi knows it, otherwise an ephemeral message in the channel they spoke in; even when the owner spoke in a group), and refuses every other turn with a code and nothing posted; a job with no chat and no person behind it passes, audited (D-005); `ravi permissions request` and a write after a turn read unapproved Knowledge content still ask for approval, and they change in later PRs. The approvals that still use this mechanism MUST resolve
through authorized Block Kit Approve/Reject buttons, sent privately to the people
who can grant the request and to nobody else. WhatsApp/Omni keep
reaction/reply UX. Every channel MUST enforce the same server-side grantor
rule: only an actor who already has authority to grant the requested
permission may approve. An approval MUST work end to end: an approved
request is honored, every click gets an answer, and a request nobody can
grant fails at once instead of holding the turn.

## Invariants

- Slack approval messages MUST use Block Kit with versioned action ids
  `ravi.approval.v1.approve` and `ravi.approval.v1.reject`.
- Button `value` MUST contain only the opaque request id. Decision MUST come
  from `action_id`, never from `value`, emoji, or client-supplied claims.
- Slack copy MUST NOT tell the user to react with 👍 or ❤️.
- Approval MUST subscribe to `ravi.inbound.interaction` for Slack and MUST
  NOT treat Slack `reaction_added` / `ravi.inbound.reaction` as an approval
  decision. Event Subscriptions for reactions are not required for this path.
- WhatsApp/Omni MUST keep reaction-to-approve and reply-to-reject UX.
- Authorization MUST load the pending request record and check the actor
  through `resolvePlatformIdentity` / contact identity plus
  `materializeSubjectCapabilities` and the capability snapshot matcher
  (`canWithCapabilities`). Button values, emoji, and client claims MUST NOT
  be treated as authority. Admin contact tags (`permission-admin`,
  `permission-owner`, `permission-superadmin`) keep granting `admin:system:*`.
  Plan/spec requests without a permission triple MUST require `admin:system:*` AND the installation owner: the private cards of a
  plan or spec go to the owner's linked Slack user only, and an answer to one is taken only from the installation owner
  (`evaluateApprovalInboundEvent`), so another admin holding the same capability neither receives nor decides it.
  Decision of the main (05/12/2026), recorded here: a plan or spec exit from the verified owner's turn in a group or channel is
  asked in the owner's private chat instead of being refused (the owner is verified, nothing goes to the group, nobody else receives
  anything); a call (voice) has no private chat of the owner, so the exit there is refused (`EXIT_NOT_OWNER` for an operator or device call, which does not carry the owner's authority; `EXIT_OWNER_UNREACHABLE` for a turn that does carry it and has no private chat) and the owner
  leaves the mode from their private chat. A verified owner with no chat at all (their own terminal or CLI) passes like a job, audited, because there is no one else to ask. Known limits, declared as follow-ups: (1) a turn with no chat of origin passes for any
  request type, not only plan or spec: today `requestCascadingApproval` has no other caller, and a turn with a person who is not the
  owner behind it is refused only for plan/spec; (2) the request does not store which contact it was asked of, so the decision gate
  accepts any installation owner who answers it, not that exact contact.
- Unauthorized, stale, expired, wrong-message, wrong-account, or wrong-chat
  events MUST fail closed: no grant, no runtime turn, no first-valid claim.
- Correlation MUST use request id + message id + account/chat + authorized
  actor + unexpired window (default 5 minutes) + single-use. First valid
  decision wins.
- Slack approval cards MUST NOT be posted publicly. The card MUST go only to
  the Slack users of the request's instance (configured aliases plus the
  empty legacy scope) whose identity is owned by a contact that passes the
  grantor rule for that request, capped at 20 people. Each one MUST receive
  it as an ephemeral message (`chat.postEphemeral`) in the request's chat and
  thread; when Slack refuses that (usually `user_not_in_channel` or
  `channel_not_found`) the person MUST receive it in their DM with the app
  instead. A card MUST never fall back to a public post. Every delivery MUST be recorded per person in
  `approval_request_deliveries`.
- When no Slack user can grant the request, no card MUST be sent and the
  request MUST be refused at once with a reason that says nobody linked to
  the workspace holds the permission.
- Delivering the card MUST time out after 30 seconds
  (`DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS`), not the approval window.
- A click on a private card MUST count only from the person the card was
  sent to, in the chat it was sent to (and, for a DM card, on that message).
  Ephemeral cards are correlated by person, not by message ts, because only
  that person can see or click them.
- After a valid Slack decision, the clicker's ephemeral card MUST be replaced
  through the click's `response_url` and every DM card MUST be updated with
  `chat.update`, removing the buttons and naming who decided. A request
  without recorded deliveries (legacy public card) keeps the `chat.update`
  of its single message. On timeout, DM cards MUST be updated.
- Credential-backed finalization MUST run through the host delivery boundary,
  not the requesting agent's inherited tool context. The delivery request MUST
  carry only approval/delivery ids; the host MUST derive the account, target,
  and message from the terminal approval and its recorded delivery.
- The runtime grant card is no longer posted (since 04/12/2026 a turn without
  a capability is refused and nobody is asked). Its action ids
  (`SLACK_PERMISSION_GRANT_ACTION_EXACT`, `SLACK_PERMISSION_GRANT_ACTION_SCOPE`
  in `src/approval/slack-blocks.ts`) are read only to answer a click on a card
  posted before that date with "This card has expired. This click made no
  changes to permissions." (`retired_card`), which states only the click's
  effect, never whether the request was granted before; no decision goes
  through them. A row of
  such a card that is finalized again renders as a plain approval or rejection:
  a grant applied before the change stays in the permission store.
- Every click that decides nothing MUST be answered privately to the
  clicker through its `response_url`: missing permission (card kept),
  expired, already decided by someone else (naming who), or unknown request
  (card replaced). A second click from whoever decided MUST stay silent.
  These answers MUST NOT decide or grant anything.
- A runtime turn without a capability MUST NOT wait on a person: it is
  refused before any card, so no capability is granted by approval to a
  runtime context.
- While an approval that still exists waits on a person and the wait is
  signalled to the runtime, the running tool's inactivity window MUST cover
  the approval window
  (`APPROVAL_GATED_TOOL_TIMEOUT_MS`) and return to the tool's own window when
  the wait ends.
- Inbound approval interactions MUST reuse `ravi.inbound.interaction` and
  MUST NOT create a session prompt or runtime turn.

## Acceptance Criteria

- Only people who can grant the request receive the Slack card, privately.
- A request nobody in the Slack can grant is refused at once, without a card.
- An authorized Slack Approve click approves the pending request without
  timeout.
- A runtime turn without a capability is refused with no card in any chat.
- Every click gets a private answer.
- An authorized Slack Reject click denies the request and persists no
  capability.
- An unauthorized Slack user cannot approve.
- An authorized WhatsApp 👍 / ❤️ still approves.
- An unauthorized WhatsApp reaction cannot approve.
- A second valid decision is ignored after the first claim.
- Expired or stale events do not grant.
- Slack reactions never settle an approval waiter.
- Typecheck and the quality gate pass for the changed files.
