---
id: daemon/restart/crash-recovery/runbook
title: Abrupt Crash Recovery Runbook
kind: runbook
domain: daemon
capability: restart
feature: crash-recovery
status: active
normative: false
---

# Abrupt Crash Recovery Runbook

## Current Phase

The contract/ledger and boot-attempt instrumentation are implemented. A running daemon now owns a boot lease and records each provider delivery with safety/terminal evidence. The startup sweep checks the previous boot, its lease and each attempt before a session can resume. Preserve the ledger and never force a replay by editing its rows.

If the coordinator loses a boot, attempt, marker, or terminal fence, the host fails closed: active attempts are aborted, runtime sessions are closed, and the prompt consumer NAKs before ACK instead of accepting more work. The poisoned boot is not marked graceful. Treat this as a runtime/storage incident; do not bypass the coordinator or the write-ahead input-mutation fence to continue work.

A failure before provider handoff keeps the unconsumed prompt in the host stash and may use only the existing bounded event-loop restart path. If the coordinator itself no longer owns a live lease, no automatic retry is allowed, but the exact envelope remains available to the shutdown snapshot instead of being discarded during event-loop cleanup.

## Read the outcome for one session

1. Match the original `restart_epoch` and `session_key` across logs, snapshots and deliveries. A name may change while a publish waits for its ACK. Check the agent that owned the session when the prompt was sent.
2. On an ordinary restart, a fenced continuation normally receives a notice with `_daemonRestartResume.noticeOnly`. Read `fenceReason` in the log. A terminal task, expired ephemeral owner or pending approval can prevent a wake. A notice does not drain pending messages. Match the current name to the original session key and agent when checking a renamed caller or orphan. After approval, follow the caller by key and agent. A renamed caller gets only a notice at its current address. Check `Skipping stale ordinary restart snapshot` for `missing_or_expired`, `owner_changed` or `session_key_mismatch`. A completed dedicated assignment stays closed even when an independently lost native task wakes its owner. If the session expired after submission, allow receipt repair to finish.
3. On a paired forward update, inspect `Skipping planned update delivery` and its reason. Completed or idle turns, excluded input, holds, expired sessions and mismatched owners can remain silent. A missing delivery row alone cannot establish that transport failed.
4. For `approval_pending`, inspect the original snapshot's `approvalObservedAt`, `approvalDeferredExcludeIds` and stop time. An array of exclusions reserves the independent queue, even when empty. Check the decision and expiry without changing the original caller. After settlement the worker checks the queue before any delayed notice or native wake. Poll intervals grow from 5 to 10, 20, 40 and 60 seconds and reset when a cycle ends. The one-hour eligibility window starts at the original stop. Retain older input for inspection.
5. Check `daemon_restart_resume_deliveries.decision_reason` before counting a row as a receipt. `orphan_reserved` fences a claim. `orphan_unsent` records a refusal before the first send. `orphan_unknown` records possible acceptance. These states retain the snapshot, including successors. Only a proven refusal permits an immediate native-task fallback. Check the transport by the original attempt ID before acting on an uncertain delivery. Never resubmit a claimed orphan.
6. Inspect `daemon_restart_pending_acks` by epoch and key before counting a confirmation. If `awaiting_notice_since` is set and `notice_withdrawn=0`, the row reserves an ordinary notice, an ordinary resume or a deferred queue. Check `delivery_kind`, epoch, key and agent. Its `acknowledged_at=0` gives no evidence of acceptance. Check `Awaiting restart publication confirmation` and keep the task open. The worker continues on later boots. An unconfirmed snapshot blocks the matching orphan after lease expiry. The backoff polls for evidence. Never replay on the strength of a message ID because the broker forgets duplicates. A broker ACK or admission by the dispatcher for the original owner clears the waiting timestamp.
   Check `daemon_restart_orphan_publications` by physical attempt ID. Its epoch may precede the boot running recovery. A crash after reservation but before transport can leave the same pending state as a lost ACK. A pending row prevents replay. After lease expiry and fencing, compare a confirmed row with the receipt and the claim's `restart_event_delivered`. A withdrawn row requires `restart_publication_withdrawn`, a failed claim and no turn receipt. A separate task notification does not change that outcome. The binding covers caller notices even without a snapshot. If accounting fails, check the next pass for one terminal claim and a complete recovery run under the original publication epoch.
7. After one hour from reservation, look for `Withdrew unconfirmed restart publication`. The worker can set `notice_withdrawn=1` only while confirmation is still absent. The dispatcher then rejects the stale envelope. Check for one separate native wake and its task IDs. A refused wake retries in the same worker with the same message ID and leaves the original task window available for another boot. A proven pre-send refusal can release the reservation immediately. For an expired reservation, inspect the warning, receipt, original task and session trace. Once withdrawal is durable and no matching effect or pending approval remains, submit only the outstanding work as a fresh request in the original session. Never replay the withdrawn envelope. For expired deferred publications check `approvalDeferredWithdrawn` on the snapshot. Messages and exclusions remain available for inspection. Preserve unresolved rows and drain reserved envelopes before downgrade. Older versions cannot enforce withdrawal.
8. With `awaiting_notice_since` null, the journal records confirmation and SQLite still owes the receipt and task events. Check `Restart ACK still pending` and the storage error. The worker and subsequent boot retry the write with the original agent and boot cutoff. The row disappears in the same transaction as the receipt and task attribution. A later receipt for the same key waits for the earlier transaction. Inspect journal rows in `rowid` order even when their timestamps disagree. After repair, a newer task belongs to the later boot’s accepted turn or receives its own wake. A late ACK after lease expiry restarts an idle poll. Compare task IDs and restart epochs under each session key, especially if another session took the old name. A repeated `Restart ACK conflicts with its delivery reservation` indicates divergent records. Preserve both records for investigation. The worker keeps retrying and can hold deferred work for that key. If the journal write itself failed, `Restart ACK retained in memory only` signals that a process exit can lose this evidence. Inspect the stream and task trace before any manual action.

