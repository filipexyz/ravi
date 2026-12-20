---
id: daemon/restart/crash-recovery
title: Abrupt Crash Recovery
kind: feature
domain: daemon
capability: restart
feature: crash-recovery
capabilities:
  - restart
  - runtime-context
  - session-continuity
  - delivery-queue
tags:
  - daemon
  - crash-recovery
  - runtime
  - ledger
applies_to:
  - src/bot.ts
  - src/router/router-db.ts
  - src/runtime/crash-recovery-store.ts
  - src/runtime/crash-recovery.ts
  - src/runtime/prompt-subscription.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/delivery-queue.ts
  - src/runtime/session-dispatcher.ts
  - src/runtime/host-event-loop.ts
  - src/runtime/control-host.ts
  - src/daemon.ts
owners:
  - dev
status: active
normative: true
---

# Abrupt Crash Recovery

## Intent

Ravi must recover durable runtime work after an abrupt daemon or machine crash without treating historical trace rows as permission to replay side effects.

This feature complements `daemon/restart/active-session-resume`: graceful restart snapshots describe process memory captured during an intentional shutdown, while abrupt crash recovery relies on durable boot ownership, leases, immutable prompt atoms, safety markers, and transactional claims.

## Source Of Truth Boundaries

- `session_turns` remains the historical trace and cost surface. A recent `session_turns.status=running` row alone MUST NOT authorize replay.
- The crash-recovery ledger is the source of truth for boot ownership, provider attempts, durable queued prompt atoms, recovery claims, and audited recovery decisions.
- Provider adapters MUST NOT own recovery policy. Safe work MUST re-enter through `RuntimeSessionDispatcher` and its normal pool, queue, task-barrier, delivery-barrier, and interruption rules.
- Recovery MUST NOT delete or rewrite historical turn trace rows to hide stale state.

## Durable Contract

### Boot epochs

Every daemon process MUST have a durable `boot_epoch`, scoped to an instance and process id, with one of these states:

- `active`
- `graceful_stopped`
- `abandoned`

An active boot MUST renew a durable heartbeat and lease. Abandonment MUST compare-and-set the exact heartbeat and lease previously observed, and MUST NOT occur before that observed lease expires. An expired lease is evidence for later classification, not sufficient by itself to replay work. Terminal boot state is monotonic. A graceful boot MUST NOT later become abandoned, and an abandoned boot MUST NOT later become graceful.

### Turn attempts

Every provider delivery attempt MUST have its own durable `attempt_id`; multiple attempts MAY reference the same logical `turn_id`, and a recovered attempt SHOULD reference the preceding attempt explicitly.

The attempt MUST record:

- owning boot epoch, session, run/turn identity, provider, and model;
- start time, last heartbeat, and lease expiry;
- durable request/prompt/checkpoint references sufficient for later classification;
- source, turn provenance, delivery barrier, task barrier, and pending ids;
- monotonic `started_tool` and `materialized_output` safety markers;
- durable `toolEffectFence` metadata distinguishing synchronous host write-ahead from asynchronous provider-event observation;
- terminal state and recovery claim/result references.

Every attempt MUST carry a durable request blob reference or provider checkpoint, and attempt/queue leases MUST NOT outlive the owning boot lease. An attempt owned by a live boot or with an unexpired lease MUST NOT be classified as an orphan. Terminal attempts MUST NOT return to `running`.

The runtime host MUST create its boot epoch before accepting subscriptions. It MUST heartbeat the boot independently of provider events and renew the boot before its active attempts. Loss or expiry of a boot/attempt fence MUST stop new provider deliveries and abort every active owned attempt in memory. Every lease-authorized persistent mutation MUST re-read the current clock after the write and validate the lease that authorized the write; a renewal MUST NOT validate a stalled write against the newly extended lease.

