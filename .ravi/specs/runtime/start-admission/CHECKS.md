# Checks

Run focused tests with `RAVI_STATE_DIR` set to a disposable directory before Bun imports any module; disable automatic dotenv loading. Never use production state.

- `bun --no-env-file test src/runtime/start-admission.test.ts`: pressure eviction, serving-work guards, background reservation, concurrent A/B/C starts, independent TTL, watchdog rejection and occupant telemetry.
- `bun --no-env-file test src/runtime/session-dispatcher.test.ts`: admission refusal, canonical traces, bootstrap/skip-turn preservation, queue lifecycle and task boundaries.
- `bun --no-env-file test src/runtime/prompt-subscription.test.ts`: immediate receipt despite blocked dispatch, FIFO within a session, independent sessions, inbox-before-ACK, persistence failure, duplicate fencing after SQLite reopen, explicit resumption.
- `bun --no-env-file test src/channels/presence-consumer.test.ts`: a delayed Slack presence call cannot stall another session; start/stop remain ordered within a session.
- `bun --no-env-file test src/gateway-session-trace.test.ts`: receipt starts presence, refusal stops it, normal terminal/suppression behavior remains.

- `src/runtime/prompt-subscription.test.ts` MUST prove two pre-handoff capacity retries, success without inbox, exhaustion with durable receipt, duplicate receipt fencing, and no local retry of ambiguous provider failure.
- `src/runtime/prompt-subscription.test.ts` MUST prove that a refused automation prompt (a cron whose reply surface is a group, and a prompt whose source only suppresses presence; each carries a single background signal) is saved in the inbox and signalled on `ravi.inbox.system.runtime_start_rejected` but posts no receipt to its chat, while a person's prompt in the same chat still receives it. Removing the provenance guard, or breaking either recognition path (`_cron`, `source.suppressPresence`), MUST fail that test.
- `python3 -m unittest discover -s scripts/ops -p 'test_queue_recovery.py'` MUST detect an unstarted child even without recent timeout events, excluding any prior handoff and recent dispatch.
- Dry-run stuck reports MUST NOT consume cooldown or write replay state.
- `src/decisions/decisions.test.ts` MUST emulate transport deduplication: capacity refusal gets a new delivery, ambiguous publication reuses its ID, and admission remains exactly once.
- Idle sessions MUST survive a refused lane when reclaiming every candidate cannot admit it, including outstanding start reservations.
- `src/tasks/thread-core.test.ts` MUST exercise real task admission through the prompt consumer: bounded refusal, inbox-before-ACK, DB reopen, no restart replay, explicit new-transport resumption and exactly one admitted execution.
- `src/runtime/start-admission-resume.test.ts` MUST prove: a saved request runs once and closes its alert; a capacity refusal keeps it open and ends the pass; a non-capacity failure closes it without a second run; a session turn started after the refusal supersedes it (an earlier turn does not); an expired request is archived without running and only a person's reply surface gets the notice; a claimed item is not run; the claim is a compare-and-set on status. Removing any of these guards MUST fail the test.
- `src/runtime/prompt-subscription.test.ts` MUST prove the resume pass makes one start attempt per pass with no local retry loop, runs saved requests in order through the same admission owners as live intake, and runs nothing on a second pass.
- `src/cli/commands/sessions-retained.test.ts` MUST prove `resume` is a dry-run (exit 3) without `--execute`, requeues and closes the alert with it, refuses an expired item without `--force`, and never requeues a claimed item.
- In `prompt-subscription.test.ts`, refuse the first instruction at 12/12 background slots three times, free a slot before the next pass, deliver a supplement, reopen SQLite, refuse another pass, then admit. Assert the original envelopes in order exactly once across redelivery, overlapping passes and manual requeue. Exercise a delayed adapter pull, a different run, separate decision ownership, intake fencing, cancellation, expiry, a paused receipt and ambiguous handoff.
- In the thread lifecycle bootstrap tests, validate the produced first instruction against the actual child, initiator and open lifecycle. Closing the thread must invalidate that instruction.

- B1. Exercise failed, interrupted and aborted first turns, missing confirmation, orphan claims, operator archive, expiry, supersession, and close followed by reopening. A fresh instruction proceeds independently. An old undelivered dependency cannot run alone, even under manual force.
- B1. In `credential-wait-dispatcher.test.ts`, exercise the real coordinator and waiter with isolated state and a simulated provider. Only the matching pending input releases the supplement. Cancelling before the credential returns must prevent restart.
- N1. Deliver B after the adapter starts but before A drains. Include a paused A and a higher-priority B. N2. Retry the frozen decision through its ledger and verify one delivery. N3. Mismatched lifecycle metadata or instruction text cannot create a barrier or wake a retired child.
