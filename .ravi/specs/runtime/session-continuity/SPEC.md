---
id: runtime/session-continuity
title: "Runtime Session Continuity"
kind: capability
domain: runtime
capability: session-continuity
capabilities:
  - session-continuity
  - resume
  - fork
  - replay
tags:
  - runtime
  - sessions
  - providers
  - prompt-ledger
applies_to:
  - src/runtime/runtime-session-continuity.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/session-resolver.ts
  - src/runtime/session-dispatcher.ts
  - src/runtime/host-event-loop.ts
  - src/runtime/direct-interrupted-retention.ts
  - src/runtime/types.ts
  - src/db.ts
  - src/session-trace
owners:
  - ravi-dev
status: draft
normative: true
---

# Runtime Session Continuity

## Intent

Runtime session continuity defines how Ravi carries conversation state across provider restarts, provider changes, message edits, chat threads, daemon restarts, and explicit branch/fork operations.

Ravi owns the canonical continuity model. Provider-native session ids, thread ids, files, and control operations are materialization strategies only.

## Terms

- **Provider session state**: opaque provider state persisted by Ravi from canonical `turn.complete`, such as a Claude session id, Codex thread id, or Pi file-backed session params.
- **Prompt atom**: the smallest Ravi-owned replayable input unit before provider batching, debounce, steering, or concatenation. One inbound channel message, system command, task dispatch prompt, edited-message notice, or observer event SHOULD become one prompt atom.
- **Provider turn**: one provider request produced by the runtime prompt generator. A provider turn MAY contain several prompt atoms if Ravi batched them.
- **Fork point**: a stable cursor into Ravi continuity, such as before/after a prompt atom, before/after a provider turn, or a provider-native cursor when it can be mapped back to Ravi atoms.
- **Fork materialization**: the provider-specific work needed to create a runtime state matching a canonical Ravi fork plan.
- **Replay**: provider-agnostic reconstruction from Ravi prompt atoms and durable assistant outputs when no native provider fork can represent the requested fork point.
- **Rebase**: replacing the current session state with a forked/replayed state, used for message edits.
- **Branch**: creating a separate child session without replacing the parent session state.
- **Ambiguous delivery outcome**: Ravi handed off a logical turn but did not receive enough provider events to prove whether the provider rejected, started, or completed it.

## Current Baseline

Current code has partial continuity:

- `resolveRuntimeSessionContinuity()` chooses resume or parent-thread fork from stored provider state.
- `RuntimeStartRequest` carries `resume`, `resumeSession`, and boolean `forkSession`.
- `supportsSessionFork` is a legacy boolean capability.
- Claude maps `forkSession` into native query options.
- Codex exposes native `thread.fork` as runtime control but does not advertise canonical `supportsSessionFork`.
- Pi has native fork/clone concepts but keeps canonical fork disabled.
- Message edit restart currently resets provider state and publishes only the edited message prompt. It does not rebuild the later conversation.

This baseline is not enough for message edits or arbitrary prompt-history forks.

## Invariants

- Ravi MUST treat prompt atoms as the canonical replay boundary. Provider turns and provider threads are not precise enough when prompts are debounced, steered, or concatenated.
- Ravi MUST persist enough prompt atom metadata to replay or rebase a session without depending on provider transcripts.
- Ravi MUST record which prompt atoms were yielded to each provider turn.
- A direct physical interruption MUST NOT terminalize a logical channel request
  that the current live generator actually retains for a permitted replay. The
  retained atom MUST match the accepted pending identity, complete launch
  envelope and channel binding after the existing replay-safety filters.
  Deferral requires the same runtime owner and no explicit cancellation; a
  successor alone or a replay-safe flag is insufficient. Revalidate ownership
  at logical projection and keep retention-to-generator notification synchronous.
  A genuine terminal interruption still cancels the captured request, without
  reopening terminal rows, manifests or quota. Physical trace/accounting and
  provider/tool/output/input-mutation fences remain unchanged.
