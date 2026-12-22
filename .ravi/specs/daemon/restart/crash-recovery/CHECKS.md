---
id: daemon/restart/crash-recovery/checks
title: Abrupt Crash Recovery Checks
kind: checks
domain: daemon
capability: restart
feature: crash-recovery
status: active
normative: false
---

# Abrupt Crash Recovery Checks

## Contract And Schema

- The spec inherits `daemon/restart` and explicitly complements graceful active-session resume.
- `session_turns.status=running` alone never authorizes replay.
- Every provider delivery has an `attempt_id`; `turn_id` may repeat across attempts.
- Boot state is one of `active`, `graceful_stopped`, or `abandoned`; active ownership has a heartbeat/lease and terminal transitions are monotonic.
- Attempt state is terminal once it leaves `running`.
- Tool-started and output-materialized markers only move from false to true.
- Prompt atoms retain session, lane, sequence, envelope, origin, delivery barrier, task barrier, pending id, dedupe key, and lease ownership.
- Recovery audit retains run, candidate, decision, reason, proposed action, claim, action status, and result.
- Claim identity is globally unique by logical candidate, not only within one run.
- Candidate keys are derived from their durable source identity, not accepted as caller-defined aliases.
- Boot abandonment and queue ownership changes are fenced by the exact observed lease state.

## Storage Behavior

- Reopening an initialized DB does not fail or recreate incompatible tables.
- Creating an attempt requires an active owning boot.
- A heartbeat cannot revive a terminal attempt or move its lease backwards.
- Attempt and queue leases cannot outlive their boot lease.
- An identical prompt enqueue retry is idempotent.
- A divergent prompt enqueue using the same dedupe key fails.
- Same-lane queue reads are FIFO by durable sequence, including equal timestamps.
- Queue lifecycle updates use compare-and-set semantics.
- An owner-bound queue update requires the observed boot, owner token, and lease expiry; stale owners lose the CAS.
- Queue delivery follows `leased -> starting -> delivered`; queued work cannot skip ownership and delivered work cannot be leased again.
- Queue transitions preserve immutable enqueue metadata and cannot deliver after the observed queue lease expires.
- A delivered queue row cannot reference an attempt from another session or boot owner.
- Delivery rejects target attempts that are terminal, expired, or already recovery-claimed.
- A persisted prompt atom is rejected if its recomputed immutable fingerprint differs, even when the modified JSON remains valid.
- A dry-run or inspect run cannot acquire a recovery claim.
- Two apply runs claiming the same candidate produce one durable winner.
- A two-process race against the same candidate produces one durable winner.
- The two-process race uses distinct live boots and a start barrier so global uniqueness is exercised across overlapping apply runs.
- Completing a claim does not make the candidate claimable again.
- A claimed attempt or queue row rejects normal owner mutations; only its recovery claim may advance recovery projections.
- Claim completion rejects partial attempt and queue projection divergence while preserving transactional rollback.
- Completing a recovery run decodes every candidate and fails closed on an unknown lifecycle value.
- Persisted safety booleans accept only `0` or `1` and otherwise fail closed.
- Divergent terminal retries, regressive timestamps, corrupt safety enums, and missing source projections fail closed.
- An apply run cannot complete with pending or claimed candidates.

## Runtime Instrumentation

