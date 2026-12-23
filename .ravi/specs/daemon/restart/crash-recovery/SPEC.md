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
  - src/runtime/restart-boot.ts
  - src/runtime/update-recovery.ts
  - src/runtime/restart-turn-recovery.ts
  - src/runtime/restart-background-tasks.ts
  - src/runtime/daemon-restart-resume.ts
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

### Planned forward update

The paired forward update checkpoint defined by `cli/update` is a distinct recovery boundary. Its rules take precedence over the ordinary notice and loop rules elsewhere in this document, including the resume-loop and snapshot rules above.

- Boot MUST reconcile only the session and agent that own an eligible snapshot or an orphan of the recorded predecessor. A paired pass MUST pin a unique ledger boot for the predecessor PID within its managed process lifetime, excluding the successor. Ambiguous or absent ownership cannot authorize an attempt. The orphan scan MUST filter by that boot and predecessor PID before waiting for a lease, fencing a boot or claiming a candidate. It MUST NOT manufacture work from the fallback caller, a previous response, a recent session, children, a follow, a running job or a release dependency.
- A consumed provider turn (including `complete` with materialized output) MUST NOT be resent or generate a request to resume. Queued successors and scheduled capacity retries keep their own envelopes and deadlines. Each safe original cohort MUST be hydrated at most once per epoch without an appended generic prompt. It stays separate from later arrivals. While a task barrier defers a restored launch, only the stashed messages own the pending input across snapshots. Identical messages with distinct pending IDs remain distinct.
- A shutdown-interrupted attempt MUST be checked against the durable ledger, identity, task, later attempts, authority and wait state. A stop, supersession, terminal task, open handoff, decision or recorded approval wait MUST NOT become permission to proceed. Independent successors remain separate. No wake in this path acknowledges a wait, cancels a job or changes CI, child or release ownership.
- The runtime MUST check open decisions by session and by the attempt’s task ID, including answers awaiting delivery. Even without a shutdown snapshot, a pending approval bound to the session’s turn directly or through a derived caller MUST hold automatic continuation. Recovery MUST NOT expire, answer, detach or transfer that approval. An elicitation whose direct caller is no longer live cannot hold the turn. Detached questions and waits owned only by other sessions do not hold this turn.
- A pending-only wake MUST have a deliverable message after the held or cancelled cohort is excluded. An empty wake MUST NOT consume the separate lost-task notification. An active original cohort that cannot be bound on the first upgrade MUST NOT be replayed. With no independent successor and no human hold, report the unverified binding once.
- If effects are possible, the runtime MUST exclude the physical input and issue only a verification turn under the recorded authority. It directs the session to check outcomes at the source before any write, act only on the proven missing authorized step, and respect human pauses and external dependencies. It MUST NOT infer delivery from emission. Unconfirmed effects must not be repeated.
- The verification MUST run in its own turn, including when a successor has the same sender and reply surface. A later paired update may interrupt that verification. Only a recorded update continuation with readable authority can pass the restart loop fence again. Ordinary restarts retain their loop fence. Orphans retain their lease, claim and latest-attempt requirements. When shutdown records a snapshot but leaves the attempt running, the orphan recovery owns the wake, even across deferred lease expiry. Verification MUST exclude all original attempt IDs. Recovery MUST recheck waits before each delivery. The graceful path uses the epoch/session ledger and a stable message id.
- A paired orphan MUST honor a stop or supersession already recorded for that attempt in the same shutdown snapshot, including first-upgrade snapshots. Each candidate MUST resolve its current session name by key and check task, latest attempt, prior delivery and waits after the previous asynchronous delivery.
- A notice MUST NOT hydrate input or consume the receipt of an independent successor. After lease expiry the daemon MUST revisit every deferred session's eligible snapshot, including non-callers and scheduled origins. A lease by itself MUST NOT mark a lost native task as reported. The final wake determines who reports it.
- Opening even an independent turn can revoke the previous approval caller. While a bound approval is pending, the daemon MUST keep independent pending input in its original snapshot with its exclusions and MUST delay native-task wakes. Only the separate queue may be released after the wait ends. A later boot MUST revisit explicitly deferred queues under the original epoch, identity, task and delivery checks. Settlement does not grant the successor the prior caller's authority.
- Observing an approval for a running predecessor attempt MUST record a hold on that attempt, including on a first upgrade with no successor. Settlement during the lease MUST NOT make that attempt resumable. Until the observed approval settles or expires, later boots MUST protect that session key and agent from orphan recovery, ordinary restart notices and native-task wakes that would reclaim the caller. This protection survives a rename and applies even without a successor. It grants no permission to deliver a renamed queue or to transfer the caller. This approval hold applies only to approvals observed by the recorded cutoff. A fresh live approval still blocks queue delivery.
- Automatic delivery of a reserved queue uses the existing restart window of one hour from the original snapshot stop, inclusive. Reboot and approval settlement MUST NOT refresh that window. An expired ephemeral session, malformed exclusions or a queue out of the window at the dispatcher's first admission MUST NOT wake the session or acquire a delivery receipt. A queue that a task's after-task queue already accepted inside the window follows the dispatcher rule under Ordinary restart notices. Preserve the stored messages. If a held, replayable physical input cannot be distinguished from a successor because its IDs are missing, log the ambiguity and retain the input without delivery.
- One retry pass MUST reconcile eligible queues before pending notices and native tasks. A queue skipped for approval during this pass still precedes an ordinary notice if the approval settles during another publication. A deferred notice proven unsent MUST retain its stable ID for retry within its original restart window while the owner remains eligible. A possible send follows the ordinary notice reconciliation rules below. Revalidate ephemeral expiry before each publication, including native tasks.
- Only confirmed transport acceptance assigns the native-task report. The queue receipt and the lost events for that session’s still-open task IDs from before this boot MUST commit together. Tasks started in this boot remain independent. After a confirmed pre-send failure, an eligible lost task still receives its own wake. Isolate transport failures by session and reuse the same queue message ID. Polling starts at five seconds and backs off to a maximum interval of one minute while work remains.

