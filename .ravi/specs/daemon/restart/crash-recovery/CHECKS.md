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
