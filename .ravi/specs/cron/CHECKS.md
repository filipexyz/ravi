# Cron / CHECKS

- In `src/runtime/session-trace.test.ts`, serialize the launch prompt and reopen the stores after isolated admission. Require one tracked publication after inbound sync selects the same output again. Verify the pending emission, queued synthetic receipt and idempotent settlement. Include a valid group alias and a threaded output on a second channel. Silent runs with and without a binding require no delivery.
- Require zero publications, no current source and `missing_target` for a moved, replaced or reselected output (including same-millisecond detach and reattach), a different input, stale session generation or agent, expired session, missing admission, or mismatched source, account, channel, chat, instance or thread. A previous worker destination cannot substitute. Reject lookups under a different job, worker or after the turn terminal.

- In `src/runtime/session-trace.test.ts`, dispatch a missing explicit reply session with an attached default chat through the request builder and host. Require zero publications, a successful turn, dropped delivery and a retained one-shot. Control for silence, a valid named session and default routing. Check media without assistant text is registered and emitted before the terminal.
- In `src/cron/runner-thread.test.ts`, use the real open-child check with a controlled clock, change the schedule during the run, then verify exactly one subsequent admission for every, cron and at. Race the schedule edit against admission and count sessions. Check the reply obligation at binding and in `src/channels/slack/automation-surface.test.ts` at publication.
- In `src/cron/delivery.test.ts`, verify both orders of registration failure and concrete loss, queued refusal, multiple receipts, unmatched reasons and missing job ids. Check repeated delivery failures in `src/cron/failure-notification.test.ts`.

- With a controlled clock in `src/cron/runner.test.ts`, count admissions and prompts across a database reopen and two due passes before reconciliation for both an interval with delete-after and an early manual one-shot. Cover late confirmation, drop, expiry, a stale due row, explicit manual retry and normal recurrence. Migration in `src/router/router.test.ts` must consume only the outstanding one-shot.
- After a failed turn, `src/cron/delivery.test.ts` must reconcile queued sends, final refusals and expiration in both event orders without replacing the error or claiming a second notice. In `src/cli/commands/cron-commands.test.ts` inspect text for queued, delivered, silent and doubly failed runs.

- In `src/runtime/session-trace.test.ts`, refuse the registration write with a SQLite trigger. Require exactly one authorized publication without a tracking reference, an ok turn, unknown delivery and a retained failed one-shot on both live and recovered terminals. Cover unresolved source and declared destination separately from suppressed, headless and silent turns. Check launch and continuation intent in `src/cron/runner.test.ts` and `src/runtime/delivery-queue.test.ts`.
- Check that a stale refusal cannot preempt a live claim or a confirmed send in `src/cron/delivery.test.ts`. Exercise the runner’s periodic pass just before, at and after expiry in `src/cron/runner.test.ts` and require only one notice and one prompt.
- Reproduce a missing instance in both orders through the gateway and runner in `src/gateway-session-trace.test.ts`. Check publication and silence in `src/runtime/session-trace.test.ts`, matching, queue receipts, expiry and overlap in `src/cron/delivery.test.ts`, restart and child closure in the runner suites, migration in `src/router/router.test.ts` and text and JSON inspection in `src/cli/commands/cron-commands.test.ts`.

- `src/runtime/session-trace.test.ts` checks terminal failure after tool use with 0, 1 and 3 successors and distinguishes replay from successor-only restarts after interruption. It forces response failure after completed tools and verifies one recoverable interruption, successor preservation and single settlement. `src/runtime/delivery-queue.test.ts` checks that adjacent non-cron input never shares an admitted turn in either order, with or without a channel binding. `src/cron/runner-thread.test.ts` checks 35/50/65-minute turns, scheduled admission, concurrent and late terminals, replay-safe reconciliation after DB reopen, and a failed row followed by a recoverable terminal.
- Router migration MUST create `cron_runs` without replaying existing jobs and preserve pending run identity and admitted notification owner across job deletion and DB reopen (`src/router/router.test.ts`).

