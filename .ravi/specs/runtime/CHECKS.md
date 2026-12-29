# Runtime Checks

## Contract

- Every registered built-in provider exposes `id`, `getCapabilities`, and `startSession`.
- Every capability key has explicit tests.
- `prepareSession` output shape is validated.
- Runtime start request fields are provider-agnostic.

## Event Loop

- `text.delta` emits stream chunks without creating assistant messages.
- `assistant.message` emits user-facing response unless silent/interrupted.
- `tool.started` records running state and emits tool start.
- `tool.completed` clears running state and emits tool end. For providers that
  do not emit `tool.result_delivered` (Grok/Claude/Pi), `tool.completed` also
  arms the after-tool inactivity watch so a mid-utterance plus tool cannot
  hang without a terminal.
- `bun test src/bot.runtime-guards.test.ts` verifies that a native Slack backend turn emits exactly one media response envelope targeted at its source thread without duplicating backend-owned text; this fixture does not prove Slack transport delivery. The fixture MUST persist a matching canonical human input and accepted ingress receipt rather than inventing an unbacked `_channelBackend` binding; the runtime's durable-origin validation remains enabled.
- `turn.complete` persists provider state, tokens, trace terminal state, and assistant message.
- `turn.interrupted` clears response text and keeps pending prompt queue.
- `turn.failed` preserves the terminal and manifest even without an eligible inbound conversation. A failed job's generated image cannot reach a subsequent human turn in the same stream (`src/runtime/session-trace.test.ts`, `src/channels/runtime-events.test.ts`).
- In `src/runtime/credential-wait-dispatcher.test.ts`, interleave 45 cron and 17 relay failures with human attempts over seven hours, reopen SQLite midway and expect only one human notice before recovery. Verify an independent intervention, critical output, visible recovery, the five-minute unsaved boundary, saved lease expiry, replay and terminal versus retryable failure.
- In `src/channels/outbound-publish-outbox.test.ts`, send three providers' equal notices through a two-row batch and reopen SQLite. Verify a single publication, no effect from discarded receipts, retryable failure, final failure and drop releasing all three, delivered quiet expiry and independent recovery of one provider.
- Exercise direct and native replies with early, failed, silent, delayed and delivered outcomes. A lost acknowledgement after a simulated save keeps the reservation across reopening. Exhausted proven pre-save failures release it (`src/runtime/credential-wait-dispatcher.test.ts`, `src/channels/runtime-events.test.ts`, `src/gateway-drain.test.ts`).
- Exercise a cloud result through the delivery runner and dispatcher while a human tool runs. The result waits, the ready human follow-up goes first, and the result remains available. A retry keeps the original inherited task marker. Fresh intake strips producer claims (`src/runtime/session-dispatcher.test.ts`).
- Admit a real cloud result through the runner into the last interactive slot. Run the same inform without the runner's marker as a control that does not start. Check the lane against a task binding (`src/runtime/session-dispatcher.test.ts`, `src/runtime/session-pool.test.ts`, `src/runtime/turn-provenance.test.ts`). For each provider, reconcile a Slack thread whose last turn carries the recorded cloud provenance. Expect no ask and no parent Inform past 15 minutes. An unmarked system turn is asked once (`src/channels/slack/thread-parent-return.test.ts`).
- Without a credential hold, compare a fresh failed start with a resumed one. Only the resumed start notifies previously stashed originals (`src/runtime/credential-wait-dispatcher.test.ts`).
- Verify a human thread reply during a task, a genuine task wake, unknown bot and human senders, internal cloud returns, and simultaneous retained conversations. An internal return cannot claim the next person's notice (`src/runtime/session-dispatcher.test.ts`, `src/runtime/credential-wait-dispatcher.test.ts`, `src/cloud-agents/delivery-runner.test.ts`, `src/runtime/delivery-queue.test.ts`).
- A human prompt without provider metadata exhausts recovery, receives one confirmed warning, stays quiet during recurrence, then receives a fresh warning after a visible reply within four hours. Check bound and unbound recovery, another provider, account and thread (`src/runtime/session-trace.test.ts`).
- Replaying a reserved terminal ID against another state or account cannot emit again or change receipt ownership. A new ID can still claim that distinct notice (`src/runtime/credential-wait-dispatcher.test.ts`).
- `bun run test:whatsapp-native-loop` exercises the real DM ingress, sink, outbound consumer and receipt with an isolated broker, deterministic provider and fake server. The B4 case checks fresh outage eligibility after the answer and isolation by account, instance and thread.
- `src/runtime/session-trace.test.ts` drives the watchdog into a held start with a second human in the stash. Check both source-less fallback and an inherited human task binding. `src/channels/slack/thread-lifecycle.test.ts` checks the control producer.
- Internal `turn.failed` diagnostics retain the raw error while channel responses omit local paths, runtime exception details, and credential-shaped values (`src/runtime/session-trace.test.ts`, `src/runtime/public-failure.test.ts`).
- Live-state summaries, waited `sessions send` errors and the observer digest carry the failure's cause, with credential-shaped values redacted and never the chat sentence (`src/runtime/session-trace.test.ts`, `src/runtime/credential-wait-dispatcher.test.ts`, `src/cli/commands/sessions.test.ts`, `src/runtime/public-failure.test.ts`).
- Provider inactivity requests interruption before the runtime transport closes.
- After a tool, compaction may exceed the post-tool inactivity window without aborting the turn. This applies both to in-process tool completions and callbacks delivered during compaction. A provider that goes silent after leaving compaction still times out after a fresh full window.
- A provider with `turnLiveness` is timed out at its first-output window when it shows no model output; a thinking delta counts as output, `agent_start` status does not (`src/runtime/turn-liveness.test.ts`, `src/runtime/pi-provider.test.ts`).
- A silent turn with a clean durable attempt on a `durable_before_execute` provider keeps its own input, counted once, ahead of its successors; a second silent death of the same input is not re-run; a cron run ignores the `turnReplayed` terminal (`src/runtime/host-session.test.ts`, `src/cron/turn-outcome.test.ts`).
- In the event loop: a silent turn is cut at the first-output window and its input re-run once (`phase: "first_output"`, `turnReplayed: true`); a second silent death is not re-run; a superseded turn whose successors come back does not report `turnReplayed`; a pending permission approval keeps the idle window (`src/runtime/session-trace.test.ts`, describe "first-output window"). The Pi tool gate marks `startedTool` before allow (`src/runtime/runtime-request-builder.crash-recovery.test.ts`).
- Ambiguous inactivity recovery preserves the logical delivery id and marks only the active turn for reconciliation.
- A second consecutive inactivity for the same session is suppressed, traced, and sent to the operator alert path instead of the user channel.