Buffered prompt intake MUST give the heartbeat timer an event-loop turn between bounded batches, including across pull windows. Ready dispatches MUST also yield between bounded batches across session lanes, including retained and released work. After yielding, the host MUST recheck ownership before intake or dispatch. A prompt waiting on a receipt or prior session dispatch MUST pass the fence again before dispatch. On loss it MUST remain unacknowledged for redelivery. Yielding grants no extra lease time or recovery authority.

- Prompt subscription admission observing an expired lease, invalid clock or time before the owning boot's last heartbeat MUST fail closed for that boot immediately. A later clock correction MUST NOT reopen it. This includes a clock step below the last heartbeat by even 1 ms. A status or publication capacity query alone has no such side effect. Admission MUST fence immediately and notify attempts and the host once, after any synchronous claim transaction has unwound.
- A fenced JetStream dispatch after a receipt MUST emit one rejection to end only that input’s presence, including when a negative acknowledgement fails. Rejection MUST carry the same source and presence suppression as its receipt. A skip-turn note with no receipt MUST NOT emit a presence rejection on fencing. A host stopping normally MUST distinguish that refusal from ownership loss. Negative acknowledgements for fenced inputs MUST be issued in session order with the same retry delay. On fencing, return pulled deliveries that have not begun dispatch without waiting for an earlier handler or receipt. A started dispatch retains its own acknowledgement. Fence ownership immediately and give pending negative acknowledgements a bounded transport flush before invoking the fatal host callback. Cross-process delivery still depends on the broker.
- A NAK does not extend retention. With the stream creation defaults (60 s maximum age and 300 s ACK wait), a 5 s retry delay can outlive an older message. A prefetched message left in the client when a fenced pull exits may expire before its ACK timeout. Neither progress nor leaving a message unacknowledged guarantees redelivery.
- A released pause input MUST wait in its session lane before the conditional claim. Queue released inputs in receipt order within each session. An occupied lane MUST allow other lanes in the scan to advance. Overlapping scans MUST NOT queue a second callback for a receipt already waiting in a lane. Recheck the running host, ownership, session generation, target and current pause in the lane. Check ownership both before and after the conditional write in the same transaction. Loss before or during the write MUST roll back any reservation, stop the pass and leave the input waiting for the next owner. A committed claim with uncertain handoff stays claimed for inspection.

Observation of provider progress MUST remain separate from ownership heartbeat. A sampled progress watermark MAY live in `runtime_turn_progress`, bound to exact attempt/turn/session/boot identity. It MUST reject stale, replaced, terminal, recovery-claimed or expired owners atomically, including lease expiry during the write. Provider events alone advance the watermark; heartbeat renewal MUST NOT. This observation grants no replay, termination or ownership authority. Independent reconcilers MUST read the same fenced watermark instead of relying on the owner's process memory.

For each provider delivery, the host MUST persist the sanitized adapter request and create the attempt after resolving source/provenance but before the common prompt generator yields to any provider. Failure of either write MUST prevent delivery and retain the pending prompt. Provider adapters MUST remain unaware of the ledger.

Safety evidence is write-ahead and monotonic:

- adapters with a synchronous host tool boundary MUST set `started_tool` before returning allow, and observed tool start/completion/result events MUST set it before projection. Claude MUST finish every matching `PreToolUse` chain with a catch-all durable fence, including tools auto-allowed by `bypassPermissions`, and MUST deny execution if that fence cannot be persisted or revalidated;
- a provider without a synchronous durable pre-tool acknowledgement MUST persist `toolEffectFence=provider_event_only` before handoff; absence of a later tool event MUST NOT make that physical turn replayable. Codex and Pi use this conservative mode until their adapters provide an acknowledged write-ahead hook;
- externally streamable text or an accepted assistant message MUST set `materialized_output` before persistence, projection, or emission;
- an external approval or user-input poll MUST set `materialized_output` immediately before each real poll publication, while a local/inherited decision that emits no poll MUST NOT create false output evidence;
- provider-native raw events that contain assistant text or tool activity MUST follow the corresponding normalized safety fence, and raw assistant content rejected as interrupted, silent, heartbeat, or no-response MUST NOT be externalized;
- repeated markers SHOULD be coalesced in memory after their first durable write.

