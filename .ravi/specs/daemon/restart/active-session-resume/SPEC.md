---
id: daemon/restart/active-session-resume
title: Restart Active Session Resume
kind: feature
domain: daemon
capability: restart
capabilities:
  - restart
  - runtime-context
  - session-continuity
tags:
  - daemon
  - restart
  - sessions
  - continuity
applies_to:
  - src/cli/commands/daemon.ts
  - src/runtime/session-dispatcher.ts
  - src/runtime/session-launcher.ts
  - src/runtime/host-event-loop.ts
  - src/runtime/live-state.ts
  - src/db.ts
  - src/session-trace
owners:
  - dev
status: draft
normative: true
---

# Restart Active Session Resume

## Intent

When Ravi restarts, every session that was doing user-visible work shortly before the stop should receive a durable system event saying Ravi restarted so the agent can continue from where it left off.

The event is a continuity trigger, not a chat notification blast. It should resume interrupted work without waking old or idle sessions.

## Terms

- **Restart epoch**: one daemon lifecycle boundary, identified by a stable restart id, boot id, or persisted restart marker.
- **Restart resume event**: a system prompt delivered to an affected session after daemon boot, for example `[System] Daemon reiniciou (<reason>). Continue de onde parou.`
- **Runtime-active session**: a session whose runtime state was not idle when the daemon stopped, or whose dispatcher had undelivered work.
- **Recent stopped session**: a runtime-active session whose last runtime activity or stop snapshot is less than the restart resume window old.
- **Restart resume window**: 1 hour. Sessions older than this MUST NOT be automatically resumed.

## Eligibility

A session MUST be eligible for restart resume only when all of the following are true:

- It had runtime activity inside the restart resume window: `last_activity_at >= restart_started_at - 1h`, or an equivalent monotonic snapshot captured before shutdown.
- It was not idle at the stop boundary, or it had undelivered work. Non-idle includes thinking, streaming, compacting, awaiting approval, blocked on tool/user input, pending start, queued prompt, active turn, pending abort, or pending delivery barrier.
- It is not deleted, expired, or explicitly disabled for runtime delivery.
- It has not already received the restart resume event for the same restart epoch.

A session MUST NOT be eligible when all of the following are true:

- Its latest known live activity was `idle`.
- It had no pending messages, pending starts, active turn, pending abort, active tool, approval request, or delivery barrier.
- Its latest activity was older than 1 hour before restart.

## Event Contract

- Daemon boot MUST emit a restart resume event to every eligible session. On a paired forward update the narrower eligibility rules in `daemon/restart/crash-recovery` apply. A planned skip MUST NOT be counted as delivery or suppress the separate lost-background-task check.
- The event MUST be delivered as a session input, not as a direct channel output.
- The event MUST be persisted in session history/trace like other system commands.
- The event MUST include restart reason/message when available.
- The event MUST include restart epoch metadata so delivery is idempotent.
- The event MUST tell the agent to continue prior work, not ask the user to restate the task.
- The event MUST NOT override the session output target. Normal session output resolution still applies.
- A login / not-logged-in stub produced by the wrong or unauthenticated provider MUST NOT be persisted as assistant transcript and MUST NOT be delivered to `lastChannel` or the session chat binding.
- The event MUST NOT be emitted to sessions whose last eligible activity is older than 1 hour.

## Idempotency

- Ravi MUST record restart resume delivery per `(restart_epoch, session_key)`.
- The delivery record MUST reflect what was actually published: `resume` for a continue/pending-only resume, `notice` for a restart notice whose resume was fenced by `daemon/restart/crash-recovery`. A skipped session or a failed publication MUST NOT be recorded as delivered.
- Re-running boot hooks for the same restart epoch MUST NOT duplicate resume events.
- Check the live name, agent and session expiry immediately before each snapshot submission. Only a proven pre-send refusal permits a new submission within the original restart window. The reservation for an ordinary snapshot or caller notice binds the matching leased orphan by attempt ID across restart epochs, including a caller without a snapshot. A completed approval hold with no publication leaves the independent queue eligible after release. Pending acceptance blocks a competing submission and cannot establish delivery. Reconcile its ACK or dispatcher admission without resubmitting.
- If the daemon restarts again, the new restart epoch MAY emit a new event only for sessions still eligible under the new 1h window.

## Stop Snapshot Requirements

