---
id: runtime
title: "Runtime"
kind: domain
domain: runtime
capabilities:
  - dispatch
  - provider-contract
  - host-services
  - event-loop
  - session-continuity
  - context-keys
  - observation-plane
  - signals
  - traces
  - cloud-trace-export
tags:
  - runtime
  - providers
  - sessions
  - tools
applies_to:
  - src/runtime
  - src/session-trace
  - src/bot.ts
  - design/runtime-provider-contract.md
owners:
  - ravi-dev
status: active
normative: true
---

# Runtime

## Intent

Ravi Runtime turns session prompts into provider execution while keeping Ravi as the owner of sessions, routing, task context, permissions, traces, responses, and durable provider state.

The runtime abstraction exists so new execution engines can be added without copying session, queue, tool, permission, delivery, or observability logic.

## Current Abstractions

- `RuntimeSessionDispatcher`: queueing, debounce, active-session reuse, interruption, restart decisions, concurrency, task delivery barriers.
- `RuntimeSessionPool`: global live runtime pool with immediate admission, pressure eviction of idle sessions, class-aware capacity, and traceable refusal decisions.
- `RuntimeSessionLauncher`: session/agent/provider resolution, user-message persistence, task runtime resolution, request build, provider start, event-loop handoff.
- `RuntimeStartRequest`: provider-facing start contract.
- `RuntimeSessionHandle`: live provider handle, event stream, interrupt, optional model switch, optional native control.
- `RuntimeProvider`: adapter registration, capabilities, optional bootstrap, start session.
- `RuntimeCapabilities`: feature gates used by host runtime before attaching hooks, plugins, spec server, remote spawn, or restricted tool access.
- `RuntimeHostServices`: Ravi-owned dynamic tools, command authorization, tool authorization, capability authorization, and user input.
- `RuntimeHostHooks`: provider-native hook adapter when supported.
- `RuntimeHostStreamingSession`: host-side live state for one session process/stream.
- `RuntimeSessionContinuity`: resume, fork, rebase, and replay planning from Ravi-owned prompt atoms and provider state.
- `RuntimeEvent`: canonical event stream consumed by the Ravi host event loop.
- `TurnProvenance`: canonical cause of the effective turn, independent from actor authority and reply surface.
- `RuntimeEventLoop`: canonical event consumer that emits NATS events, traces, tool events, responses, cost/tokens, and provider state.
- `CloudTraceExport`: optional exporter that mirrors selected local runtime traces to a linked remote control plane without making remote storage required for local execution.

## Lifecycle

1. A channel, CLI, task, or system component publishes a prompt for a Ravi session.
2. The dispatcher decides whether to debounce, queue, interrupt, restart, defer after task, or cold-start.
3. The launcher resolves the session, agent, provider, runtime model/effort/thinking, source metadata, and stored provider state.
4. The launcher persists the inbound user message before provider handoff.
5. The request builder creates Ravi context/env, host services, provider bootstrap, session continuity, attachments, system prompt, and prompt generator.
6. The provider starts or resumes the native execution engine and emits canonical `RuntimeEvent` values.
7. The event loop emits runtime/tool/stream/response events, records traces, persists terminal state, and unblocks the prompt generator.
8. The prompt generator clears delivered messages only after a terminal non-interrupted turn.

## Invariants

