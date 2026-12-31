---
id: cron
title: "Cron"
kind: domain
domain: cron
capabilities:
  - scheduling
  - shell-execution
  - agent-prompting
  - target-resolution
tags:
  - cron
  - scheduling
  - runners
applies_to:
  - src/cron
  - src/automation
  - src/cli/commands/cron.ts
  - src/cli/cron-show-output.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Cron

## Intent

Cron jobs are scheduled tasks that fire prompts to agents or execute shell
commands at specified times. The cron subsystem covers scheduling, execution,
target resolution, and operational inspection.

## Invariants

- Cron jobs MUST NOT mutate routing, sessions, agents, or channel state, beyond the execution sessions a job owns (its isolated session, its thread-mode run sessions).
- Cron timer delays MUST stay within the signed 32-bit millisecond limit.
  Jobs further in the future MUST be rechecked and re-armed without dispatching
  before their persisted due time.
- Shell jobs and agent jobs are distinct execution modes with different target semantics.
- Target resolution MUST be read-only and computed at inspection time.
- `cron add --idempotency-key <key>` MUST create at most one normalized action for that key and MUST reject reuse with different action content.
- Cron creation from an observer turn with source turn ids MUST automatically derive durable idempotency from `(ruleId, sourceTurnIds, cron.add, action fingerprint)`.
- Reaction idempotency MUST survive deletion of the target cron, including `--delete-after` one-shots, so replaying the source observation cannot recreate it.

## Visibility And Authority

### Bind each run at admission

- Immediately before execution, the runner MUST read the current job once and
  capture its owner principal, operator eligibility and creator chat together
  with that job's instructions. A NULL owner captures as `unknown`, not the operator.
- Agent prompts MUST carry this snapshot through durable queues, runtime context
  creation/refresh and host continuations. Shell commands and their error prompts
  MUST carry the same admission snapshot. It is trusted internal producer data,
  never model text or a CLI caller's replacement for a live runtime context.
- Owner-attributed calls (connectors, Bases, Pages access and Knowledge) MUST
  classify against the admitted owner, never reread `cron_jobs.owner_principal`.
  Creator-chat overlays MUST use the admitted contact/chat with current grants.
- Ownership transfers and edits MUST affect only the next admitted execution.
  Linking a contact to the operator later MUST NOT promote an admitted run's
  operator eligibility. Current identity checks MAY reduce that eligibility.
- `enabled=false` MUST prevent subsequent scheduled admission; it MUST NOT cancel
  an already admitted run. Deleting a job, including one-shot auto-deletion,
  MUST NOT invalidate its already admitted snapshot. Explicit manual run semantics
  remain unchanged; disabling is a scheduling action, not an emergency stop.
- Blocking or removing the admitted contact MUST refuse subsequent owner-attributed
  calls, even after the job transfers to a healthy owner. Refusal MUST NOT expose
  a contact fallback that Console could authorize. Checks do not undo effects
  already performed or terminate an already spawned OS process.
- A missing, malformed or mismatched snapshot MUST fail closed for owner-attributed
  calls. Old queued prompts without it MUST NOT recover authority from live jobs;
  let them fail and admit a new execution through the runner if still wanted.

### Reconcile shell ownership

- An entry guard without reconciliation of existing state leaves dead capability
  appearing active. Reviews of new guards MUST cover persisted state, scheduler
  load/cycles, manual execution and operator-visible status, not only creation.
- Before arming timers (including load and config refresh), and immediately before
  execution, the scheduler MUST check shell ownership with `cronOwnershipCheck`,
  which reads `cronOwnerOperatorVerdict`. The meaning of operator and
  operator-bound contact stays unchanged; a legacy NULL owner is nobody
  (cli/connectors 13). The verdict has three answers:
  - `operator`: the owner is `operator`, or a contact whose binding is readable,
    names the active Console user and, when both sides have an org, the same org.
    Only this answer lets a shell job run.
  - `not-operator`: shown by an owner that is not `operator` or a contact (an
    agent, `unknown`, a legacy NULL), or by a readable binding that names another
    Console user or org.
  - `unproven`: neither could be shown because the evidence could not be read: no
    active login, no readable binding for the contact (missing, expired, other
    installation or a failed read) or a throw while resolving. The reason is one of
    `active_login_unreadable`, `binding_unreadable_or_expired`, `resolution_error`.