The host MUST bind the session key, creation time and persisted agent at launch, separately from the actual executor. A missing agent in configuration can leave a session running on its default executor. If the persisted identity and that fallback are unchanged, the handle remains eligible. A missing binding, deleted owner or different generation MUST exclude the handle before aggregation. Record only the reason and queue count in the diagnostic. An agent change MUST NOT carry over the old turn, caller, context or authority. A recycled name MUST NOT inherit its source, caller, pending work or continuation. After a rename within the same generation, only independently bound, movable inputs may follow the original key. Only the handle registered under the current name may supply live turn metadata.

Live retirement and restart capture MUST use the same rule on agent change. A key and generation identify the session. They grant no authority to transfer an input. Never transfer the old turn, caller context, approvals, notes or reply target. An input already handed off, replayed or committed MUST NOT run again. Classify folded parts independently within an unattempted group. Retain a proven unsent preparation even if its client ID has already been allocated.

The snapshot, restart destination and publication reservation MUST name the persisted session agent. A fallback executor identifies the running handle only. The host MUST compare restored queue targets with the persisted agent and revalidate the separate executor binding before publication and on consumption. Routing a wake to an unavailable agent MUST NOT authorize a new fallback launch. A change of default executor while that agent is absent still requires retention.

The queue belongs to the persisted agent and executor at launch. Check that binding on live retirement, before building or pulling a stash, when saving it, before publishing a restart event and again on restore. If the executor changes after publication, consume the wake without replaying the previous turn or storing its envelope during a pause. Reverting configuration MUST NOT reopen an epoch already retained. A change of agent MUST leave only a local, non-executable record for each unsent input under its original owner. This applies even to a previously admitted task. Neither a pause release, a second boot nor a matching new admission may promote the old record. A new request goes through ordinary authorization with its own receipt, even when its text is identical.

Every host that copies queued work after a provider change, event-loop closure or provider recovery MUST preserve the launch binding on the carrier and each part. Recovery notices follow the same binding and never count as a sender's request. A late delivery to a free former name cannot retire the original handle.

When a paused boot or an already published wake transfers these inputs, store each pending ID and its launch binding separately from the transport envelope. Check that binding inside the claim transaction and again before delivery. On change, convert the same receipt into one non-executable record and notify the original owner once. Releasing again, restarting or reverting configuration MUST NOT make it runnable. With a stable binding, deliver each owed input once. These checks cover work transferred from a runtime queue or snapshot. An ordinary intake paused before a launch has no launch binding.

Keep the pending ID, original session key, creation time, owner and request text without the runtime preamble. Store each receipt once with a content-free local inbox notice for the original owner. On write failure the live owner MUST keep the queue. During shutdown preserve the minimal records in private local storage, finish unrelated snapshots and surface the error. At boot commit each record and notice before removing its recovery copy. Recovery MUST NOT invoke a launcher. Report failure of both stores as a loss of durability.

Before or during shutdown, Ravi SHOULD persist a best-effort runtime activity snapshot for live sessions. The snapshot SHOULD include:

- session key and canonical session name.
- agent id and provider id. Resume MUST carry that snapshot provider as a
  last-used hint on `_daemonRestartResume.runtimeProvider`, not as a launch
  override that would clear a compatible stored provider session.
- runtime activity (`idle`, `thinking`, `streaming`, `compacting`, `awaiting_approval`, `blocked`, or equivalent).
- `turnActive`, pending message count, pending start state, pending abort state, active tool state, approval wait state, and delivery barrier state.
- `last_activity_at` and `stopped_at`.
- restart reason/message when known.

A host-authorized capacity retry waiting after a failed physical attempt MUST
survive as pending-only work for the exact original input cohort. Its snapshot
MUST preserve the spent retry count, first-failure timestamp, and absolute
`notBefore` deadline (including the upstream Retry-After floor). A carried budget
without a current scheduling authorization MUST NOT revive a terminal attempt.
After boot, the runtime MUST wait only the remaining delay and enforce the
original elapsed budget before provider handoff, including preparation time.
Expired work MUST report capacity exhaustion without another provider call.
Abort, supersession, effects, or mismatched cohort identity invalidate the live
checkpoint; unrelated queued successors keep their own order and authority.
Once that snapshot write succeeds, daemon shutdown MUST leave the saved logical
channel request open for its resumed attempt. Only acknowledge the handle that
contributed the complete scheduled cohort, including after a rename. A different
handle under the current name MUST NOT receive this acknowledgment, even if it
shares the same key. This handoff exception MUST NOT
apply to explicit abort/supersession or to an unsaved retry; its retiring runtime
must detach the saved binding before asynchronous credential cleanup can fail.