- A confirmed turn MUST attribute open tasks by stable session key and matching agent. A rename during acknowledgement MUST NOT discard an eligible task. New publications still check the current name and expiry. An agent change MUST NOT transfer an earlier task report.
- After a transport ACK the daemon MUST journal the original owner, epoch and boot cutoff. The receipt, task events and removal of the pending ACK MUST commit together. A rollback MUST retry only that transaction, including on the next boot. If even the journal is unwritable the coordinator MUST retain the ACK in memory, log the loss of durability and suppress competing sends.
- An earlier pending ACK MUST take precedence over later receipts and standalone task attribution for the same session key. After repair, the worker MUST reconsider remaining task IDs with the later boot’s cutoff and remember any notice already accepted in that boot. An unrelated key MUST remain independent. An ordinary lease callback that leaves a pending ACK MUST rearm an idle repair worker without requiring another boot.
- Immediate and deferred passes MUST carry the original session key of each accepted orphan resume or notice. Display names MUST NOT determine task exclusions after publication. Reassigning a name during an ACK MUST NOT transfer the caller notice or suppress the new holder’s independent wake.
- Ordinary as well as paired restarts MUST exclude expired ephemeral sessions from orphan and native-task wakes. Each new polling cycle starts at five seconds.

### Ordinary restart notices