- An enabled shell job whose owner is `not-operator` MUST be disabled
  atomically and have its next run cleared. It MUST NOT execute, count as a run,
  overwrite past outcomes, be deleted, or automatically regain enabled state.
- An enabled shell job whose owner is `unproven` MUST NOT execute and MUST NOT be
  disabled, notified about or counted as a run. A job that is due is pushed back
  5 minutes by a write that moves `next_run_at` later only, for the same owner,
  without touching past outcomes (`dbDeferShellJobForOwner`), so the timer does not
  spin on it. It runs once the owner reads as `operator`; a one-shot job that came
  due in the meantime therefore runs late, not never. The cause (code
  `CRON_SHELL_OWNER_UNPROVEN`, the reason and, for a throw, its message) is logged
  at most once an hour per job. No notice reaches the operator: a job held for a long
  time is visible only in `cron list` and `cron show`.
- The winning enabled-to-disabled transition MUST emit one high-severity log and
  send one notice, even without `onError`, by direct message with no model in the
  path (`src/cron/automation-notice.ts`, the delivery cron failures use). It goes
  to the operator alone: the owner does not act as the operator, so only the operator
  can recreate the job, and the owner (it can be a contact) is not messaged, because
  the message would reach a third party over the instance where Ravi last saw them,
  about something they cannot act on. When that message does not reach the operator
  (no contact, or more than one, is tagged as the operator, or the delivery fails)
  the notice MUST fall back to one diagnostic prompt to the default agent's main
  session, which is the operator's, so the operator is never left without it. It MUST
  omit command text, env, output, the owner's id and other secret-bearing data.
- Repeated cycles, competing runners and reloads MUST NOT repeat the notice. An
  explicit re-enable starts a new transition if ownership is still invalid.
  Notice delivery is best effort: failure is logged and MUST NOT re-enable or retry
  the job. This is at-most-once notice submission, not guaranteed delivery.
- Read-only list/show MUST derive `ownershipError=CRON_SHELL_NOT_OPERATOR` for
  shell jobs whose owner is `not-operator`, `ownershipError=CRON_SHELL_OWNER_UNPROVEN`
  for `unproven` ones (null otherwise). Text list MUST display `invalid-owner`
  before reconciliation and `disabled-owner` afterwards for the first, and
  `owner-unproven` for an enabled job in the second, not an active status.
- This policy MUST NOT apply to agent jobs or change creation, approval or owner
  classification rules. Target-resolution failures remain diagnostic only.

Cron jobs follow `permissions/resource-visibility` for owned runtime resources:

- A job's effective owner is `job.agentId ?? defaultAgent`.
- `cron list --all-agents` / `--agent <id>` MUST include jobs of every agent the caller may read (own, `view agent:<owner>`, superadmin, operator) and MUST report `filters.visibility` (`scoped` | `full`).
- `cron show` of an unreadable existing job MUST look like a missing job (`CRON_JOB_NOT_FOUND`).
- `cron enable/disable/set/run/rm` on an existing job the caller may not modify MUST fail with `PERMISSION_DENIED` (exit 1), never `CRON_JOB_NOT_FOUND`; `modify agent:<owner>` or superadmin is required. The denial MUST NOT include job metadata and MUST NOT name the owner unless the caller can view that agent.
- Denied mutations MUST NOT write and MUST NOT emit `ravi.cron.refresh` / `ravi.cron.trigger`.

## Failed agent runs

