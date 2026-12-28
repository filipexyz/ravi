---
id: console/ravi-control/chat
mode: checks
---

# Ravi Control Chat Checks

## Positive Flow

- One Console message creates one canonical local `chat_message` with the
  expected actor, chat, agent, session, and message ids.
- The target turn receives user chat content without a system-control prefix.
- Agent response and terminal state arrive through canonical chat/session
  streams and reconcile to stable ids.
- Reload reconstructs the same history without resubmitting the message.
- Interrupt targets the active turn through an explicit runtime method.

## Idempotency And Recovery

- Retrying the same `clientMessageId` creates no second message or turn.
- Reusing an operation idempotency key for a different actor, binding, or
  `clientMessageId` fails closed rather than attaching a new mirror.
- Reusing an interrupt idempotency key for a different target turn fails
  closed rather than interrupting the wrong operation.
- Stream reconnect resumes from cursor without duplicated timeline entries.
- Fast response events are not lost between subscription and send.
- Accepted/unknown outcomes reconcile by canonical ids before retry.
- Expired or revoked queued messages do not execute after reconnect.

## Authorization

- Cross-organization, wrong-installation, hidden-agent, revoked-actor,
  expired-grant, replayed-nonce, and local-permission denial cases fail closed.
- Read, send, interrupt, approval, attachment, and export are independently
  authorized.
- Interrupt targets must belong to the same organization, installation,
  active session, and active canonical turn.
- Console cannot broaden the local agent identity ceiling.

## Data Safety

- Plaintext content appears only in authorized encrypted/internal paths.
- Safe operation/activity records contain no prompt, message body, tool
  argument, provider output, credential, context key, or secret value.
- Browser responses expose no local runtime context or private endpoint.

## Regression

- Product chat code and focused tests contain no call to `sessions.send`.
- No `[System] Inform` envelope appears in canonical user chat.
- Deterministic E2E prompts validate meaning and continuity without polluting
  history with artificial counting transcripts.

## Focused Validation

```bash
bun test src/server/console/ravi-control-chat.test.ts
bun test src/server/console/managed-runtime-content.test.ts
bun test scripts/managed-runtime-control.test.ts
```

- Bootstrap and rotation grants contain only `execute:group:self` plus the
  exact `mutate:ravi-control.installation:<uuid>` parent capability, and the
  appliance first-boot validator accepts the dotted resource type without
  broadening the grant to another installation.
- Managed lifecycle readiness proves the parent with `self.whoami` only and
  never broadens it merely to call `sessions.list`; chat/session work begins
  only after local Ravi issues an operation context.
- Turn work uses short-lived `chat-ensure`, `chat-turn`, and `turn-interrupt`
  operation contexts issued by local Ravi.
- `chats.ensure` returns distinct canonical `sessionKey` and `sessionName`
  bindings; operation contexts authorize both exact values, history/interrupt
  use the key, and the session event stream uses the name. Tests MUST keep the
  values distinct so an accidental key-based stream cannot pass.
- The Console mirror binds ciphertext to organization, project, installation,
  binding, mirror, actor, and purpose while preserving legacy command AAD.
- Browser projections omit local chat ids, session keys, platform identity ids,
  runtime contexts, private endpoints, and controller credentials.