Use `Failed to publish restart event` to investigate a transport failure. A confirmed publish followed by a database error has a different log, `Restart event published but its delivery record failed`. Preserve the original prompt IDs and SQLite state in both cases.

## When A Crash Leaves Running Turns

1. Preserve the database and runtime trace; do not delete stale `session_turns` rows.
2. Determine whether shutdown was graceful. Graceful restart remains governed by `daemon/restart/active-session-resume`.
3. Treat a `running` trace row without an abandoned boot, expired attempt lease, durable request/checkpoint, and safe markers as inspection evidence only.
4. If a tool may have started, output may have materialized, ownership is ambiguous, or the producer is recurring, fail closed and wait for the later recovery classifier/manual-review surface.
5. Send any manually authorized continuation back through the session dispatcher. Never invoke a provider directly.

## Ledger Diagnosis

For development and hermetic tests, verify these relationships:

- `runtime_boot_epochs.boot_epoch` owns attempt and queue leases.
- `runtime_turn_attempts.attempt_id` identifies a delivery attempt; `turn_id` is not unique.
- `runtime_turn_attempts.started_tool` and `materialized_output` are write-ahead evidence only where the host owns the boundary. Claude's final catch-all `PreToolUse` denies execution when its marker cannot persist, including under `bypassPermissions`. Attempt metadata `toolEffectFence=provider_event_only` means asynchronous provider events cannot prove the absence of an earlier effect; Codex/Pi current turns are therefore suppressed while independent successors may remain eligible.
- `runtime_prompt_queue.queue_sequence` establishes durable FIFO order inside `session_key + lane_key`.
- `runtime_recovery_candidates` records each run's evaluation.
- `runtime_recovery_claims.candidate_key` is globally unique across apply runs.

An apply claim is valid only when:

- the recovery run is `running` and mode `apply`;
- the claiming boot is active and its lease remains live;
- the candidate belongs to that run;
- the underlying attempt or queue item is still unclaimed.

Once the claim is acquired, the source is fenced from normal heartbeat, safety, terminal, and queue-CAS mutations. Do not clear `recovery_claim_id` or mutate the source manually to let an old owner continue; finish or fail the durable claim instead.

Abandon a prior boot only with the heartbeat and lease values read during the same inspection decision. If either value changed, re-read and reclassify. Likewise, an owner-bound queue transition must carry the observed boot, lease owner token, and lease expiry; a lost CAS is a normal signal to stop, not a reason to force the update.

Queue delivery must advance through lease and starting ownership before `delivered`, and its target attempt must still be running, unexpired, and unclaimed. Never move a delivered row back to `leased`; a later attempt must be represented by the recovery ledger and the later dispatcher integration. Treat an immutable-fingerprint mismatch, an invalid persisted lifecycle value, or a partial claim projection as corruption requiring inspection, never as safe replay evidence.

Candidate keys are generated from durable source identity. Do not invent aliases or recycle a key across an attempt and queue item. A recovery run is terminal only after all apply candidates are `applied`, `failed`, or `not_applied`.

Inspect and dry-run must never create a claim.

## Returned task reports

Compare the original task start, the restart ACK and the queue admission separately. A report without a session generation cannot be returned by matching its loss time. A consumed receipt can still have a released claim while its notice waits for admission. Check for a changed binding or session expiry before the queue took the notice. A returned claim makes the original start eligible for normal recovery under its own identity. Check each attempt separately. A failed owner read after reservation or a failed outbox insert precedes transport. Neither rules out an earlier send. Never replay a delivered claim.

A `return_pending` release marker means the original deletion rolled back. The next native recovery pass retries the exact return before looking for open starts. Check the original key, epoch, task IDs and current generation. A second failure keeps the marker. If even the pending write fails, the queue filter fails or shutdown reports a retention error. Restore storage before retrying. A process exit with no successful write can still lose the in-memory copy. Do not manually release ordinary or delivered claims.

## Development Validation

```bash
ravi specs sync --json
ravi specs get daemon/restart/crash-recovery --mode full --json
bun test src/runtime/crash-recovery-store.test.ts
bun test src/runtime/crash-recovery.test.ts src/runtime/prompt-subscription.test.ts src/runtime/delivery-queue.test.ts src/runtime/control-host.test.ts
bun test src/approval/service.test.ts src/runtime/control-host.test.ts src/runtime/session-trace.test.ts src/runtime/session-dispatcher.test.ts src/runtime/daemon-restart-resume.test.ts src/bot.runtime-guards.test.ts
bun run typecheck
bun run build
```

The later feature phases add live queue persistence, classifier/claims execution, sweeps, CLI, and crash-harness validation. Do not report those as covered by the instrumentation child.

## Delayed admission

For `Restart runtime identity is unavailable before admission`, check the pending start, slot and live handle for the same session key and agent. Allow transport redelivery after the competing start finishes. Inspect the publication journal separately from provider execution. A broker acknowledgement alone does not prove a provider ran.

For an already accepted task queue, check task completion and the next runtime drain before replaying anything. Compare snapshot key, agent, epoch and pending IDs with the current binding. A credential wait for an earlier owner cannot authorize release under the new name. Preserve unmatched messages and escalate a persistent mismatch or a missing drain with the original identifiers.