- An in-place mutation of the accepted backend envelope MUST NOT prevent its
  first canonical cancellation solely because that mutation disallows replay.
  This initial alias alternative MUST use immutable captured metadata and
  require the original backend object, query handle, trace identity and the
  same accepted `interrupted` latch. It MUST retain the existing exact-owner
  or positive explicit-cancellation absent-slot rule. With crash recovery,
  the captured boot epoch MUST still match, ownership failure MUST be absent
  and the lease MUST still accept deliveries at each transaction guard.
  Replacement or missing witnesses MUST NOT gain authority from the alias.
  Extra persistence attempts and text handoff MUST retain strict metadata and
  lifecycle validation; this alternative grants neither replay nor new retries.
- Ravi MUST record assistant outputs with enough turn/atom correlation to build a replay transcript when native fork is unavailable.
- Provider-native fork MUST NOT be exposed as canonical Ravi fork until it can be mapped to Ravi fork points, persistence, traces, and parent/child session state.
- `supportsSessionFork` MUST mean "this provider can materialize a Ravi fork plan for at least one declared fork point type", not merely "the provider has a native command named fork".
- A provider that supports resume MUST validate cwd/provider compatibility before using stored provider state.
- After daemon restart, resume MUST select the last-used `session.runtimeProvider` or the restart-snapshot provider when no launch, observation, or session `set-provider` override is present. Agent and global defaults MUST NOT steal that resume onto a different provider.
- Ravi MUST clear stored provider session ids only for an explicit provider change (launch override, observation override, or session `set-provider`). A mismatch caused only by agent/global default MUST preserve compatible stored state.
- Ravi MUST NOT persist last-used `runtimeProvider=<new>` until a successful authenticated turn.
- A live provider writer MUST preserve a newer explicitly materialized provider
  selection. Checking this and writing native continuity MUST be atomic; late
  completion/telemetry from the old provider MUST NOT undo that selection.
  Ordinary unchanged-provider completion and compatible state updates remain
  resumable, and output/usage from the old turn are still recorded.
- Explicit provider configuration MUST advance a persisted configuration
  revision, including repeated `clear` with an already-null override. Administrative
  rematerialization MUST also invalidate an older launch snapshot. Native state
  writes MUST NOT advance that revision. A handle captures the revision before
  launch; after it changes, continuity is accepted only for a provider compatible
  with the current selection, including agent/global defaults.
- Reusing a live handle for a successor turn MUST honor a newer provider
  configuration, including `clear`. The dispatcher MUST compare the effective
  provider with the handle's launch revision before admitting work. Compatible
  handles keep the fast queue; unchanged launch overrides remain valid even
  when last-used/default values differ. Configuration changes across awaited
  routing work MUST be rechecked before reusing the handle.
- Pending successor prompts accepted before a provider change MUST be retained
  and dispatched through the current provider selection after the active turn,
  rather than consumed by an incompatible old handle.
- A saved provider transition MUST honor `after_tool`, `after_response` and
  `after_task` while the current turn is still generating: an ordinary inbound
  (channel messages default to `after_tool`) MUST NOT retire a working turn
  because a saved provider change is pending. Only `immediate_interrupt` or an
  explicit session provider override switches mid-turn. (23/11: a late
  deletion notice retired an 11-minute `xone-setup` turn this way.) An accepted canonical completion
  ends generation even if asynchronous accounting is still pending; it MUST
  retain its completed classification and accounting during a later handoff.
- Successor handoff MUST recheck saved provider selection after `turn.complete`,
  non-recovered `turn.failed`, and `turn.interrupted`, before waking the old
  generator. A terminal failure or interruption MUST retain its own outcome.
  Existing recovery decisions take precedence: eligible interrupted input keeps
  its replay envelope ahead of successors; failed/completed or cancelled input
  MUST NOT be revived. Handoff MUST preserve each successor's delivery barrier,
  including an active task's `after_task` gate, and MUST NOT terminalize a logical
  channel binding merely because its physical runtime changes.
  An approved replay-safe session/context recovery MUST defer logical channel
  failure projection until recovery is exhausted or rejected. Its physical
  failed attempt still retains trace and accounting; a recovered final response
  keeps the existing channel binding and delivery policy.
