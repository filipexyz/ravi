# Restart Active Session Resume / RUNBOOK

## Debug Flow

1. Identify the restart epoch and restart reason/message.
2. Inspect the shutdown/runtime snapshot for live sessions.
3. For a missing resume event, check the session's latest activity time and whether it was non-idle.
4. Confirm the session was inside the 1h restart resume window.
5. Check idempotency records for `(restart_epoch, session_key)`. `delivery_kind=notice` means crash recovery fenced the resume and only a restart notice was sent; `decision_reason` says why (`unsafe_snapshot`, `missing_snapshot`, `ineligible_snapshot`). No row means nothing was published.
6. Inspect session trace for the restart resume event.
7. If the event exists but the agent did not continue, debug dispatcher/provider startup for that session.

## Expected Trace Shape

The implementation SHOULD make these states inspectable:

- restart epoch created.
- eligible sessions selected.
- skipped idle sessions with reason `idle`.
- skipped stale sessions with reason `older_than_restart_resume_window`.
- resume event persisted.
- duplicate delivery skipped with reason `already_delivered`.
- dispatch result for the resume event.

## Useful Queries

```bash
ravi sessions trace <session> --since 2h --explain
ravi sessions trace <session> --only dispatch --since 2h
ravi daemon logs --tail 200
```

## Classification

- **No resume event, session idle**: expected.
- **No resume event, last activity older than 1h**: expected.
- **No resume event, active inside 1h** is expected for `skipped_closed_run` without an eligible contact. For an eligible contact or an open execution inspect eligibility, snapshot and boot fan-out.
- **Duplicate resume event for same restart epoch**: idempotency bug.
- **Restart notice instead of resume, session active inside 1h**: expected when the snapshot was unsafe to replay; the agent reports the restart and waits for instruction.
- **No event at all and a delivery row exists**: bug; a row must only follow a published event.
- **Resume event delivered but output goes to wrong chat**: output-target/session attach bug, not restart fan-out.
- **Resume event delivered but pending user message lost**: runtime/session-continuity bug.
- **Resume opened Claude after Codex was last-used**: provider selection ignored `session.runtimeProvider` or the restart snapshot. Check `resumeDecision.requestedRuntimeProvider` and `_daemonRestartResume.runtimeProvider`.
- **`Not logged in · Please run /login` on `main`**: login stub was treated as assistant transcript. It MUST be `turn.failed` / auth error and MUST NOT persist.

## Paused restart transfers

A publication receipt can exclude a snapshot from boot selection before pause ownership commits. Check `pending-restart-transfers`, `scoped-restart-transfers` and `execution-restart-transfers` against the snapshot by epoch and session key. The third directory preserves every required execution ID, including when a live row matched before a write failed. Compare it with the snapshot’s recorded execution, destination and generation. A missing ID on an older snapshot or a different ID keeps the delivery pending. A live row or a claim from another execution cannot supply that proof. Keep this reader until all three directories have been drained or reconciled. A row in `work_pause_snapshots` means the snapshot was claimed. A `restart-refusal:` receipt in `work_pause_inputs` with state `recorded` preserves the reason and the original scoped pointer for inspection. It grants no permission to replay the request. Run pruning can leave the snapshot intact.

If verification is incomplete, preserve the pointer, snapshot and binding. Restore storage availability and let the compatible runtime retry. Before downgrading, stop intake and reconcile all pending scoped transfers and paused contacts, including claimed rows, on that runtime. Do not delete a pointer or strip its destination or exclusions to force progress.

A closed headless session refuses further prompts, including sends and asks. A publication receipt alone gives no evidence that a turn started. For a contradictory restart destination, inspect the original snapshot and its agent binding. A refusal leaves the original inputs available to the correct publication.

Before rollback, inspect waiting and claimed rows with a saved restart contact. Compare its epoch, session key and pending ID with the snapshot's contact handoff receipts. A claim alone cannot establish provider handoff. Keep the compatible reader and reconcile the outstanding input when evidence is incomplete. If an intermediate build wrote scoped records in the two-field directory, preserve their full identity and reconcile them with that reader before switching versions.
