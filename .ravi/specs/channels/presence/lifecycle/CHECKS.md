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
- `src/gateway-presence-differential.test.ts` MUST pass. Each row is one event
  sequence through the gateway, the presence consumer step, the Slack status adapter
  and the Slack Web API client, with the exact `setStatus` requests expected.
- Rows without `changed` record the behavior that predates the notice rule; to see what a
  change alters, record two trees with `PRESENCE_DIFF_OUT=<file>` and compare. The opt-in
  generated matrix (`PRESENCE_MATRIX_OUT=<file>`) records every combination of persons,
  anchors, notices, notice placement and ends, and turn orders for the same comparison.
- The table covers: quiet turn; two messages in the same DM; two chats in one session;
  notices before, during and after the turn; a notice between two messages; the earlier
  turn's tool during the next turn; merged batches; interruptions; a refused
  `setStatus`; a reply during the turn; the known limit of a second notice behind the
  person.
- `src/gateway-session-trace.test.ts` covers the notice rule with and without a message
  id, queued, bounded by the deadline, the batch end, the id collision and the silent
  answer.
- Replay a suppressed cron rejection in both receipt orders and with a queued person. Include a matching, distinct or absent message ID and a missing source. Verify zero stops until the person's own terminal, then exactly one. Rejecting one of two notices must still allow the other to close a real batch.
- Presence transitions MUST be queryable with
  `ravi sessions trace <session> --only presence`.
- Presence transitions MUST be replayable from `ravi.presence.typing`.
