# Presence Lifecycle / CHECKS

## Checks

- `bun test src/gateway-session-trace.test.ts src/gateway-typing.test.ts src/omni/typing-presence.test.ts`
  MUST pass after changing presence lifecycle behavior.

## Regression Scenarios

- Silent response MUST stop presence immediately.
- Final response MUST NOT schedule a delayed renewal that reactivates presence.
- Late runtime activity after terminal event MUST leave presence stopped.
- New user prompt MAY start presence again for that session.
- Runtime `status=idle` without a matching `turn.complete`/`turn.completed`
  MUST stop presence.
- Low-level `provider.raw` passthrough MUST NOT start or renew presence.
- Background automation source with `suppressPresence=true` MUST NOT send
  `typing=true` for runtime activity or interrupts.
- Account-name active target plus instance-id runtime source for the same Omni
  instance MUST renew/stop the existing heartbeat without fallback
  `typing=true` or duplicate pause.
- `src/gateway-presence-differential.test.ts` MUST pass: each sequence (quiet turn,
  two messages in the same DM, two chats in one session, notices before/during/after
  the turn, a notice between two messages, the earlier turn's tool during the next
  turn, merged batches, interruptions, a refused `setStatus`, a reply during the turn)
  produces the exact `setStatus` requests listed; the lines marked `changed` are the
  only ones that differ from `dev` 69e74cbbf. Run it with `PRESENCE_DIFF_OUT=<file>`
  against two trees to compare them.
- A background notice taken in before the person's message that is interrupted,
  completes (with or without a message id) or answers silently while the person's
  turn runs MUST NOT stop the person's presence; one taken in after it MUST stop it
  at its end; a notice ending under a queued person's message id MUST NOT drop that
  message (`src/gateway-session-trace.test.ts`).
- Presence transitions MUST be queryable with
  `ravi sessions trace <session> --only presence`.
- Presence transitions MUST be replayable from `ravi.presence.typing`.