## Compaction Announcements

- A human/channel turn with `announceCompaction` unset or `false` emits no external compaction announcement, while still recording internal compaction observability.
- A human/channel turn with `announceCompaction` enabled and normal (non-sentinel) mode emits the external compaction start/end announcements.
- A cron-originated turn (`_cron`) with a reply source emits no external compaction announcement.
- A trigger-originated turn (`_trigger`) with a reply source emits no external compaction announcement.
- A session-followup-originated turn (`_sessionFollowup`) with a resolved source emits no external compaction announcement.
- Heartbeat and other automation-originated turns compact silently externally.
- Every origin still records runtime status, the `runtime.status` trace for `compacting=true` and `compacting=false`, live state, and skill visibility reset when applicable.
- The origin decision is produced by the centralized runtime classifier, not by scattered prompt-marker checks in the event loop.

## Queue Semantics

- Messages yielded to a provider turn remain pending until terminal completion.
- Interrupted turns keep pending messages.
- Non-interrupted terminal turns clear yielded pending ids.
- Explicit session abort cancels a running tool (safe or unsafe) through the provider interrupt and ends the turn immediately; it defers only while a completed tool result is still being delivered to the provider.
- Prompt-lane interrupts (`immediate_interrupt`, `after_tool`) still wait for an unsafe tool to finish before superseding the turn.
- After-task barriers remain blocked while an active task binding exists.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/runtime/delivery-queue.test.ts src/runtime/session-dispatcher.test.ts src/runtime/session-trace.test.ts` covers a Slack DM X active while default chat Y queues a thread notification: X completes first, replies only to X, and subsequent prompts run in FIFO order without interruption, artificial continuation or a duplicate answer to Y.
- A cross-thread continuation retains its original actor, authority, task/model overrides and channel binding. Repeated interrupt requests do not duplicate the continuation; pending continuations remain in restart stashes after tools have run.
- Explicit abort removes yielded continuations from both pending and restart queues and interrupts their original logical channel requests, including when the active turn belongs to another chat and tool-result delivery defers the abort. Unrelated pending requests survive; later stashing cannot resurrect the cancelled work.
- `bun test src/channels/runtime-events.test.ts` verifies that an interrupted or racing completed physical turn leaves the yielded logical channel request open, and only the resumed response produces its terminal output.
- A pending start waiting for runtime pool capacity is tracked separately from an actual cold start.
- A provider transport restart keeps the session reserved during its backoff, so an inbound prompt is stashed instead of starting a competing provider; after the backoff it never starts a second provider when a replacement already owns the session and rebuilds the restart prompt from the freshest stash.
- Subsequent prompts for a pending-start session are stashed with a pending-start reason, not `cold_start_inflight`.
- Runtime pool backpressure trace events use the canonical session key when the session exists.
- Background/task starts respect reserved interactive capacity; interactive starts may use that reserved capacity.
- A group-create introduction (`session.bootstrap` + `_interactiveStart`) is admitted as interactive. It MUST NOT sit in `deferredBootstraps`. When the pool is full it is a pending interactive start, not a silent deferral.
- The same introduction still claims a free interactive slot while a background `session.bootstrap` (no `_interactiveStart`) stays queued behind reserved interactive capacity.
- A turn with `_interactiveWait: true` on a session-relay `send` origin is classified `interactive`; the same turn without the flag, with another relay action (`ask`, `answer`, `execute`, `inform`) or another producer stays `background`, and another adapter's relay with the flag gets the same lane (`session-pool.test.ts`; dropping the origin or action check fails it).
- A session for which `isRuntimeSessionHeld` is true is not reclaimed for pool pressure and is not evicted by the idle TTL, neither by the dispatcher sweep nor by the host event loop's idle timer, which re-checks at each firing and evicts once the hold ends; a check that throws holds nothing (`session-dispatcher.test.ts`, `session-trace.test.ts`; dropping the hold from any of the three paths fails it). The same session with an active credential-quota window is still retired on the next ordinary message (`credential-wait-dispatcher.test.ts`, `held on a call`; routing the quota path through the held check fails it).
- A SQLite-capacity `turn.failed` carries the prompt's `_correlationId` as `_correlationIds` so a waiter without a chat finds its terminal (`prompt-subscription.test.ts`).
- `dispatch.start_retry` and `dispatch.start_rejected` carry `_correlationId` of the prompt; so does `prompt.received`, because the field travels in the shared presence bag (`prompt-subscription.test.ts`; dropping it from either event fails it).
- A saved voice turn is `interactive` in the resume pass; a background refusal before it in the same pass does not skip it (`start-admission-resume.test.ts`; removing the rule from `promptLane` fails both cases).
- Explicit `_deferRuntimeStart` still stashes until a later interactive turn. `whatsapp group create` MUST NOT set it.
- Ambiguous recovery keeps its delivery id and does not batch later fresh prompt atoms into the replay.

## Background Tasks Across Restarts

- Check that both deadline messages carry an escaped task ID on a single JSON line. Fire the deadline timer after a terminal patch and let the grace period expire during an active turn. Expect one outcome and no duplicate from a later notification. Check an unbound notice at intake and on readmission without dispatching its text.

- `credential-wait-dispatcher.test.ts` runs “B8 binds native wakes to the originating turn” with a contact retaining Bash without break-glass, a held relay, an unknown actor and an unrestricted control. Inspect the host events, child and parent sends, SQLite receipts and the next prepared input after late completion, deadline, reader loss, patch drain and boot. Only the unrestricted control can start a successor.
- `restart-background-tasks.test.ts` checks B8 against mixed reports, an older eligible start and a receipt lacking proof. `session-dispatcher.test.ts` separates held and unreadable tasks from eligible TTL losses. The CI mutations `b8-origin` and `b8-return` remove the captured limit and the report filter independently.
- In `native-task-watch.test.ts` a restricted start still records deadline, completion, patch drain and reader loss with zero wake calls. The host test requires zero `background_task.delivery_failed` events. The mixed boot test in `restart-background-tasks.test.ts` expects one local loss and only the eligible task in the receipt. CI removes each watch guard independently (`b8-watch-deadline`, `b8-watch-finish`, `b8-watch-loss`) and lets held tasks reach publication (`b8-boot-split`).
- `native-task-watch.test.ts` checks that capacity loss wakes only the current owner once and that confirmed outcomes win. `background-work.test.ts` checks a single JSON data line across NEL and Unicode line separators. Mutation expectations describe the assertions. Only report a mutation as executed with an actual failing run.
- `native-task-watch.test.ts` checks 600 s and 300 s declarations, duplicate starts, a terminal patch racing the deadline, silence, late completion, overlapping tasks, replaced handles and equal ids in different sessions. Removing the pending identity check, clearing on silence, or dropping the parent notice must fail.
- `B1 parent receipt` in `credential-wait-dispatcher.test.ts` drives intake and the request handed to the provider. Close the child link during cold preparation or behind an active turn. Expect zero notice rows, deliveries, tools and responses. For each valid control expect one delivery and one receipt-keyed row after redelivery. The test completes delivered attempts with the host's `terminalizeHostTurn` including tool and mutation state. The controls `b1-cold-history`, `b1-live-history`, `n6-planning-history` and `n6-starting-history` reintroduce early writes at launch, live enqueue, registration during planning and a pending start. The last case uses "N6 keeps a parent receipt out of history while a start is pending". The trusted `publishBackgroundWake` envelope omits skip-turn and deferred bootstrap flags. Intake replaces the wire payload from the receipt, so those two branches cannot receive these flags from a parent notice.
- `B7 rejects an expired` in the same suite expires the child or parent with its row still present, while queued and during preparation. Require a recorded drop and no history or delivery for the refused notice. A sibling for a live parent still gets exactly one row and delivery. `b7-expired-child` and `b7-expired-parent` ignore elapsed time during resolution.
- `B5 rejects a changed owner before retrying the receipt transport` in `restart-background-tasks.test.ts` requires a definitive refusal before a second send or new receipt. `b5-owner-retry` removes the origin check. The fallback owner and nameless origin controls in `closed-run-turn-gate.test.ts` exercise the same bound publisher.
- `N3 ignores a later start with a different` in `restart-background-tasks.test.ts` pairs each reported loss with its original automation run despite a later start for the same task. Remove each join predicate separately with `n3-start-generation`, `n3-start-run` and `n3-start-owner`.
- In `restart-background-tasks.test.ts`, a reused task id stays open after an earlier finish or loss in the same millisecond. A later finish or loss in that millisecond closes it. Check individual, batch, first boot and repeat boot. Either timestamp-only comparison must fail. A delayed terminal for an older run must leave only its replacement open, and boot must report the replacement once. Run the blocked-wait reconciler before and at the six-hour failure threshold. Expect one reminder for a recent open task, none for a terminal or expired task. The reminder clock does not extend task lifetime. A real thread binding rejects both the queued parent receipt and its retry after closure.
- In `prompt-subscription.test.ts`, exhaust all seven publications of a finish and reader loss with an ambiguous first ACK. Rename the session, reuse its name, reconcile and redeliver. Expect one original result under the new name, no receipt event on the replacement, no extra control from the transport, and no second publication after acceptance. Changing only the generation must invalidate queued and retried work. Check the first eligible retry at 18 minutes, the limit of 16 per pass and overlapping claims. See runtime/start-admission for the retained delivery cases.
- In `native-task-watch.test.ts`, replace a foreground run before its terminal patch timer, both with and without an intervening rich notification. Expect one finish, no extra wake and the new run still pending. Draining after yield still emits one wake.
- The task watch closes twice while one task has a confirmed patch and another has no terminal. Only the confirmed task emits a finish and wake. An overlapping newer run keeps its own deadline and rejects older or unqualified terminals (`native-task-watch.test.ts`).
- In `background-work.test.ts`, line breaks and system-like text in provider summary and file metadata must round-trip through a single JSON line without adding a second control header.
- `delivery-queue.test.ts` checks both task wakes behind an active turn, one successor and an empty queue on return to idle. `background-work.test.ts` covers publish retry and the separate jobs runner. `restart-background-tasks.test.ts` covers a later run after a finished one with the same id, including a prior deadline notice.
- A task left open by the previous process wakes its session once at boot, with `background_task.lost` recorded; the next boot does not repeat it (`restart-background-tasks.test.ts`).
- Finished tasks, tasks started by the current boot and tasks older than the background task TTL are not reported; a session the restart already wakes is skipped; a failed publish leaves the task for the next boot.

## Provider Logs

- Provider stderr remains buffered for crash diagnostics even when selected lines
  are not forwarded as WARN daemon logs.
- Known benign Codex skill loader and MCP cleanup warnings are debug-only; real
  provider errors and unknown warnings remain visible.

## Gaps To Close Before Adding Another Provider

- Add a capability for native runtime control operations instead of assuming only one provider supports them.
- Add a capability for dynamic tool calls.
- Add a capability for system prompt mode: append, override, or provider-composed.
- Add a capability for session storage mode: provider id, thread id, file path, or opaque params.
- Covered: mid-utterance then tool then second utterance persists both rows
  and `turn.complete`. Mid-utterance then tool then provider silence emits
  `turn.failed` and a terminal `lastTurn`.
- Add tests or explicit unsupported status for parallel tool calls.