- Dispatch MUST NOT count as completed work. Register pending dispatch before publishing the prompt, so immediate launch failures cannot race the registration.
- Failed/interrupted agent runs MUST notify the job owner directly through outbound delivery, without requiring an LLM turn. Classify the reason as configuration, credential, timeout, interruption, delivery or execution; raw provider text MUST NOT enter the notification.
- A job an agent owns (`ownerPrincipal` `agent:<id>`) answers to that agent, not to a person's chat: its failure MUST be told to the agent's main session as one `[System] Inform: [from: cron:failures]` notice (job id, bounded one-line name, count, last failure time, classified reason; no raw provider text), without requiring a person. The same window and digest rules apply (inbox event `cron.failure.notified` with channel `agent-session`); an agent with no main session is retried at most 3 times across starts, then settled as undeliverable (`owner_agent_unreachable`). A job whose owner is unknown still owes nobody: the inbox item is the report (`cron.failure.unowned`).
- A job that keeps failing MUST NOT message its owner once per run. Failures found at start MUST go out as one digest per owner, one line per job with its count, the last failure time and reason; a live failure sends at most one message per job per 24 h window, and later failed runs of the job in that window join it (inbox event `cron.failure.aggregated`). The window is read from every inbox item of the job, whatever its status (an owner who marks the notice done does not reopen it) and however many other items exist; the next message counts every failure since the last one. A digest lists at most 20 jobs and sums up the rest in one line. A failure older than the window found at start is history: it stays in the inbox and settles without a message (`cron.failure.stale`).
- Delivery MUST NOT prefer an owner chat known to be offline: chats are ordered connected first, then unknown (the setting `knowledge.owner.target` first among them, then WhatsApp, then the rest), and chats known to be offline are skipped. With no reachable chat of the owner (none resolves, or all are offline) the report MUST fail closed at once as undeliverable with the reason (`no_owner_chat`, `owner_chats_offline`) and MUST NOT be replayed at every start; a delivery that errors is retried at most 3 times across starts, then settled the same way. The inbox item stays open until the job recovers (below); recording a delivery outcome MUST NOT reopen an item that was already closed.
- The existing local inbox MUST retain failed work, including when no owner delivery target resolves or delivery fails. Do not fall back to unrelated sessions or the operator for a contact-owned job. A delivered notification MUST be deduplicated per job/run, including after runner recreation.
- A failure alert is about a state: when the aggregate outcome of an agent run is ok, every open `cron/run_failed` item of that job whose run was admitted strictly before the successful run MUST close as `done` by `system`, with inbox event `cron.failure.resolved` (payload `jobId`, `supersededByRunAdmittedAt`). The order is the run admission order `settleCronRun` uses, never the order outcomes arrive: a run admitted later (a manual run that failed while an older scheduled run was still going) keeps its alert open, and so does a failure admitted in the same millisecond. Other jobs' items and items a person already closed are untouched (no second event). Resolution never throws into the run that succeeded. A resolved failure is settled: if its notice had not gone out yet (owner chat offline), no message is sent for it later. Reading an item (`inbox read`) MUST NOT reopen a closed one.
- An agent admission consumes an `at` or `deleteAfterRun` schedule, including an early manual launch. Clear `next_run_at` in the admission transaction and reject a stale scheduled slot there. Neither waiting for delivery, restart nor failure arms a new attempt. Preserve ordinary recurring schedules and explicit manual launches. When adopting an outstanding one-shot from the previous schema, clear its consumed slot as well.
- Agent one-shots MUST remain inspectable on failure; delete-after applies only after a successful aggregate outcome. The scheduler MUST NOT replay a partially executed job merely because it was interrupted.
- Persisted failures predating this change MUST remain discoverable through cron list/show; deployment MUST NOT re-run them or change owners/providers automatically. Reconcile each pending run with its owner before repeating side effects.

- The owner MAY settle unreported failures without receiving them (`ravi cron ack-failures`, dry-run by default, `--execute` to apply), for when the owner's direct channel is gone for good. Settling MUST only mark the run reported: nothing is sent, the run stays `error`, and its diagnostics and inbox item stay. The caller settles only runs of jobs it may modify (owner from the stored notice; unreadable notices count as the default agent's); the rest stay pending and are counted as denied.

### Agent response delivery