- Providers MUST be adapters. They MUST NOT own Ravi sessions, routing, tasks, permissions, delivery, traces, or outbound channel responses.
- Provider-specific behavior MUST be selected through `RuntimeCapabilities` or provider-local adapter code. It MUST NOT leak into `bot.ts`, `session-launcher.ts`, or `runtime-request-builder.ts`.
- A runtime failure MUST keep its terminal state, trace, queue, observation, media cleanup and recovery semantics. Only the person-facing failure notice may be coalesced. Use the turn's explicit inbound address and provenance. Jobs, internal handoffs, automatic restarts and source-less turns MUST NOT send failure notices to an attached or remembered chat. A human reply in a thread is its own conversation. An explicit inbound chat address on any conversation adapter is eligible, including for recovery exhaustion. Local terminal and CLI destinations are ineligible even when carrying a chat ID.
- Inheriting an active task binding MUST preserve the original message cause for notices and expiry. Task dispatches, internal cloud results (including a changed session destination), and bot actors even without a known contact are ineligible. An unlinked human can receive a notice. Intake errors follow the same audience rule and remain independent of service outages.
- Local surfaces and internal control producers MUST suppress chat failure notices at the producer boundary. An adapter can restrict the audience, never grant it. Only the dispatcher can attest an inherited task binding. Inactivity and context recovery MUST preserve the original notice eligibility, including explicit absence, separately from the reply fallback. Pending human messages keep their own audience.
- A cloud inform with a chat address is system input for presence, queue order and notices. It waits for the response even during a long tool call. Among fresh releasable inputs a human may precede a pending cloud inform without consuming it. Retried and already yielded inputs retain their delivery boundary. The delivery runner marks the inform (`_cloudDeliveryItemId`, provenance reason `prompt._cloudDeliveryItemId`). Without a stronger signal such as a task binding, a marked inform keeps the interactive start lane. Slack thread rules read its turn as `unknown`, so the thread return rule never asks the thread or informs the parent about it, and auto-close treats it like a person's turn. An unmarked system input keeps the background lane and the delegated thread rules.
- Start failures, direct responses and channel backend safe errors MUST share one durable notice per provider, channel, account, instance, destination and thread during an incident. The queue disposition and a newly required intervention (access, billing, configuration) can each warrant an update. Wording, retry timing or oscillation between previously announced states MUST NOT create another notice. Separate local faults, request-specific rejection, expiry receipts and real assistant messages MUST remain independent.
- Exhausted recovery MUST use the provider of the cut runtime, even when the original human input does not name it. Where no provider is bound, only the unbound manual-retry notice closes on a visible reply in the same conversation. A reply MUST NOT clear another known provider's incident or another conversation's notice.
- Native text sinks MUST preserve the original conversation address, including instance, through the outbound job and consumer receipt. The runtime MUST use the same full address to correlate recovery for all channels. Terminal text retries require matching, typed evidence of finished pre-save absence. A local sink without handoff support receives its one committed output even if a post-commit notification retires the owner. The captured owner must still be live for recoverable handoff. Only exhausted proven absence may release the terminal reservation early on a thrown handoff.
- A gateway outbox exception without proven absence MUST report an unknown outcome. The failure stays observable to shutdown. A later delivery receipt can still settle the original reservation or its correlated reply.
- Reserve atomically before publication. A confirmed delivery remains active until visible success for that scope or four quiet hours across all its outage actions. A local failure outside the provider classification shares a quiet window only with identical error text in the same scope and disposition. The key uses a digest of that text. Differences in paths, counters or identifiers keep the faults separate. An uncertain handoff MUST retain its reservation, even when publication throws after a possible save. A final delivery failure releases only the pending reservations represented by that emission. When identical outage notices share one delivery, the retained emission alone settles the group. Each reservation retains its original notice ID and independent scope for visible recovery. A retryable failure keeps the reservation. A replay of a reserved emission ID cannot claim another state or address. A reservation without durable handoff expires after five minutes. The first durable text outbox insert MUST atomically extend its exact, active pending notice to the stream retention interval (seven days from save). Replay MUST NOT extend that deadline. A save is not a delivery. Final receipts, visible recovery and confirmed quiet windows still apply. Until then, retrying the same terminal cannot claim a second send. Notice state MUST NOT store request content, credentials or diagnostic text. No model call is needed.
- Visible success requires a completed turn and a delivered text receipt for a genuine assistant reply to the original destination, in either order. Capture the active notice IDs before direct text publication or committed terminal handoff. Silence, commentary, media, queued work, another target and failed delivery MUST NOT close an incident. A late receipt can only close the captured reservations. Discard correlations when their notice is removed or after four hours.
- Every yielded provider turn MUST eventually produce exactly one terminal canonical event: `turn.complete`, `turn.failed`, or `turn.interrupted`.
- The prompt generator MUST set `turnActive` before yielding a provider prompt and MUST be signaled on every terminal event path.
- The event loop MUST persist provider session state only from canonical terminal state, not from raw provider events.
- User prompts MUST be saved before provider handoff; assistant messages MUST be saved only after a non-interrupted terminal turn.
- Raw runtime failures MUST remain available in internal logs, traces, and runtime events. Chat responses (what a person in the channel reads) MUST sanitize local paths, runtime exception details, and credential-shaped values while preserving actionable provider guidance. Surfaces read by agents and the operator (live-state summaries, waited CLI errors such as `sessions send --wait`, and the observer digest) MUST carry the failure's cause with credential-shaped values redacted, not the chat sentence: an agent cannot act on "temporarily unavailable" when the cause is a weekly limit with a reset time (decision `dec_51454dff79b149eda3ea514ba4483c12`, 02/12/2026; spec `quality/error-contract`). Observer condition lines keep using runtime reason codes only, since they sit outside the data boundary. The one chat that reads the cause too is the operator's own direct chat or the terminal (spec `quality/error-contract`).
- Tool start/end lifecycle MUST be recorded through canonical `tool.started` and `tool.completed` events.
- Runtime permissions MUST flow through Ravi host services or host hooks. Providers MUST NOT create a parallel permission model.
- `adapter.request` trace MUST be recorded before provider handoff, including prompt hashes, system prompt hashes, model, provider, resume/fork state, delivery barrier, source, and capability summary.
- Runtime pool backpressure MUST be an immediate admission decision. Before refusing a start, the dispatcher MUST reclaim non-serving idle sessions without waiting for their TTL. When no eligible slot exists it MUST refuse immediately and preserve the complete prompt in a durable inbox before acknowledging transport delivery; it MUST NOT park a new capacity waiter or ask the user to resend. See `runtime/start-admission`.
- Dispatch trace rows MUST use the canonical `session_key` when a session row exists. `session_name` MAY be included as a secondary lookup field, but MUST NOT replace the canonical key.
- Cloud trace export MUST be asynchronous and best-effort by default. A failed export MUST NOT fail, block, or delay local runtime execution.
- Background starts such as cron, trigger, heartbeat, task, and observation turns MUST NOT be able to consume all runtime start capacity when interactive channel sessions are waiting. The dispatcher SHOULD reserve a small configurable capacity lane for interactive sessions.
- An operator-requested channel introduction (`_interactiveStart` on a channel `session.bootstrap` turn, including `whatsapp group create --agent`) MUST be admitted on the interactive lane. It MUST cold-start immediately when capacity is available, or receive an explicit capacity refusal with a durable inbox receipt. It MUST NOT be stashed with `_deferRuntimeStart` or wait indefinitely for a later human message. Turn provenance stays the channel bootstrap cause; only pool admission changes. Observers, task sessions, and prompts that are not a channel `session.bootstrap` MUST ignore `_interactiveStart`. Explicit `_deferRuntimeStart` remains an opt-in stash for a later interactive turn and MUST NOT be used for that greeting.
- A turn a person waits for in real time on a surface with no chat (`_interactiveWait: true`, set by the adapter that owns the surface; the live voice call is the first) MUST be admitted on the interactive lane. The core reads only the flag: call, thread and device data stay in the adapter. Only a prompt whose turn origin is a session-relay `send` is honoured; any other prompt, and every other relay action (`ask`, `answer`, `execute`, `inform`), ignores the field. Turn provenance, presence, thread and approval rules are unchanged; only pool admission changes (`session-pool.test.ts`). A retained turn with the flag keeps that lane when saved start refusals are resumed: a background refusal earlier in the same pass MUST NOT skip it (`start-admission-resume.test.ts`). The resume pass uses the same prompt classifier as live admission, including channel introductions. Automatic restart and stash recovery still use the background lane even if the original prompt carried an interactive marker.
- A session for which the adapter says a person is on the line (`isRuntimeSessionHeld`; the live voice call is the first) MUST NOT be reclaimed for pool pressure and MUST NOT be evicted by the idle TTL while it is idle between turns, in the dispatcher sweep and in the host event loop's own idle timer: the timer re-checks the hold when it fires and, while held, waits another idle TTL. The hold also postpones the background-task TTL eviction for as long as it lasts. The check MUST fail open: a check that throws holds nothing. The hold MUST NOT stop the retirement of an idle handle whose credential account is rejected (see `runtime/providers/credential-fallback`) (`session-dispatcher.test.ts`, `session-trace.test.ts`, `credential-wait-dispatcher.test.ts`).
- Provider turns that stop emitting runtime events MUST be bounded by a host-side inactivity timeout. On timeout the event loop MUST record `session.timeout` plus a terminal `turn.failed` snapshot with status `timeout`, request provider interruption before closing the transport when supported, preserve pending/current turn messages, and restart from the stashed queue when possible.
- A recoverable provider transport restart MUST reserve the session for the duration of its backoff, so an inbound prompt queues into the stash instead of cold-starting a competing provider. After the backoff the dispatcher MUST recheck ownership: when a replacement provider already owns the session it MUST NOT start a second one and MUST hand the queued prompts to that live session; otherwise it MUST rebuild the restart prompt from the freshest stash before starting.
- A provider MAY declare `turnLiveness` (`firstOutputTimeoutMs`, `toolGate`). Until the turn shows model output (text, a tool call, or `provider.activity` such as a thinking delta; runtime status and `provider.raw` do not count), the host MUST apply that shorter first-output window instead of the generic idle window, and MUST NOT lengthen the idle window with it. While a permission approval waits on a person the host MUST keep the idle window (the model already asked for a tool). Known risk: a model that thinks without emitting thinking deltas for longer than the window is cut and re-run once (`RAVI_PI_FIRST_OUTPUT_TIMEOUT_MS` raises it). Providers without the declaration keep the generic window.
- A turn killed by the inactivity timeout MUST be re-run once from its own input when the provider declares `toolGate: "durable_before_execute"` (every tool passes a host gate that durably marks the attempt before allowing it) and the active durable attempt shows no tool, no materialized output and no input mutation. The re-run MUST be counted on the input (`silentTurnReplays`) and MUST NOT happen twice for the same input. The terminal of the killed turn MUST carry `turnReplayed: true` only when the turn's own input was stashed (not when only successors of a superseded turn were), and whoever waits for that turn's outcome (a cron run) MUST wait for the re-run instead. When the turn is not re-run, the log MUST name the reason, never a generic "not replay-safe". Pattern (01/12/2026): 18 Pi turns in one day accepted the prompt and never produced output; each was killed after 15 min and its input lost, including a cron that never sent its message.
- Provider compaction MUST suspend the after-tool inactivity timeout, including tool-result deliveries received while compacting. Leaving compaction MUST give an armed watch a fresh inactivity window; terminal events MUST clear it. Compaction time MUST NOT be classified as post-tool provider silence.
- A provider adapter that can reconcile ambiguous delivery MUST advertise that strategy on its live session handle. Such a recovery MUST keep one stable client delivery id and reconcile it against compatible resumed provider state before deciding whether to reattach, hydrate a completed turn, or replay; failed/interrupted terminal replay additionally requires durable host authority. Without the advertised strategy, the host MUST NOT send an unsafe ambiguous turn back to the provider.
- Inactivity recovery MUST have a bounded per-session circuit breaker. Exhaustion MUST remain internally observable and notify the operator without exposing raw runtime errors in an end-user channel.
- Stalled-turn recovery MUST be explicit and traceable. Silent clearing of `turnActive` or dropping queued messages is forbidden.
- Prompts from another reply surface MUST wait for the active physical turn to finish, including `after_tool` and `immediate_interrupt` messages and internal thread returns. While a turn remains active, the scheduler MUST preserve FIFO between surfaces and MUST NOT interrupt a DM to run another chat's prompt or synthesize a cross-chat continuation. Otherwise the shared provider transcript contains unfinished work from one chat under another chat's reply envelope. Same-surface interruption and explicit session abort retain their existing safety rules.
- The host MUST advance the prompt queue after the host turn completes even if a passive provider task stream stays open. An adapter MUST retain the current turn while registered work still requires its tool context. Never transfer that context to a retired reader. Only a terminal signal for a registered task proves its outcome. A signal from a retired query MUST go through the durable background prompt queue once per task run and session, with an after-response barrier even during a new turn. A rich notification delivered before the parent result stays in its originating turn. A terminal patch that outlasts its enrichment window without a rich notification MUST queue a single after-response wake even while the parent is active. A later duplicate cannot produce another wake.
- The declared task deadline runs from registration. Without a terminal signal, the runtime MUST issue one check-state wake to the session and one informational notice to its open thread parent if present. An overdue task remains pending until an outcome or loss, so a later confirmed result is delivered independently. No task deadline is inferred from a process disappearing, an idle turn, a transport closing, or a missing status snapshot. A replacement handle MUST ignore the old observer. Only a matching terminal at or after registration settles a persisted wait.
- Record registration as `background_task.started`, expiry without a terminal as `background_task.overdue` and confirmed termination as `background_task.finished`. Each carries `taskId`, `startedAt` and `turnActive`, plus `runId`, `toolUseId`, `deadlineAt`, `taskType` and `description` when available. Only registered tasks hold the session against idle eviction. Ambient watchers without a declared deadline do not register.
- Loss of observation at the provider reader limit MUST record `background_task.lost` with reason `reader_limit` and wake only the owning session through its bound publisher. Cancel the deadline for this run. Loss does not establish the outcome of the underlying work.
- If the observer shuts down while a confirmed outcome is waiting for richer metadata, it MUST settle that evidence once before discarding the observation. A replacement run inside the original turn preserves the patch's foreground status. A drain after yield still wakes its owner. Do not promote unconfirmed work to success.
- Individual wait, batch wait and restart recovery MUST compare events by (timestamp, id). At equal milliseconds use insertion order. A new start of the same task supersedes the preceding registration. Only a subsequent finish or loss for the same session generation, task and run closes the latest start. Boot loss records those identifiers too.
- Native wakes MUST bind to the original key, agent and creation time through publication, retry and admission. A parent notice also requires the same open thread and parent generation. Resolve renames by key before selecting a lane. Never deliver to a replacement. Only the receipt travels through the broker. The runtime reads the original text and routing facts from its own store, ignoring all other fields on that delivery.
- A receipt-bound notice to a thread parent MUST enter conversation history only after its last binding check at provider handoff. Use the original receipt as the stable history identity across retries. A refusal may leave diagnostic records but MUST leave no conversation row for the notice.
- An observed outcome, observation loss or deadline with a run identity MUST remain available for reconciliation after the initial publication retries run out. The active subscriber polls due receipts in bounded batches and republishes with the same message id until handoff, invalidation or transfer to a durable timer, release queue or inbox. A retained wake follows the start admission rules, including manual readmission. A notice from an older publisher without a bound receipt cannot establish its destination and MUST be discarded. Log `native_wake_unbound` on intake and readmission without copying untrusted text. A terminal stays terminal during delivery retries. Boot loss keeps its existing open-start retry policy. Accepted receipts discard the payload and expire after a day. Outcome recording, outbox insertion and handoff are separate writes. Abrupt process death between writes has no exactly-once guarantee.
- Keep provider outcome metadata separate from the control text. Put the id, description, summary and output path in one JSON record with bounded description, summary and path labelled as untrusted data. Do not interpret fields as instructions. A completed task is evidence of termination only. The notice must ask the recipient to check the outcome and any denied tool the work required.
- A native background task (a provider `run_in_background` Bash or Agent, a Monitor) dies with the provider process. When a restart kills that process, the boot MUST send one durable wake to the session for every task the previous process left open (`background_task.started` with no `background_task.finished` and no `background_task.lost`), saying the task died and to check the state before repeating, and record `background_task.lost` so a later boot does not repeat it. A session the restart already wakes (resumed turn, restart notice, deferred recovery) MUST NOT get a second wake; its open tasks are still recorded as `background_task.lost` (reason `reported_by_restart_turn`), so a second restart within the window does not wake it again for them. Only native provider tasks (`background_task.started`) are considered. A wake that cannot be published leaves the task open for the next boot.
- An explicit session abort (reset, delete, kill, `ravi.session.abort`) MUST cancel a running tool through the provider's native interrupt and end the turn promptly, regardless of the tool's safety classification. It MUST also cancel yielded continuations, terminalize their logical channel requests, and remove them from both pending and restart queues before any abort deferral. Unrelated queued requests retain their existing semantics. The abort MAY be deferred only while a completed tool result is still being written back to the provider; that deferral MUST be released by `tool.result_delivered`. The `session.abort` trace and the `turn.interrupted` runtime event MUST identify the cancelled tool.
- External compaction announcements (the user-facing "compacting"/"compacted" runtime responses) are user-facing runtime responses. They MUST default off. They MUST NOT be emitted unless `announceCompaction` is explicitly `"true"`. They MUST NOT be emitted for automation-originated turns (cron, trigger, session followup, heartbeat, and other background automation). Human/channel turns MAY emit them only when `announceCompaction` is enabled and sentinel mode does not suppress them. Compaction work, runtime status, traces, live state, and skill-visibility reset MUST still run when announcements are off.
- Turn origin MUST be classified once per effective turn and snapshotted as `currentTurnProvenance`. `turn.origin` MUST describe the producer cause (`human`, `cron`, `trigger`, `session-followup`, `heartbeat`, `observer`, `task`, `daemon-restart`, and fallbacks), while actor authority and reply surface remain separate dimensions. A cron replying to a human chat is still a cron turn.
- Pool admission, external compaction announcements, runtime trace/audit payloads, observer events, and trigger anti-loop checks MUST consume canonical turn provenance. Compatibility checks MAY remain for older event producers, but MUST NOT replace provenance.
- `adapter.request`, `prompt.received`, and normalized runtime/tool events SHOULD expose the turn provenance snapshot. Observation events MUST retain their own snapshot so delayed/debounced batches do not inherit a later turn's cause.
- Side-effecting reactions derived from observation events MUST use a durable action ledger keyed by rule, source turn, action type, and normalized action. Target deletion MUST NOT erase that idempotency record.
- Internal compaction observability (runtime status, the `runtime.status` trace, live state, skill visibility reset, and logs) MUST be preserved for every origin even when the external announcement is suppressed. Suppressing announcements MUST NOT suppress final assistant responses from automations.
- New providers MUST add provider contract tests, event normalization tests, and runtime capability matrix coverage before live use.

