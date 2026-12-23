# Restart Active Session Resume / CHECKS

## Regression Scenarios

- Active turn: start a long-running session turn, restart daemon, expect exactly one restart resume event after boot.
- Multi-session fan-out: keep two sessions non-idle, restart daemon, expect each receives exactly one event.
- Idle exclusion: leave a session idle with no pending work, restart daemon, expect no event.
- Stale exclusion: simulate a non-idle stop snapshot older than 1 hour, restart daemon, expect no event.
- Pending queue: queue a user message behind an active turn, restart daemon, expect the queued user message remains pending and the resume event does not reorder or clear it.
- Capacity backoff: snapshot a failed physical attempt while its separately authorized retry waits; the exact cohort survives as `pending_only`, with unchanged retries/startedAt and absolute notBefore. Restore midway through Retry-After and wait only its remainder. Expiration before handoff emits capacity exhaustion without a provider request. Generic terminal states, stale checkpoints, abort/supersession and effect markers never regain replay permission.
- Channel handoff: snapshot a retry with a live channel binding, shut down, restore, and complete against that same binding. The shutdown must not mark it interrupted, including if unused broker lease cleanup fails. Explicit cancellation still closes it exactly once.
- Awaiting approval: restart while awaiting user approval, expect resume without auto-approval.
- Idempotency: rerun boot resume hook for same restart epoch, expect no duplicate session event.
- Fenced resume: restart while a session's current turn is unsafe to replay (tool started or output emitted) with no durable successors, expect one restart notice with the restart reason, no "Continue de onde parou", and a delivery record with kind `notice`.
- Failed publish: when publishing the restart event fails, expect no delivery record for that session.
- First boot: start the daemon on an empty state dir (no `restart-reason.txt`, no main session), expect no restart event, no session created and the log line `First boot: no restart reason`. With an existing main session and no reason file, expect the synthesized `supervised_restart` notice as before.
- State dir: with `RAVI_STATE_DIR` set, expect `restart-reason.txt` only there (daemon stop, `ravi daemon restart` and the detached worker), never under `$HOME/.ravi`.
- Caller preservation: session that invoked `ravi daemon restart` still receives its restart notice according to `daemon/restart/context-preservation`.

## Suggested Tests

- `bun test src/cli/commands/daemon.test.ts`
- `bun test src/runtime/session-dispatcher.test.ts`
- `bun test src/runtime/session-trace.test.ts`
- A focused future test for restart resume eligibility and idempotency.

## Hard Requirements

- No direct channel send is used for fan-out resume.
- The 1h window is enforced before event persistence.
- Idle sessions are not woken.
- Duplicate `(restart_epoch, session_key)` delivery is impossible.
- A delivery record MUST exist only for an event that was published, and MUST say `resume` or `notice` accordingly.
- Resume MUST select last-used / snapshot provider when no explicit override is present.
- Resume MUST NOT treat the snapshot provider as a launch override that clears a compatible stored id.
- A `/login` or `Not logged in` stub MUST NOT persist on `main` or emit to WhatsApp/Slack via `lastChannel`.


### Terminal automation children

- In src/cron/closed-run-turn-gate.test.ts, 17 closed sessions holding 32 job notices plus nine closed sessions holding original prompts produce zero snapshots. Adding an open trigger preserves one eligible session and one start.
- Close after capture and after publication independently. Neither a stored snapshot nor an in-transit wake may start another turn. Suspend broker planning through closure. Compare task.done release and credential availability before and after close against open controls.
- A contact in a visible conversation starts normally. A second contact queued during start survives a snapshot alongside an obsolete automation message. Only the contact reaches the replacement dispatcher.
- Close during asynchronous live trace preparation. The generator must return without yielding, seal the unused attempt, and still deliver in the open control.
- Write legacy queued snapshots directly after closure with 41 unique pending IDs already queued by close, no binding and no explicit mode. Read all 26 snapshots. Assert zero publications, zero starts for in-flight continue wakes and all 32 job outcomes and nine original cron prompts injected past intake. Preserve all pending IDs and admit a matching open control.
- In src/runtime/delivery-queue.test.ts, repeat closure inside trace preparation for unbound job and cron atoms with matching open controls. In the cron suite compare cleanup during and after an active human turn.
- Close a visible run with mixed inputs before publication and in transit. Only the stored contact may start, under its own identity. Exercise a real dispatcher with a simulated inherited task and a forged intake marker, a close inside app hooks with a held note, and a contact arriving during reservation. In the launcher check live state ownership before returning to idle.
- In the mixed restart tests in src/cron/closed-run-turn-gate.test.ts, close the producer inside broker planning. Drive the subscription with a simulated transport. Assert contact admission precedes ACK, then redeliver while only a pending slot is known. Require NAK until the destination is verifiable. Commit the handoff, release the slot and require ACK on retry. Expect one contact pending ID and one start, without producer content or identity.
- Close during reservation, add a new contact and fail the successor before handoff. Verify ordinary failure gives the transport a negative acknowledgement and capacity refusal uses its internal retry. Both must preserve the two IDs in order and release the reservation.
- Admit a mixed pending-only wake behind an active task. Close before release or during release planning. Only the contact may start, even after a second release.
- Fail a contact successor before admission. After NAK, dispatch a second contact through the subscription, pull both IDs in order with the runtime generator and finish the turn. Redeliver the original transport envelope. Require ACK and no remaining input or extra launch. Restore the same ID in another epoch as a positive control.
- Distinguish immediate capacity retry from a saved refusal. With no immediate retries, confirm the refusal only after retention and run two resume passes. Require one successful recovery and stable queue order.
- Close an ordinary job with a contact arriving during reservation. Fail the successor through ordinary error and capacity refusal. Redeliver the obsolete job and drive two pool sweeps without new input. Require one independent contact start with the same ID and none under a reused name.
- Close inside model replacement. Verify admission of the contact before ACK. Without a contact, give the released slot to a pre-existing synthetic waiter exactly once.

