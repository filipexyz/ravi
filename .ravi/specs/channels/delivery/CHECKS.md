# Channel Delivery Checks

- [ ] Outbound delivery MUST create a durable job before platform send.
- [ ] Delivery jobs MUST include request id, target chat/thread, origin session and idempotency key.
- [ ] A runner MUST acknowledge a job only after sent, failed, cancelled, suppressed or dead-letter state is persisted.
- [ ] Ambiguous send timeouts MUST NOT blindly retry when the platform lacks idempotency.
- [ ] Delivery state MUST NOT overwrite runtime status.
- [ ] Runtime status MUST NOT be inferred from delivery receipts.
- [ ] Tool presentation MUST come from registered runtime metadata and the concrete invocation, never downstream tool-name heuristics.
- [ ] Tool presentation MUST redact credentials, content, patches, environment values and local paths before channel projection.
- [ ] Tool start and completion MUST preserve one stable presentation and terminal duration without exposing raw output.
- [ ] Unknown tools MUST retain their exact normalized name and use a safe fallback presentation.
- [ ] A successful provider send MUST create a SQLite receipt keyed by idempotency key before canonical persistence or telemetry.
- [ ] Provider send MUST be preceded by an atomic owner lease and immutable request fingerprint claim.
- [ ] An active foreign claim MUST NAK without provider send; an expired claim MAY resume with the same provider idempotency token.
- [ ] Reusing an idempotency key with a different request fingerprint MUST fail closed.
- [ ] Retrying a `sent`, `persisted` or `complete` receipt MUST NOT call the provider again.
- [ ] Suppressing an unsent claim MUST persist `suppressed` and its reason without a provider identity or sent timestamp. A different owner/fingerprint MUST NOT overwrite it.
- [ ] Suppressed receipt/outbox retries after elapsed cooldown MUST stay terminal. A telemetry failure MUST resume without sending; reconciliation MUST NOT release a suppressed backlog.
- [ ] Post-send persistence, trace or telemetry failure MUST NAK for phase resumption and MUST NOT emit `send_error`.
- [ ] Trace and telemetry MUST document at-least-once delivery and carry the idempotency key for consumer deduplication; telemetry MUST flush NATS successfully before the receipt becomes complete.
- [ ] Delivery telemetry and trace MUST include canonical message id, real platform/provider message id, provider timestamp and idempotency key.
- [ ] Slack sends MUST use a deterministic UUID `client_msg_id` derived from the request idempotency key as a provider-dependent duplicate-suppression token, not an exactly-once guarantee.
- [ ] Adapter sends MUST finish within the claim lease, renew it, or rely on provider-side idempotency for the stable token.
- [ ] Receipts MUST be retained for at least 14 days since their last update, then pruned at startup and periodically without deleting active claim leases or retaining raw provider responses. Compact suppressed receipts and outbox tombstones MUST survive payload pruning so old keys cannot reopen.
- [ ] Publish-outbox reconciliation MUST coalesce eligible identical provider-unavailable notices per delivery destination (channel, account, instance, chat and thread) into one delivery, MUST also close eligible duplicates in the first 1,000 pending rows per destination beyond the due scan, and MUST NOT coalesce arbitrary repeated chat text.
- [ ] Compact automatic terminal-part receipts and no-resend claims MUST survive pruning/restart. Retention alone MUST NOT disable stable-token text retry after an expired claim.
- [ ] Canonical send-part identity MUST remain separate from wrapper publication identity; wrapper changes MUST NOT add provider sends or terminal debits, and changed immutable fingerprints MUST fail closed.

- [ ] `outbound-publish-outbox.test.ts` MUST cover save-then-throw exact readback,
  finished pre-save missing, unknown readback and post-save bookkeeping failure;
  only the missing pre-save phase may authorize bounded host retry.
- [ ] `output-handoff.test.ts` MUST validate full output/key/request identity,
  permanent fingerprint conflict and strict non-authorizing generic confirmation.
- [ ] In `src/channels/outbound-publish-outbox.test.ts`, abort the reservation update and check that the outbox insert rolls back. Check exact emission matching, expiry, delivered state and replay with a fixed clock.
- [ ] Save a media job with the exact pending text notice ID and verify no lease extension. Exercise legacy notice schema upgrade with preserved reply links in `src/router/channel-sent-messages.test.ts`. Check injected link failure with full rollback, a second supersession, and a stale representative in `src/channels/outbound-publish-outbox.test.ts`.
- [ ] In `src/channels/outbound-publish-outbox.test.ts`, lose the publication update after acceptance, consume the first notice, fail the second publication before acceptance and reopen SQLite. For due and backlog copies, verify that the second notice gets its own single send after final refusal or completion, while transient failure still permits grouping. Check eligibility during delivery telemetry, before completion.
- [ ] Interleave a final refusal after selection with limits of one and two. Reject links without counting them or changing deadlines. Cover self and stale supersession, expired and delivered reservations, and a fresh wrapper with a completed canonical part in `src/channels/slack/automatic-output.integration.test.ts`.
- [ ] Abort only the final refusal insert after the claim update. Observe the failure event, reopen SQLite and reconcile before the same consumer repairs its refusal. For both due and backlog placements, require zero links, an unchanged deadline, one provider attempt each and no repeat of the refusal event. Test both delivery of the second job and its refusal followed by a new reservation. Also link first and verify the event frees both reservations before repair.
- [ ] In `src/channels/outbound-publish-outbox.test.ts`, check release, takeover, expired leases, non-release diagnostics, missing timestamps and a longer original reservation. Race a terminal outcome on either job inside supersession and check independent replay on the following tick.
- [ ] In `src/channels/slack/automatic-output.integration.test.ts`, keep a canonical part retryable. A complete or suppressed wrapper, corrupt manifest or missing manifest must prevent grouping.
- [ ] Fill the automatic reply quota in the Slack integration harness. Refuse supersession in both directions before admission. Reconcile equal texts for one target, suppress the automatic reply, deliver the ordinary notice once and replay the original wrapper without a second send.
- [ ] Release a due candidate’s claim just before the pending backlog query. Verify one supersession, one publication, one adapter send and no resend on replay. With the claim still active, require both independent publications and no provider call for the busy claim.
