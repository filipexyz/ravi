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
- A background notice taken in before the person's message that is interrupted,
  completes (with or without a message id) or answers silently while the person's
  turn runs MUST NOT stop the person's presence; one taken in after it MUST stop it
  at its end; a notice ending under a queued person's message id MUST NOT drop that
  message; repeated notice ends MUST NOT push the silence deadline past the person's
  last activity; a second chat of the same session MUST be lit at once with a notice
  in between (`src/gateway-session-trace.test.ts`, describes "a background notice's end
  while the person's turn is on" and "a background notice never moves or stretches the
  person's indicator").
- Presence transitions MUST be queryable with
  `ravi sessions trace <session> --only presence`.
- Presence transitions MUST be replayable from `ravi.presence.typing`.
