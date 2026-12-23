# Slack Threads Checks

## Before the first message

- `src/channels/slack/thread-root.test.ts` covers failed staging, restart before publish, an old request with missing evidence, final refusal, suppression, claim, conflicting fingerprint, bounded pagination, receipt recovery and one bootstrap across two passes. A real `renameSessionName` of the parent (new row and a row without the frozen name) keeps the replay job and the receipt recovery, and a receipt for another session stays a conflict. A refusal from a runner whose claim was taken over never settles the request, whether it arrives before or after the current owner's sent receipt; the owner's own refusal still does.
- `src/cli/commands/sessions.test.ts` checks repeat keys after the job disappeared. The listing shows only a bounded reason adjacent to status. The child's queue and turn health remain separate.
- On historical data use only `ravi sessions threads --state all --json`. Compare the target chat with the original request before deciding whether work is still wanted. Never infer permission to retry from a missing receipt.

## Regression Scenarios

- [ ] Root Slack message with `route.session` MUST still route to the forced parent session.
- [ ] Thread Slack message with `route.session` MUST route to `<parent_session_key>:thread:<thread_ts>`.
- [ ] Thread Slack message without existing forced parent MUST still route to a session key containing `:thread:<thread_ts>`.
- [ ] Prompt `source.threadId` MUST equal the inbound Slack `thread_ts`.
- [ ] Canonical chat MUST use platform id `<channel_id>#<thread_ts>` and `chatType=thread`.
- [ ] Child session output target MUST resolve back to the same Slack thread.
- [ ] Actor metadata MUST be preserved on `source`, `context`, stored message and participant rows.
- [ ] Runtime continuity MUST fork from parent provider state when the child has no resumable state.
- [ ] Runtime continuity MUST resume child provider state after the child has its own state.
- [ ] `thread.create` MUST be discoverable only on executable Slack surfaces.
- [ ] `create-thread` from a WhatsApp DM session with no Slack chat, written by the operator in their own DM, MUST open the thread in the operator's Slack DM (the main session's Slack DM, with an installation owner) with the DM as `origin`; it MUST refuse (`THREAD_NO_SLACK_SURFACE`, nothing created) when the only Slack chat is a contact's DM, when a colleague's Slack DM is subscribed to the main session (even as its output chat), when the DM's contact lost the owner tag, when the DM belongs to another owner who is not the operator, when the DM's contact cannot be resolved, when the main session answers in a Slack channel, and when the installation has no owner; it MUST refuse with `THREAD_HOME_NOT_OPERATOR` for a contact's turn, a turn the classifier reads as a group, an asking chat that is a group, and a classifier failure; a thread session with no Slack chat and a turn from no other channel MUST refuse with `THREAD_NO_SLACK_SURFACE`; a disabled Slack connection (the operator's home or a Slack turn's own) MUST refuse with `THREAD_NO_SLACK_SURFACE` naming the connection, never a 500; a Slack turn whose chat has no canonical record MUST keep its own surface (`src/cli/commands/sessions.test.ts`, the WhatsApp-only session cases).
- [ ] Programmatic create MUST post one native Slack root through the durable
      runner and use its `ts` as the thread id.
- [ ] Repeated delivery observations MUST reuse the same child and publish no
      duplicate first prompt.
- [ ] An inbound reply racing the programmatic bootstrap MUST preserve the
      initial agent prompt and MUST NOT duplicate the thread-created event.
- [ ] Programmatic thread-created events MUST carry the child `agentId`.
- [ ] `--model` MUST be stored before first-prompt publication.
- [ ] The `create-thread` result MUST parse through its declared return schema:
      `origin` is `null` for a request from Slack or from a group and
      `{ channel, canonicalChatId }` for one from a direct chat on another
      channel. A field the handler returns and the schema omits MUST fail the
      test, not the production call after the thread exists.
- [ ] The results of `threads`, `thread-send`, `report`, `close-thread` and
      `thread-configure` MUST parse through their strict return schemas in a test,
      with the real function behind them where the command delegates (the real
      `configureSlackThreadRuntime` result for `thread-configure`)
      (`src/cli/commands/sessions.test.ts`,
      `src/cli/commands/sessions-create-thread-gateway.test.ts`).
- [ ] The real `create-thread` handler, dispatched through the gateway with the real
      registry and state, MUST answer 200 with every field it returns and no
      `return_contract_violation`; with the schema missing `origin`, or with the
      gateway failing a `mutate` result again, it MUST fail, and a field added to the
      handler and not declared MUST NOT turn a created thread into an error
      (`src/cli/commands/sessions-create-thread-gateway.test.ts`). The test never
      reaches a NATS server: it points `NATS_URL` at a closed port and replaces the
      connection helper before any import.
