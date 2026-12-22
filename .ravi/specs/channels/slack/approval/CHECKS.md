# Checks

- Slack approval delivery MUST include Block Kit buttons with action ids
  `ravi.approval.v1.approve` and `ravi.approval.v1.reject`.
- Slack approval copy MUST NOT tell the user to react with 👍 or ❤️.
- Button value MUST be the opaque request id only.
- An authorized Slack Approve click MUST approve the pending request.
- A runtime turn without a capability MUST be refused with no card in any chat
  (`src/approval/service.test.ts` "no approval is asked in a chat").
- An authorized Slack Reject click MUST deny the pending request.
- An unauthorized Slack user MUST fail closed and MUST NOT approve.
- Slack `reaction_added` MUST NOT settle the approval waiter.
- Authorized WhatsApp 👍 / ❤️ MUST still approve.
- Unauthorized WhatsApp emoji MUST NOT approve.
- First valid decision MUST win; a second click MUST NOT change the claim.
- Expired or stale events MUST fail closed.
- Slack approval interactions MUST NOT create a runtime turn.
- Slack approval delivery MUST carry `privateTo` with only the grantors, and
  MUST send nothing when there is none (the request is refused at once).
- Private cards MUST be ephemeral in the chat, falling back to the person's DM
  with the app when they are not in it.
- A click MUST count only from the person a private card was sent to.
- After a decision the clicker's card MUST be replaced through `response_url`
  and DM cards updated with `chat.update`; legacy single-message requests keep
  `chat.update`.
- A click that decides nothing MUST get a private answer and MUST NOT grant.
- The exit of a plan or a spec MUST follow this table, and each row is pinned by `src/approval/exit-approval.test.ts` with a mutant:

  | Turn | Result |
  |---|---|
  | The verified owner, with a direct chat Ravi proved (any channel) | asked in that chat alone, never in the chat of the turn, even when the owner spoke in a group |
  | The verified owner on Slack, with no catalogued DM (a thread of the DM, a channel) | the private card (ephemeral or DM) goes to the owner's linked Slack user alone; the owner is resolved before any cap on recipients, so twenty other admins never displace them |
  | The verified owner with no provable private chat (another channel) or no linked Slack user | refused `EXIT_OWNER_UNREACHABLE`, nothing delivered |
  | Anyone else: a contact, a group member, another admin, a relay with a person who is not the owner behind it, with or without a chat | refused `EXIT_NOT_OWNER`, nothing delivered |
  | A job or automation: no chat and no person behind the turn | passes, audited `auto_approved/no_source` |
  | The verified owner with no chat at all (their own terminal or CLI) | passes, audited `auto_approved/no_source`: there is no one else to ask, and asking the owner of themselves is useless (decision of the main, 05/12/2026; pinned by `src/approval/exit-approval.test.ts`) |

  Every refusal also ends with the terminal `ravi.approval.response` (`approved: false`, the fixed text with its code), once per refusal and outside the once-per-request guard, so the session stream and a trigger on `ravi.approval.response` see the end of a request that was refused as they always did. What is published on the bus and what the session stream delivers are different: on Slack with no linked owner the bus carries `request`, `exit`, `response` (pinned in `src/approval/exit-approval.test.ts`), while the session stream subscribes only to `request` and `response` (`src/sdk/gateway/streaming/channels.ts`), so it delivers those two frames and never the audit event. An answer is taken only from the installation owner. The audit event `ravi.approval.exit` carries the hash of the text, a closed
  outcome (`approved`, `rejected` only when the owner decided, `expired`, `undeliverable`, `refused`, `auto_approved`, `failed`)
  with a closed cause and, when the owner decided, who; it never carries the text nor a person's own words. The hook hand-off of the
  turn's owner and person and the refusal text are pinned by `src/runtime/host-hooks.test.ts`. Known limit, as a follow-up: the
  request does not store which contact it was asked of, so the decision gate checks the installation owner and the delivery, not
  that exact contact, when an installation has more than one owner.
- An approval wait signalled to the runtime MUST extend the
  running tool's inactivity window and give it back when the wait ends
  (`src/runtime/tool-liveness.test.ts`).
- `bun test src/approval src/channels/slack/text-send.test.ts src/bash/hook.test.ts src/runtime/tool-liveness.test.ts src/runtime/runtime-request-builder.crash-recovery.test.ts src/runtime/host-services.approval.test.ts` MUST pass.
- `bun run typecheck` MUST pass.