- A targeted assistant reply or generated attachment sent via the response gateway MUST attempt to register its emission before publication and before the logical terminal. Match the admitted run, job, bound session and emission. Do not infer correlation from the latest job, a session name, timestamps or response text. A visible child may bind only through its own automation row.
- If registration throws or is refused, the host MUST still publish the authorized response once without a tracking reference. It MUST carry `unconfirmed` on both the live logical terminal and its durable receipt. The runner records `unknown` in the terminal transaction unless there is stronger evidence of loss. Never infer success from the missing registration.
- For an isolated run with an explicit reply session, admission MUST pin the live same-agent session generation, selected output subscription, selection time and account. The saved source (with any job account override) MUST identify that output, including its thread. A different input chat in a multi-chat session is insufficient. Group aliases require reciprocal identities and the same canonical group in that instance.
- At turn preparation, including after a store reopen, the pending run (no turn terminal), job ID, worker, session generation, output selection, account, channel, chat and thread MUST still match. Editing or deleting the job does not retarget an admitted run. Missing or stale evidence MUST clear the turn source and fail closed without using a worker attachment, previous destination or derived key. This grants no inbound subscription.
- The binding authorizes a destination, not a new retry. Rechecking it for a continuation MUST NOT consume another delivery receipt. Existing emission IDs and receipt reconciliation handle repeated confirmations. A pending binding alone does not guarantee deduplication of distinct emissions before the turn terminal.
- An assistant reply or generated attachment with an unresolved source chat, explicit reply session or visible run surface MUST fail closed as `dropped/missing_target`, without publishing to another chat. Deliberate suppression, sentinel observation, silence and source-less headless work without a requested destination impose no delivery requirement. An explicit destination that failed to resolve MUST remain unresolved through turn preparation, continuations and emission, even with a default or previously bound chat. A thread parent is a return path, not a chat destination. This is run evidence, independent of the read-only inspection in `cron/target-resolution`.
- `cron_runs.turn_status` records the logical turn result. `delivery_status` and `delivery_reason` record the response outcome and a bounded code. `status` combines them. A turn error wins and retains its diagnostic. A completed turn with a dropped, failed or unconfirmed delivery MUST end in error. All registered replies must settle before success. A lost part wins over a delivered part. Duplicate observations are inert. A turn without a targeted reply, deliberate silence, empty output, duplicate media and internal consumers require no send. Commentary and runtime notices do not determine the job result.
- Queuing MUST leave the run pending. The runner checks durable outbound receipts by publication job and session on completion and its periodic pass. A claim is pending. Multiple receipts for one job and session are ambiguous and MUST expire as unknown unless uniquely resolved. A concrete loss on a registered emission can refine an unconfirmed delivery after settlement without repeating the notice. Suppression or a final refusal that released that claim is a failure. An older owner’s refusal cannot override a live claim or a sent, persisted or complete receipt. Missing evidence two hours after turn completion becomes unknown on reconciliation. Neither delivery observations nor expiry may restart work, republish a response, advance the schedule, reopen a child or repeat its return. A child closes on its turn terminal independently.
- A failed or interrupted turn settles the aggregate immediately. Outstanding deliveries still use the same receipt and expiry rules, in either order. Updating delivery after a turn failure MUST NOT change the aggregate, replace the original error, emit another notice or repeat child closure.
- Only the admission referenced by the job may update its snapshot. A later dispatch failure or shell result clears the reference. Preserve successful historical rows without fabricating receipts. Failure reporting uses the admitted owner and the existing deduplication and aggregation rules. Never copy transport text into the job error.

### Durable execution correlation