- While the same key and agent have an unconfirmed binding or ordinary orphan publication, a later caller notice MUST NOT bypass it after lease expiry. This holds while the earlier publication has no transport ACK (`update-recovery.test.ts` › `keeps one same-caller notice across expired leases (ack|withdraw)`). Not part of this contract: an earlier notice whose transport ACK arrived but whose confirmation write failed. A boot after lease expiry and before withdrawal can then send that caller a second notice. A completed unclaimed attempt may release its independent pending-only queue, never its original work. A proven refusal MUST release the pending row and binding together or leave both available for repair.
- Ordinary orphan publication MUST hold native tasks across boots until confirmation or withdrawal. Earlier withdrawn task IDs remain eligible for their own native wake and MUST NOT be attributed to a later ACK. A retained historical task may use the journaled owner after session pruning. This cannot authorize a new wake or transfer ownership.
- A dispatcher MUST check the live handle, original deferred queue deadline and cold start capacity before confirming a reserved input. The deadline applies at the dispatcher's first admission: expired deferred work MUST NOT hydrate there, even after a transport ACK. A restart queue that a running task's after-task queue accepted inside the window keeps that admission when the task releases it into the live runtime, even past the deadline; the release rechecks only the owner, the agent and the receipt (`session-dispatcher.test.ts` › `CodeRabbit 5875 releases … accepted it inside` and `CodeRabbit 5875 refuses … never accepted it`). The after-task queue lives only in the accepting daemon's memory. Not part of this contract: the after-task queue's release through a cold start, which has no separate test (the restart task report's own checks at a cold start are below, under Name owner). A transport receipt establishes acceptance, not provider execution.
- A reserved envelope MUST be confirmed by the consumer only after actual acquisition of a pool slot or admission to a queue owned by that session key and agent. A capacity probe is insufficient. Losing the slot race leaves the journal pending. Withdrawal during preflight releases the acquired slot. An independent broker ACK owns the original task cutoff even when the consumer later rejects expired work. Not part of this contract: a matching live runtime confirms during preparation, before model-broker preflight. A preflight refusal then leaves the reservation confirmed without delivering its input.
- A restored input held for a runtime credential keeps the deadline of its original wait, counted from when it was queued (four hours, `runtime/providers/credential-fallback`). No restart, plan, transport delay or task barrier resets it. The boot MUST drop holds already past it before it plans a snapshot's restart envelope and tell their origin chats. A pending-only queue left without deliverable input MUST NOT be published or receipted, so its lost tasks keep their own wake. The dispatcher MUST drop a hold that reached its deadline by the clock at the effective admission, immediately before it confirms the restart (not at an earlier preparation). A hold it confirmed short of the deadline MUST NOT be lost to its own immediate start, live or cold, including the cold-start admission and the held-review prune: that start judges it at the confirmation instant, for at most five minutes after it. That is the only way a hold can run past its deadline, by at most those five minutes and only for that start. An authenticated automatic review never uses that grace: it keeps its own deadline. A release after a task barrier (live or cold) and a new credential wait are new waits: they judge every held input by the clock, and a new wait clears that instant for every owner. When that leaves a pending-only restart turn with no input, whether at restore, admission, review prune, task release or a later credential-wait timer, the task report its receipt took MUST go back to the native wake, once per restart epoch and session key, including after a transport ACK and a redelivered envelope. The decision is durable per epoch and key: a turn emptied before its receipt is recorded first, and the later receipt then leaves the tasks open for native recovery instead of attributing them. An input the per-input receipt of `runtime/start-admission` records as taken by the provider in that epoch never expires, is never noticed and never gives the task report back on a later copy, even after a process restart; another input of the same epoch still resumes once. Only the provider's confirmation writes that receipt: an input handed to a turn the provider never confirmed is judged by the clock like any other hold. The returned wake carries the session key and agent it belongs to. Every publish attempt and the consumer recheck that identity, and a mismatch gives the report back to that key's native recovery. The claim is durable and comes before the wake. A wake refused on every attempt before any send gives the claim and that report back, so the next boot's native recovery or a redelivered envelope wakes the task. A wake that may have reached the stream keeps the claim and is not given back; its publisher may still retry it under the same message ID, so the stream can deduplicate it (a new delivery is never made). The release MUST recheck, right before it claims, that the name still belongs to the same unexpired session key and agent, and MUST hand back only that agent's report; otherwise it claims nothing. Every expired receipt gets its runtime event, and each person in a conversation counts as told only after a notice to that person was emitted: a bot's or automation's input never uses up that notice (`update-recovery.test.ts` › `keeps the native task wake when the restored queue held only expired credential holds (B26, …)` and `tells each person whose held request expired, whatever a bot in the same conversation did (B27, …)`; `session-dispatcher.test.ts` › `B25 applies the credential deadline (…)` and `B26 gives a restart's task report back once when every restored input expired (live|cold|afterTaskLive|afterTaskCold)`; `credential-wait-dispatcher.test.ts` › `drops a restored credential hold past its deadline when a held review prunes the stash before the first start (N1)` and `keeps a manual thread's first instruction through its confirmed restart start, then expires it by the clock in a new wait (B26)`). Not part of this contract: the orphan path, two notices to one person whose held inputs carry different sender identifiers (for example a contact id on one and only a sender id on another), a second expiry notice after another boot, a fresh copy of a restart envelope redelivered after its ordinary successors already ran (owned by the per-input receipt of `runtime/start-admission`), and a held input that waits behind a task inside an already live runtime's own queue (that queue never re-judged age before this change).
- Report give-back after a restart (each rule with its proof in CHECKS):
  - Pause: a credential wait a restart restored and an owner pause took keeps its deadline, its confirmed start and the restart it owes. The pause never expires it; its release judges it by the rule above: before the deadline it runs once; from the deadline on, unless a start confirmed before the deadline is within its five minutes, it never runs, the release consumes it, its origin is told once with the wait's own notice, and a restart left with nothing to run gives its report back. A released wait that waits for a credential again keeps the same deadline.
  - Admission: every input a restart restored counts at its cold admission, held or not. An expired hold restored next to an ordinary input drops alone; the ordinary input starts once. A valid hold and an ordinary input restored together start in one turn (B26.1). The final transfer and the first pull judge with the same confirmed-start grace, and a prune there that leaves the restart nothing to run gives its report back.
  - Ordinary restore: an ordinary input restored by a later restart keeps the earlier restarts it was restored for, so a later hold or expiry gives back the report each of them owes, never one a kept input still owes (B26.3).
  - Native recovery: a restart turn of an epoch decided empty before its receipt never hides that epoch's open tasks, whether the boot classified the session as woken by the restart or as acknowledged here. A second recovery in the epoch does not wake them again (B26.2).
  - Earlier epochs: a hold restored again keeps the earlier restart epochs that restored it. Whenever it expires and leaves no input (on its restore in transport, while the start waits for a slot, at the task barrier, in a credential wait, or after its stash resumed without a restart envelope), the current restart and each of those epochs gives its report back once; an epoch a surviving input restored for the same session (or one with no owner of its own) still carries keeps its report; a survivor restored for another session with the same epoch does not keep it. Already past its deadline at a later boot, the earlier epochs' reports reopen for that boot's native recovery, unless an epoch was already decided, is the current one, or another queued input (held or ordinary, or a part folded into a composed input) or an input of the session's current generation still waiting in a pause, or one already back in the booting process's memory (in its stash or its live queue, restored for that session, or in a start deferred behind a task: its restored inputs, or a released input kept as its prompt for the session and generation its release bound it to), or one the booting process is still handing over from the pause to its start, still owes it. The boot and the dispatcher apply that same rule (B26.3, correctness N2). An ordinary input a restart restored and whose start was then held for a credential keeps that restart as one it was restored for. An epoch whose turn the provider already took (any input of it in the per-input receipt) delivered its report and never gives it back, in a wait, at admission or at a later boot (B26.3, Codex review of c60927a).
  - A restart ACK records an accepted turn even after its session expires. An unversioned start is eligible for attribution only if the known session existed by the start time. A returned report MUST carry the current session generation. Never infer it from the time the loss was recorded.
  - Receipt acceptance transfers custody to the runtime. A stashed returned report MUST still resolve to its original generation and agent and the origin MUST still be unexpired when the queue takes it. Return the matching unadmitted claim if the binding disappears or the session expires. Invalidate a stale report before ordinary reassignment can retain or discard it, including on arrival and at shutdown. Only return a failed publication when every attempt is known not to have sent. A failed owner lookup after the claim and a failed outbox insert both count as unsent for that attempt only. Neither can clear an earlier uncertain send.
  - If returning an unadmitted report fails, persist a retry on the exact released claim before dropping the held copy. If neither write succeeds, the queue filter MUST fail without replacing the stash and shutdown MUST report snapshot failure. Retry pending returns before scanning open tasks, under the original ownership and time-window rules. A later admission cancels the retry. Never infer a failed return from a released claim alone.
  - Name owner: a returned report is checked against its origin again at the last points before it joins a live queue, a start already under way for the name, or a cold runtime. The origin must still be the unexpired owner of the name, and a live runtime under the name must be the origin's (key and agent); otherwise the report goes back to the origin (B29). A restart wake that follows its session to the session's current name after a rename keeps its destination agent, and only when that agent is the persisted session's; a wake that names no destination agent, or another agent, starts nothing and keeps its stored queue. A returned report never waits in the per-name debounce buffer: it goes straight to that check, so neither the timer nor a shutdown snapshot can carry it to another owner of the name (B29, Codex review of c60927a).
  - Claim: giving a report back deletes only a claim the same key made for that epoch with exactly those tasks and that was not yet admitted by its origin; once the wake is admitted, a later copy of it undoes nothing (security N1). The origin check only reads. The claim is marked delivered, and only the claim with exactly the wake's tasks, once the wake is in the origin's own queue: its live queue, its runtime taking it from a stash (including a stash of a start under way), or its cold start's runtime registering with it. A failure before that (a write, a launch) leaves the claim returnable, so a refused retry gives the report back; after it, a later copy undoes nothing, even before the provider consumes the wake (security N1 and N2 of c60927a, Codex addendum). A stashed atom restored for a session that no longer owns its name is snapshotted under that session's current name while it is unexpired with the same agent, never under the new owner of the name. A start built from a stash (a capacity-blocked restart, a transport restart after its backoff) takes its envelope only from the current owner's inputs and leaves another owner's in the stash, and when it fails before its runtime registers, its one retry belongs to the current owner's first input, with no new arrival; a name that had no session when a transport restart began gives the inputs accepted for the name to its first owner.
- Ordinary, orphan and paired envelopes MUST retain the original session key and agent through asynchronous routing, queue handoff and launch. Refuse an in-progress start without a proven owner. Never expose prepared messages in a name-only buffer. Revalidate before writing metadata and before provider start. A reused name MUST NOT receive the former owner's input.
- Failure to reserve an ordinary orphan before sending MUST produce a failed claim with no publication.
- An ordinary orphan claim MUST retain a witnessed transport ACK or confirmed consumer admission even when the publisher throws and an earlier receipt or a write failure delays settlement. Task attribution MUST wait for the ordered receipt transaction.

- Before the first orphan publication, bind a known caller to its session key and agent. Immediately before each orphan claim and each caller notice, including after a lease or approval wait, the daemon MUST resolve the current name by key and verify the same agent and an unexpired session. An earlier send may have allowed another session to take the prior name. A live renamed caller MUST still receive its eligible notice exactly once, with or without a snapshot. Prior delivery, the original one-hour window and approval holds still apply. A renamed caller receives a standalone notice at its live address. Neither the old queue nor the old turn authority follows the rename.
- Before each ordinary active snapshot submission, recheck the unexpired session by key, its name and its agent. A previous publication may have yielded. Skip a stale address. Expiry after submission does not invalidate an accepted receipt or change its task cutoff.
- Before submitting an ordinary snapshot or a caller notice (including a caller without a snapshot) while an orphan lease is live, the daemon MUST bind the newest observed leased attempt of the same session and agent to the original restart epoch in the reservation transaction. Lease expiry or another boot MUST NOT cause a second submission for that attempt. A proven refusal before the first send releases the binding for ordinary eligible recovery.
- A pending binding MUST NOT count as delivery or complete a claim. After the original boot is fenced and the attempt lease expires, a committed receipt permits an applied claim with `restart_event_delivered`. Withdrawal instead requires a failed claim with `restart_publication_withdrawn` and `delivered=false`. Both results identify the publication epoch. Recording an outcome after the one-hour window grants no authority to resume. An independent native wake cannot confirm a turn.
- Persist the settlement run, candidate, claim, terminal result and run completion in one transaction per bound attempt. Failure before commit MUST leave the original confirmed or withdrawn outcome eligible for accounting on a later pass or boot, without another transport or task action.
- An observed approval may outlive the lease. The completed `update_held` decision with action `none` cannot count as delivery. After release, process the independent deferred queue first. The ordinary snapshot may then proceed without binding that already held attempt. Recheck owner, expiry and approval and keep in-flight claims and existing bindings fenced.
- An ordinary transport ACK MUST use the same journal and atomic receipt and task attribution as an update ACK. Each acceptance retains its own agent, epoch and boot cutoff across any number of subsequent restarts. The worker MUST commit in insertion order per key even if wall time moves backwards.
- On an ordinary restart, a snapshot alone no longer suppresses a native lost-task wake. A confirmed event covers its owner's eligible tasks. A proven pre-send refusal permits a separate wake. Every ordinary restart publication to an identified owner and every deferred update queue MUST be reserved durably before submission. If publication may have succeeded, the daemon MUST leave tasks open and withhold a competing wake across retries and subsequent boots. The native task rule remains independent of a completed dedicated assignment, which MUST NOT resume.

- An ACK or dispatcher admission of the reserved publication MUST confirm its reservation. Check epoch, session key, live address and agent at admission. Use the original task cutoff even when confirmation precedes the publish error, arrives in a later boot or waits behind an earlier receipt. Reconciliation MUST NOT resubmit an uncertain publication or infer success from elapsed time.
- After one hour from reservation, the worker may withdraw a still unconfirmed publication only by atomically preventing future admission. If confirmation wins, commit the receipt and task reports. If withdrawal wins, reject a late envelope and ACK and allow one native wake for eligible open tasks. Retain the original task window across boots until those tasks are accounted for, including after a refused wake. A wake refused by the transport for a withdrawn publication with open tasks retries in the same worker under the same message ID (`update-recovery.test.ts` › `CodeRabbit 5843 retries a refused native wake for a withdrawn publication in the same worker`). Not part of this contract: whether that publish error proved the send absent. Inside one worker the retry keeps the same message ID. A later boot retries under an ID that carries its own epoch, so broker deduplication covers only the retries inside one worker. Existing ownership, expiry and approval checks still apply.
- A deferred queue MAY retry a proven pre-send refusal using the original ID. After any possible send the worker MUST poll for confirmation without resubmitting, even across boots and beyond the broker deduplication window. Withdrawal MUST retire automatic delivery without deleting the saved messages or exclusions. A transport error after a send remains uncertain even if a refresh exhausts the budget. That timeout retains its typed contract, message ID and repeatability.

Suppressing continuation MUST NOT suppress the restart notice. A `skip` decision (`unsafe_snapshot`, `missing_snapshot`, `ineligible_snapshot`, `resume_loop`, or an `authority_*` fence) MUST still deliver one notice-only session input, marked `_daemonRestartResume.noticeOnly`, that carries the restart reason, says why the interrupted work was not resumed, and tells the agent not to continue or repeat that work on its own. The dispatcher MUST NOT hydrate a snapshot's persisted pending work into a notice-only input. A dedicated task session whose task is no longer active receives neither a resume nor a notice. A caller whose own interrupted attempt is still waiting for the previous boot's lease to expire gets its notice only after the orphaned-turn pass, and only if that pass delivered nothing to it. The notice also lists the sessions that resume on their own.

### Provider reconciliation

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
- A failed publish completes the claim as `failed` and is not retried. Record an unconfirmed send as `publish_uncertain` without counting it as a resume. Before publishing, the sweep reserves the session in the restart ledger unless the independent queue owns that receipt. An orphan reservation prevents duplicate recovery but does not confirm transport acceptance. The transport uses a single ID per physical attempt for its bounded ACK retries. An unknown ACK MUST leave the task open and suppress competing fallback in that pass. For paired updates a later boot may reconcile an open task independently. An ordinary orphan keeps its journaled wait across boots. Neither path may retry the claimed orphan.
- A non-timeout error, expired budget or failed infrastructure refresh after a send MUST preserve uncertainty until an ACK confirms acceptance. Only proven pre-send failures permit an immediate native fallback. When a failed orphan resume owns the epoch reservation, both `orphan_unsent` and `orphan_unknown` MUST retain the original snapshot and independent successors for reconciliation without automatic rehydration in that epoch. A separately claimed notice leaves the queue receipt available.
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

## Accepted work across task and credential waits

Confirm cold admission only with the runtime slot acquired or on an identified queue. Keep untransferred items in order when an after-task release meets an unfinished start. Retry once the competing start releases its slot. A restart selector must leave an unrelated deferred bootstrap for the next interactive prompt.

Capture live state only for the handle's bound, unexpired session key and agent. A failed start must verify the binding and its handle again before writing a credential hold. Recheck that owner across credential probes. Only eligible messages may be consumed or expired. Preserve messages held for other owners of a recycled name.