- Pause or recapture a restored contact before adapter pull, complete delivery, then repeat the original wake. Require one handoff under the original ID. Abort a receipt update and require transform release without commit.
- Return from the successor without installing a consumer for both ordinary and restart producers. Drive two reclamation passes and verify one independent retry.
- Compare inherited and explicit tasks during cleanup and capture. Close between capture and delivery of an interrupted turn with no pending input and compare human and producer outcomes.
- Pause before publication, in transit or after restoration of a contact with an inherited task. Close the producer after capture. Drain through dispatcher intake, pull the original ID and binding once, complete the turn and repeat both drain and transport delivery. Verify no producer work, duplicate launch or pending copy.
- Change both task fields during release. Require a recorded refusal without handoff, second attempt or producer restart. Reject explicit tasks and external inheritance claims even with a serialized receipt field.
- With no restart, close a visible producer and pause an ordinary inherited contact during planning and from the live queue. Release through the subscription's dispatch lane. Pull once under the original ID and binding. Complete, release again and redeliver the same transport receipt. Expect no second launch or queued copy. Keep explicit tasks, external inheritance claims and the closed producer out.
- Hold a serialized claim both before and after transport admission. Neither may start a turn. For a restored contact, test an existing live session with a positive debounce interval and a missing agent. Expect immediate queue ownership in the former case. In the latter the input waits across repeated drains until the same agent returns, then enters its queue once under the original pending ID. Removing the execution itself during planning still records refusal. Neither consumes a handoff receipt before adapter pull.

- Fail a restored contact claim after trace preparation with a provider-event-only fence. Check transform release, retention of the attempt for finalization, replay of the original ID and no duplicate after a successful pull.
- Close a visible producer before its buffered job flushes. The next human turn receives the held note once without the job.
- Remove the visible execution during release planning. The subscription drain records the refusal and a second drain starts nothing.

### Upgrade and reservation checks

- Pause after the wake is published. Confirm that a notice or mismatched key or execution cannot claim the snapshot. In separate cases fail the contact insert with a generic error, full database, I/O error and memory exhaustion. Before retry require no ACK or NAK, no open transaction, no claim, no held rows and no wake receipt. Require no terminal turn failure. Retry the retained transfer and verify the committed claim and single waiting contact at the original ACK. Redeliver twice and check that the wake receipt is recorded without a second transfer. Release, pull the original ID once and repeat drain and delivery without another turn or producer restart.
- Pause during request preparation and fail the transfer. Verify cleanup of the live session and slot, retention of a separate arrival and a retry with no provider start. An ordinary paused input with a capacity failure still receives an ACK and a terminal failure.
- Distinguish a human continuation captured after closure from missing proof, a conflicting snapshot ID, a headless execution and an empty snapshot. With only producer inputs, close in transit and require no waiting rows or starts after repeated release and redelivery.
- Send an ordinary inherited contact through the dispatcher into an already running session. Check that no start occurs at intake. Pause, reopen storage, release twice and replay the transport receipt. Require one adapter handoff under the original ID and no producer turn.
- Under actual saturation the reservation throws a capacity error and leaves the row waiting. The pending-start tests inject a waiter to exercise a separate continuation. A late refusal must reach the drain, record the row and pass the slot to the next waiter once.

- Start with an open visible execution. Close it behind a prior lane item or inside route planning. In both cases drain twice and replay the same receipt. An old unverified row must be recorded with the original payload and no turn. A verified contact must reach the adapter once with its original pending ID. The producer must stay closed.
- Reopen the synthetic database with a paused contact written in the previous format. Drain the subscription twice and replay the transport envelope. With no independent proof of inheritance, require `inherited_run_id` to remain null, the original payload to remain recorded, and zero turns.
- With host evidence, exercise both a live queue and a hold during planning. Require one handoff under the original ID. Refuse serialized claims and explicit tasks on the closed execution.
- Remove the execution during reservation and check that the release is recorded without handoff. Exhaust capacity once and verify that the next drain delivers the same ID once. No case may resume the closed producer.
- Remove the execution during planning of a released snapshot contact. Require a recorded refusal and a failed final claim. With a synthetic claim failure, pause the recovery stash and drain twice before retrying the original ID.
- Flush a buffered job before and after closure, and with an open producer. Check that the job does not consume the independent note. Inspect two human pulls for a single occurrence.
- Repeat claim failure and pause with a scheduled capacity retry and a previous client ID. Check that both survive release, then verify a fresh client ID, unchanged spent budget and one handoff.
- In the three buffered job cases, check that the command metadata stays off the job and reaches the first human trace only.
- Fail trace preparation with and without a scheduled retry, pause recovery and release twice. Require one handoff of the same ID with the original retry budget.
- Consume a released receipt during trace preparation. Check the cancellation reason and one handoff of the fresh neighbor.
- Abort the contact update and the inbox transfer separately. Check the unspent receipt, pending note and empty history after each failure, followed by a single transfer and history entry on retry.
- Inspect the carrier's own commands alongside the combined trace in all three buffered job cases.
