# Capacity refusal

Inspect `dispatch.start_rejected` / `dispatch.start_timeout` and their lane, occupants, reservations, largest consumer and queue position. `active` means resident runtimes, not necessarily executing turns; occupant `state` distinguishes them.

A person receives an `inbox_item_*` receipt in the chat. A prompt that `classifyTurnProvenance` marks `background` (cron, trigger, follow-up, observer, task, relay) posts nothing to its chat, while one it cannot classify (`unknown`) still does. After a capacity incident, look for its item with `ravi inbox list --source system --status open` (type `runtime_start_rejected`). `ravi inbox read <receipt> --json` exposes the original prompt in `item.metadata.prompt`, session identity, and capacity snapshot. The daemon resumes each saved request by itself once capacity frees up (within 4 h, and only if the session did not start another turn after the refusal). `ravi sessions retained list` shows the open ones and the plan for each; `ravi sessions retained resume <item> --execute` requeues one by hand through the normal prompt publisher as a new delivery (`--force` for a superseded or expired one; a claimed one is never requeued). The inbox events `resume_resumed`, `resume_superseded`, `resume_expired`, `resume_deferred` and `resume_failed` record each outcome. A `sessions send --wait` relay is an automation prompt too: under capacity pressure it times out without printing a receipt, and its saved item is in the same listing. Do not ask the user to repeat the message. Do not replay a source message by mutating its original receipt.

The 2026-10-31 incident logged four console-infra background starts at 11:58–11:59 with active=8, reserved=0, global max=12, background limit=8. Slots became available only at idle evictions (12:00:23 and 12:03:59); one waiter expired at 12:03:50, five minutes after admission. Another expired at 12:25:05 and an idle eviction followed ten seconds later. Existing telemetry did not enumerate occupants at timeout, so it cannot identify every slot holder retrospectively. Code reclaimed only observers during admission; ordinary idle runtimes held their slots until TTL. Prompt dispatch already used per-session tails, not a global start mutex. Presence receipt was emitted only after dispatch; native presence delivery additionally awaited every API call in a shared loop.

This fix changes source only. Applying it requires the normal reviewed deployment; no running stream, provider, route, production DB or daemon is changed by the PR.

A later thread incident had a `dispatch.start_timeout` **and a delivered timeout notice**, but no `adapter.request`. Delivery of an error is not provider execution or request recovery. The original child prompt was resumed explicitly; do not describe this as silent timeout. `sessions read` previously fell back to the parent chat when the child was empty, causing unrelated parent messages to be misdiagnosed as queued child prompts. Use canonical `session_key` trace evidence and the thread lifecycle's original prompt.

The temporary `scripts/ops/queue-recovery.py` detector checks open threads published within 24 hours, at least ten minutes old, `system_sent=false`, zero input tokens and no adapter/terminal turn. It excludes recent dispatch and reports with a four-hour cooldown. A published lifecycle counts as pending intent even if transport retention lost the trace prompt. It does not reset/replay a child: only the runtime can atomically arbitrate a concurrent start. Parent resumption uses the original thread prompt after verifying no handoff, never parent chat history.

## Ending a pending first instruction

Inspect the receipt and trace first. A supplement names its original receipt in `metadata.waitingForBootstrap`. Its own receipt cannot be resumed separately. After verifying any uncertain effects at their source, use `ravi inbox archive <receipt>` to abandon that pending dependency. Archiving the first instruction stops the pending chain. Archiving an individual supplement skips only that supplement. Neither action undoes work already handed off. For a new request, send a complete instruction with its original limits under the authorized caller. Never replay uncertain work.

If a credential waiter took the first input, the receipt carries `bootstrapPendingId`. Check the `bootstrap_yielded` event on the receipt for the same session and pending input. For a direct start, match the pending ID if recorded, otherwise the run ID. After a restart the same pending input can move to a new run. A turn trace can exist before the adapter pulls the input. A later failed or interrupted turn does not erase evidence of the start. An unconfirmed handoff blocks for at most the original four-hour window. A human reopening a closed thread starts a new generation.

Manual republication keeps the original receipt and four-hour deadline. An expired first instruction returns `RETAINED_BOOTSTRAP_EXPIRED` before publication, including with `--force`. Archive the original to stop its pending transfers. An outcome recorded after archive is evidence to check before starting new work.

For an ordered wait, inspect `blockedBy` and `blockingStatus` in `dispatch.start_rejected`. A snooze is deliberate and holds later supplements until the operator releases or archives it, or it expires. A claim without an outcome stops holding later input after the pending-start timeout (default 30 seconds). Its receipt remains claimed, including after a read. Check effects at the source before any new instruction.
## When the supplement has already left the inbox