- The boot epoch is created before subscriptions accept runtime prompts.
- One independent timer renews the boot first and every running attempt second; repeated safety markers do not write repeatedly.
- Boot/attempt lease expiry or any marker/terminal ownership failure makes the coordinator fail closed and notifies every active attempt.
- Every owner mutation rechecks the current clock after the store write, so a stalled host cannot mutate after lease expiry before its next timer tick.
- Boot and attempt renewals validate the previously observed lease before publishing the renewed record; an extended lease cannot resurrect a write that crossed the old expiry.
- Drain a buffered pull that spans more than one boot lease in aggregate. Check that a timer renews a live boot and every input is handled and acknowledged once. Terminalize the boot during the burst and verify the first fenced input is NAKed. Lose ownership behind a blocked dispatch and verify its queued successor is NAKed without reaching the handler.
- Exercise 7 + 2 and 8 + 1 buffered messages across pulls and an 18-message blocked lane. Verify timers run before the ninth intake and while draining the backlog. Release five sessions of seven inputs on one shared receipt with a live heartbeat and 4 s of simulated work per dispatch. Expect 35 ordered acceptances within their sessions and one ACK each. Repeat with 17 lanes and verify 119 acceptances. These are simulated workloads with an accelerated heartbeat, without a bound on provider or event-loop latency.
- Delay just the receipt. Expire at the boundary or roll back 1 ms and restore before the next tick. Expect one fatal callback, one presence rejection per received input, ordered NAKs, no stale handling, and a single acceptance of each redelivered input by the successor. Include a failed NAK and a later intake refusal. Stop the host with a live lease and verify ordered 5 s NAKs and a host_stopping rejection.
- Hold an already started handler. Return the next two inputs in order without waiting for it and leave its ACK to that handler. On a rollback at intake, observe the 5 s NAK before transport flush and the fatal callback after confirmation or a 1 s timeout. Use a simulated transport and a recording callback in place of process exit.
- Check that the ownership rejection preserves the receipt’s source and suppression for human and cron inputs. A skip-turn note emits neither event. Replay with a shared source message ID and check that the person's indicator stays active until their own terminal event.
- Manual transport check. Compare a disposable WorkQueue before and after the change. Fence a six-message prefetched pull at its first input and track pending ACKs through expiry. Separately NAK at age 57 s and check whether the message survives the retry delay.
- Release held work behind a blocked dispatch. Lose the lease, re-pause or replace the session before reservation. Check waiting state and zero dispatches. On loss, a fresh owner draining twice must accept the original only once. Detect a 1 ms rollback immediately before and immediately after the claim write. Both cases must leave the receipt waiting. Verify the first shutdown callback runs outside the transaction, no repeated fatal callback on a second pass, and no claim by a stopped host with a live lease. This checks notification through the bot fixture before stop, without counting later cleanup sweeps.
- Hold session A through three overlapping scans. Repeat with 100 inputs in A, both when B is present on the first scan and when B arrives on the second. Check B drains in order before A is released, A remains waiting, and each receipt runs once. Expire during a shared dispatch yield across 12 ready releases. Eight may start, the remaining four must stay waiting.
- Ownership loss stops prompt intake; an already delivered JetStream message is NAKed before ACK and never reaches the handler.
- Adapter request trace and attempt exist before the common message generator yields to the provider.
- A trace or attempt persistence failure prevents the yield and preserves the exact pending message in queue/stash even when the failed write also loses coordinator ownership; ownership loss forbids only local auto-retry.
- Attempt metadata preserves current model, request hashes, source, provenance, delivery/task barriers, and pending ids.
- Tool and output markers are persisted before their corresponding projection/emission boundary, including provider-native raw events.
- Accepted assistant output is emitted only after the marker; interrupted, silent, heartbeat, and no-response assistant raw content is not externalized.
- Claude's catch-all `PreToolUse` (including `bypassPermissions` tools), capability approval, and user-input polls share the durable marker fence and cannot return allow/answers after losing their attempt binding or marker write. Codex and Pi are recorded as `provider_event_only`; their current physical turn is non-replayable before any asynchronous tool marker arrives.
- Each real external poll is fenced immediately before publication; local/inherited decisions do not create false output evidence, and a multi-question request rechecks ownership before every poll.
- Unterminated turns with durable tool/output evidence are not stashed by timeout, credential retry, provider interruption, dispatcher restart, or daemon restart snapshot paths.
- A first-terminal latch retains safety markers after the active attempt binding is removed; daemon restart treats every provider-terminal physical turn as consumed.
- Graceful restart uses explicit `continue`, `pending_only`, or `skip` mode. `pending_only` contains only durable independent successors and never appends the generic continuation prompt; a caller without its expected snapshot is `skip`.
- An active, non-replayable, unfinished turn records `crashRecoveryAttemptId` in its restart snapshot. At boot a conversational attempt with no later attempt, which is not itself a restart resume, gets one `verify_continue` resume: verify note, durable successors, still-active task id, and never the original input. A restart resume (origin `daemon-restart` or attempt metadata `restartResume=true`) gets a `resume_loop` notice instead.
- The request builder writes `restartResume=true` on the attempt of every turn started from a `_daemonRestartResume` input, and on no other attempt.
- The boot sweep fences a recent dead boot only after its lease expired, records an `apply` recovery run owned by the current boot, and claims every candidate before acting. A second pass, or a racing pass that listed the attempt before the claim, publishes nothing. Unclaimed attempts of an already `abandoned` boot are still recovered. A failed publish is completed as `failed` and not retried.
- A boot still inside its lease is left alone, and its waiting sessions are reported. The caller notice for a caller in that list is held until the deferred pass, and is sent only if that pass delivered nothing to the caller.
- PM2 registers the daemon and the channels runner with `--kill-timeout 20000`, above the daemon's 15 s shutdown guard.
- Every attempt records `restartTurnAuthority`, the turn's `context`, `_turnOrigin` and `_approvalSource`, JSON-safe and marked when the turn ran under automation authority. Every restart snapshot records the same for a live session.
- In `credential-wait-dispatcher.test.ts`, restart twice after admission. Keep the queued verification once through a second snapshot of a stash, including an in-flight launch, and through replay of that verification. Compare with a different interrupted turn, explicit pending-only, closure and archive. Verify the original pending ID, authority, task, evidence and adapter delivery count. Interrupt that verification after a tool starts. Expect only the `resume_loop` notice.
- Exercise orphan recovery without a snapshot from durable boot and attempt through the subscription and generator. Compare a pending claim and a completed claim with a different epoch, unrelated pending ID, closure before dispatch and closure before yield.
- Deliver one restart notification twice before handoff and again in a fresh dispatcher after drain. Confirm both transport deliveries, one continuation and one copy of any separately queued supplement.
- A restart input restores that envelope before the recorded `source`, on both the sweep and the graceful path. For a relay narrowed to a contact's capabilities, a relay held below break-glass, and a Slack thread-child relay, the resumed runtime context has exactly the capabilities and break-glass withholding of the original turn (`restart-resume-authority.test.ts`).
- A `continue` or `verify_continue` whose recorded envelope is missing, unreadable, or automation never continues the turn.
  - A `continue` with durable queued messages degrades to `pending_only` and redelivers them.
  - With nothing queued, it gives a notice (`authority_*`).