## Test State MUST Be Isolated

- Every cron database test MUST create and clean its own isolated Ravi state, including
  `cron-db.test.ts`; a process-level state directory alone is insufficient because
  cleanup in another test file can remove that override. Tests MUST NOT fall back
  to the operator installation.

## Invalid Ownership MUST Reconcile Without Executing

- `bun test src/cron/` MUST prove legacy agent-owned shell jobs, including distant
  and unscheduled jobs, disable at load without executing or updating run history.
- The same suite MUST prove a second cycle/reload/manual trigger emits no second
  notice, ownership changes after timer arming are checked, and a failed notice
  never re-enables the job. Operator shell and agent-owned agent jobs still run.
- `bun test src/cli/commands/cron-commands.test.ts` MUST distinguish invalid shell,
  operator shell and agent-owned agent jobs in JSON and text without mutating rows.
- `bun test src/cron/runner.test.ts src/cron/automation-notice.test.ts` MUST prove the
  notice goes by direct message to the operator alone (a contact that owns the job is
  never messaged), never carries the command or the owner's id, and falls back to the
  main session's prompt, with the cron authority it carried, whenever the message
  does not reach the operator, also when the owner has a chat. Run the files
  separately if module mocks are shared.

## Unproven Ownership MUST Hold, Not Disable

Proven by a named test today:

- `src/link/connector-turn.test.ts` ("tells apart an owner shown not to be the operator
  from one that could not be checked"): `operator` and a contact bound to the active
  user are `operator`; a contact bound to another user, `agent:helper` and NULL are
  `not-operator`; a null binding, no active login and a throwing reader are `unproven`
  with `binding_unreadable_or_expired`, `active_login_unreadable` and `resolution_error`.
  `cronOwnerActsAsOperator` is asserted false only for the null binding.
- `src/cron/runner.test.ts`: an `unproven` shell job stays enabled, does not execute, records
  no run and sends no notice with no login and no binding, and stays enabled and sends no
  notice with a login and no binding (that case does not assert the absence of a run);
  a due one is pushed back at least 5 minutes at `start()` and, once the owner is proven,
  runs by a manual `triggerJob`; contact-owned `not-operator` jobs (a binding naming another
  user) still disable and notify.
- `src/cron/cron-db.test.ts`: `dbDeferShellJobForOwner` moves a due, enabled shell job of the
  same owner only later, leaves `lastRunAt`/`lastStatus` alone, and does nothing after the
  owner changed or on a disabled job.
- `src/cli/commands/cron-commands.test.ts`: an enabled `unproven` job shows
  `ownershipError: CRON_SHELL_OWNER_UNPROVEN`, `runsAsOperator: false` and `owner-unproven`
  in JSON and text, without mutating rows.

Stated by this SPEC but not yet proven by a named test (pending; do not read the lines
above as covering them):

- resumption by the scheduler timer (`runDueJobs`), not only by a manual trigger, with
  a controlled clock and the exact retry instant;
- the once-an-hour log limit, and a disabled job with an unproven owner in the runner;
- `retryInMs` in the log only when the next run was actually written;
- the verdict for `unknown`, and for an org that differs while the user matches;
  `cronOwnerActsAsOperator` false for no login and for a throwing reader;
- the `execution_type = 'shell'` and `next_run_at IS NOT NULL` guards of the defer UPDATE,
  and a concurrent reschedule between the read and the UPDATE.

## Distant Jobs MUST NOT Overflow The Timer

- `bun test src/cron/runner.test.ts` MUST prove a job more than 2,147,483,647 ms
  away arms a capped timer, re-arms when checked early, and neither dispatches
  nor changes the persisted due time before the job is due.

## List Output MUST Include Target State

```bash
ravi cron list --json --limit 5
```

- Each item in `items[]` and `jobs[]` MUST carry a `targetResolution` field. The check fails if the field is absent.
- Shell jobs without notification targets MUST NOT emit `agent_missing`. The check fails if they do.

## Doctor Cron Targets Check MUST Use Stable IDs

```bash
ravi doctor --json | jq '.checks[] | select(.id == "cron.targets")'
```

- The check id MUST be `cron.targets`. It fails if the check is missing.
- Findings MUST use stable ids (`cron.agent_missing`, `cron.reply_session_missing`, `cron.routing_derived_key`, `cron.routing_unresolved`). The check fails if an unexpected id appears.
- Evidence MUST be bounded (max 20 findings). The check fails if the findings array exceeds the cap.
- Fix hints MUST be safe read-only commands. The check fails if a fix hint suggests a destructive mutation.

## Cross-Agent Visibility MUST Follow Agent Grants

```bash
RAVI_CONTEXT_KEY=<viewer-ctx> ravi cron list --all-agents --json | jq '{visibility: .filters.visibility, owners: [.items[].agentId] | unique}'
```

- With no cross-agent grant, `owners` MUST contain only the caller's own agent id and `visibility` MUST be `scoped`. The check fails if another owner appears.
- With `view agent:<owner>` (or `view agent:*`), the owner's jobs MUST appear. Jobs with no `agentId` MUST appear only when the caller may view the default agent.
- With `modify agent:<owner>` but no `view`, the owner's jobs MUST NOT appear. The check fails if a write grant leaks read visibility.

## Denied Mutation MUST Say Permission Denied, Not Not-Found

```bash
RAVI_CONTEXT_KEY=<viewer-ctx> ravi cron disable <other-agent-job-id> --json
```

- For an existing job the caller may not modify, `error.code` MUST be `PERMISSION_DENIED` and the exit code MUST be 1. The check fails on `CRON_JOB_NOT_FOUND`.
- The envelope MUST NOT contain the job name, message, schedule, or shell command. It MUST NOT contain `agent:<owner>` unless the caller holds `view agent:<owner>`; when it does, `error.requiredCapability` MUST be `modify:agent:<owner>`.
- `error.denialId` MUST resolve through `ravi permissions resolve <denialId> --json` to a plan whose `missingCapability` is `modify:agent:<owner>`.
- The job MUST be unchanged afterwards (`cron show` from an authorized principal), and no `ravi.cron.refresh` MUST have been emitted.
- `cron show <other-agent-job-id>` without `view agent:<owner>` MUST still return `CRON_JOB_NOT_FOUND`.
- With `modify agent:<owner>` or `admin system:*`, the same `cron disable` MUST succeed with `status: "disabled"`.

## Cron Creation MUST Be Durably Idempotent

- Repeating `cron add` with the same explicit idempotency key and the same normalized input MUST return the original target with `changedCount=0`.
- Reusing an explicit key for different input MUST fail.
- Replaying the same observer rule/source-turn/action after a one-shot target was deleted MUST NOT recreate the cron.

## Admission Authority MUST Survive Job Mutation

- `bun test src/cron/runner.test.ts` MUST dispatch a contact job, classify its
  runtime context, transfer to the operator mid-turn, and still classify as the
  contact. The next dispatch MUST use the operator. Cover main and isolated
  sessions, queued consumption, continuations, and the reverse transfer.
- The same suite MUST refuse owner-attributed calls after the original contact
  is blocked or removed, even when the job has transferred to the operator.
- Disabling a job MUST preserve admitted authority while stopping subsequent
  scheduled dispatch. One-shot auto-deletion MUST preserve admitted authority.
- Shell execution MUST carry the captured authority after a transfer, overriding
  an env-file replacement. Missing or malformed prompt snapshots MUST refuse.
- `bun test src/runtime/runtime-request-context.test.ts` MUST retain the admitted
  contact/chat overlay when ownership changes before queued consumption.
- `bun test src/link/connector-turn.test.ts src/cloud-auth/turn-actor.test.ts`
  MUST prevent promotion through a later operator identity link and prevent a
  blocked operator-linked contact from falling back to contact/Console authority.

## Failure correlation

- `bun test src/cron/runner.test.ts src/cron/failure-notification.test.ts src/cron/turn-outcome.test.ts` covers failure before publish acknowledgement, recreation, overlapping runs, duplicate terminals, unknown/mismatched provenance, admitted owner after transfer/deletion and one-shot retention. Run files separately if module mocks are shared.
- Failure delivery rejection/no owner target MUST retain the inbox record without leaking raw provider errors; repeated notices MUST share a run dedupe key.
- `bun test src/cron/runner.test.ts` MUST show startup failure reconciliation off the readiness path: `start()` returns while failure delivery is held (channel online and offline); `stop()` admits no further report; `stop()` returns after about a second while a delivery is stalled, leaving the report pending for a fresh start to retry; the loop yields the event loop between reports that settle locally; a report whose stored notice does not parse is recorded once in the inbox and settled, neither retried nor raised by `stop()`; a report whose mark the database refuses (after the delivery) does not stop the reports behind it, its failure being raised by `stop()` up to the recorded bound; and a `stop()` that raised stays failed on later stops, as the shutdown latch requires (also pinned by `src/cron/runner-shutdown.test.ts`).
- `bun test src/runtime/delivery-queue.test.ts src/runtime/turn-provenance.test.ts src/runtime/prompt-subscription.test.ts` verifies run separation, continuation identity and pre-turn failure provenance.
- `bun test src/runtime/intake-failure.test.ts` MUST pass a persisted cron run through the real cold launcher with an incompatible model and with a missing agent, then recreate the runner and verify the terminal state and retained one-shot. A permanent intake drop MUST preserve the original run identity.

## Failure Alerts MUST Resolve When The Job Recovers

- `bun test src/cron/failure-notification.test.ts` MUST prove: a successful run closes every open failure of its job admitted before it, one `cron.failure.resolved` event each, more than one page of items included; a failure admitted after (or in the same millisecond as) the successful run stays open; another job's failures and items a person closed are untouched; reading a resolved item keeps it `done`; recording a delivery outcome (sent or failed) after the job recovered does not reopen the item. A failure resolved before its notice went out produces no report at the next start; an unresolved one still does.
- `bun test src/cron/runner.test.ts` MUST prove the runner wiring: re-dispatch keeps the alert open, the completed turn closes it with `cron.failure.resolved`, and an older run that completes ok after a newer run failed leaves the newer alert open.

## Failure Acknowledgement MUST Only Settle

- `bun test src/cron/failure-ack.test.ts` MUST prove `cron ack-failures` groups pending
  failed runs by job, never selects runs of jobs the caller may not modify (they are
  counted as denied), narrows to one job with `--job`, and marks exactly the selected
  runs reported without sending anything.

## Failure Notices MUST Aggregate And Stop Retrying

- `bun test src/cron/failure-notification.test.ts` MUST reproduce the pile-up: 42 failed runs of
  3 jobs with the owner's WhatsApp offline produce one digest on the owner's next chat with a
  line per job ("31 falhas", "10 falhas", "1 falha"), the offline chat is never tried, and every
  run settles. It MUST also prove: every owner chat offline → no send, settled undeliverable
  (`owner_chats_offline`) at once; no owner chat → undeliverable (`no_owner_chat`); an erroring
  delivery settles after 3 attempts and is not tried again; a second live failure of a job
  inside the window sends nothing and one after it sends; a failure older than the window
  settles as stale without a message. The window MUST hold with 60 newer items of other jobs and
  after the owner marks the notice done; the next notice MUST count failures since the last one;
  a connected chat MUST be tried before one whose state is unknown; a digest MUST cap at 20 lines.
- `bun test src/cron/runner.test.ts` MUST prove a report acknowledged while the start gathers the
  backlog is not sent.
- `bun test src/cli/commands/cron-commands.test.ts` MUST prove `cron ack-failures` rejects a blank
  `--job` (exit 2), is a dry-run without `--execute` (exit 3), and settles only jobs the caller can
  both see and modify.
- `bun test src/cron/runner.test.ts` MUST prove failed runs drained at start go out as one
  digest ("falhou 2 vezes" for one job), online and offline, and that a run whose report was
  delivered but cannot be marked stays pending while the others settle.

## Thread mode

- `bun test src/cron/runner-thread.test.ts` MUST cover: a fresh child per run, named after the run id, with the job's authority and no source; silent close and runtime release; one automatic return read from the run's own history; `@@SILENT@@` closing silently; no second return after an explicit close; one classified error return on failure (raw provider text absent); another agent's parent refused with no child; the main-session fallback; a scheduled run skipped while the previous one is open; a stale run closed as failed; a run whose turn a restart dropped held at 35 min (no verdict yet), closed at 50 min after the real orphaned-turn recovery's `defer_next_schedule` verdict with its admission failed and the next slot run, and the new run still holding the slot at 65 min; such a run kept open when its session ran a later turn; a cron run whose turn the daemon's own shutdown aborted (`shutdown_all`, automation authority, the run's id in its provenance) held at 35 min, closed at 50 min even after another origin's turn ran in the session with its admission failed and the next slot run, and the new run still holding the slot at 65 min, kept open with its admission `pending`, nothing returned and one launch when the same run's turn ran again, and its admission failed in the write that closed the child (proven by a return that could not be published, then delivered once on the next pass with nothing left to close); the background reconcile closing it once and nothing on a second pass; pruning removing sessions too.
- `bun test src/cli/commands/sessions-automation-run.test.ts` MUST cover `close-thread --return` (delivered once, `THREAD_CLOSED` after), the silent close, `report` keeping the run open, and the Slack-only wait flags refused.
- `bun test src/cli/commands/cron-commands.test.ts` MUST cover `--thread`, `--report-to`, the refused pairs on `cron add` and on `cron set agent|reply-session`, the usage errors, and the `--isolated` warning.
- `bun test src/router/router.test.ts -t "automation child-run"` MUST create the child-run table on reopen and refuse unknown states.
- `bun test src/automation/child-runs.test.ts` MUST cover: the parent notice quoting the run's text line by line (a `[System]` line of it never at line start); the refusal of a run's own session and of an ephemeral session as a parent; pruning removing the run's transcript; a pending return delivered again; a return undelivered for a day given up with the owner told and then prunable; a run open past the stale limit closed with one error return and its runtime released; a cron run whose turn a daemon shutdown aborted closed at once even after another origin's turn ran in its session, and left open when the same run's turn ran again or the shutdown evidence is absent, and a trigger's run left open; the evidence read again in the closing write (a replay of the run begun since keeps it open and its runtime unreleased); the settle hook run in the closing write, undoing the close when it throws, with no return, no runtime release and the slot still taken (`runner-thread.test.ts` and `child-runs.test.ts` each prove one of the two callers, and the next pass closes it), and the job's closed runs trimmed after an early close (a job already at the retention limit keeps that many); reconciliation stopping when its runner stops. `bun test src/runtime/crash-recovery-store.test.ts` MUST prove the shutdown evidence needs the `aborted` status, the `shutdown_all` reason, automation authority and the run's own id in the provenance, ignores an attempt that started before the run opened, tells two aborted runs of one session apart by their ids, and is voided only by a later attempt of the same run, one recovered from the aborted attempt or one with unreadable provenance.
- `bun test src/triggers/__tests__/runner-thread.test.ts` MUST cover: a `--thread` fire in a fresh run-id-named session with no source (not the creator's frozen chat) and no owner lending; a fire skipped while the previous run is open; the run's reply returned once when its turn ends and the runtime released; one classified error on a failed turn; no run when the report-to session belongs to another agent.
- `bun test src/cli/commands/triggers.test.ts` MUST cover the `--thread` conflicts, the `--session isolated` deprecation warning and its Bases exception, and the report-to pairing.
- Each guard of thread mode is killed by a test: the run session counted as trigger-originated (`isTriggerOriginatedEvent`), the trigger watcher leaving cron runs alone, the fire-time refusal of an unstable parent, the `triggers set` mode conflicts before authorization, and the `--report-to` the caller may not modify read as not found (cron and triggers).
- `bun test src/cron/failure-notification.test.ts` MUST show an agent-owned job's failure told once to that agent's main session (not to a chat, joined within the window, bounded retry then `owner_agent_unreachable`, one digest for several jobs, free-text job name kept on one bounded line) and an unknown-owner failure settled with no message.
- `bun test src/cron/failure-notification.test.ts` MUST cover the undelivered-return notice (sent once with the origin and where to look, inbox item per run, nothing for an unowned run, settled with no reachable chat); `bun test src/cron/runner-thread.test.ts` MUST show the leader's reconciliation telling a trigger's owner.
- `bun test src/cron/failure-notification.test.ts` MUST show the undelivered-return window: 24 losses of one origin send one message, another origin its own, and the next loss after the window counts the 24; a contact owner gets no command and no internal name. `bun test src/automation/child-runs.test.ts` MUST loop over every control but tab (C0, DEL, C1) and LS/PS and find every line of the run's text quoted.
- `bun test src/channels/slack/automation-surface.test.ts` MUST show a run's Slack thread starting with the run's launch (the job's envelope, no bootstrap origin, the thread as source), the run bound to the thread's session, nothing published on a replayed finalization, the launch published on a creation retried after a failed publish (same message id), nothing started in the late thread of a closed run or of a run whose row is gone (and that thread closed), the run closed without a return when a person closes its thread, no surface for a parent with no Slack chat, and a parent answering in WhatsApp with a Slack chat attached for input never shown in Slack; `src/channels/slack/thread-turn-health.test.ts` MUST show no `thread.attention` for a run's failed turn while an ordinary thread beside it still gets its notice; `src/automation/child-runs.test.ts` MUST show a stale run reported as stale-closed even when its error return could not be published, the launch handed back until `markChildRunLaunched`, no bind on a closed run, a surface that refused to close asked again by reconciliation and its run kept until then (pruned after a day); `src/cron/runner-thread.test.ts` and `src/triggers/__tests__/runner-thread.test.ts` MUST show a thread job or trigger headless unless it asked for visible runs, a visible run publishing nothing until bound with the visible prompt note, the trigger's launch without owner lending, the outcome/close after the bound turn, a visible fire's thread session counted as trigger-originated (a cron run's not), and a stale visible cron run failing its admission so a one-shot is deleted after a later success; the CLI tests MUST refuse `--visible` without `--thread`, keep `threadVisible` absent unless asked, refuse `visible` on a non-thread job or trigger and turn it off when leaving thread mode; `src/router/router.test.ts -t automation` MUST rebuild a first-version table with its rows. Each guard is proven by a mutant that undoes it and fails these tests.

### Child execution identity

Run `bun test src/cron/closed-run-turn-gate.test.ts` with synthetic state and mocked transports. Cover the runner's return, late JobsRunner notification, queue, abort stash, debounce, release after a name change, retention deleting both run and session, and task and credential wakeups. Assert no start or session recreation after prune and preserve the new owner's stash, snapshot and start after a name change. Keep an ordinary conversation and an open run as positive controls.

For COR-N2, deliver visible job outcomes with and without a wire execution ID before and after pruning. Exercise jobs from both sides of closure and an unbound historical row. Verify zero starts from stale outcomes, human admission throughout and an independent job start after pruning.

For 5039064433, give a closed visible run's name to an ordinary session. Create an independent job, return the name and prune. Check the independent job remains unbound even if registration later supplies a matching context. Exercise historical jobs with matching, foreign and absent turn evidence. Only the matching historical job may acquire the execution ID. Verify completion in the ordinary session.