- An explicit abort waiting for tool-result delivery MUST also settle if a
  canonical terminal arrives first. Preserve that terminal's accounting, close
  the handle, and retain independent queued work dormant for later admission;
  a concurrent provider change MUST NOT resume it automatically.
  This cancellation MUST take precedence over suppressed-interrupt, credential,
  and session/context recovery restarts, including after asynchronous feedback
  or projection. Without an explicit abort, those recovery policies remain in
  effect. Suppressing a restart MUST NOT reclassify the accepted terminal.
  Once a canonical terminal is accepted, inactivity callbacks MUST NOT replace
  a pending explicit abort with recovery while terminal emission is awaiting.
  Physical completion or an aborted signal does not consume that cancellation
  intent; only the current owner may settle it and preserve successors dormant.
- Only the current live-slot owner may mutate shared successor stash, remove
  the live handle, reset session continuity, or publish its current-state
  snapshots. Ownership MUST be checked at the mutation after every intervening
  await. An old turn still records its output, terminal, costs and additive
  usage, but MUST NOT overwrite a replacement's native state or context snapshot.
- A turn that may still be re-run (a credential retry, the recovery of a turn
  that never ended) MUST be stashed together with every message queued behind
  it, in queue order. When the first input has `retainsInputCohort`, only
  the leading retained cohort supplies the restart text, destination, actor,
  approval and delivery barrier. This applies to all retained retries, including
  credentials. Keep later inputs in the stash under their own authority. A
  `thread-send` instruction or an `after_response` follow-up that was already
  waiting is not lost. A superseded turn, and a turn that cannot be re-run,
  stash only their successors, with one exception: on the restart after a
  recoverable interrupt, a superseded turn that left no effect (session under
  the `host_write_ahead` tool fence, `replayable` replay safety, no tool
  started, no materialized output, no input mutation, not completed) MUST keep
  its own messages, ahead of its successors and with `retainsInputCohort`. Its
  prompt may have been stopped before the provider checked it, and then it
  exists nowhere else; re-sending a prompt the provider did see is a duplicate,
  losing one it did not see is not recoverable. Without the fence (Codex, Pi)
  or without a durable binding, the absence of an effect marker is not proof,
  and the turn is dropped as before. The re-run turn's own messages MUST keep a
  cohort of their own (`retainsInputCohort`; a reconciled turn keeps it through
  `replay`): restored into an idle session, a successor is releasable at once,
  and without the marker an `after_response` follow-up from the same sender on
  the same surface would be folded into the retried request's prompt instead of
  waiting for its answer. The marker asks the provider to reconcile nothing; the
  retry is a fresh physical delivery.
- Login / not-logged-in stubs (for example `Not logged in · Please run /login`) MUST be classified as `turn.failed` / auth error. They MUST NOT be saved as assistant transcript rows and MUST NOT be emitted to a bound chat.
- Ravi MUST NOT clear compatible provider state solely because a terminal callback is missing. When an adapter can reconcile an ambiguous delivery, Ravi MUST preserve session continuity and the stable logical delivery id through recovery.
- A provider that supports fork MUST define how parent provider state maps into the child or rebased session.
- Reset MUST clear provider state only. It MUST NOT delete the durable prompt atom ledger or chat history needed for replay.
- Rebase after message edit MUST preserve later user messages unless the user explicitly asks to discard them.
- Rebase after message edit MUST preserve actor metadata, source message ids, command metadata, attachments, and delivery provenance for replayed atoms.
- If workspace state is dirty before a rebase, Ravi MUST ask the user whether to keep or revert local file edits before the agent modifies files again.
- Fork/rebase operations MUST be traceable through session trace events and final adapter requests.
- Fork/rebase operations MUST fail closed with a visible reason if Ravi cannot build a faithful-enough fork plan.
- Daemon restart resume events MUST preserve pending prompt atoms and queued user messages. They MUST NOT clear, reorder, or replace pending work.
- Runtime continuity after daemon restart MUST obey `daemon/restart/active-session-resume`: only non-idle sessions with eligible activity inside the 1 hour restart resume window are automatically resumed.

## Required Data Model

Ravi SHOULD add a durable prompt atom ledger. A prompt atom record MUST include:

- `atom_id`: stable Ravi id.
- `session_key` and `session_name`.
- `agent_id`.
- `kind`: channel message, system command, task dispatch, observer event, edited message, synthetic replay notice, or other runtime-owned input.
- `source_message_id` when the atom came from a channel message.
- `supersedes_atom_id` or `supersedes_source_message_id` when an edit replaces a previous atom.
- rendered prompt text exactly as sent to the runtime queue.
- raw normalized content before envelope rendering when available.
- `source` and `context` JSON, including actor metadata.
- command metadata.
- delivery barrier and task barrier metadata.
- `created_at` and source timestamp.
- optional media/attachment references.

Ravi SHOULD add a provider-turn mapping table. Each mapping MUST record:

- provider turn id and session trace turn id.
- ordered prompt atom ids yielded in that turn.
- combined prompt hash and system prompt hash.
- provider session id before and after.
- resume/fork/replay flags and fork plan id when present.

Assistant outputs SHOULD be correlated to provider turns. Replay can then use either provider-native state or a Ravi transcript of user atoms plus assistant outputs.

## Continuity Strategies

Ravi MAY materialize continuity with these strategies:

- **Resume**: use stored provider session state after provider/cwd validation.
- **Native fork**: ask the provider to copy a parent provider session/thread at a mapped fork point.
- **Native fork plus rollback**: fork a provider-native thread, roll back only the child, then replay suffix atoms.
- **Replay fork**: start a fresh provider session and inject a transcript built from prompt atoms and assistant outputs.
- **Hybrid fork**: use the nearest safe provider-native checkpoint, then replay atoms after that checkpoint.
- **Reset replay**: clear current provider state and replay the canonical transcript into the same Ravi session.

Ravi MUST choose the most faithful strategy available from provider capabilities and the requested fork point. It MUST NOT silently degrade from exact native fork to lossy replay without recording the degradation in trace.

## Provider Contract Requirements

Provider adapters MUST declare structured fork behavior before canonical fork is enabled:

- supported fork point kinds.
- whether active turns can be forked.
- whether provider state can be copied without mutating the parent.
- whether child rollback is available.
- whether the provider accepts transcript replay as structured conversation history or only as a plain text prompt.
- which provider state fields are persisted after materialization.

An adapter that reconciles ambiguous delivery on resume MUST define its stable client id mapping, native turn lookup, completed/in-progress behavior, failed-turn recovery boundary, and legacy fallback behavior.

The legacy `forkSession?: boolean` on `RuntimeStartRequest` SHOULD be replaced or wrapped by a structured `RuntimeForkRequest`.

## Retained integration evidence

The dedicated retained test runner MUST resolve every protected home child root
before starting its sandbox. Both the OS profile and preload MUST deny the union
of lexical and canonical roots; an absent child retains its lexical protection.
Unexpected resolution errors MUST fail closed. The preload MUST consume that
bootstrap contract rather than inspect protected roots from inside the sandbox.
Hard-link creation MUST require write authority for both source and destination.
The guarded DNS promises object MUST cover nested, default, bare and `node:`
module imports as well as standalone promises imports, recording each refusal.

Memory SQLite evidence MUST be captured per connection before its real close or
disposal, including writes made by a close decorator before delegating to native
close. A disposal that does not close the connection MUST leave capture live.
Native return/throw behavior MUST remain intact. A failed close MUST
not reuse a stale snapshot for a still-live connection. Final collection MUST
read live connections afresh and use pre-close evidence only for connections
whose close completed. Missing capture or a genuine capture failure MUST remain
a validation failure even when the caller catches a close error. These tests
MUST retain evidence and MUST NOT claim disk durability or native-code isolation
from JavaScript interception alone.

## Acceptance Criteria

- Editing an earlier channel message MUST rebuild the session so later channel messages remain available to the next turn.
- If a user sends `senha: 132`, then edits an earlier unrelated message, the restarted session MUST still answer `132` when asked for the password from conversation context.
- A debounced provider turn containing multiple prompt atoms MUST support fork/rebase at each atom boundary.
- Codex native `thread.fork` MUST remain runtime control only until a canonical fork materializer maps it to prompt atoms and session state.
- Pi native fork/clone MUST remain disabled for canonical Ravi fork until its file/session semantics are mapped and tested.
- Session trace MUST explain whether the materialization was resume, native fork, native rollback, replay, hybrid, or reset replay.
- Inactivity recovery on a compatible provider session MUST reconcile the ambiguous delivery without discarding prior provider context or starting a duplicate turn.