- Snapshots of sessions without a live turn record `{ v: 1 }`, and after a graceful restart their queued message is redelivered (`restart-snapshot-redelivery.test.ts`). The sources are `stashed`, `debounce`, `inFlightStart` and `deferredAfterTask`.
- The restore rejects a `_turnOrigin` the runtime would ignore. The sweep rejects an envelope without `_turnOrigin` when the attempt's provenance came from one.
- The snapshot records an interrupted attempt only for an active, non-replayable, unfinished turn that is not a scheduled capacity retry (`resolveRestartSnapshotInterruptedAttemptId`).
- The sweep never touches its own boot, leaves a boot whose fence compare-and-set fails, and claims, without resuming, the turn of a task that is no longer active.
- The sweep resolves an attempt's session by its key only, with the same agent. When another session takes the deleted session's name, from the same agent or another one, the attempt is not resumed there.
- The sweep returns what it did, including a deferred retry, even when the recovery run cannot be closed.
- A `skip` decision MUST still publish one notice-only restart input (`_daemonRestartResume.noticeOnly`) with the restart reason and the fence reason; it never contains "Continue de onde parou" and the dispatcher never hydrates persisted pending work into it.
- The restart delivery ledger records `notice` for a notice and `resume` for a `continue`, `pending_only` or `verify_continue` resume.
  - On the snapshot path the record is written only after a successful publish; a failed publish or a terminal task session skip leaves no record.
  - The boot sweep writes the record before it publishes, because its attempt is already claimed. A record it could not write means no event, and a record followed by a failed publish still holds the session for the epoch.
- Persisted pending successors remain separate atoms with their original pending id, source, actor metadata, task barrier, and delivery barrier when hydrated into an existing or starting runtime.
- Bot startup does not invoke the legacy task-status/recency resume producer; task continuation waits for a durable classifier decision.
- A durable-preparation failure stashes the still-unconsumed prompt before the failed runtime session releases its slot.
- Attempt terminalization is not skipped when the historical trace was already terminalized by the dispatcher.
- Provider and dispatcher terminal races share one first-terminal status and timestamp across the attempt and historical trace.
- Normal completion, failure, interruption, timeout, host abort, restart, and unterminated stream exit leave no running attempt owned by a graceful boot.
- Graceful shutdown terminalizes remaining attempts before terminalizing the boot and before database close.
- Active implicit native steer persists `metadata.inputMutated=true` before provider control and becomes non-replayable; steer without a live attempt and unfenced host `turn.steer|turn.follow_up` remain rejected.
- Unsafe ambiguous turns are offered for reconciliation only to a live provider handle that advertises client-message-id reconciliation; providers without that strategy never receive the current unsafe turn.

## Scope Guard

- Neither the first nor the second child persists the live dispatcher queue.
- Neither the first nor the second child adds a classifier, sweeper, resume/requeue path, or operator apply CLI.
- No exactly-once claim is made for external side effects.
- The second child does not inspect or abandon prior boots.
- The second child does not classify candidates, acquire recovery claims, run startup/reconnect sweeps, or resume work.
- The second child does not claim crash/reboot E2E coverage.
- Changes to graceful restart only consume the new safety evidence; they do not add an abrupt-crash classifier, sweep, or resume path.
- The daemon-restart sweep covers turn attempts only. It does not recover durable prompt-queue rows or legacy session turns, does not replay any input, and does not run outside daemon boot.

- Refuse validation or the launcher before admission during task release. Redeliver the snapshot, then release concurrently. Check that only the unaccepted inputs remain eligible and that the generator receives each once.
- On a live turn with native steer enabled, compare same-sender after-tool input against a restored pending-only envelope. Only the ordinary input can steer.
- Deliver a pending-only successor twice while a task blocks a cold session. Verify one deferred start, another snapshot with the original pending ID, and one pull after the task releases. Exercise both ordinary and bound inputs.
- Capture a verification interrupted after tool use with and without an independent successor. Pass the saved snapshot through the producer, dispatcher and generator. Expect one loop notice and, only when queued, one separate successor. Fail the queue publish once and reload the snapshot. The notice must not repeat and the session receipt must still be free for the queue. Reverse the failure and query the real eligibility ledger. A successful queue and failed notice must leave only the notice pending. Reuse the notice message ID on retry and verify that neither publication remains eligible. Lose the queue ACK after acceptance and compare a successful notice receipt with zero updated rows and a thrown write. Repeated publications must reuse their respective IDs and the queue must never share the notice ID. Drive the bounded boot retry after the consumer has already pulled an ordinary successor. Assert two queue attempts with one transport ID and one successor pull.

## Commands

Run the focused Bun tests below only in a verified disposable sandbox without inherited turn context, access to live transports or process managers, or in CI.