A `resume_resumed` event can mean the live dispatcher accepted the input into its queue. Check `ravi sessions trace <session> --only dispatch --since 2h --explain --raw` for `dispatch.push_existing` and `dispatch.queued_busy`, and the runtime event `dispatch.queued`. Compare the barrier and `taskBarrierTaskId` with the session's active assignment in `ravi tasks list`. A queued input is not proof of provider delivery.

For `after_task`, the assignment exempt from its own task or an eligible reply can pass. Have the task owner handle the assignment or answer the blocker through the usual channel. When no other task holds the barrier, the queued supplement proceeds at the next eligible turn. For `after_response`, wait for the response to finish. Archiving a completed inbox item cannot remove a live queue entry. Do not republish it or mark a task complete just to clear the queue. If progress stops, check the task owner and the next adapter request before intervening.

Look for `dispatch.bound_input_dropped` with the pending ID and receipt or dependency. The queue discarded that input before opening the turn. After preparation, look for `turn.interrupted` with `bootstrap_cancelled_before_yield`. Snoozing a completed receipt cannot pause a live queue entry.

For a native notice, `dispatch.bound_input_dropped` with reason `native_wake_invalidated` means its binding was no longer valid during recovery. This can happen after transfer, during turn preparation, during snapshot restoration or while waiting for capacity or replanning the route. The reason `native_wake_expired` means a saved notice with a matching receipt reached its credential deadline before restoration. Missing or mismatched receipt proof produces `native_wake_invalidated` even at the deadline. Neither reason permits delivery of that notice. A separate interrupted turn can still continue when its active input IDs are known. A cancelled, unsent attempt may be followed by a new attempt for its valid siblings. Older snapshots that lack a binding lose the individual notice on upgrade. Drain pending task notices before upgrading. Correlate the pending ID with the original session and check its generation, the parent relationship and any manual claim. The event omits the prompt.

`dispatch.broker_abandonment_failed` records a failed attempt to report abandonment through the claimed plan helper (`reportAbandonedPlan`). Use the reason to locate the failure in provider resolution (`provider_resolution_failed`), registered preparation (`runtime_preparation_failed`), request construction (`runtime_request_build_failed`) or provider rotation (`provider_reconfiguration_failed`). Check the attempt reference in the broker warning and reconcile the broker record separately. Use the original launch error and the registration boundary to determine retry eligibility. Never replay an input solely because feedback failed. Do not requeue it from a saved copy.

The separate binding helper (`reportAbandonedModelBrokerBinding`) can discard a feedback error without a trace. For those attempts, check the broker record directly. A missing trace does not confirm abandonment.

For a held `!!` note, the latest `bootstrap_notes_waiting` event on the root lists candidate receipts. Exclude archived or dismissed notes and IDs already present in a restart snapshot for that session and root. Preparation alone does not transfer ownership. Once a carrier takes the notes, check its adapter request and each original source message in history. A carrier that never reached the adapter leaves no note in chat history.

For a missing continuation, inspect `dispatch.restart_skipped` at the restart epoch. `bootstrap_not_current` indicates a generation or receipt veto. `no_pending_input` indicates an empty pending-only recovery. Check `restoredInputs` for independent work that survived. A recorded first yield consumes the original instruction. The authorized continuation can run without a supplement.

For a recomposed request, correlate `dispatch.bound_input_dropped` by inbox ID and dependency. `bound_notes_changed` seals the obsolete preparation and the carrier can still run. `bootstrap_cancelled_before_yield` discards the carrier. External app hooks do not run again.

When tracing a redelivered restart, `restart_already_accepted` indicates a matching local queue entry. A durable receipt rejects a fresh publication with `dispatch.restart_skipped` and `restart_input_already_delivered`. The same reason appears in `dispatch.bound_input_dropped` for a competing queued copy or in the interrupted attempt if the winner reached the adapter during preparation. The winning host binding remains subject to generation checks on every physical retry.

## When restart transfers wait for storage

Check the storage failure first. A failed pass logs `pendingRestarts` (snapshot groups) and `deliveries` (ACKs waiting in that group). `unsettledExpiries` counts batches awaiting a receipt write and `pendingAbandonments` counts local attempts awaiting reconciliation. These are in-memory counts at the time of the failure. They can grow during a prolonged outage.