Attempt terminalization MUST be independent of the historical trace's terminal guard. The first terminal path wins, persists before waking the generator or starting a replacement runtime, retains the monotonic safety evidence after the active binding is removed, and uses the same status/timestamp as the canonical terminal trace. Graceful host shutdown MUST abort any remaining attempts before marking the boot `graceful_stopped` and closing the database.

Existing bounded retry and graceful-restart paths MUST consume that durable safety evidence. A physical turn with `started_tool`, `materialized_output`, an `inputMutated` safety marker, or `toolEffectFence=provider_event_only` MUST NOT be stashed or continued by a generic restart prompt. A physical turn already terminal at snapshot time is consumed regardless of its markers. A restart MAY continue a replay-safe current turn, MAY resume only independently queued durable successors, or MUST suppress continuation entirely; these cases are represented explicitly as `continue`, `pending_only`, and `skip` rather than inferred from prose. A caller restart reason/epoch without its expected session snapshot MUST resolve to `skip`; snapshot absence is not evidence that no physical turn existed.

A restart MAY instead hand an interrupted unsafe turn back to its session as `verify_continue`. It is not a generic restart prompt: the original input is never re-sent or replayed. The session receives one restart input that names the evidence (tool started, output emitted), tells the agent to check the real state before repeating any action and not to repeat an effect that already happened, and only then to continue. Durable successors are hydrated with it. `verify_continue` applies only when all of these hold:

- the restart snapshot recorded the interrupted durable attempt (`crashRecoveryAttemptId`) of an active, non-replayable turn that the provider had not finished and that is not a scheduled capacity retry, or the attempt was recovered from an abandoned boot (Recovery Policy);
- the attempt is not `complete`, `failed` or `timeout`, and its session started no later attempt;
- its origin is conversational: `human`, `agent`, `task` or `unknown`. Scheduled origins defer to their next run, and other origins are only reconciled;
- the attempt is not itself a restart resume (origin `daemon-restart`, or attempt metadata `restartResume=true`, which the request builder writes for every turn started from a `_daemonRestartResume` input). Such a turn resolves to a `resume_loop` notice instead, so a turn that brings the daemon down cannot loop.

A `verify_continue` input of a still-active task carries that task id, so the resumed turn keeps the task binding.

For an interrupted, admitted first turn, preserve one authorized `continue` or `verify_continue` with the original caller even when there is no successor. Keep a validated supplement separate. Never replay the admitted first instruction. Recheck the generation before delivery, including when only the interrupted first input ID remains. A stale generation MUST NOT wake a closed session. Record `dispatch.restart_skipped` for that veto and keep unrelated pending input. An exact credential hold before first delivery restores the held instruction alone. An explicit `pending_only` never appends a continuation. A snapshot of only such work waiting for task release MUST preserve that mode without overriding a distinct live interruption. A delivered queue with an outstanding loop notice remains a partial delivery even if the notice retry fails.

Without a shutdown snapshot, accept an interrupted first ID only from an authorized orphan recovery for the same session and restart epoch with decision `resume` and action `publish_verify_continue`. The claim must be claimed or applied, or failed with an explicit host result of `publicationUncertain: true` after a publish ACK timeout. Pre-send timeouts and definite failures give no authority. The recorded attempt must contain the exact admitted ID. An inherited bootstrap origin alone carries no such proof. A replayable continuation keeps its own pending ID and dependency. A credential retry keeps the held ID. Neither creates a new first instruction.

A redelivery of a generation-bound restart MUST reuse the continuation identity for that session and epoch. Check the live queue and stash before admission. Record each restored bound input separately at adapter handoff, including any queued supplement. Redelivery after draining the queue MUST skip those receipts. A new restart epoch can restore work interrupted after that boundary.