- [ ] A repeated `create-thread` MUST come back as the request already accepted:
      the same `--idempotency-key`, or the same asker's identical message and
      options for the same parent within two minutes while that request is
      `queued`, `root_delivered`, `starting` or `open`. The repeat MUST answer
      `replayed: true` with the stored `requestId`, origin and options, create no
      lifecycle row and no second outbound job, and publish nothing once the
      request is past `queued`; the automatic match MUST skip a `failed` or
      `closed` request while an explicit key MUST still return the request it
      created; a repeat MUST publish the job the outbox saved, so renaming the
      parent between the two calls is not a conflict; the same key with another
      message or options MUST refuse with `THREAD_IDEMPOTENCY_KEY_REUSED` and
      change nothing, including the call whose own lookup found no row but whose
      insert found another request's (two first calls racing on one key), while a
      racing call that asked for the same thing MUST get the same request;
      a retry whose provider came from the parent MUST still
      match after the parent's provider override changed, even when its explicit
      model no longer fits the provider the parent now lends (a repeat is not
      validated against the runtime again, only a request that would be created
      is); a key over 200
      characters MUST yield `USAGE_ERROR`
      (`src/channels/slack/thread-request-replay.test.ts`,
      `src/cli/commands/sessions.test.ts`,
      `src/cli/commands/sessions-create-thread-gateway.test.ts`,
      `src/cli/remote-gateway.test.ts`).
- [ ] Creating from an existing thread MUST create a sibling channel-root
      thread, not a nested thread.
- [ ] `thread.close` MUST be available only from a Slack thread child.
- [ ] Silent close MUST emit no parent prompt.
- [ ] Close with `--return` MUST emit exactly one structured parent completion.
- [ ] Repeated close MUST be idempotent.
- [ ] A later inbound Slack reply MUST reuse and reopen the closed child.
- [ ] Reopening MUST preserve and later deliver a pending parent completion.
- [ ] A Slack channel-root or DM session that can run `sessions` MUST get the
      "Slack Threads" section steering off-topic work to `create-thread`.
- [ ] A Slack thread child MUST get the in-thread variant; sentinels, non-Slack
      channels and contexts without `sessions` MUST NOT get the section.
- [ ] `thread.report` MUST reach the parent at the channel root, named by title
      and child session, and leave the thread open.
- [ ] A close return MUST carry the same title, child session and link.
- [ ] `thread.list` MUST list the parent's threads from the root or a child,
      hiding closed ones unless `--all`.
- [ ] `thread.send` MUST publish one in-thread Execute turn, reopen a closed
      thread, and refuse thread callers, unknown threads and unstarted threads.
- [ ] `thread-send` MUST publish `after_response` with source `default` unless
      the caller passes `--steer`, `--immediate` or `--barrier`; against a thread
      whose turn is generating or running a tool it MUST NOT interrupt the turn
      and MUST release the instruction only once the turn ends, while `--steer`
      and `--immediate` still take the turn; conflicting or unknown barriers MUST
      yield `USAGE_ERROR` without publishing
      (`src/channels/slack/thread-lifecycle.test.ts`, `src/cli/commands/sessions.test.ts`,
      `src/runtime/session-dispatcher.test.ts`).
- [ ] A `thread-send` instruction queued behind a thread's turn MUST reopen the
      thread when it is delivered after the thread closed itself in that turn: the
      next close MUST be `changed: true`, deliver its `--return` to the parent and
      mark the card reopened; a report, another child's instruction and an open
      record MUST NOT change the lifecycle; a failing card update MUST NOT stop
      the delivery. The real turn start MUST make the call
      (`src/runtime/session-dispatcher.test.ts` with the real thread record and
      `closeSlackThread`, `src/channels/slack/thread-lifecycle.test.ts`,
      `src/runtime/runtime-request-builder.trigger-owner.test.ts`).
- [ ] Only the thread's own close is undone by that delivery. A close made in a
      parent's turn, with no close context, or with a close context that does not
      exist MUST leave the record `closed` while the instruction still runs, and a
      replay or a capacity retry of an instruction already delivered MUST NOT
      count as a new delivery, so it MUST NOT reopen either. Reopening on any
      close, or on a replay, MUST fail these tests
      (`src/channels/slack/thread-lifecycle.test.ts`,
      `src/runtime/session-dispatcher.test.ts`,
      `src/runtime/runtime-request-builder.trigger-owner.test.ts`).