If graceful shutdown does not capture a snapshot, daemon boot MAY reconstruct eligibility from durable session trace/live-state rows, but MUST still enforce the 1h window and idempotency.

## Runtime Behavior

- The restart resume event SHOULD enter the same dispatcher path as other system inputs.
- If the session has pending user messages, the resume event MUST NOT clear or reorder them.
- If the previous provider turn was interrupted by daemon stop, the next turn SHOULD preserve pending prompt atoms and durable history according to `runtime/session-continuity`.
- If the session was awaiting user approval, Ravi SHOULD resume with enough context for the agent to re-ask or continue safely; it MUST NOT auto-approve.
- If workspace or tool side effects are ambiguous, the agent SHOULD explain the resumed state briefly before continuing.

## Acceptance Criteria

- Restart while a session is actively working emits one restart resume event to that session after boot.
- Restart while several sessions are actively working emits one restart resume event to each eligible session.
- Restart while a session is idle emits no resume event to that session.
- Restart after a session stopped more than 1 hour ago emits no resume event to that session.
- Reboot hook replay for the same restart epoch does not duplicate events.
- An active session whose resume is fenced by crash recovery receives one restart notice instead of a resume, and its delivery record says `notice`.
- The caller-session restart notice from `daemon/restart/context-preservation` continues to work; this feature adds fan-out resume for other active sessions.


### Terminal automation children

A closed automation execution has no right to resume. Resolve ownership by the canonical child session key and execution ID. A display name may be reassigned. Exclude terminal producer work from the restart snapshot and recheck persisted snapshots before publishing a wake. Recheck admission after asynchronous planning, pool waits, task release, credential recovery and immediately before provider start and live handoff. A stale wake or completion cannot create a session after retention or take over another owner's queue. Do not infer permission from a successful publication.

A visible conversation can continue independently of its original run. Keep admitted contact inputs individually. When there is no active human turn, resume only those pending inputs without inheriting the closed producer's authority. Ordinary sessions and open producers retain the existing task, pause, replay and capacity rules. No transport-specific exception.

The same checks apply to snapshots created before this policy, even if they omit the run binding and resume mode. Retain the recorded pending inputs for inspection. A closed visible run allows contact continuation only. Job outcomes, background notifications and agent replies cannot wake it, including those requested during a subsequent human turn while the execution row exists. A job keeps that binding after pruning even if a queued notification lacks the execution ID. A new job started in the surviving conversation after pruning is independent. Record rejected intake and restoration with the key, execution identity when available, stage and reason, excluding message content. Automation cleanup must spare a currently active human turn. A previous human turn does not keep an idle runtime alive. Explicit abort remains independent.

A native task may wake a session after restart only if its matching start explicitly records an unrestricted turn and a resolved origin. Evaluate that registration after selecting the latest matching start, including when returning a report. Never search backwards for a more permissive turn. Missing authority, including on pre-upgrade records, prevents a new turn even when the task still matches the same owner and execution. Keep the status local and exclude its text from eligible groups.

A native background task fixes its origin when the provider reports its start: the session key, the persisted owner (never a fallback executor) and the automation execution on that key, or none. Its outcome wake, live or at boot, names that origin. Admission checks the origin's key separately from the destination: the outcome is refused when that execution was pruned or replaced, and an origin without execution is refused once an execution exists on its key. A task started in the surviving conversation after pruning is independent. Lost-task reports split by origin, one wake per execution. Publication and boot recovery address the persisted owner. The publisher checks the destination's name, key and owner each time it is called, once per delivery attempt; a resend inside the transport during one attempt is not rechecked, and the dispatcher checks the origin again before the turn. A publication to a name that changed owner is refused before any send and not retried. An outcome addressed to a session without a name is refused, by the publisher and by the dispatcher: nothing is launched and the session's agent is left as it is. Boot recovery skips a session without a name. At boot, a task whose session now belongs to another owner is skipped and stays open, as before: it reaches no one else, and a later boot within the window can still report it to its owner if the session returns to that owner. A restart turn's task report given back because every restored input expired is split the same way: each task takes the origin its start recorded, one release and one wake per origin, each delivered or given back on its own. An origin that could not be read at the start, a start whose retained origin was dropped before its notification, and a reported task whose start is no longer on record are unread and refused, live and after a restart. A recorded start that predates execution tracking retains its previous execution check. Only an authenticated receipt can carry a native wake through intake. A notification without a registration on its owning reader is ignored. A terminal patch retains the registered origin until the outcome is emitted, even when a richer notification arrives later.