After storage recovers, check that maintenance retries the transfer and the original pending ID has one claim. An ACK progress signal cannot keep an expired message in the stream. New streams default to 60 seconds of retention and new consumers to a 300-second ACK wait. Check the deployed configuration before reasoning about redelivery. A process exit can lose retries held only in memory. In particular, shutdown with a failed final successor write can lose already acknowledged inputs without notifying the sender. Check the structured error log before assuming the snapshot contains the batch.

| Log message | What to check after restoring SQLite writes |
| --- | --- |
| `Will retry paused restart before ACK` | The original wake is still waiting. Check that maintenance or release commits the transfer before acknowledging the wake. |
| `Expired restart input awaiting storage` | The expired input cannot run. Verify that healthy receipts settle separately on maintenance and that each sender receives at most one notice per check. |
| `Start attempt requires reconciliation` | Check the referenced local reservation. The operator should not resubmit an input already accepted into paused work. |
| `Credential reconciliation deferred` | The reservation update still fails. Verify that the attempt eventually closes with its original reason or a previously committed outcome. |
| `Paused recovery awaiting storage` | Use `sessionRef` and `count` to track the failed batch. Restore writes and check the paused rows on release or maintenance. Shutdown retries the batch, but until commit it exists only in memory and can be lost on exit. The wake pointer does not cover this queue. |
| `Accepted successors still awaiting storage` | Check the batch count and original session generation. Restore writes and confirm the waiting rows before stopping the process. |

### Paused transfers across a planned stop

A pending wake can expire before its ACK deadline. At the defaults, the stream removes it after 60 seconds and the consumer waits 300 seconds. A progress ACK cannot extend retention. Do not republish the wake manually.

Inspect `pending-restart-transfers/` under the active state directory. Each private JSON file identifies an epoch and session key. Preserve the directory alongside the original database through restart. The bot retries the transfer before the shutdown snapshot and again at boot before subscribing. Failed writes leave the pointer for the next attempt. After recovery, check the original claim and the matching generation in `work_pause_inputs`. A committed pointer left behind by cleanup failure is safe to retry.

If `Paused restart transfer has no durable retry` appears, restore write access and space for both SQLite and the state directory before stopping. If both remain unavailable the bot reports a shutdown error and pending work can be lost. A real disk-full failure can affect both at once.

### Late delivery after a rename or generation change

When the former name is free and its live handle belongs to the renamed session, a late prompt cannot interrupt that handle. With a captured intake target, check the original generation's admission inbox. Without one, look for `Failed to handle prompt before acknowledgement` and a delayed transport NAK. A retry does not guarantee eventual delivery. Check the current name and generation before requesting a fresh admission.

Deleting or recreating the session invalidates the old generation. Release skips an obsolete binding without creating an agent-change notice for the replacement. A missing or inconsistent re-pause receipt raises `Pause receipt no longer owns this input` and rolls back the transfer. For `Skipping inconsistent pause binding`, use the logged row number to reconcile key, creation time and original receipt in a private backup. Preserve the database, WAL and SHM together. Never clear a binding to force release.

### Missing work after releasing a pause

A paused boot records reconciliation once per epoch and session key in `work_pause_snapshots`. If an input names a different key, reconciliation skips that input without a pause row or a sender notice. Check `Skipped foreign inputs in paused restart snapshot` for the count after commit. Repeating reconciliation for that epoch and key does not reconsider it. Check the original snapshot and any earlier claim before concluding that delivery was missed. The ordinary restore path can emit `dispatch.restart_skipped` for a rejected target. Paused reconciliation returns before that path.

A waiting row belongs to its original session key and creation time. A replacement session cannot drain it. No automatic purge runs for an unmatched generation. The row can remain indefinitely, even after release. On a consistent read-only copy, count these rows without reading message bodies.

```sql
SELECT count(*) AS unmatched_waiting
FROM work_pause_inputs AS i
WHERE i.state = 'waiting'
  AND NOT EXISTS (
    SELECT 1 FROM sessions AS s
    WHERE s.session_key = i.session_key AND s.created_at = i.session_created_at
  )
```

The count includes missing sessions and missing creation times. It does not establish whether a provider saw the request. Preserve the snapshot, receipts and pause rows for investigation. Do not reassign, replay or delete them based on the count.

### Diagnosing a pending transfer that prevents startup

For `Invalid pending restart transfer`, a JSON parse failure or a filesystem error during recovery, preserve the entire state directory and its matching SQLite database, WAL and SHM files. Check the configured state path, mount, available space, directory traversal and read permissions for the daemon user. A missing directory is normal on a fresh installation. If a listed file disappears, check for another writer using the same state directory.