Delivery guarantees differ by path:
- The boot sweep acts on an attempt only under that attempt's recovery claim, so each attempt is handled at most once.
- The graceful snapshot path is bounded by the restart delivery ledger: one event per restart epoch and session.

Every restart input MUST carry the authority envelope of the turn it resumes, and never more:
- **What is recorded.** The envelope is `context`, `_turnOrigin` (relay narrowing and break-glass denies through its caller context) and `_approvalSource`.
- **Where.** The attempt records it at turn start (`restartTurnAuthority`), and the restart snapshot records it at shutdown.
- **How it is restored.** The envelope is restored before the recorded chat `source`, like a host-made continuation of the same turn.
- **Failing closed.** The rule protects an interrupted turn, never the messages queued behind it.
  - A `continue` or `verify_continue` whose recorded envelope is missing (an attempt or snapshot written before this rule), unreadable, or carries automation authority does not continue the turn.
  - A `continue` that still has durable queued messages degrades to `pending_only`: the messages carry their own envelopes and are redelivered.
  - With nothing queued, it resolves to a notice: `authority_missing`, `authority_unreadable` or `authority_automation`.
  - The restore validates `_turnOrigin` the way the runtime does (`resolveRuntimeTurnOrigin`).
  - The sweep and the verify path also refuse an envelope without `_turnOrigin` for an attempt whose provenance came from one.
- **Snapshots without a turn.** A snapshot of a session without a live turn (queued, stashed, debounced, starting, deferred after a task) records the empty envelope `{ v: 1 }` and keeps its `continue`. If a generation-bound continuation is already waiting, it fulfills that continuation exactly once, retaining the original caller, task and verification evidence. A launch envelope built from a nonempty stash MUST NOT add a copy of those inputs to a snapshot. When the continuation itself is replayable and interrupted, restore it once. When it has started acting, the interrupted restart attempt receives only the `resume_loop` notice. A distinct interrupted turn still gets its own authorized continuation.
- **Task-blocked restart inputs.** When a task defers a cold restart, its deferred start MUST own the restored inputs with their individual IDs, barriers and caller bindings until transfer. Duplicate transport delivery while deferred MUST NOT add the same inputs. A further snapshot MUST preserve the individual inputs. Retain the undelivered queue across validation and pre-admission failures. Recheck the task barrier and capacity on the pool sweep if a release did not complete. Concurrent release notifications MUST NOT drain an entry twice. On task release the generator MUST receive them once, including an ordinary pending-only successor with no live session.
- **Interrupted verification with successors.** A graceful snapshot judged `resume_loop` with pending work MUST publish a separate `noticeOnly` for the interrupted attempt and a `pendingOnly` delivery for its successors. The notice MUST occupy its own turn. Record its attempt ID on the snapshot after publication, leaving the session receipt for the queue. On queue publication failure, reloading the snapshot MUST suppress a recorded notice. A notice failure MUST NOT suppress the queue. Report a partial delivery when only one publication succeeds. When only the queue succeeds, commit the pending notice attempt with its queue receipt. A fresh eligible snapshot MUST retry only the missing publication, even if the successor has started. Use distinct stable transport IDs for the notice and pending queue, scoped to the epoch, session and interrupted attempt. A notice receipt write that throws or updates no rows MUST be distinguishable from publication failure. A missing receipt can allow a repeat after the stream deduplication window expires. Clear the pending marker when the notice succeeds. Boot makes one bounded retry from recorded partial progress.
- **Notices.** A notice carries the recorded envelope when one is readable.

An explicit capacity retry authorized by the host after its replay-safety and
broker checks is a separate pending attempt, not generic terminal replay. While
that retry waits, a snapshot MAY retain its exact input cohort as `pending_only`
with the original budget and absolute next-attempt deadline. The failed physical
attempt stays terminal. Historical retry state alone MUST NOT grant this
exception; the live scheduling checkpoint must match the failed input cohort
and remain free of abort, supersession, tool, output, or input-mutation fences.

