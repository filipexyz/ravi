# Restart Active Session Resume / CHECKS

## Regression Scenarios

- Isolate the recovery guards. Observe stash writes during live reassignment even if the next admission drains the stash. Check the host's unsent marker before the queued input receives a client ID. With both queue owners current, compare a valid restart target to an earlier generation and require rejection of the stale target.

- REV-N1 exercises a removed agent on the default executor and both missing launch fields. Verify a positive snapshot only for the fully bound fallback. Remove and restore the configured agent in separate runs before shutdown and verify the prepared request is recorded without live authority.
- SEG-N7 reopens a saved group with one terminal part. Reuse the previous name and check both movable and name-bound envelopes. Only the original session may receive a surviving part. Reject stale, foreign and conflicting targets. Remove target inheritance and the conflict check separately.
- COR-N2 (0e74006) extends SEG-N7 to a split during preparation. Use the surviving ID for the carrier. Persist the first trace and attempt with both provider effect fences. Before closing the first event stream, require no yield and a surviving part with the original target. Let the host restart the renamed session. Only its replacement generator may yield the survivor. Acknowledge only that ID. The adapter stream is simulated.
- COR-N1 and COR-N3 use different executors without pause receipts. Only the current executor's part keeps the group epoch and target. Record the other ID once. Mutate the executor check, part normalization, in-memory target and traced restart independently.
- SEG-N8 records an ordinary envelope containing the same reason and pending ID as a retained input. Reopen storage. Only the subsequent host retention should suppress the ID, and only within that generation. Mutate the lookup to trust the payload.
- REV-B2 prelaunch releases two paused requests behind an active task. Capture the actual deferred queue before any host starts. Require a restart target and no queue owner. Publish the wake, change the executor while preparing P, reopen storage and repeat the wake with the original configuration. Exercise direct restoration, a second pause and boot reconciliation. Check all rows, the queue before the first pull, the delivered text and the ledger. Only Q may reach the generator. P has one terminal record, one notice and no provider acknowledgment. Remove each lookup separately. Reuse P in a different generation and repeat its text with a distinct ID.
- REV-B2 changes the executor during preparation after restoration, for ordinary and released inputs. Reopen storage and repeat the wake after reverting the configuration. Check the original receipt, one private record, one content-free notice, no provider confirmation and no new launch. Repeat with a second independent request in the same snapshot. Only that ID reaches the generator. Acknowledge it, reopen storage again and replay the same wake. Expect no further launch. The stable control acknowledges one delivery. Retain one folded part before selection and during preparation, and deliver only its sibling.
- SEG-N4 repeats a pause with a missing receipt, a mismatched ID and a changed executor. Verify rollback, idempotence and terminal state. SEG-N6 keeps bootstrap and supplement envelopes separate while ordinary compatible messages still fold. COR-N2 keeps an inconsistent row waiting without starving the healthy row.
- REV-N13 checks the publisher's delivery receipt before paused boot reconciliation. Repeat boot for an unpublished epoch while paused and after release. Require no publication. For a recorded publication require `already_delivered`, then consume the transport copy directly and under a second pause. Also fail the receipt write after publishing, reconcile at boot and send the delayed copy. Reopen storage and repeat with and without pause. Count executable rows, launches and delivered content, including new delivery IDs. P stays terminal. Only Q reaches the generator, once.
- REV-owner mixes targets and restored parts for the persisted agent with parts naming only its fallback. Check transfer into a live queue and the generator separately. Only the persisted targets enter. Mutate each comparison independently.
- REV-B2 uses the boot publisher for the caller and active fan-out. Assert the stored agent on the snapshot, destination and reservation and the separate executor in the binding. Force each address to the fallback in turn. Reject a cold start for an unavailable agent. Change only the default after publication, consume the wake and verify one record with the original ID, one notice and no launch even after reverting.
- REV-B2 restores the configured executor after a valid fallback snapshot, before or after publishing the wake. Repeat after publication with a pause. Expect no publication for the earlier change, no launch for the delayed wake and a single private record for the prepared input. Reverting the configuration must not reopen the epoch.
- REV-B1 queues a successor on a fallback and restores the configured executor before the terminal copy. Check the ID on direct restart and on another stop. The provider transition suite verifies the binding during real event-loop cleanup. Check a stable executor separately.
- REV-B2 fails the second stash write. Check that neither record nor notice survives, the original queue stays intact and a retry records both inputs once. Switch the executor during ordinary preparation with one input and with two folded inputs. Require no yield and one record and notice per original ID. REV-N2 distinguishes prepared and already handed-off parts at interruption.
- REV-B2 also pauses a live successor and an unyielded preparation through the control consumer. Reopen storage, drain twice into a free or occupied session, then switch during preparation, stop or pause again. Check every row, original receipt, pending ID and notice after reversal. With a stable executor pull the generator once. Repeat the final check with two folded receipts restored from JSON. Recovery context must not generate a sender notice.
- REV-B2 also transfers the prepared request while the fallback is still valid. Exercise both paused boot and a published wake. Reopen storage, change the executor, release twice and reopen again with the original configuration. Check one record with the original pending ID, one notice and no start. A stable executor receives the input once.
- REV-N3 rejects both a prompt bound before rename and a late prompt for a free former name. Keep the live handle and queued IDs intact.
- REV-N11 exercises provider change, loop closure between turns and context recovery in the event loop. Remove each writer’s binding independently. Check the successor ID, preserve existing owners and exclude the old physical input. Recovery may add its own marked notice.
- REV-N12 changes the executor after a capacity refusal or a credential wait. Release twice. Check the original ID, one record, one notice and no replacement start. Mutate both release checks, the credential hold and the carrier and part bindings independently.
- REV-N2 compares live retirement with capture after reassignment. Match the pending ID, keep only the unattempted successor, repeat the capture and drain the release queue. Expect one private record and zero deliveries. Exercise a folded queue with foreign, stale, unbound and attempted parts. A sent carrier cannot release clean-looking parts. Interrupt preparation and verify the original stays in the queue beside the folded copy. Two captures retain both unsent inputs once. After handoff only the successor remains eligible.
- REV-N2 closes the session store and router database and creates fresh dispatchers twice. Exercise live retirement, direct capture, a prior stash, stash restoration, reassignment between stop and boot, and refused writes at retirement and shutdown. Require the original pending ID once, no executable row, one content-free notice assigned to the original agent and no delivery. Submit equal text as a new intake and verify only its own envelope launches while the historical record stays unchanged.
- REV-N2 also checks an independently admitted task under a different executor, missing and denied grants, changed text, attempted work, a missing executor and revocation before release. Two snapshots and two release passes must deliver no retained input, including an admitted assignment. Refuse a local record write and check that a healthy queue was saved before the shutdown error.
- REV-N3 checks the saved retry flag after a rename with a foreign occupant and an idle peer under the same key. Neither may inherit it. Dropping one member of the scheduled cohort must prevent acknowledgment.
- REV-N5 follows a pending-only restart through ordinary publication and dispatch without a pause. Expect exactly one delivery at the new name.
- SEC-N25 in `src/runtime/credential-wait-dispatcher.test.ts` exercises deletion with abort delivered before deletion, after deletion or still pending. Reuse the name under a different key, recreate the same key with a later generation and change the agent in place. Expect neither the replacement nor the deleted owner to receive a snapshot.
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