If a visible producer closes after capture, a stored contact for the same execution may still drain independently, even when the producer wake is in transit. Restore only eligible contact atoms and discard the producer's continuation and authority. Task inheritance by the dispatcher retains the task binding without changing the caller for this admission check. Ignore producer claims of inheritance. Return consumed notes on app-hook rejection, release a stale launch's own live state, and hand stashed contacts to a successor after releasing its reservation.

When a mixed restart loses its producer during planning, await admission of the surviving contact before acknowledging the wake. Replan with the same session key and restart epoch. A task wait rechecks its own deferred inputs at release and again after planning. Preserve the eligible contact's pending ID and discard the producer's plan, continuation and identity.

Once a contact successor owns the queue, a failed start must leave the saved contact ahead of later arrivals. Propagate the admission error to the existing retry owner. A capacity retry or transport redelivery must reuse the pending IDs without duplicating queued messages.

For an ordinary contact restored in a visible automation session, scope handoff to the session key, restart epoch and pending ID. Record it on the snapshot only at the final adapter pull, after all asynchronous preparation and vetoes. A reservation, stash or failed launch cannot consume it. Redelivery after another turn drained the contact must skip the consumed atom while leaving fresh inputs eligible. An independent capture in a different epoch remains independent. A paused or recaptured outstanding atom keeps its original receipt and ID. If the claim fails, release the prepared prompt transform and mark the input for pre-yield recovery before propagating failure. Preserve the attempt for finalization even when the provider cannot reconcile. Commit the transform only after the claim succeeds.

On pause release, validate the host receipt against the original snapshot before admitting an inherited contact through normal dispatcher intake. For a folded cohort, verify each pending ID against its own original part. Require the same session key, epoch, pending ID, contact and task binding, and the recorded execution when present. External inheritance claims remain ineligible. Bypass debounce for a released receipt. A terminal refusal keeps the held row recorded without claiming delivery. Acceptance transfers queue ownership. Only adapter pull consumes the original receipt.

If a pause takes effect between publication and intake of a visible restart wake, reconcile the matching durable snapshot before recording the wake receipt. Reuse the same per-session, per-epoch transfer as a pause before publication. A notice-only wake, a different key or a different execution cannot transfer the snapshot. A paused automation wake must match its destination agent. Its retry pointer must preserve the destination and excluded pending IDs across process restarts. Narrowing a wake to pending inputs must retain the published routing and cohort limits. A failed transfer must leave the wake retryable. If the snapshot transfer fails before commit, retain the delivery for a snapshot retry even for SQLite capacity or I/O errors. Acknowledge only after transfer commits. Do not report a terminal turn failure for the pending transfer. If a pause intervenes during runtime preparation, release the unstarted session and propagate the transfer failure while retaining separately queued inputs. Other dispatch failures, including capacity failures outside the snapshot transfer, keep their existing policy.

A person can also continue a visible conversation without a restart. When the dispatcher assigns an inherited task, preserve that host binding across a pause during planning or while the input is queued. Keep this binding on the in-memory copy appended to an existing session. Validate the same key, visible execution, contact and task on release. Transport admission alone cannot attest inheritance. Ignore serialized claims even on already admitted inputs. Reuse the original pending ID, or the transport receipt when planning paused before queue allocation. A second release and redelivery of the same transport receipt must not restart the contact or producer. A missing agent on contact release is a terminal refusal. A release that loses its execution during planning must also be recorded as refused. Record the refusal reason without message content. Keep a human skip-turn note separate from a buffered automation notice until an eligible turn takes it.

When a plain producer closes during admission and a contact successor throws before starting, the pool reclaimer owns retry of that contact queue. Recheck the execution, session key, pause, current owner and capacity before retry. Transfer only eligible contacts. A drained or replaced queue cancels the retry. When a producer closes during model replacement, release its slot to waiters and replan eligible contacts independently.

A successor that returns without taking ownership of the contact queue must leave it eligible for pool reclamation, including when the launcher handled its own failure. A transport retry still owns a thrown restart failure.