```bash
ravi specs sync --json
ravi specs get daemon/restart/crash-recovery --mode full --json
ravi specs get daemon/restart/crash-recovery --mode checks --json
bun test src/runtime/crash-recovery-store.test.ts
bun test src/runtime/crash-recovery.test.ts src/runtime/prompt-subscription.test.ts src/runtime/delivery-queue.test.ts src/runtime/control-host.test.ts
bun test src/approval/service.test.ts src/runtime/control-host.test.ts src/runtime/session-trace.test.ts src/runtime/session-dispatcher.test.ts src/runtime/daemon-restart-resume.test.ts src/bot.runtime-guards.test.ts
bun test src/runtime/restart-turn-recovery.test.ts
bun test src/runtime/restart-resume-authority.test.ts
bun test src/runtime/restart-snapshot-redelivery.test.ts
bun test src/runtime/runtime-request-builder.crash-recovery.test.ts
bun test src/daemon-stdin.test.ts
bun run typecheck
bun run build
```
- Reject an orphan publication during connection, infrastructure setup or budget exhaustion. None can authorize a later wake. Lose the publish ACK for a claimed orphan. After claim completion accept the exact delivered wake, reject a definite failure or different epoch and do not count an unknown result as confirmed. Snapshot a deferred pending-only successor and inspect its mode. Fail the loop notice twice with a delivered queue and expect partial status until success.

## Paired forward update

Run `bun test src/runtime/update-recovery.test.ts src/runtime/restart-turn-recovery.test.ts src/runtime/restart-snapshot-redelivery.test.ts src/runtime/restart-background-tasks.test.ts src/cli/commands/update.test.ts` in isolated state. Check the paired epoch and PID, stale and conflicting intent, the ordinary notice control, consumed output, safe single delivery, interrupted verification across updates, missing authority, queued successors and held work. Cover direct and derived approval callers without a snapshot, task and thread decisions, a different session, unrelated leased and expired boots, an ordinary restart and a repeated update. Verify cancellation leaves the independent background wake intact. Check a partial shutdown before and after lease expiry, a wait created during another delivery, two updates behind a task barrier with distinct identical messages, same-sender separation and read back the builder’s persisted continuation marker. In the isolated supervisor fixture, reject one daemon stop before retrying and check that only the supervisor’s own checkpoint was withdrawn. No live service restart is needed.

## Partial stop and approval interleavings

Run `bun test src/runtime/update-recovery.test.ts src/runtime/restart-turn-recovery.test.ts src/runtime/restart-background-tasks.test.ts` in isolated state. Exercise both lease timings, a held predecessor, a fenced notice with a successor, a scheduled origin, a newly opened wait and a lost task. Check the original successor ID and repeat the pass. Rename the second session and start a later attempt in separate runs during the first delivery. For direct, derived and first-upgrade approvals, verify that the original caller remains live through repeated scans, settle the fixture request and open the actual successor context. Check the original decision and caller again.

### Planned update across boots

- Exercise a PID reused by two ledger owners, an outgoing checkpoint, a dead or live supervisor and replacement between intake stop and daemon deletion. Check the exact PM2 calls in the fixture.
- Count notices, independent queue submissions and cold starts separately. Cross the lease and a second boot with the same caller. Check ordinary orphan confirmation, withdrawal and refusal, including a failed journal deletion and two task cutoffs. Delay dispatcher admission past the original queue deadline and exercise a changed live owner and a full pool.

- `src/runtime/update-recovery.test.ts` exercises the production boot coordinator with SQLite, local transport and controlled timers. Check rejection before and after the lease pass, with and without an independent successor, and another ordinary boot with the caller or a native task. Check the original approval caller, deadline, input IDs, receipt and total wake count. Fail publication twice and verify the stable message ID and increasing delay. Interleave the ordinary writer with checkpoint withdrawal in both orders.
- `src/router/router-db.daemon-restart.test.ts` checks the inclusive restart window, expiry of ephemeral ownership and retained data after 40 days. Verify that an ineligible queue has no receipt.
- `src/runtime/restart-background-tasks.test.ts` checks that only selected sessions participate in retries and that a recorded wake owns the task report.

### Recovery boundaries

Run the `deferred queue and approval boundaries` cases in `src/runtime/update-recovery.test.ts` with the production coordinator and an isolated SQLite store.

- Exercise immediate and deferred leases with connection refusal, missing ACK and confirmed acceptance. Inspect the claim fence, the transport ID and the exact lost-task events. Reject the fallback too and check that the task stays open.
- Pause after the queue receipt at the next session’s publish. Start another boot on the same store. Only a later task may wake it. Check rollback of the receipt on assignment failure.
- Expire an ephemeral session while the preceding queue awaits publication. Compare with the live control and check retained input. Rename a session between boots while an approval is open and verify the original caller and deadline. Repeat without a successor.
- Decide the first session during the second publish and between boots. Require queue before notice, even with a lost task. Fail the notice once and check its retry ID. Exercise owner changes, the original window and the one-minute polling cap.

### Transport acknowledgement and receipt repair

In the same isolated environment run `src/omni/session-stream.test.ts` and the `restart acknowledgement boundaries` cases in `src/runtime/update-recovery.test.ts`.

- Lose the first ACK and then close the connection, fail infrastructure refresh, exhaust the remaining budget or confirm the same ID. Check the pre-send and raw-error controls, both lease orders and a second boot.
- Rename during publication and inspect the receipt and exact task IDs at the next publish. Repeat with a new owner. Retain the newer task for the next boot.
- Abort the receipt insert or lost-event insert with a temporary SQLite trigger. Observe an empty receipt and no standalone attribution. Retry with the trigger active and reboot before or after it is removed. Require one send, one atomic repair, an empty ACK journal and the original boot cutoff.
- Exercise an expired ephemeral owner on an ordinary restart, a successor retained after a failed orphan and a fresh polling cycle after a previous cycle reached the one-minute cap.