Inspect a read-only copy locally. In `pending-restart-transfers/`, check each name matching `^[a-f0-9]{64}\.json$` for a readable regular file. Its UTF-8 contents must equal the compact JavaScript `JSON.stringify([epoch, key])` for two nonempty strings, with no trailing newline. The filename stem must equal the SHA-256 digest of those exact bytes. Temporary files are ignored. Report only the filename and failure class, keeping keys, payloads and database contents private.

Compare the original epoch and session generation in `daemon_restart_session_snapshots`, its `claimedHeldInputs` metadata and the matching `work_pause_inputs` rows. Publication alone does not establish ownership. If the pointer or database cannot be verified, preserve both for operator recovery from a consistent backup. Do not delete, rename, rewrite or manually replay an unresolved transfer.

### Agent changed while a request was queued

The local inbox item `runtime_agent_changed` explains why the original owner must seek fresh admission. It contains no request text, prompt, target or caller context. The private records stay in the existing work database with no automatic deletion. Do not export the payload.

In `Session agent changed during delivery`, `count` measures candidate queue entries. A single folded entry may contain several inputs. `recorded` counts newly inserted inputs, including retained task inputs. Repeated receipts, attempts and invalid targets add no rows. These numbers can differ in either direction.

A host-transferred waiting row carries its pending ID and launch identity in `queue_binding`. The daemon adds this nullable column when preparing the database. Existing unbound rows and ordinary paused intake have no recorded launch identity. Keep previous workers stopped while bound work remains pending. Older workers cannot enforce the check. An already handed-off turn is interrupted on reassignment without a new retained request or inbox notice. Check terminal traces for the original attempt.

The host writes `retained_pending_id` only when it records an agent change. The migration leaves existing rows unmarked because ordinary envelopes can contain the same fields. Do not reconstruct this ID from the payload.

Count only historical, non-executable records on an authorized read-only copy without printing message bodies.

```sql
SELECT count(*) AS historical_agent_change_records
FROM work_pause_inputs
WHERE state = 'recorded' AND admitted = 0 AND pause_id IS NULL
  AND retained_pending_id IS NOT NULL
```

This is a historical count. A fresh admission leaves the existing record intact, so the count cannot tell how many requests still need admission. These records have no automatic release. An authorized new intake follows normal admission with a separate receipt, even for identical text. The old record never becomes executable. Preserve the original key, creation time and receipt for investigation. Verify the intended agent and ask the sender for fresh admission through the normal route. Never promote the row to waiting or forward a stored prompt, context or authorization.

### Retention write failure

A failed live retirement leaves the queue with the original owner. Restore storage before retrying the change. On graceful shutdown a failed database write leaves a private recovery copy in `pending-agent-change-records` in the state directory. This directory contains request text. Do not inspect, export or replay its contents. Keep it with the database and restrict access to the runtime owner. The next boot retries only the record and inbox notice. It removes each recovery copy after the transaction commits.

For `Invalid pending agent change record`, `Invalid retained input`, malformed JSON or a failed commit, boot stops before subscription and before loading restart pointers. Stop competing writers and preserve the private directory together with SQLite, WAL and SHM. Check storage health, mounts, space and permissions without opening the requests. Repair storage and retry with the same version. For corruption, keep intake stopped and escalate for restoration from a consistent backup. Do not move aside, delete, edit or replay individual records. Verify the retry by counts alone. A successful commit removes its copy, and duplicate receipts do not create another notice.

### Before downgrading a worker

Stop intake and keep older workers stopped. After shutdown, verify that no pending private recovery copies remain. An older worker cannot settle them. If the check fails, keep older workers stopped and restore storage for recovery by this version. If both the database and private storage fail, no durable copy is guaranteed. Escalate the shutdown error and preserve the original process and state where possible.

For each host retention marker (`retained_pending_id`), also rule out restart snapshots and outstanding transport deliveries that could restore the same input under the older version. Match the session key, creation time and original input ID, including folded parts. Check unpublished snapshots and publications with missing receipts. A snapshot can still be admitted for 60 minutes after the original stop. Expiry of that window alone does not settle a previously admitted or in-flight delivery.

An older worker ignores the retention marker. An empty pause queue or a private record alone cannot establish that downgrade is safe. If a copy remains eligible or its status is uncertain, keep the older version stopped and reconcile with the current version. Never invent a delivery acknowledgment, delete a snapshot or replay a request to clear this check.