- [ ] The channel-root variant MUST route follow-ups on an existing thread's
      subject to that thread and relay between threads; the thread variant MUST
      ask for relays through `thread.report`.
- [ ] `close-thread --session <child>` MUST accept the session that opened the
      thread (the lifecycle's recorded parent session key, matched against the
      running turn's session key, never a name) without a grant on the child,
      provided it may modify itself; any other session still needs its own
      grant on the child (test: `sessions.test.ts`, "lets the session that
      opened a thread close it").
- [ ] `report`, `close-thread` and `thread-send` refusals MUST carry a typed
      `THREAD_*` code (`THREAD_IDENTITY_MISMATCH` for a session holding an open
      thread's name under another key), and the remote relay MUST show local
      copy for them instead of "Remote command failed."
      (`src/cli/commands/sessions.test.ts`, `src/cli/remote-gateway.test.ts`).
- [ ] Empty and whitespace-only `report`/`thread-send` messages, including
      literal `\n` decoded to an empty message, MUST yield `USAGE_ERROR`, exit
      `2`, without publishing or changing lifecycle state
      (`src/cli/commands/sessions.test.ts`, `src/channels/slack/thread-lifecycle.test.ts`).
- [ ] `thread-configure`, `close-thread`, `report`, and `thread-send` MUST pass
      the original throwable and nested cause to the shared CLI boundary.
      Verify `UNHANDLED_ERROR`, `DISK_FULL` for `SQLITE_FULL`, and unchanged typed refusal
      codes, exit codes, and suggested actions (`src/cli/commands/sessions.test.ts`).
- [ ] `thread.list` MUST mark an open thread whose child session is gone with
      `childSessionMissing: true`, and `thread-send` to it MUST fail with
      `THREAD_SESSION_MISSING` (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A PR follow armed by an open thread MUST address the child and its thread,
      and the trigger runner MUST deliver its turn with the thread's chat, canonical
      chat id and timestamp (a trigger without a thread id in its reply source keeps
      the session's last chat); closing that thread MUST hand every `gh-follow:*`
      trigger it receives to the durable parent in the same transaction as the close
      (and publish `ravi.triggers.refresh`); a close refused by a pending decision or
      by another active trigger MUST leave the follows with the thread, with no
      refresh published and no intent saved; a refresh event that fails MUST leave
      the intent set so `gh-follow` maintenance publishes it again, once, until it
      succeeds; an intent that another close saved while a publish was in flight MUST
      survive that publish's clear (the clear compares the token it read), for the
      close's own publish and for the sweep's; a closed thread MUST resolve to the parent
      The follow's instruction MUST tell a thread that another session started to
      report CI, merge or review news to that session with `ravi sessions report`
      (`src/hooks/gh-watch.test.ts`, `src/pr/service.test.ts`,
      `src/triggers/__tests__/runner-named-session.test.ts`,
      `src/channels/slack/thread-lifecycle.test.ts`, `src/triggers/refresh-intent.test.ts`).
- [ ] A session rename MUST refuse a name an open thread saves for another
      child session, even when that child is gone
      (`src/router/thread-identity.test.ts`).

## Commands

```bash
bun test src/channels/slack/socket-mode.test.ts src/channels/slack/thread-lifecycle.test.ts src/runtime/runtime-session-continuity.test.ts
bun test src/prompt-builder.test.ts src/runtime/runtime-system-prompt.test.ts src/cli/commands/sessions.test.ts
bun run typecheck
bun run build
```

- `src/channels/outbound-consumer.test.ts` MUST verify a managed `chat.update` refused with `is_inactive` stays failed after SQLite reopen, including a failed claim release. A failed card write rolls back the refusal. Transient errors can still succeed. `src/channels/slack/socket-mode.test.ts` MUST verify a newer revision remains due.
- `bun test src/decisions/decisions.test.ts src/channels/slack/thread-card.test.ts` MUST verify pending close refusal, one admission, sibling isolation, retry and pending-card fallback.

- `src/channels/slack/thread-lifecycle.test.ts` MUST classify human-requested bootstraps as interactive while keeping agent/cron/observer bootstraps background and actor authority unchanged.
- `src/cli/commands/sessions.test.ts` and `src/cli/remote-gateway.test.ts` MUST reject an inherited Pi/Codex model mismatch before side effects and preserve an actionable remote error.

## Orphan close

- `bun test src/channels/slack/thread-lifecycle.test.ts` closes a pruned child by its durable request id without recreating the session, is idempotent, and closes only the selected request when child keys collide.
- `bun test src/cli/commands/sessions.test.ts` cloaks missing, ambiguous and unauthorized orphan references as SESSION_NOT_FOUND and requires modify authority before exposing or closing the card.

## Turn attention

- Runtime dispatcher/intake tests MUST reject missing/replaced attention executors, bypass a live parent's debounce, recheck the pinned parent after asynchronous preflight and during cold launch, and refuse a live/starting runtime bound to another canonical key even when name, agent and provider match.

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/thread-attention-admission.test.ts` terminates a real publisher process after fake-broker acceptance and before its publication receipt, both before and after consumer admission. After advancing beyond the simulated two-minute broker dedup window and publication lease, a fresh process MUST admit one logical notice without loss. A restart at 90 seconds (after the 60-second stream TTL but inside dedup) followed by 121 seconds MUST also deliver once. Retry envelope/authority MUST stay identical across a reason change; late copies after a later physical turn MUST remain fenced.
- The same admission suite MUST cover concurrent consumers, database reopen, typed capacity refusal, uncertain/accepting outcomes, unknown receipts, divergent target/authority/turn/source and injected execution metadata. Uncertain work MUST never call the runtime again.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/runtime/turn-progress.test.ts` MUST run owner and reconciler in separate processes over shared isolated state: recent provider activity prevents false `no_signal`; heartbeat alone and legitimate silence do not. Replaced attempt/boot/turn, recovery claims and lease expiry during the write MUST fence stale progress. Sampling MUST not report silence prematurely.
- `bun test src/channels/slack/thread-turn-health.test.ts src/channels/slack/thread-lifecycle.test.ts` covers missing terminals, partial output before a tool, long legitimate tools/provider activity, expired ownership leases, human interruption, intentional silence, completed turns without final return, channel-only replies, and close during a tool.
- A thread turn aborted by the provider and no assistant message MUST stay quiet `interrupted` while the runtime still restarts it (closes 1 and 2) and MUST become `attention/failed` with exactly one notice only once `dispatch.restart_suppressed` is recorded at or after the turn started (close 3); the notice MUST carry the recorded cause, the restart count and the trace command, for any recorded reason; a stop on purpose (`user_interrupt`, `runtime_aborted`, `explicit_abort`, `shutdown_all`, `provider_change`, each as `interrupted` and `aborted`), a provider abort after an assistant message and a give-up record from before the turn MUST stay `interrupted` with no notice; a turn the PROVIDER ended (`provider_interrupted`, the one allowlisted reason) with no assistant message MUST become `attention/failed` only after `THREAD_UNRECOVERED_ABORT_GRACE_MS` with no newer turn, with a notice carrying the abort reason (identifier only), `retryable: sim`, `mayHaveRun` (sim when a tool started) and the `requestId`, and MUST stay quiet inside the grace; a reason the table does not know, a missing reason, every reason the runtime restarts (`runtime_event_loop_closed`, `provider_transport_failure`, `provider_turn_inactive`, `stuck_session_reclaim`, `fatal_tool_failure`) and every stop on purpose or by policy (`channel_runtime_interrupt`, `cli_session_reset`, `slash_reset`, `voice_cancel_turn`, `turn_authority_reduced`, `nats_abort_request`, `task_terminal_release`, `*_deferred`...) MUST stay `interrupted` however long ago they ended; `classifyAbortRecovery` MUST read the restart table the dispatcher uses and every classified reason MUST be one some producer in `src/` sets (`recovery-classification.test.ts`); a second failed turn of the same thread with the same recorded cause inside an hour MUST NOT notify again, while a different cause or the same cause after the hour MUST (`thread-turn-health.test.ts`, with mutants: not requiring the give-up record, dropping its start bound, dropping the stop checks, dropping the assistant-message check, dropping the dedupe and dropping its window each fail a test; so do never notifying a provider abort, dropping its grace, notifying a restarted reason, dropping a stop-on-purpose reason, making an unknown reason a failure, an empty allowlist and not reading `_deferred` by its base reason).
- `bun test src/channels/slack/thread-outcome-in-thread.test.ts` and `src/threads/outcome.test.ts`: a turn the runtime gave up on posts exactly one message in the thread, aimed at the thread (`targetThreadId`), delivered by the real outbound consumer and the real `SlackTextDelivery` to a fake Web API (`threadTs` = the thread); a second reconciler pass posts nothing new (real durable outbox); the same cause on a later turn posts again in the thread while the parent is not told again; a hand-off failure fails the claim and a later pass sends the message once; a started tool changes the text; a turn with no reply posts; a quiet `no_signal` turn posts nothing; no requestId, trace command or non-identifier cause appears in the text. Mutants (each fails a test): not posting, not posting in the parent-dedupe branch, finishing the claim before the hand-off, posting on `no_signal`, dropping the thread id, a key per pass, `mayHaveRun` always false, dropping the safe-cause filter, not reading `_deferred` by its base, never telling the restarts, dropping the restart count of the failed turn, `no_reply` worded as a failure.
- Two ticks across a database reopen, concurrent ticks, and `no_signal` becoming `owner_lost` MUST publish one notice per turn. Publication failure MUST retry with the same message id; a new turn may produce a new notice.
- Failed transport cases MUST not retry before five minutes, including after database reopen and a same-turn reason change. Retry at the boundary MUST preserve the frozen message id/envelope. A new physical turn MUST be eligible immediately, and a late failure from the old claim MUST not delay the new turn. Successful publication MUST clear the failure delay while preserving pending-admission reconciliation.
- Reopening a pre-delay schema MUST add the retry column without losing existing health or notification receipts; repeated initialization MUST be idempotent.
- An attention notice from a restricted child MUST preserve its exact caller context and keep the parent narrowed after ordinary context rotation. Missing, ambiguous, wrong-session, wrong-agent or wrong-kind authority MUST publish nothing and leave attention visible.
- `bun test src/channels/slack/thread-turn-health.test.ts`: each authority gap (missing, unknown, other-session, wrong-agent, wrong-kind, ambiguous, pruned `adapter.request`) publishes nothing on the first pass, settles the turn's notice (`notified_turn_id` = turn, no retry delay, no claim) and is neither claimed nor counted as a failure on two later passes past the five-minute window; the resolver throws `ThreadAttentionAuthorityUnavailableError` with `code` `THREAD_ATTENTION_AUTHORITY_UNAVAILABLE`, the named gap (including `request_other_session` and `session_missing`), `retryable: false` and a `nextStep` with the `close-thread --session <child>` command; a notice frozen before the evidence was pruned is republished identical under its frozen authority; the thread's next turn is still notified. Mutants (each fails a test): settling replaced by the five-minute retry, the caller-mismatch guard removed, the typed-error branch ignored, the code changed, a gap relabelled, the next step emptied, `retryable` true, the frozen authority not reused.
- Listing MUST return the stored observation unchanged until reconciliation; the strict CLI return schema MUST accept old summaries and preserve the new additive `turnHealth`.
- The runtime provider-activity test MUST prove that real activity updates the matching canonical turn's signal without emitting a public activity event.
- A completed automatic media-only reply with a frozen final manifest MUST remain `idle` after the delivery grace. Media in commentary, errors, failed delivery or an unfinished turn MUST NOT satisfy final-reply evidence.
- `src/runtime/session-trace.test.ts` MUST preserve a successor's live signal when an old provider emits activity after ownership changes, while retaining the current-owner control.
- `src/channels/slack/thread-wait-blocked.test.ts` checks that a thread whose latest turn stays failed while it waits gets bounded `thread.wait_blocked` reminders on the observed-turn authority, without touching the failed-turn receipt of `slack_thread_turn_health`.

## Durable subscribers at close

- [ ] `bun test src/channels/slack/thread-lifecycle.test.ts` refuses close for active triggers addressed by name/key and after pruning; handoff permits closure without prior side effects.
- [ ] `bun test src/triggers/page-comment-owner.test.ts` arms a follow from a thread on the durable parent with the parent's chat and no thread id, fails closed when a Slack thread child's lifecycle or parent is missing (for a page comment follow only then: another channel's thread or a task's thread keeps its own follow, while the default rule used by the PR follow still refuses them), and lets a thread whose only triggers were `page-comment:*` close after the boot repair, run through the daemon's own boot step; a non-`page-comment:*` trigger on the child still blocks close.
- [ ] Inactive activation verdicts and unrelated reply sessions do not block close.
- [ ] `bun test src/cli/commands/sessions.test.ts src/cli/remote-gateway.test.ts` preserves the refusal code, ids and repoint guidance across CLI/gateway.
- [ ] `bun test src/triggers/__tests__/runner-named-session.test.ts` reloads the repointed trigger, closes the child, and delivers a CI event to the parent with the root source and incremented fire count.

## Parent runtime configuration

- Pause a real host event loop on a fake active provider, clear provider/model
  through the parent, then complete that turn. Verify fresh next-turn selection
  and native continuity, with no interrupt/restart and intact output/usage.

- A parent attached to Slack from another channel MUST configure its owned Slack
  thread using persisted lifecycle identity; a historical channel is not a deny.
- A denied provider change MUST preserve its permission-denial audit while
  leaving runtime fields untouched. A changed authorization snapshot MUST refuse
  configuration before any runtime write.

- An authorized root parent configures only its persisted child with
  `sessions thread-configure`; the old generic `set-effort` still requires its
  original scope. Verify real persisted readback and next-turn application.
- Cover child name/key/request id/thread timestamp, another parent, sibling
  caller, missing child, agent mismatch, and explicit unauthorized `--session`.
- Cover atomic provider/model updates, invalid provider/model/effort/thinking,
  empty patches, provider authority, `clear`, no-op, and closed-thread behavior.
- The real registry and generated request schemas MUST reject thread-only and
  thread-plus-session inputs, accept each runtime option individually and
  several together, and preserve omitted overrides. Thinking MUST accept
  `off|normal|verbose|clear` with case/whitespace variants and reject unknown,
  empty, whitespace-only, null, and non-string values. Generated SDK signatures
  MUST retain the thread and option fields and require the options bag. The
  TypeScript union enforces at least one field; Swift/Dart constructors still
  allow an explicit empty bag, so server validation remains required there.
- Failed validation/authorization leaves all fields unchanged; successful
  configuration leaves history/subscriptions/status intact and publishes nothing.
- Generic reset/delete/rename/read remain unauthorized without their own grant.
- Run the focused thread runtime and sessions command suites in separate
  disposable-state processes, plus scope and gateway authorization regressions.

- `src/runtime/thread-provider-config.test.ts` MUST cover clear before capacity
  failure, clear during backoff, ownership replacement before failure/during wait,
  and clear before/after a retry snapshot. Verify isolated retry input, preserved
  retry budget, once-only authority release, no native-state resurrection, and
  successor delivery on the newly configured provider.

- `src/channels/slack/thread-lifecycle.test.ts` checks a human initiating context survives durable root delivery into the bootstrap runtime actor, with agent producer provenance retained and Bases attribution restored.
- `owner_lost` MUST wait `THREAD_OWNER_LOST_GRACE_MS` after the loss and, for an earlier boot's attempt, after the current boot started; an attempt with a recovery claim MUST be `interrupted` and publish no notice (`thread-turn-health.test.ts`).
- [ ] Three progress reports of the same thread MUST make zero card edits; a
      change of visible state (a wait that starts or ends, close, reopen) MUST make
      exactly one; a failed edit MUST be retried on the next change
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A thread asked for from another session's chat outside Slack MUST send its completion as ONE durable outbound text message to the origin chat (never a prompt to a session), with the result and the thread link, or the reason the link is unavailable; a refused hand-off MUST leave the return pending (`parentNotifiedAt` unset); a send WhatsApp refuses MUST be retried and still arrive exactly once; progress reports stay with the Slack parent (`src/channels/slack/thread-lifecycle.test.ts` "asking WhatsApp" cases, `src/whatsapp-native-loop/thread-return.test.ts`).
- [ ] The completion to a chat outside Slack MUST count as delivered only when the channel sent it: handed off is `pending`; a final refusal (non-retryable send error, recorded by the outbound consumer) or a suppressed receipt is `failed` with its cause and never retried; 15 minutes without confirmation is `held` and can still become `delivered`; each of `held` and `failed` is told to the operator once, in the Slack thread and the parent's inbox, and a notice that could not be handed off is tried again; `close-thread` reports `delivered` only on a sent receipt and a refusal as neither delivered nor pending (`src/channels/slack/thread-lifecycle.test.ts`, `src/channels/outbound-consumer.test.ts` "final refusal", `src/cli/commands/sessions.test.ts` "close-thread return status"). In the full loop, a refusal sends nothing and is recorded failed with one notice; each 65,480-byte multibyte result arrives as one message with the full link and cut note (63,999 bytes when the next character would straddle the cut, 64,000 when aligned); a lost reply plus a restart gives two accepts under one message id and one message shown (`src/whatsapp-native-loop/thread-return.test.ts`).
- [ ] A stale notice MUST be repaired however late the pass runs (resumed 8 and 30 days after a delivery whose hold notice was not yet withdrawn, and after a refusal whose notice was lost); after the runner's real 14-day pruning of the outbox and the receipts there MUST still be one Slack post per close (a refusal is never posted again, even when a pass died between the hand-off and recording it; a late delivery edits the original message, even when no pass had copied its id) because the notice post's receipt is retained (`src/channels/outbound-consumer.test.ts` "retainReceipt"), and a refusal whose record was lost MUST converge to `refused` after at most one more attempt refused again (`src/channels/slack/thread-lifecycle.test.ts`, `src/channels/outbound-consumer.test.ts`).
- [ ] In the native loop, withhold the reply to an accepted completion. At the hold threshold its receipt MUST still be `claimed` and the parent's inbox MUST show the hold. Release the reply, wait for the same close's durable send receipt and reconcile once. The completion MUST be delivered, the inbox hold replaced and exactly one text accepted (`src/whatsapp-native-loop/thread-return.test.ts`).
- [ ] The completion delivery MUST be one forward-only state per close and its notices derived from it: for each of refused, held and delivered-after-held, and each crash point (none, before the notice is handed off, after the Slack notice and before the inbox), the next passes end with exactly one Slack notice post (edited in place to the current state, never before its receipt), exactly one inbox item per close and state, and the current state pending in the inbox; a refused or delivered completion never moves again; a retried hand-off publishes the text first prepared; a reopened thread keeps the earlier close's refusal (`src/channels/slack/thread-lifecycle.test.ts`). The consumer MUST NOT send again a job whose refusal is recorded, and a refusal whose record failed is written by the redelivery without the transport (`src/channels/outbound-consumer.test.ts`). In the full loop a refusal stays refused past the hold time, and a held completion delivered late withdraws the hold (`src/whatsapp-native-loop/thread-return.test.ts`). An operator DM on a disabled connection MUST not hide a usable one; with several owners the operator's DM opens even when another owner's comes first; `THREAD_NO_SLACK_SURFACE` MUST carry its `refusalReason` and the relay its own next step (`src/cli/commands/sessions.test.ts`, `src/cli/remote-gateway.test.ts`).
- [ ] The WhatsApp sidecar MUST derive the message id of a text send with a `clientId` from that id and the sender (`messageIDForClient`), the same in every process, and keep a random id without one (`sidecars/whatsapp/message_id_test.go`).
- [ ] Measure the complete UTF-8 text including title, separators and link. Check empty, one byte, the available result budget and 64,000 bytes, including both adjacent sizes. Results that fit MUST remain intact without a cut note. Otherwise keep the longest whole prefix after reserving the note. Exercise every cut position for one- through four-byte characters, different links and multibyte titles, including a surrogate pair at the title abbreviation boundary (`src/channels/slack/thread-lifecycle.test.ts`).

- [ ] Verify neutral start, retained position with and without complete coverage,
      real pickup with held messages, ten finished operations with zero card
      edits, closure, reversed edit delivery and no place after a reopen in
      `src/channels/slack/thread-lifecycle.test.ts`.
- [ ] Refreshing a running root every 30 seconds for 60 minutes while its held
      message count changes, and a ranked root while its place moves, MUST make
      at most the first edit plus 12 root rewrites through
      `refreshSlackThreadCards` (a phase that includes the held count or the
      place MUST fail it); claims sampled the same way with a flapping live
      snapshot MUST stay within the same bound, and a 30-second window MUST fail
      them; an edit refused 8 times MUST leave the due list, and a due root that
      no longer projects MUST wait 10 minutes; a wait right after an unavailable-data
      card MUST still rewrite the root at once; a start still pending ten minutes
      after creation MUST NOT re-send the posted neutral card
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A close whose process dies before the first card edit MUST still show the
      close on the next sweep, with and without a confirmed open revision; a
      refused manual close without a result MUST retry the same card, never the
      auto-close note; a wait that starts while a batch publishes another root
      MUST NOT be overwritten (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] After a 429, a restarted runner MUST make no chat.update before the
      Retry-After deadline and deliver the newest revision once it passes
      (`src/channels/slack/socket-mode.test.ts`).
- [ ] Check accessible text, classic fallback, the subtext with nobody named,
      the running cloud-run label and the core activity table in
      `src/channels/slack/thread-card.test.ts`, and the creation payload in
      `src/channels/slack/socket-mode.test.ts`.
- [ ] A queued root whose order read alternates every 30 seconds between complete
      and timed out for an hour MUST make at most the first edit plus 12
      rewrites; a reopened root MUST stay running with its held count when a
      message arrives during the turn; a close the outbound keeps refusing MUST
      be claimed at 0, 2, 6 and 14 minutes over 15 minutes of 30-second sweeps,
      not every sweep, and MUST be delivered once the outbound recovers
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] On a reopened root, a supplement saved before the bootstrap turn finished
      MUST show Na fila until its resume claims it, and a superseded one MUST
      NOT; a credential hold read every 30 seconds for an hour with every other
      read timed out MUST never show the finished turn and MUST make at most
      12 rewrites (`src/channels/slack/thread-lifecycle.test.ts`,
      `src/channels/slack/thread-card.test.ts`).
- [ ] A queued close edit MUST NOT be sent once its thread reopened; a wait card
      MUST stay out of the due list and keep being claimed past 8 attempts; a
      due root skipped on a stale snapshot MUST leave the due list for a minute;
      five minutes of timed-out reads after a failed turn MUST make one edit to
      unavailable data and one back to the failure; a supplement the real resume
      classifier still owes after its sibling's turn MUST show Na fila
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] With an open turn and a supplement the real resume classifier still owes,
      timed-out and good reads alternating for the whole window MUST make no
      edit; when the turn ends a live read MUST show Na fila at once, a timed-out
      read MUST leave the card unchanged, and the root MUST leave Na fila when
      the supplement's resume claims it
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A wait card the wait rule claims while the sweep awaits its snapshot MUST
      keep its own 2-minute retry; the sweep postpones only the revision it
      selected (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A wait card claimed through `updateSlackThreadCard` with a waiting state
      MUST stay claimable past the 8-claim cap while Slack never confirms it
      (uncapped claim; the wait rule's own retry after an accepted enqueue is
      not covered here), and a sweep MUST project due roots before ordinary
      candidates (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] A card claim that throws before the enqueue MUST report the card as not
      shown, so the wait rule tries the unchanged wait again
      (`src/channels/slack/thread-lifecycle.test.ts`).
- [ ] An interruption, a queued status and `dispatch.queued` MUST schedule a
      card refresh; other runtime statuses MUST NOT (`isThreadCardRefreshHint`,
      `src/channels/slack/thread-lifecycle.test.ts`).
- [ ] Through the real gateway, a root MUST be refreshed after its
      `thread.create` delivery, on a start, terminal, `turn.interrupted`,
      queued status or `dispatch.queued` of its session (not on a tool event),
      and on the reconciliation tick; the refresh MUST run inside the work drain
      and a drain MUST cancel a refresh still pending
      (`src/channels/slack/thread-lifecycle.test.ts`, gateway wiring).
- [ ] For a stable queue, a credential wait before the first turn (A held, B
      saved with `waitingForBootstrap`) and an open turn, read through
      `refreshSlackThreadCards` with the real retained reader and every edit
      confirmed: good and timed-out reads alternating every 10 s MUST NOT edit
      within 5 minutes; a real change read live MUST show at once; after it,
      good and timed-out reads alternating every 30 s for an hour MUST rewrite
      at most 12 times, only between the new live phase and unknown, every edit
      carrying its revision and confirmed
      (`src/channels/slack/thread-lifecycle.test.ts`, review B12).
- [ ] A finished failed or timed-out turn whose attention the health
      reconciler persisted, with no retained item and with an owed one, MUST
      show its live phase (the failure, or Na fila) on a live read, make no
      edit at 30 s (timed out) and 60 s (live), make exactly one edit to unknown
      after five minutes of continuous loss and exactly one edit back after the
      next window (`src/channels/slack/thread-lifecycle.test.ts`, Codex B13).
- [ ] Losing and getting back the live read, with nothing else changing, MUST
      never project a concrete phase: across turn health (attention or normal),
      retained item (eligible or absent) and turn (none, open, finished,
      failed), a read without live data MUST project unknown and a live read its
      live phase (`src/channels/slack/thread-card.test.ts`); a finished turn
      needing attention with an owed supplement MUST make no edit through 290 s
      of alternating reads (`src/channels/slack/thread-lifecycle.test.ts`,
      round 13 B1).

- [ ] A quota-held failed turn (#1499) MUST send its single notice to the
      parent while the root card shows the live credential wait; interleaved
      health ticks and card refreshes with reads timing out every other time
      for 290 s MUST make no further card edit and no second notice
      (`src/channels/slack/thread-lifecycle.test.ts`).

## Quota attention receipts

In `thread-lifecycle.test.ts`, publish a no-signal occurrence without consumer admission, then fail and hold that same turn. Reconciliation MUST retry the identical frozen envelope, preserve a false quota receipt and admit it only once. Without a prior occurrence, the held notice must carry the reset and mark the episode notified. A restart decision in progress consumes no claim during grace.
