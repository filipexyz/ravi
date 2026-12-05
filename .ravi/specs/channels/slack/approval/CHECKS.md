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
- The exit of a plan or a spec MUST be asked of the verified installation owner alone, in the owner's own private chat on the
  turn's instance and never in the chat of the turn; a turn that is not the owner's and an owner with no provable private chat
  MUST be refused at once with nothing delivered; a turn with no chat passes and the audit event `ravi.approval.exit` says so;
  an answer is taken only from the installation owner, and on Slack the private cards go only to the owner's linked user. Each
  of these rules has a mutant that fails `src/approval/exit-approval.test.ts` (the owner check, asking in the turn's chat, the
  unreachable refusal, the decision gate, the Slack recipients, the no-source audit) and the hook hand-off of the turn's owner
  and the refusal text are pinned by `src/runtime/host-hooks.test.ts`.
- An approval wait signalled to the runtime MUST extend the
  running tool's inactivity window and give it back when the wait ends
  (`src/runtime/tool-liveness.test.ts`).
- `bun test src/approval src/channels/slack/text-send.test.ts src/bash/hook.test.ts src/runtime/tool-liveness.test.ts src/runtime/runtime-request-builder.crash-recovery.test.ts src/runtime/host-services.approval.test.ts` MUST pass.
- `bun run typecheck` MUST pass.