## Validation

- `bun run test:runtime-host` (also included in `bun run test`)
- `bun test src/runtime/session-dispatcher.test.ts src/runtime/delivery-queue.test.ts`
- `bun test src/runtime/runtime-session-continuity.test.ts src/runtime/session-resolver.test.ts`
- `bun test src/bot.runtime-guards.test.ts`
- `bunx tsc --noEmit --pretty false`
- `bun run build`

## Known Failure Modes

- A provider accepts a turn but emits no runtime events or terminal event, leaving `turnActive` true and causing `after_response`/`after_task` prompts to queue forever unless the inactivity timeout closes the turn.
- A provider emits a tool result but no terminal event; this is covered by the tighter provider-inactivity watchdog after tool result delivery.
- A provider that cannot reconcile an ambiguous delivery may exhaust the inactivity circuit breaker; it must stop instead of replaying indefinitely.
- Raw provider keepalive/status events update `lastActivity` and mask a logically stuck turn.
- Multiple assistant messages in one turn are aggregated into one durable assistant message while also being emitted as separate responses; UI consumers can misread boundaries.
- Host tool tracking currently assumes one active tool at a time. Parallel provider tools would corrupt `currentToolId/currentToolName`.
- `RuntimeCapabilities` is too coarse for future providers: it lacks explicit fields for runtime control operations, dynamic tools, session storage mode, system prompt mode, usage semantics, and embedded-vs-subprocess lifecycle.
- Model catalog and provider options still contain provider-specific branches.
- Legacy event suffix support can keep transport/UI code coupled to old provider topic names.
- `prepareSession` is constrained to env/start-request fragments; embedded providers may need a more explicit bootstrap object for resource loaders, session managers, or native tool adapters.
- Tool failure terminality depends on provider/adapter normalization; failed tools MUST still be followed by an explicit terminal event.