- Each admitted agent execution MUST have a unique run id, persisted with its target session, admission time and notification owner before publication. The runtime MUST preserve that identity through queued turns, continuations and failures before startup; adjacent cron runs MUST NOT coalesce into one physical turn.
- Terminal outcomes MUST match run id, job id and target session, and settle the run at most once. Session names or timestamps alone MUST NOT attribute an unmarked failure. Missing legacy run provenance stays unassigned rather than guessing an owner.
- A queued successor MUST NOT suppress a terminal failure. A credential retry requires the replayable input of the failed turn itself. For stream loss, direct interruption and suppressed transport failure, a replayed interruption MUST leave the admission pending on both live and durable paths. Recovery MUST isolate each row before the stale sweep. Before transport, a logical cron terminal with a durable attempt records `cron.turn_terminal`. Reconciliation MUST require the matching attempt, turn, runtime run, session, job, admission, terminal state and time. A physical failure alone may have been retried. Legacy rows without this evidence MUST remain untouched by reconciliation.
- Older outcomes MUST NOT overwrite the newest admitted job status. A one-shot MUST NOT be removed while any admitted run is pending; deletion requires the newest admitted run to have succeeded. Earlier failures remain in the run ledger and inbox even if a later successful retry removes the job.
- Job edits, transfers and deletion MUST NOT change a run's notification recipient. Failure notices MUST deduplicate by run id, including admissions in the same millisecond. Unreported durable failures MUST be reconciled on runner startup.
- Startup failure reconciliation MUST run in the background: a backlog or an unavailable delivery channel MUST NOT delay daemon readiness, and reports that settle locally MUST yield the event loop between them. A report whose stored notice cannot be parsed is bad data: it MUST be recorded once in the inbox (no message is sent, because its recipient lives only in that notice) and settled, so it is neither retried nor raised at shutdown. A report that fails unexpectedly (a refused write, say) MUST NOT stop the reports behind it: it stays pending. Stopping the runner MUST stop admitting further reports and wait for the report in flight for about a second at most, because the daemon stops its components one after another inside a single shutdown guard; unsuccessful, unattempted and unfinished reports stay pending for the next start (an unconfirmed send may be sent again). Reconciliation errors MUST remain observable to shutdown (a bounded number are kept for it; every one is logged). A stop that raised stays failed: a later stop of that runner raises again, and the module runner is kept for the same reason, because retrying cannot certify success after a failed shutdown (the latch in `quality/state-boundary`).

## Thread mode

The contract below is shared by cron jobs and agent triggers (`triggers add --thread`, the core in `src/automation/child-runs.ts`); trigger specifics are at the end of the section.

> Superseded in part by `tasks/attempts` (draft target model, 29/11/2026): each run becomes an attempt owned by its job (`cron:<job>` or `trigger:<id>`), numbered within the job, with no task unless the run records a commitment. A run on a Slack surface is one attempt with one adapter row, not two executions. Every rule below stands until migration phase 2 lands.

