# Cron / RUNBOOK

## Shell Job Disabled By Ownership

`cron list` displays `disabled-owner`; `cron show <id> --json` reports
`ownershipError: CRON_SHELL_NOT_OPERATOR`. Before the scheduler reconciles an
enabled invalid row, text list shows `invalid-owner`. Inspection does not write.

The scheduler keeps the row and previous execution history, clears its next run
and sends one notice by direct message to the operator alone (its owner, who can be
a contact, cannot act on it and is not messaged); when that message does not reach the
operator it falls back to the default agent's main session. Check daemon logs
(`cron:automation-notice`) if no notice arrived. There are no repeated run failures for this state.

The operator can recreate the command from their own authenticated turn or
convert the job to an agent prompt. Do not blindly enable the same invalid job
or change its owner in the DB. Correcting ownership never auto-enables it.

Rollback of the code does not enable rows already disabled; inspect each one
before an explicit operator recovery. No production data is deleted.

## Shell Job Held: Owner Unproven

`cron list` displays `owner-unproven` for an enabled shell job and `cron show <id> --json`
reports `ownershipError: CRON_SHELL_OWNER_UNPROVEN`. The job is still enabled, does not run
and sends no notice: the scheduler could not read the evidence that its owner is the operator
(not that the owner is someone else). `cron run` reports the trigger but the daemon runs
nothing.

Find the cause in the daemon log (`cron:runner`, "Shell cron held: owner could not be checked"),
logged at most once an hour per job. `reason` is `active_login_unreadable` (no active
`ravi login`, or its credentials cannot be read), `binding_unreadable_or_expired` (the
contact's Console binding is missing, older than its 24 h cache, for another installation or
unreadable) or `resolution_error` (with `cause`). Restore the evidence: `ravi login`, then
let the binding refresh (the link watcher revalidates it) or run `ravi link` again. The job runs
at its next scheduled time, or at the next 5-minute retry if it was already due; a one-shot that
came due meanwhile runs late.

A contact that was never bound to the operator, or whose link was revoked or removed (the
binding cache is deleted, which reads as missing), stays in this state for good: convert the
job to an agent prompt or recreate it from the operator's own authenticated turn. Do not
change its owner in the DB.

## Stale Agent on a Cron Job

### Symptom

`ravi cron list` shows `agent_missing` for an enabled job.

### Diagnosis

```bash
ravi cron show <id>
ravi agents list
```

The job references an `agentId` that no longer exists.

### Fix

```bash
ravi cron set <id> agent <valid-agent-id>
# or
ravi cron disable <id>
```

## Missing Reply Session

### Symptom

`ravi cron list` shows `reply_session_missing` for an agent job.

### Diagnosis

The `replySession` stored on the job does not resolve to a live session.
In main mode the runner can fall back to routing derived from a key. For an isolated run a derived key cannot authorize delivery. In a session with multiple chats, compare the last saved source at admission with the selected output, including the thread and any account override. If the last source was a different input, there is no binding. Repeated traffic on the selected output leaves the selection intact. Switching away and back or detaching and reattaching invalidates the pending binding. A resolved inspection describes the current configuration only. Check the run's turn and delivery results separately. A successful silent turn has no delivery receipt. A queued run from before output pinning may report `missing_target` even with a valid destination now. Do not replay it automatically.

### Fix

If the reply target is no longer needed:

```bash
ravi cron set <id> reply-session -
```

Otherwise recreate the target session or update the reply-session value.

## Admission snapshot diagnosis

A run records `cronRunAuthority` in runtime context metadata. Compare its admitted
owner with `cron show` only to explain a later transfer; never repair the running
turn by substituting the current owner. `enabled=false` stops future scheduled
runs, not the current one. A blocked/deleted admitted contact loses subsequent
owner-attributed access. An old queued run without a snapshot fails closed; after
review, admit a new run through the scheduler or explicit manual run. No deployment
or restart is part of validating this contract in isolated tests.

## Thread-mode runs

- `ravi cron show <id>` says where the runs report to, or that the report-to session no longer resolves (runs fail until `cron set <id> reply-session <session of the job's agent>`).
- A run's work: `ravi sessions read <agent>-run-<runId>` (the 20 newest closed runs of a job are kept).
- A run stuck open (its turn's end was never seen) is closed as failed by the next scheduled run after 2 h, with one error return to the parent; until then scheduled runs are skipped.