Suppressing continuation MUST NOT suppress the restart notice. A `skip` decision (`unsafe_snapshot`, `missing_snapshot`, `ineligible_snapshot`, `resume_loop`, or an `authority_*` fence) MUST still deliver one notice-only session input, marked `_daemonRestartResume.noticeOnly`, that carries the restart reason, says why the interrupted work was not resumed, and tells the agent not to continue or repeat that work on its own. The dispatcher MUST NOT hydrate a snapshot's persisted pending work into a notice-only input. A dedicated task session whose task is no longer active receives neither a resume nor a notice. A caller whose own interrupted attempt is still waiting for the previous boot's lease to expire gets its notice only after the orphaned-turn pass, and only if that pass delivered nothing to it. The notice also lists the sessions that resume on their own.

Provider-owned ambiguous-turn reconciliation is distinct from generic replay. The host MAY retain an unsafe current turn solely for a live provider handle that advertises `reconcile_by_client_message_id`; the adapter MUST reattach or hydrate the matching native turn and MUST NOT issue another provider start after a failed/interrupted match without separate terminal replay authority. A provider without that advertised strategy MUST receive only replay-safe current input or independent successors.

The legacy `RaviBot.start()` task-recovery heuristic MUST NOT publish a fresh `Continue task ...` prompt from task status/recency alone. It remains disabled until the classifier/sweeper can bind the logical task resume to durable attempt safety and a recovery decision; a fresh task row is not replay authorization.

A restored queue MUST retain its individual input IDs and barriers. Never inject a restart envelope into a live turn through native steer.

Implicit native steer MAY run only for a live, durably owned attempt and MUST persist `metadata.inputMutated=true` before invoking provider control. That marker makes the physical attempt ineligible for generic replay even when the control call later fails. Host `turn.steer` and `turn.follow_up` surfaces that cannot write the same fence MUST remain disabled until an append-only durable attempt-input journal binds every added input to the owning attempt. `turn.interrupt` does not add input and MAY remain available.

### Prompt queue

Every durable queue row represents one immutable prompt atom. It MUST retain:

- a stable queue item id and dedupe key;
- session and lane identity plus a durable monotonic sequence;
- the original prompt envelope and runtime message metadata;
- origin, delivery barrier, task barrier, pending id, and boot/lease ownership;
- lifecycle, recovery claim, and result metadata.

Reusing a dedupe key with different immutable content MUST fail. Queue reads MUST preserve FIFO within a session lane by durable sequence, not timestamp alone.

Every owner-bound queue transition MUST compare the observed boot, lease owner token, and lease expiry. A stale worker MUST receive a lost-CAS result and MUST NOT advance or replace another owner's lease. Delivery MUST bind the prompt to a running, unexpired, unclaimed attempt from the same session and boot owner.

Queue lifecycle MUST follow an explicit forward transition graph. A prompt MUST be leased before it starts, MUST be starting under a fenced live owner before delivery, and MUST NOT return from `delivered` to a leaseable state. Enqueue metadata is part of the immutable prompt atom and lifecycle transitions MUST preserve it. The immutable fingerprint MUST be recomputed from the persisted prompt atom whenever the row is read or deduplicated; valid-but-divergent JSON is ledger corruption, not a new prompt value.

### Recovery runs, candidates, and claims

Each inspect, dry-run, or apply pass MUST have a durable recovery run. Each evaluated candidate MUST record a stable candidate key, decision, reason code, proposed action, action status, claim, and result.

Candidate keys MUST be derived canonically from the attempt, queue item, or legacy session+turn identity; caller-defined aliases MUST NOT decide global uniqueness. Claims MUST be transactional and globally unique by logical candidate key. Repeated or concurrent apply passes MUST acquire at most one claim for a candidate. A failed claimed action remains auditable and MUST NOT silently become replayable again.

Inspect and dry-run modes MUST NOT acquire claims or produce runtime side effects.