- Keep the old receipt insert failing while the same key returns as a renamed ordinary caller. Verify zero premature task events, then check the original and later IDs against their respective epochs. Repeat with two journaled ACKs and a peer that commits independently.
- Allow the five-second poll to finish before an ordinary lease expires. Abort the orphan reservation update for both caller and non-caller cases. Require same-process repair without another publish.
- Reassign an orphan’s name to a second key during acceptance. Check both lease orders and an ordinary caller, exact transport IDs, lost-event keys, reasons and epochs, and no extra wake on the next boot.
- Stop the second boot after its ordinary notice was accepted while the earlier receipt still fails. Repair on the next boot or hold the failure across further boots with another caller. Verify one queue submission, one notice, both task IDs in their own epochs and no native duplicates. Reverse the two ACK timestamps and check that the peer still commits.
- During a first orphan publication, rename a second orphan or the caller and reuse the old name. Check the actual transport destination, receipt key and task events for immediate and deferred recovery, with and without a caller snapshot. Repeat with an expired or transferred owner.
- Abort the ordinary caller or active session receipt after acceptance. Require a journal entry and eventual atomic repair. Compare a connect refusal with an accepted notice followed by a lost ACK or untyped error. Only the refusal permits a native fallback in the same pass.
- Confirm a queued ordinary notice before its transport error, after two further boots, and at the withdrawal deadline. Exercise an ACK twice, a dispatcher observation, broken confirmation and receipt writes, a held then released notice, expired and transferred sessions and reuse of the old name. Assert no false receipt and no competing wake while waiting.
- Confirm an ordinary orphan through the transport or consumer before the publisher throws. Block receipt settlement behind an older epoch and separately fail the receipt write. Check the applied claim, no early task report, ordered repair and one publication across reboot.
- Let withdrawal win. Check that a late envelope and ACK cannot revive the notice. Age the task out of a subsequent boot’s query, refuse the first native wake and recover the original ID exactly once on the next boot. Leave tasks outside the original window alone.
- Compare an active and completed dedicated assignment, a stale snapshot address and a receipt inserted before or during the ordinary batch. Assert the destination, task ID, epoch and reason again after reboot.


### Waiting for an ordinary restart delivery

