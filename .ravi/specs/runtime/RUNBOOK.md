# Runtime Runbook

## Mapping A Runtime Bug

1. Confirm the prompt reached the session stream.
2. Check dispatcher trace rows for debounce, queue, interrupt, restart, cold start, after-task deferral, or concurrency.
3. Check whether `adapter.request` exists for the turn.
4. If no `adapter.request` exists, debug dispatcher/launcher/request-builder.
5. If `adapter.request` exists, debug provider adapter and canonical events.
6. Check whether the turn has a terminal event: `turn.complete`, `turn.failed`, or `turn.interrupted`.
7. If no terminal event exists, inspect tool lifecycle, raw provider events, and adapter terminal-event normalization.
8. If terminal event exists but the UI/channel is wrong, debug event loop, gateway, or delivery.

## Missing native task notifications

Check `background_task.started` for the matching session generation, task and provider run. Only `origin.turnAuthority = unrestricted` with a resolved origin permits autonomous delivery. A restricted or unverifiable start produces local status text only. Inspect the event's `notice` and boot reason `no_turn_authority`. Pre-upgrade starts and receipts without this proof cannot resume work. Never replay them as the current agent.

A rename before the first publication can lose an otherwise eligible notification (N4). The stale target fails before creation of a receipt. Once a receipt exists, its binding follows the original session key, subject to ownership, generation, expiration and thread checks.

## Useful CLI

```bash
ravi sessions trace <session> --explain
ravi sessions trace <session> --only runtime
ravi sessions trace <session> --only tools
ravi sessions trace <session> --turn <turn_id> --raw
ravi sessions runtime interrupt <session> --json
ravi events stream --only runtime
```

## Provider Integration Checklist

1. Add provider-local adapter files.
2. Register provider through the runtime provider registry.
3. Declare capability matrix.
4. Normalize native events into `RuntimeEvent`.
5. Ensure every provider prompt has a terminal event.
6. Wire Ravi permission/tool path through host services or host hooks.
7. Persist provider session state through `turn.complete`.
8. Add provider contract and event normalization tests.
9. Add focused runtime trace coverage for terminal state and tool lifecycle.

## Debugging Stuck Turns

- `adapter.request` without terminal turn means the provider handoff happened but Ravi did not receive a canonical terminal event.
- `tool.start` without `tool.end` means the adapter or provider lost tool completion.
- `tool.end failed` followed by no terminal event points to provider recovery/normalization issues.
- `session.stalled` is a historical trace row from the removed stalled-turn recovery path. New traces should not emit it.
- Repeated `dispatch.queued_busy` can mean the generator is waiting on terminal completion or a delivery barrier.
- For replies appearing in two chats, compare `adapter.request`, `dispatch.interrupt_requested`, and delivery targets. A cross-surface interruption can leave one chat's request unfinished while the provider answers under the next chat's envelope. Different surfaces must wait for the active turn's terminal event; a new cross-chat `continuationPendingId` indicates a regression. Distinguish multiple physical turns from transport fan-out before changing delivery routing.
- `dispatch.queued_busy` with `reason=concurrency_limit` means the runtime pool was full when the start was attempted.
- `dispatch.queued_busy` with `reason=pending_start_backpressure` means another start was already waiting for capacity; inspect the pool snapshot and pending-start order.
- `dispatch.queued_busy` with `reason=interactive_reserved_capacity` means a background start was held so reserved interactive capacity remains available.
- `Deferred channel session bootstrap until first interactive turn` means the prompt set `_deferRuntimeStart` and no turn will start until a later interactive message. A new WhatsApp group that stays mute after `Inform: sent` should instead show `dispatch.cold_start` or an interactive `dispatch.queued_busy` for that session. Group create publishes `_interactiveStart` on `session.bootstrap` and must not defer the greeting.
- `dispatch.queued_busy` with `reason=cold_start_inflight` should only appear after the dispatcher has reserved a pool slot and is actually launching the runtime. If it appears before a reservation, the dispatcher is misreporting pending-start state.