Terminal writes are strongly idempotent: an exact retry returns the durable row, while a retry with a different timestamp, result, reason, summary, or immutable projection MUST fail closed. An apply run MUST NOT become terminal while a candidate remains pending or claimed.

Acquiring a recovery claim fences the underlying attempt or queue row immediately. Normal owner mutations MUST reject a claimed source and their SQL compare-and-set MUST include an unclaimed-source predicate. Only the recovery claim projection may advance recovery result fields for that claim, and completion MUST compare every claimed source projection instead of repairing partial divergence. Persisted safety booleans and lifecycle enums MUST be decoded strictly before a mutating decision; an unknown value MUST fail closed as ledger corruption.

## Recovery Policy

The classifier and sweeper are later phases, but their contract is fixed here:

- candidates MUST come from expired non-terminal attempts owned by an abandoned boot or durable queued work without a live owner;
- ambiguous ownership or missing checkpoint/request data MUST fail closed. An attempt with unsafe tool execution or materialized output MUST NOT be replayed. It MAY only be resumed as `verify_continue` (no input replay, verify-first note, its own recorded authority envelope). In the sweep this happens through a claimed candidate, and on the graceful path through the per-epoch delivery ledger;
- recurring cron, heartbeat, follow-up, and sweep work SHOULD defer to the next schedule unless the producer explicitly opts into crash resume;
- stable decisions are `resume`, `requeue`, `reconcile_interrupted`, `defer_next_schedule`, `ignore_stale`, and `manual_review`;
- recovery MUST NOT promise exactly-once external effects without a producer-owned durable idempotency key;
- resumed or requeued work MUST NOT call a provider directly.

The daemon-restart sweep is implemented for turn attempts (`src/runtime/restart-turn-recovery.ts`):

- It runs at boot, before the restart notices. When a previous boot was still inside its lease, it runs once more after that lease expires.
- It runs even without a restart reason file or a main session, whenever a recent boot left a turn running.
- It considers boots within the restart resume window (1 h since their last heartbeat). An `active` boot is fenced to `abandoned` only by compare-and-set on its observed heartbeat and lease, after that lease expired. An `abandoned` boot, including one an earlier pass fenced before it died, still yields its unclaimed attempts.
- It records one `apply` recovery run owned by the current boot. For every expired, unclaimed `running` attempt it records a candidate and acquires that candidate's claim before acting:
  - the newest attempt of a session gets `resume` / `verify_continue`;
  - a restart resume gets `reconcile_interrupted` / `resume_loop` and publishes that notice;
  - scheduled origins get `defer_next_schedule`;
  - other origins get `reconcile_interrupted` without publishing;
  - a superseded attempt, a missing session, a finished task, or a session that already received a restart event in this restart epoch gets `ignore_stale`.
- A failed publish completes the claim as `failed` and is not retried. Record an unconfirmed send as `publish_uncertain` without counting it as a resume. The sweep records the delivery in the restart ledger before it publishes.
- An attempt resumes only in the session that owns its session key, with the same agent. A deleted session whose name another session took is `session_missing`; it is never resolved by name.
- A waiting boot's attempts are listed for the caller notice only when the deferred pass would try to resume them (conversational origin, not itself a restart resume). One without a readable authority envelope still gets only a notice, and the caller notice says so instead of promising a resume.
- A turn that a newer message superseded is never recorded as interrupted.

## First Delivery Cut: Contract And Ledger

The first implementation child is intentionally limited to:

- this normative specification;
- persistent boot, turn-attempt, prompt-queue, recovery-run, candidate, and claim tables;
- typed storage APIs with monotonic state changes, immutable dedupe, FIFO reads, and transactional claim semantics;
- focused persistence and idempotency tests.

It MUST NOT start a recovery sweep, instrument daemon/provider lifecycle, persist the live dispatcher queue, classify candidates, resume work, add CLI apply surfaces, or claim crash/reboot E2E coverage. Those are later children.

## Second Delivery Cut: Boot And Attempt Instrumentation

The second implementation child is limited to:

- one host-owned coordinator for the current boot epoch and active attempt leases;
- boot creation/heartbeat/graceful close wired to the `RaviBot` lifecycle;
- fail-closed attempt creation at the common provider handoff;
- monotonic tool/output safety markers and canonical terminalization;
- fail-closed safety integration for existing bounded retries and graceful restart snapshots;
- disabling non-durable steer/follow-up input paths;
- disabling the unclassified startup task-resume producer until the recovery classifier owns that decision;
- focused lifecycle, handoff, event-loop, dispatcher, and control-host tests.

It MUST NOT abandon prior boots, persist the live dispatcher queue, classify or claim candidates, run startup/reconnect sweeps, resume/requeue work, expose recovery CLI, or claim crash-harness E2E coverage.

## Acceptance Criteria

- Schema creation is idempotent on an existing Ravi database.
- Boot and attempt terminal state cannot be reversed.
- Tool/output safety markers are monotonic.
- Prompt dedupe accepts an identical retry and rejects divergent content.
- Same-lane prompt rows are returned in durable FIFO order.
- Inspect/dry-run recovery runs cannot acquire a claim.
- Repeated or concurrent apply claims return one winner and the original durable claim to all losers.
- A real two-process claim race persists one global claim.
- Boot abandonment and owner-bound queue transitions use observed lease fencing.
- Queue delivery requires the forward `leased -> starting -> delivered` lifecycle and delivered rows cannot be leased again.
- Recovery claims fence normal attempt and queue mutation before an action can be applied.
- Delivery rejects terminal, expired, or recovery-claimed target attempts.
- Claim completion rejects partial source-projection divergence, and run completion decodes every candidate before deciding no work remains.
- Persisted prompt fingerprints are revalidated against row contents, including valid JSON tampering.
- Regressive timestamps, divergent terminal retries, cross-session delivery, unknown safety enums, and incomplete source projections fail closed.
- Candidate audit exposes decision, reason, proposed action, claim, action status, and result without deleting history.
- A boot epoch exists before runtime subscriptions accept work and becomes graceful only after owned attempts are terminal.
- Every provider-consumed prompt has a running durable attempt with the same request hashes, source/provenance, barriers, and pending ids captured before handoff.
- Lease/marker/terminal store failure makes the coordinator reject new deliveries and abort active ownership.
- Expired cached ownership cannot create, mark, terminalize, or gracefully close work before the next timer tick.
- Once ownership is lost, the prompt consumer NAKs before ACK and stops accepting new runtime input.
- Unterminated input is not replayed after durable tool/output safety evidence exists.
- Provider-event-only adapters never replay the current physical turn from absence of an asynchronous tool marker; only independent successors remain eligible.
- External approval/user-input polls and provider raw events cannot cross their external boundary before durable output/tool evidence.
- Graceful restart snapshots never revive a provider-terminal or unsafe physical turn; independently queued successors remain recoverable without appending a generic continuation, and a missing caller snapshot fails closed.
- A fenced (`skip`) graceful restart still delivers a notice-only session input with the restart reason, and the restart delivery ledger records it as `notice`, never as `resume`.
- Provider approval, physical attempt terminalization, and historical trace terminalization use the same fail-closed binding and first-terminal fence.
- Native prompt controls cannot bypass the immutable attempt request.

## Validation

- `ravi specs sync --json`
- `ravi specs get daemon/restart/crash-recovery --mode full --json`
- `bun test src/runtime/crash-recovery-store.test.ts`
- `bun test src/runtime/crash-recovery.test.ts src/runtime/prompt-subscription.test.ts src/runtime/delivery-queue.test.ts src/runtime/control-host.test.ts`
- `bun test src/approval/service.test.ts src/runtime/control-host.test.ts src/runtime/session-trace.test.ts src/runtime/session-dispatcher.test.ts src/runtime/daemon-restart-resume.test.ts src/bot.runtime-guards.test.ts`
- `bun run typecheck`
- `bun run build`