- An agent job MAY run in thread mode (`cron add --thread [--report-to <session>]`, `cron set <id> session thread`). Each run MUST open a fresh child session `agent:<agent>:cron:<job>:run:<runId>`, named after the whole run id (never truncated), so no run takes the name or the history of an earlier one. Only that run enters it.
- The run reports to the job's reply session, else the agent's main session. That parent MUST be a lasting session of the job's agent: never a trigger's own session, an automation run's own session (pruned after it closes) or an ephemeral session. A job created inside a run reports where that run reports. These are refused  by `cron add` and `cron set agent|reply-session`, and the runner fails the run (`THREAD_PARENT_MISSING`, `THREAD_PARENT_OTHER_AGENT`, `THREAD_PARENT_UNSTABLE`) without opening a child.
- The run's prompt MUST carry the same authority envelope as the other modes (`_cronAuthority`, `_cronRunId`). A headless run has no source: its replies reach no chat. The core surface is headless; a channel adapter MAY add a visible surface (a Slack thread, opt-in with `--visible`, see Surfaces) without changing this contract; a visible run's replies reach only its own thread in the parent's output chat.
- The run's text reaches the parent quoted line by line under a label that it is data, not instruction: a run may have read untrusted data, and no line of it can pass for a line of the notice (a `[System]` one). Every line break counts (`\r\n`, `\r`, `\n`, NEL, LS, PS), and the job's or trigger's free-text name is JSON-quoted on the notice's first line.
- The run reaches its parent only through `sessions report` (progress) and `sessions close-thread [--return]` (once). A return on a closed run MUST fail (`THREAD_CLOSED`), never be dropped as delivered. A return is a `session.return` prompt carrying text only.
- When the run's turn ends and the run is still open, the runner MUST close it: the final reply, read from the run's own message history, reaches the parent once; `@@SILENT@@` or no reply closes silently; a failed or interrupted turn sends one error return with the classified reason, never raw provider text. The owner's failure notice comes first: a parent that cannot be reached never delays it.
- While a thread is open, advance ordinary recurring schedules without changing the outcome. Defer a newly armed one-shot by one minute at a time, only if the same slot remains armed. A previous success MUST NOT delete the new schedule. A manual run may proceed. A rejected admission MUST NOT create a private child session. Close a run open longer than two hours as failed with one error return and the normal owner notice. Only a new admission consumes a rearmed slot.
- After a run closes, the runner releases the child's runtime and keeps the job's 20 newest closed runs; older ones are deleted with their sessions and transcripts. A run whose return is still pending is kept.
- The leader reconciles runs in the background every 5 minutes (never on the readiness path): a return left `pending` because its publish failed is delivered again; one still undelivered 24 h after its run closed is given up (`error` without `parentNotifiedAt`), its owner told by direct message under the failure notice's rule (cron and trigger alike, through the owner's reachable chats): at most one message per cron or trigger every 24 h, a loss inside the window joins the last notice and the next one counts every loss since; an operator gets where to look (CLI), a contact gets the product sentence only (no command, no internal session name, the name on one line); the inbox item is the record, one per run. The run becomes prunable. Stopping the cron runner waits for the pass in flight, which stops between runs. A run open longer than 2 h (its job disabled since, its turn's end never seen) is closed as failed with one error return and its runtime released. A run whose turn a daemon restart dropped does not wait for the 2 h limit: when the boot's turn recovery recorded an applied `defer_next_schedule` verdict for a turn attempt of the run's session that started at or after the run opened, and no later attempt ran in that session, the run is closed the same way (error return, cron admission failed, runtime released), at the job's next due pass or at this reconciliation, whichever comes first, so the job's next slot runs. Scheduled turns are never resumed after a restart, so that turn never ends. A cron run is closed the same way, without waiting for any verdict, when the daemon's own shutdown aborted that run's turn: an attempt of the run's session that started at or after the run opened, whose turn provenance carries the run's id, that ended `aborted` with the terminal reason `shutdown_all` and ran under automation authority (`restartTurnAuthority.automation`, which a restart never resumes). A graceful shutdown records no logical terminal for such a turn, so nothing else would close the run. Unlike the verdict, a later turn of another origin in the session (a detached job reporting back, a message) does not hide this evidence; a later attempt of the same run, one recovered from the aborted attempt, or one whose provenance cannot be read, does. The evidence is read again inside the write that closes the run: a run whose own turn began again since the list was read stays open and its runtime is not released. The run's child closes and its cron admission fails in that same write, so a crash before the error return reaches the parent leaves nothing `pending` that no later pass would look at; if that write is undone (the admission write fails, the lock is refused) nothing the close would have done happens: the run stays open and keeps holding the slot, its runtime is not released and no new run launches, and every later pass tries the close again, the 2 h limit included, because it goes through the same write: a run whose settle keeps failing stays open until a pass whose write succeeds. The failure notice stays owed (`error`, unreported) and is delivered by the failure-report loop. This settles an interruption, it does not consume a logical terminal, so it needs neither `cron.turn_terminal` nor the job id on the attempt. A detached job the cut turn started keeps running; if it ends after the run closed, its outcome is refused like any non-human input to a closed run (as after the 2 h limit), and its log and exit status stay with `ravi jobs`. Without either evidence (no recovery yet, a later turn in the session that is not independent of the dropped one, unreadable ledger) the run stays open and only the 2 h limit closes it.
- Delivery to the parent is at least once: the publish is deduplicated by a fixed message id inside the stream's window; a crash between the publish and the `returned` mark followed by a retry after that window can deliver twice.
- `--isolated` (`session isolated`) is deprecated: still accepted and executed as before, with a warning pointing at `--thread`.
- Triggers: `triggers add --thread [--report-to <session>]` (agent triggers only; refused with `--session` or `--shell`; `--session thread` is refused in favour of `--thread`). Each fire opens `agent:<agent>:trigger:<id>:run:<runId>` with the trigger's authority snapshot and NO owner lending (`ownSessionKey` null): what a run reads goes back to its parent, so the owner's Bases access stays with `--session isolated`. One fire at a time: while the previous run is open a fire is skipped, as a cooldown would. The trigger runner closes a run when its turn ends (runtime events matched by the run session's name). A fire never falls back to the trigger's frozen creator chat: a headless fire's replies reach no chat, and a visible one's reach only its own thread in the parent's output chat. CLI calls from a run session count as trigger-originated (no loop).
- A fire skipped because the trigger's previous run is still open is logged, not counted anywhere; a trigger whose events each matter should not use thread mode until the skip is counted (follow-up).
- The trigger runner's turn watch restarts when its subscription ends, with or without an error, while the runner runs.
- A job or trigger created inside an automation run, with or without `--thread`, takes the run's parent as its session/reply session: the run's own session is pruned.
- Surfaces: showing runs is opt-in. A job or trigger asks for it with `--visible` (`cron set <id> visible on|off`, `triggers set <id> visible on|off`; thread mode only, and leaving thread mode turns it off). Without it every run is headless, whatever its parent: a visible run's replies are seen by a chat, so its turn has that chat as its destination and personal connectors follow the egress rule for it. A visible run shows where its parent answers: the parent's output chat, when that chat is a Slack chat, at its channel root (`src/channels/slack/automation-surface.ts`, registered by the daemon at start); never another chat attached to the parent; elsewhere the run is headless. Its prompt note says who sees it. The surface only shows the run. The run's prompt is its job's or trigger's launch, stored on the core row (`launch_json`) and published once the thread's session is bound, never the agent's bootstrap turn; the launch is handed back until its publish is confirmed, so a creation retried after a failed publish still starts the run (the fixed message id keeps it to one turn). A run closed before its thread's root landed never binds: the late thread starts nothing and closes silently. A run's thread is known by its reference (`automation-run:<runId>`), so a thread whose run's row is gone is never started as an ordinary thread. Every return is the core's (same quoted format); the Slack thread-return reconciler and the thread turn-health notice (`thread.attention`) skip run threads. Closing a run closes its thread silently; a thread that cannot close yet (a decision still open in it) is asked again by reconciliation, and its run is kept until the thread closes or a day has passed since the run closed. A person closing a run's thread (card button, `/ravi close`) closes the run without a return. Pruning a visible run deletes only its row (the thread stays in the chat's history). A cron run on a surface is admitted under a placeholder session (`pending:<runId>`) and its outcome is matched to the bound session through the core row, on whichever daemon made the thread. CLI calls from a visible trigger run's session count as trigger-originated (the core row names the run's origin).
- `--session isolated` on triggers is deprecated with an explicit exception: keep it only for a trigger that reads Bases as its owner.

### Child execution identity

Thread cron and trigger launches carry the child execution ID. Detached jobs record the execution at creation whenever its row exists, including during human turns after visible closure. They include that ID on completion. An outcome without a wire ID is checked against the persisted job. Persist a completed lookup even when creation found no execution. Pruning MUST preserve that result. For an older job without a lookup, require its registering turn context to attest the same session key and the job's target name. The turn must belong to the surviving session generation, begin no earlier than the execution and exist by job creation. Require that generation to have existed at closure. Bind such jobs atomically with visible pruning. Leave missing or contradictory evidence unbound. A name can change hands and return before pruning. A human can continue the conversation. Jobs newly created after pruning belong to that ordinary conversation. Delivery requires the same open row under the current canonical key. A pruned execution cannot be recreated by a late completion. Releasing the old runtime must leave a new owner's queue and a human continuation intact. This does not suppress the terminal return to the parent.