- Rename an approval-held caller and reuse its old name. With and without a successor, require one notice at the live address, no restored queue, the original task ID and the notice epoch. Check later approval creation and transfer against the observation cutoff.
- Expire, transfer or rename an active session while the caller publishes. Check the requested destination, receipt and native wake independently. Expire after submission and repair an aborted receipt without republishing.
- Give a non-caller an ordinary queued snapshot and an interrupted attempt with a live lease. Compare acceptance, pre-send refusal, lost ACK and late ACK. Cross lease expiry, admit a late envelope and restart again. Count sends, task IDs and epochs.
- Leave the ordinary snapshot unresolved beyond lease expiry. Repeat after reboot before expiry. Check zero claims while pending, one submission, and either late admission of only the queued input or withdrawal with no receipt and rejection of late admission and ACK. Confirm the claim status, reason, delivery flag and original epoch after another boot. Repeat without a native task and with admission before the lease expires.
- Interrupt claim completion and run completion separately for a confirmed and a withdrawn publication. Verify rollback, one terminal result in the next boot, a complete run, the original epoch, stable state after another boot and no new submission.
- For a leased caller without a snapshot, cross lease expiry and reboot in both orders. Verify a single notice per key across epochs while the earlier publication has no transport ACK (a lost confirmation write after the ACK is outside this check; see the SPEC), a clean journal, rejection after withdrawal, early confirmation and the pre-send refusal fallback. Vary the ordering of two active boots relative to attempt start times.
- Hold approval through lease expiry during an ordinary restart with a queued snapshot. Check that the original caller stays valid while held and that any independent deferred queue precedes the ordinary queue exactly once after settlement.
- Accept a deferred restart into a running task's after-task queue inside the window, then release the task into the live runtime after the snapshot deadline: the input hydrates. Without that acceptance the same late release is refused (`session-dispatcher.test.ts` › `CodeRabbit 5875 releases … accepted it inside` / `CodeRabbit 5875 refuses … never accepted it`).
- Let an ephemeral session expire while its separate loop notice waits in transport. Expect the notice only: no queue publication, reservation, receipt or task attribution. Controls: a live session gets both publications, and expiry right after the transport accepts the queue keeps the receipt (`update-recovery.test.ts` › `rechecks the destination before the queue after a separate loop notice (B19, expire|valid|expireAfterQueue)`).
- Refuse the first loop notice, then rename the session, reuse its old name or change its agent while the queue waits for its ACK. The notice must not be retried at the old address nor marked delivered. A stable session repeats only the notice, with the same ID (`update-recovery.test.ts` › `never retries a separate loop notice at a stale address after the queue ACK (B19, stable|rename|reuse|agent)`).
- Restore a pending-only queue whose only input is a credential hold past (or exactly at) its deadline, with a recent lost task. Expect no resume publication or receipt, one expiry notice and the task's own wake; with a valid successor, only the successor is delivered and it reports the task (`update-recovery.test.ts` › `keeps the native task wake when the restored queue held only expired credential holds (B26, onlyExpired|boundary|withSuccessor)`).
- Grace bounds: a hold admitted five minutes ago still starts, one millisecond more and the clock decides; a future, non-finite or non-numeric instant never counts (`credential-wait-dispatcher.test.ts` › `judges a confirmed restart admission's grace at its bounds (N1)`). A manual thread's start that runs past the grace drops the instruction with one notice and wakes the reported task once (`… drops a manual thread's first instruction when its own start runs past the five-minute grace, and wakes the lost task once (B26, N1)`). A legacy held atom without a queued time still expires by the wait's start in the prune (`… expires a legacy held atom without a queued time by the wait's start in the prune (N4)`).
- Refuse the returned wake once, before any send or with an unknown outcome, then redeliver the envelope. A confirmed refusal gives the report back to the task; an uncertain one keeps the claim and nothing is sent again (`session-dispatcher.test.ts` › `B26 gives a refused wake's task report back only when the refusal is confirmed|uncertain before any send (N2)`).
- Expire the restored hold between preparation and the cold confirmation: it never starts; a hold still valid at confirmation starts (`session-dispatcher.test.ts` › `B26 judges a restored hold at the effective cold admission, not at preparation`). Expire every input before the receipt, then write it: the tasks stay open and native recovery wakes them once; a consumed turn keeps its report (`restart-background-tasks.test.ts` › `keeps the session's open tasks for native recovery only when the turn was emptied first`). A credential wait that expires the last restored hold returns the report once (`credential-wait-dispatcher.test.ts` › `gives the restart turn's report back when a credential wait expires its last restored hold (B26)`). An authenticated review past its deadline is dropped even with a confirmation instant (`… never lets a restart grace keep an authenticated review past its deadline (B28)`). A returned report never reaches a new owner of the name, whether the name moves before a retry or while the wake is in transport (`session-dispatcher.test.ts` › `B29 never delivers a returned restart report to a new owner of the name (beforeRetry|inTransport)`).
- Move the name to another session, or change the session's agent, before an expired restart releases its task report: nothing is published and nothing is claimed, and the original session under its new name still gets its own report (`session-dispatcher.test.ts` › `B26 never gives an expired restart's task report to a session whose owner changed (security N1, nameMoved|agentChanged)`).
- Hand a held input past its deadline to a provider turn in a separate process and kill it with SIGKILL, before or after the provider confirmed the turn, then redeliver the same restart envelope twice to a new process. After the confirmation: no expiry notice, no returned task report, another input of the same epoch resumes once and the epoch's ACK settles as without the hold. Before it: one expiry event and one notice across both copies, the other input resumes once, and alone the task report goes back once (`session-dispatcher.test.ts` › `B26 judges a redelivered restart input by the persisted delivery ledger after a process restart (providerConfirmed|providerConfirmedAlone|handedNotConfirmed|handedNotConfirmedAlone|control)`).
- Restore a held input past its deadline with an ordinary input of the same restart and cross the deadline before the cold confirmation: the hold never starts and the ordinary input starts once (`session-dispatcher.test.ts` › `B26 judges a restored hold at the effective cold admission, not at preparation (expiredBeforeConfirmWithOrdinary)`). A valid hold and an ordinary input restored together start in one turn (`… (validWithOrdinary)`).
- Empty a restart turn before its receipt, then recover with its session excluded as woken by the restart or deferred as acknowledged here: the open task wakes once, a second recovery does not wake it again, and without the decision the session stays excluded (`restart-background-tasks.test.ts` › `native recovery after a restart turn that emptied before its receipt (B26.2)`).
- Expire a hold restored by E1 and E2 in a wait, or after its stash resumed without a restart envelope: E1's report goes back once (`session-dispatcher.test.ts` › `B26 gives back the report of every restart that restored an expired hold (earlierEpoch|noEnvelope)`). Past its deadline at the E2 boot, E1's report reopens for native recovery unless E1 was decided or is the current epoch (`restart-background-tasks.test.ts` › `reopening an earlier restart's report when its hold expired at a later boot (B26.3)`); through the real boot, the task wakes natively once and E1's report is gone (`update-recovery.test.ts` › `keeps the native task wake when the restored queue held only expired credential holds (B26, earlierEpoch)`). A part folded under a new carrier that still carries E1 keeps E1's report at that boot, and the composed input's turn does not report the task again (`… (B26, foldedPartOwes)`). With the provider's receipt for another input of E1, E1's report does not reopen at that boot (`… (B26, earlierEpochTaken)`).
- Move the name after the admission guard, while the turn is prepared: the live queue takes nothing and the report goes back to the origin (`session-dispatcher.test.ts` › `B29 never delivers a returned restart report to a new owner of the name (afterAdmission)`); the same before a cold start: nothing is launched (`… (afterAdmissionCold)`).
- E1 restored a held input and its receipt took a task's report; E2 restores it again from the snapshot. Expire it on that restore (at or past its deadline) or while the start waits for a slot: the task wakes once through E1's report, also when the envelope is redelivered; one millisecond before the deadline it starts, and a surviving sibling starts instead with no wake (`session-dispatcher.test.ts` › `B26 gives E1's report back when a hold restored by E1 and E2 expires on its E2 restore (beforeDeadline|atDeadline|pastDeadline|atDeadlineWithSibling|waitForSlot)`).
- The name is the origin's in the registry but the live runtime under it is another session's: the wake does not join that runtime's queue and the report goes back (`… B29 … (registryAProcessB)`). A start already under way for a new owner of the name does not take the wake either (`… (duringPendingStart|duringColdStart)`). After the origin admitted its wake, a redelivered copy reaching the name under a new owner is refused and undoes nothing (`… (redeliveredAfterAdmission)`; `restart-background-tasks.test.ts` › security N1 `deliveredThenReturned`).
- An ordinary input E1 restored, then held by the launcher at E1's start (`holdStartForRuntimeCredential`), expires on its E2 restore or while E2's start waits for a slot: E1's report goes back once; with the provider's receipt for another input of E1, nothing goes back (`session-dispatcher.test.ts` › `B26 gives E1's report back when a hold restored by E1 and E2 expires on its E2 restore (ordinaryHeldAtDeadline|ordinaryHeldWaitForSlot|ordinaryHeldTaken)`).
- With the agent's debounce on, a returned report comes through the production intake with a deferred receipt: it never enters the per-name buffer; it reaches the origin's live queue, or, with the name moved, it is refused before any write and the report goes back (`… B29 … (debounceSameOwner|debounceNameMoved)`).
- A returned report passes the origin check and then fails before it is in the origin's queue (a write failure in `saveMessage` on the live queue or the stash of a pending start, or a launch that throws before the runtime registers); the name moves and a retry (simulated, not a transport redelivery) is refused: the claim was still `released`, so the report goes back to A and B receives nothing (`session-dispatcher.test.ts` › `… B29 … (saveFailsLive|saveFailsPendingStart|launchFailsCold)`). Admitted in A's live queue, a later copy undoes nothing (`… (redeliveredAfterAdmission)`).
- An atom restored for A waits in the stash under a name B now owns: the snapshot keeps it under A's current name and key, never B's; with A expired it is dropped Each guard holds on its own: A's key now running another agent, or the atom's recovery target naming B's key, drops it; kept under A's renamed name, A resumes `pending_only` (`session-dispatcher.test.ts` › `keeps a stashed atom restored for a renamed session under that session, never the new owner of the name (originRenamed|originExpired|originOtherAgent|foreignTarget)`).
- A restart wake without its destination agent, with another agent, after the session's agent changed, with its name reused by another session, or after the same key was recreated (new generation) starts nothing and keeps its stored queue; with the session's agent it starts (`session-dispatcher.test.ts` › `refuses a restart wake without the session's agent as its destination, starting nothing and keeping its queue (ownerless|otherAgent|agentChanged|nameReused|recreated|owner)`).
- A stored restart queue first admitted one millisecond before, exactly at, or one millisecond after its one-hour window, ordinary or held for a credential: admitted, admitted, kept stored; a hold admitted in time keeps its creation time and expires by its own deadline (`session-dispatcher.test.ts` › `admits a stored restart queue … its one-hour window at first dispatcher admission (ordinary|held for a credential)`).
- Give a report back with a forged origin, other tasks, another epoch or the real claim: only the real claim is undone; a wake that names other tasks, or none, marks nothing and the claim stays returnable (`restart-background-tasks.test.ts` › `giving a restart task report back needs the claim it undoes (security N1)`, including `deliveredOtherTasksThenReturned|deliveredNoTasksThenReturned`).
- Start another owner's runtime, move the name back to the origin and deliver the wake: it waits in the stash bound to the origin, the other runtime does not take it, the claim stays undelivered and a refused copy gives the report back; the origin's own runtime taking it marks the claim delivered, and so does its live runtime taking the stash or its cold start registering with it (not before); after that, a copy refused under the name's new owner leaves the claim delivered and gives no report back (`session-dispatcher.test.ts` › `security N2: a wake stashed during another owner's start is delivered only when its origin takes it (refusedCopyGivesBack|originRuntimeTakes|transferToLive|coldStart)`).
- An ordinary after-task input restored by E1 and again by E2, then held and expired: E1's task report goes back once and a second read gives nothing; with a sibling that still owes E1, nothing of E1 goes back (`session-dispatcher.test.ts` › `B26.3 keeps the earlier restart an ordinary input was restored for when a later one restores it again (alone|siblingOwesFirst)`).
- A restart admission confirmed at D-1 reaching the live queue at D-1, D, D+1 and D-1+5 min runs the hold; one millisecond after those five minutes it is pruned with one notice (`credential-wait-dispatcher.test.ts` › `live restore at planning deadline — (planned|deferred) — offset …`). A cold start confirmed short of D whose provider pulls after D within the grace runs the hold; one millisecond past the grace the first pull drops it (`session-dispatcher.test.ts` › `B26 judges a restored hold at the effective cold admission, not at preparation (crossesDuringPreparation|pastGrace)`).
- A transfer prune that drops the only input a restart restored gives that restart's task report back once, apart from the person's one expiry notice; a kept input that owes the epoch keeps the report (`session-dispatcher.test.ts` › `B26.1 gives a restart's task report back when the transfer prune leaves it nothing to run (alone|survivorOwes)`).
- A capacity-blocked restart starts with an envelope built only from the current owner's inputs; another owner's newer input never chooses it and stays in the stash, and with only another owner's inputs nothing starts (`credential-wait-dispatcher.test.ts` › `SEG-N1 a capacity-blocked restart starts with the current owner's envelope and keeps another owner's inputs`).
- A capacity-blocked restart whose start fails before its runtime registers retries once for the current owner's first input, with no new arrival, delivering only that owner's inputs, whether another owner's input is first in the stash or not (`credential-wait-dispatcher.test.ts` › `COR-N1 a capacity-blocked restart that fails before registering retries for the current owner — (foreignFirst|ownFirst)`).
- A live restore prune that leaves a restart nothing to run keeps its report while a stashed sibling owes that restart, and gives it back with no sibling (`session-dispatcher.test.ts` › `COR-N6 a live restore prune keeps the report while a stashed sibling owes the restart (alone|stashSiblingOwes)`).
- A wake published before a rename follows the session to its new name only while that session runs the wake's destination agent (`credential-wait-dispatcher.test.ts` › `a renamed session's wake follows it only with the same agent — (main|other-agent)`); a transport restart whose session is gone after the backoff starts nothing and keeps its inputs in the stash (`credential-wait-dispatcher.test.ts` › `a transport restart whose session is gone after the backoff starts nothing — (deleted|kept)`).
- A credential wait an owner pause took is released by its original deadline: at D-1 it runs once; at D, D+1 and past the five minutes it never runs, the origin gets one notice with the wait's own ID, a second release or redelivery adds nothing, the restart left empty gives its report back once and an ordinary sibling still runs (`credential-wait-dispatcher.test.ts` › `B25 a released credential wait keeps its deadline — offset (-1|0|1|300001) ms — (available|sibling)` and `B11 pause after publication — (intake|planning|recreated) — offset (-1|1) ms`); a start confirmed before D keeps the grace at the release (`B25 the release judges a confirmed wait by the start's grace`); a released wait that waits again keeps D (`B25 a released credential wait waiting again keeps its first deadline`).
- A pruned restart is judged per session and epoch: a survivor restored for another session with the same epoch does not keep the report, one for the same session does, and a repeated read gives nothing more (`session-dispatcher.test.ts` › `Codex N2 judges a pruned restart per session and epoch (otherKeySurvivor|sameKeySurvivor)`).
- A name without a session when a transport restart begins: the first session to own it during the backoff starts with the inputs accepted for the name; an input stamped for another owner neither chooses the envelope nor leaves the stash (`credential-wait-dispatcher.test.ts` › `COR-N3 a name without a session at the transport restart starts only its own inputs for its first owner`).
- Restore a manual thread's first instruction (real Slack thread adapter) short of its deadline and let the thread verification cross it before the cold start: the instruction starts with no expiry notice. Arm a new credential wait over it: the confirmation instant is gone, the queued time is unchanged and the clock expires it (`credential-wait-dispatcher.test.ts` › `keeps a manual thread's first instruction through its confirmed restart start, then expires it by the clock in a new wait (B26)`).
- Report a lost task to a restart turn, then let every input it carried expire before the first start: live restore, cold start, and release after a task barrier into a live or cold runtime. The input never starts, and the task gets exactly one native wake, also after a redelivered envelope (`session-dispatcher.test.ts` › `B26 gives a restart's task report back once when every restored input expired (live|cold|afterTaskLive|afterTaskCold)`).
- Prune a stash that holds a review together with a restored credential hold already past its deadline by the clock: the hold is dropped with one notice and never starts (`credential-wait-dispatcher.test.ts` › `drops a restored credential hold past its deadline when a held review prunes the stash before the first start (N1)`). A→B→A: a name that leaves its owner and returns still expires the held request at its original deadline (`… B25 enforces the credential deadline … when the name returns to its owner after the wait was cancelled`).
- Expire held requests from a bot and a person in the same conversation, in both orders, two people by contact id in both orders, two Slack senders by sender id, the same person twice, only the bot, two threads, and with the first notice to the same person failing. Every receipt gets its runtime event; each person in each conversation gets exactly one notice, and a failed notice does not count as told (`update-recovery.test.ts` › `tells each person whose held request expired, whatever a bot in the same conversation did (B27, …)`).
- With a fixed clock, restore a credential-held input into a live runtime 1 ms past, exactly at and 1 ms short of its four-hour deadline, as an old input that was never held, alone, and redelivered through the consumer. Expect the held input to stay only short of the limit, a never-held input to stay, no duplicate queue entry, and one runtime event and one person notice per held receipt (`session-dispatcher.test.ts` › `B25 applies the credential deadline (…) when a planned update restores a held input into a live runtime`).
- Advance a deferred queue past 130 seconds of polling and another boot. Require one submission through confirmation. Let withdrawal win and move the clock back. Check rejection of the late envelope, retention of messages and one native fallback.
- Compare budget expiry before and after a send across refresh in `src/omni/session-stream.test.ts`. Check the CLI and thread-send classifications.

## Admission and ownership

- Race two cold sessions for one slot with transport acceptance unknown. Only the winner can confirm admission. A withdrawn reservation must release the slot without consuming deferred bootstrap.
- Hold a restart and a separate prompt behind a task. Test pending, starting and reserved competitors. After release, repeated drains must deliver each input once in order.
- Reassign the name or agent before shutdown. The new snapshot must contain only its own work. Swap the live handle or key during a failing credential request and verify no stale hold. Change the binding during the pool read and verify no launch. Resume a mixed queue and check both the consumed and untouched IDs.