A current contact with a dispatcher-inherited task remains human for cleanup and capture. An explicitly assigned task does not qualify. Closing a visible automation after capture must preserve the ordinary recovery decision for its interrupted active human turn, even without a pending input. Require the same session and recorded execution. The producer's own queued work remains ineligible.

### Releasing paused contacts across an upgrade

For an ordinary contact with an inherited task, the host records the execution in the nullable `work_pause_inputs.inherited_run_id` column at admission to the pause queue. It records this evidence only for the same session key. Never infer or backfill the execution from serialized prompt fields. A restored contact uses its original verified snapshot receipt.

When a closed execution has an older paused contact claiming inheritance without either proof, retain its payload as `recorded` and log the refusal. This also applies if the execution closes while the release waits in the session lane or during route planning. Keep the origin of an admitted release through the final admission decision solely to report refusal. It grants no task binding. Do not report acceptance or start a turn on refusal. Recheck the binding before and after slot reservation. A released contact whose execution disappears during reservation is also recorded as refused. Capacity exhaustion leaves the contact waiting for another attempt under the original ID.

Revalidate the original snapshot's execution, when present, through launch and in the final handoff transaction. A stale launch must release its resources before reporting refusal. If the transaction fails, restore the previous client IDs so a pause during cleanup can release an unattempted input. Keep independent held notes out of run-bound job outcomes even while the producer is open. The next eligible turn receives them once.

A failed restart claim also preserves any scheduled capacity retry, including its previous client ID, time floor and spent budget. Clear the time floor only at successful handoff. Keep ordinary held command metadata with its text for the next eligible turn trace without transferring the note's authority or duplicating its history.

A failed trace preparation restores the same client identity and capacity schedule as a failed claim. If the receipt becomes unavailable during preparation, cancel that attempt as a stale restart input and prepare any remaining eligible messages again. Commit the contact claim and bound note transfer together before recording their history. Independent held commands appear in the turn trace and remain attributed only to the note in history.

### Ownership at recovery boundaries

- Rejecting a producer MUST preserve other owners' inputs under a shared session name, including during successor selection and retry.
- Commit restored bootstrap yield receipts with held input claims, contact claims and bound notes. Set in-memory completion only after the transaction succeeds.
- Reject a contradictory publication before redirection, including for ordinary sessions. Log only the reason, request delayed redelivery and leave the original snapshot untouched. Never infer a destination by dropping conflicting fields. An open headless run can transfer its own requests only under its recorded execution ID. Keep that ID at pause release.
- The first transfer or retry without a verifiable destination or execution MUST retain the transfer pointer and leave the transport unacknowledged until reconciliation. A committed snapshot claim settles repeated deliveries without another transfer.
- Reconcile each failed transfer independently, including on boot after publication. Missing snapshot evidence, transient storage errors and a destination mismatch alone do not authorize ACK. Keep the original scope and pending IDs. Renew only a bounded set of live transport handles per group. A released handle remains unacknowledged.
- If the original session was deleted or replaced, or its recorded execution no longer exists, commit a non-executable refusal for that exact epoch, key, owner and exclusion list before retiring the retry and acknowledging delivery. Preserve the snapshot and its bindings. A proven agent change must retain eligible unattempted requests privately without delegating them to the new agent. A failed retention or refusal write must roll back and keep the retry pending. Repeated deliveries and recovered pointers must respect the same receipt.
- A human continuation captured after visible closure has no recorded execution ID. If pruning occurs between publication and paused intake, verify the surviving session key, generation and destination before claiming the snapshot. Transfer only eligible contacts with their original pending IDs, exclusions and task bindings. Commit the transfer before ACK. Release and replay must deliver each contact once without resuming the producer. Keep unverifiable ownership pending.
- Verify a published execution ID against the durable snapshot on first paused intake and on every retry, even when a live row matches. Preserve that ID through redirection, storage failure and boot. A scope-only pointer or a claim or refusal belonging to another execution cannot settle a bound delivery. A matching snapshot and a pruned execution require the same committed refusal as a later retry. Missing or conflicting execution evidence must keep the original delivery pending without ACK or transfer. When the original evidence returns, resume normal transfer under the same session generation and execution checks.
- Store execution-bound pointers apart from agent-scoped and two-field records. A rollback to a reader that cannot verify contact receipts requires draining or reconciling pending scoped transfers and paused contacts with the compatible runtime first. Never downgrade against unresolved rows or strip their evidence.
