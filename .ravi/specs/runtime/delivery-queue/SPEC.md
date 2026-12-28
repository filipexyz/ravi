---
id: runtime/delivery-queue
title: "Runtime Delivery Queue"
kind: capability
domain: runtime
capability: delivery-queue
capabilities:
  - delivery-queue
  - delivery-barriers
  - session-events
  - follow-up-queue
  - immediate-interrupt
tags:
  - runtime
  - sessions
  - events
  - prompts
applies_to:
  - src/delivery-barriers.ts
  - src/omni/session-stream.ts
  - src/runtime/delivery-queue.ts
  - src/runtime/session-dispatcher.ts
  - src/runtime/message-types.ts
  - src/cli/commands/sessions.ts
  - src/session-trace
owners:
  - ravi-dev
status: draft
normative: true
---

# Runtime Delivery Queue

## Intent

The Runtime Delivery Queue decides when a prompt atom may enter an active provider turn.

It exists so external session events, notifications, observer messages, and cross-session messages can be delivered deterministically without cutting an agent mid-response or losing the work it was already doing. Ravi MUST support both a normal follow-up lane and an explicit immediate lane.

## Terms

- **Prompt atom**: the smallest Ravi-owned input unit, as defined by `runtime/session-continuity`.
- **Delivery barrier**: the release rule attached to a prompt atom.
- **Human channel input**: an inbound message authored by a human/contact in an external channel.
- **External session event**: a non-human prompt atom injected into a session by Ravi, CLI, hooks, triggers, cron, observer delivery, daemon resume, tasks, or another session.
- **Follow-up lane**: prompt atoms that wait for the current provider response to finish before delivery. This is represented by `after_response` and exposed to operators as `followup`.
- **Task-completion lane**: prompt atoms that wait until the session is no longer inside an active task. This is represented by `after_task`.
- **Steer lane**: prompt atoms that may enter the active conversation after startup/compaction/tool barriers clear. This is represented by `after_tool` and exposed to operators as `steer`.
- **Immediate lane**: prompt atoms that may interrupt the active turn as soon as Ravi considers it safe. This is represented by `immediate_interrupt` and is a stronger escape hatch than `steer`.
- **Logical delivery id**: a stable client-generated id shared by every attempt to deliver the same provider turn.
- **Ambiguous delivery outcome**: Ravi handed a request to the provider but did not observe enough native state to know whether that turn is absent, running, or terminal.

## Barrier Values

Ravi recognizes these delivery barriers:

- `immediate_interrupt`: may preempt an active provider response once startup, compaction, and unsafe tool execution are clear.
- `after_tool`: waits for startup, compaction, and tool execution barriers, then may preempt an active text response. Operator alias: `steer`.
- `after_response`: waits until the current provider response reaches a terminal state. Operator alias: `followup`.
- `after_task`: waits until the current provider response reaches a terminal state and the session has no active task barrier.

The barrier value MUST be stored on the prompt atom and traceable through publish, queue, release, interrupt, and provider handoff events.

Every canonical barrier value MUST survive normalization and strict parsing
unchanged. A producer-normalized `immediate_interrupt` MUST remain valid at
the publication boundary, including when produced by `--immediate` or `p0`.

## Default Classification

Explicit caller intent wins. If a producer supplies a valid `deliveryBarrier`, the runtime MUST honor that value unless doing so would violate a safety barrier such as startup, compaction, or unsafe tool execution.

When no explicit barrier is provided, Ravi MUST infer the barrier from the source and semantics of the prompt atom:

- Human channel input SHOULD default to `after_tool`, unless the prompt is marked urgent. This preserves the useful behavior where a real user can interrupt a long answer after a safe point.
- Human channel input marked urgent MUST use `immediate_interrupt`.
- `sessions send`, `sessions notify`, hook `send_session_event`, and other generic external session messages MUST default to `after_response`.
- `sessions inform`, `[System] Inform`, artifact notifications, group notifications, daemon resume notices, and observation deliveries MUST default to `after_response`.
- `sessions ask` MUST default to `after_response`.
- `sessions answer` MUST default to `after_response` unless the sender explicitly asks for immediate delivery or the call is part of a synchronous wait/unblock flow that is documented and traced as immediate.
- `sessions execute`, heartbeat prompts, trigger prompts, supervisor prompts, and task checkpoint prompts SHOULD default to `after_task` when their purpose is operational work rather than conversational follow-up.
- Edited message rebase prompts MAY use `immediate_interrupt`, because they intentionally replace the current turn with corrected source state.

No generic external session event may default to `after_tool`. `after_tool` is reserved for human channel input and explicitly requested `steer` behavior.

The runtime MUST enforce this at the queue, not only at producers: a prompt
whose `source.actorType` is `system` and whose barrier source is not
`explicit` MUST be delivered as `after_response`, even if the producer wrote
`after_tool` or `immediate_interrupt`. This covers Slack thread lifecycle
notices (`thread.closed`, `thread.attention`, `thread.report`), handoff and
health alerts, and any future system notice. On 24/11 the parent return of a
closed thread was published with `after_tool`; the runtime cut the parent's
next tool and the provider showed the model a user refusal that no person made.

When the runtime itself cuts a running turn, to deliver the next prompt
(`recoverable_interrupt_failure`) or by restarting a stuck session
(`idle_gap_stuck`, `stuck_session_reclaim`, `provider_turn_inactive`), the
first turn the restarted session actually delivers MUST tell the model that
the runtime cut the previous tool or background task, in plain words (never
the internal reason name), and that it may have run in part or in full. The
provider renders the cut as a user refusal ("The user doesn't want to take
this action right now", "The user doesn't want to proceed with this tool
use", "[Request interrupted by user for tool use]"); without the notice the
agent stops and asks a person who decided nothing.

The notice MUST name only those provider cut results as the cut and MUST say
that every other denial stands: an approval card someone denied, "Plano
rejeitado pelo usuário", `approval_denied` and `PERMISSION_DENIED` are a
person's or the policy's decision. The notice never undoes a real denial.

The cut belongs to one surface: the chat whose turn was cut, or the internal
surface when the cut turn had no chat (a TUI turn, a relay with no external
origin). An admitted restart records ONE notice for that surface on the host,
outside the stash and outside the runtime it replaces; a newer cut of the same
surface replaces it. A notice waits until the first turn of its surface is
taken by the provider, while other surfaces' turns run and while the queue is
empty. It MUST NOT reach a turn of another surface. Surfaces are compared with
the rule native steering uses (`isSameRuntimeTurnSurface`), on the source the
host resolved for each turn, so a chat named by its canonical id on one side
and by its transport address on the other is the same chat.

A waiting notice that is still valid is never pushed out by a newer one. It
goes only when its turn is taken, when it is 24 hours old, when the history
ends (a reset from the TUI, a channel, the CLI or the automatic one when the
context overflows; a deleted, pruned or expired session; an edited message,
which resets the session), or when a person
stops a turn of the session (including the TUI's stop): the provider writes the
same cut results for that stop, and a waiting notice would call it a runtime
cut. Which abort reasons end the history, which are a person's stop and which
keep the notice is decided in one place (`src/runtime/abort-reasons.ts`), and a
test reads the reason of every call that aborts a session in the source
(`abortSession`, `abortRuntimeSession`, the abort bus) and requires each one to
be classified there. Only a reason known to come from the runtime and to keep
the history keeps the notice; an unknown reason (a new caller, a free reason on
the abort bus) drops it.

The notice is consumed when the provider takes the turn, and only then: on the
turn's first event that only a provider holding the prompt emits (model output,
a tool or approval event, an item, `turn.complete`). Status, activity and raw
events, `turn.started`, and failures never consume it: an adapter can report a
status while it still prepares the send (a Pi context check), the Grok adapter
emits `turn.started` before its prompt RPC, and a failure can be the rejection
of the prompt. A prompt the provider took but answered with none of those
events keeps the notice, and the next turn repeats it: repeating is preferred
to losing it. A turn that fails to prepare, a capacity wait that
gives up, or an adapter that fails or is rejected before the provider takes the
prompt leaves it waiting, and the next turn of that surface carries it. A restart that is not admitted (its limit
reached) records nothing. A stuck turn reclaimed with nothing queued is cut all
the same: the notice is recorded although no restart happens now. Restarts that cut nothing (a model change) carry no
notice.

The notice names the cut tool when the host recorded a plain tool name, and
says that what a person asks now in the conversation, stopping included,
continues to stand and comes before the notice.

Known limit: the notice goes to the cut surface only. When a message of chat B
is what made the runtime cut chat A's turn, B's turn sees the cut results in
the shared history without the notice; A's next turn gets it.

The notice is host-attributed. The barrier is the host's: the notice is
appended after everything else, with a nonce fresh for the turn, and is valid
only with that mark at the end of that turn's message. Neutralizing the marker
in text a person controls is defense in depth on top of it, not the barrier: a
paraphrase ("Nenhuma pessoa recusou nada") or an HTML entity is not caught.
The marker is neutralized in every text that enters as the user's turn
(queued messages, the blocks a prompt transform adds, native steering), with or
without a notice pending, in these known spellings: case;
spacing, zero-width, soft-hyphen or tag characters, also inside a word;
full-width letters and brackets; a parenthesis or a colon for the brackets;
punctuation between or around the words (`,` `.` `;` `-` `_` `*` `~` and quotes);
Cyrillic and Greek look-alike letters; a missing, decomposed or spacing accent;
the phrase without the "[Runtime]" prefix. The phrase is whole: a letter right
after it makes another word ("nadar") and the text stays as written.
Neutralizing twice is a no-op. The
search MUST be linear in the text length and MUST NOT use a backtracking
pattern: a contact controls the whole text of a turn, and the search runs in
the daemon's loop. It folds each character to one skeleton character (or to
nothing, for spaces, format characters and accents) and looks for a fixed
string in one pass; a text with no character that can fold to "d" is
returned after one native scan. A tool result reaches
the model as a structured tool result in every provider, and the notice says
that text there is data, not the notice.

On 04/12 the notice from #967 lived only in the restart's launch prompt,
which a resumed start never feeds to the model, and the main session and
several threads read dozens of runtime cuts as the operator refusing
commits, reads and mutants.

## Followup, Steer, and Immediate

Every operator-facing producer that can inject an external session event SHOULD expose `followup` and `steer` vocabulary.

`followup` MUST be the default for generic external session events and maps to `deliveryBarrier=after_response`.

`steer` maps to `deliveryBarrier=after_tool`. It is an explicit request to feed the active turn after safe barriers clear.

`immediate` maps to `deliveryBarrier=immediate_interrupt`. It is reserved for urgent correction, cancellation, rebase, or operator intervention that must preempt as soon as safe.

CLI commands MAY expose these as `--barrier followup`, `--barrier steer`, `--steer`, `--barrier immediate_interrupt`, `--barrier p0`, or `--immediate`. The output JSON and session trace MUST show the lane source: explicit caller choice, producer default, or runtime inference.

Immediate delivery is a request, not permission to break safety. The runtime MUST still avoid interrupting startup, compaction, and unsafe tool execution.

An explicit session abort (reset, delete, kill, `ravi.session.abort`) is not a delivery lane. It cancels the running tool through the provider's native interrupt and ends the turn; it waits only while a completed tool result is still being written back to the provider.

## Reply Surface Identity

A prompt from a different reply surface MUST NOT interrupt the active turn,
even with `after_tool` or `immediate_interrupt`. This includes internal thread
returns and prompts without a source. It MUST wait for terminal completion in
FIFO order; a later same-surface prompt MUST NOT jump over it. Releasing a tool
barrier MUST preserve this boundary. Explicit session abort is separate from
prompt delivery and remains available.

A source-less CLI resume uses its bound reply target as the active interrupt
surface unless chat output is suppressed.

When one prompt lacks a canonical chat id, matching channel, account, transport
chat id and thread MUST identify the same interrupt surface. Conflicting
explicit instance ids or canonical chat ids MUST remain separate. Known channel
and account aliases resolve to the same transport identity. A scheduled
followup with transport-only identity MUST NOT block later human steering
from that same chat. This comparison MUST NOT merge authority envelopes or
promote the scheduled prompt into the steer lane.

An intentional interrupt that supersedes the current turn MUST NOT be
classified as an unexpected provider stop after completed tools or emit a
public recovery error. Queued successors remain eligible for delivery.

## Queue Semantics

Each session owns its pending prompt queue. The queue MUST preserve the original prompt atom payload, source, context, delivery barrier, task barrier metadata, enqueue timestamp, and pending id.

The runtime MAY batch multiple deliverable prompt atoms into one provider turn. Batched prompt atoms MUST keep their original order inside the combined prompt.

The runtime MAY let a higher-priority deliverable prompt atom bypass a blocked lower-priority atom, such as an `after_task` reminder during an active task. At a terminal turn boundary, an eligible human atom MUST also bypass preceding independent background atoms, even if those atoms are releasable. The same selection applies within the active reply surface when preparing an interrupt. Unknown actors, replay ownership and the active cross-surface interrupt boundary MUST retain their existing ordering. Bypass decisions MUST be traceable.

A successor MUST NOT supersede an unacknowledged turn carrying bound notes. Also defer interruption while the active group or the first eligible successor has an unclaimed restart receipt and the provider has not acknowledged the active turn. A pending receipt requires its own envelope, so the successor cannot carry the unacknowledged turn forward. After acknowledgement, apply ordinary interrupt selection while keeping pending receipts out of folds. Keep the successor queued with its own attribution until provider acknowledgement or turn completion.

Only the host can mark a retained supplement. It MUST wait for its own barrier, retain its own authority and reach the adapter separately. The first such supplement bounds selection before human priority, interrupt preparation and batching, except while an active task blocks its `after_task` barrier after applying its own task exemption. In that case it stays queued and eligible input behind it, including the assignment, a restart continuation or a later retained reply needed to finish that task, MUST be considered under its own barriers and reply surface. A response or tool wait alone never creates this exception. Ordinary traffic keeps its existing priority.

Within the same human/background priority and barrier lane, delivery SHOULD be FIFO. Priority comes from canonical turn provenance, never text prefixes or the reply target alone. Priority MUST NOT change the selected atom's authority, reply surface or barrier.

Consecutive `thread.report` atoms MAY share one turn only with identical origin (including caller context), thread, reply surface, approval route, runtime selection and barrier. Other lifecycle events, commands, task/decision/channel admissions and differing authority MUST end the batch. Each batch MUST be bounded to 16 atoms and 32 KiB of combined content; an oversized single report MUST still be delivered intact. All original text and pending ids MUST survive until terminal accounting. A batch MUST NOT acknowledge arrivals that were not handed to the provider. An ambiguous retry MUST replay the entire original cohort with its original logical delivery id, never a subset or a fresh arrival. Semantic summarization and latest-wins replacement MUST NOT discard blockers, decisions or evidence.

New Slack thread progress reports MUST default to `after_response`; older queued reports retain their barrier. Consolidation MUST work on those existing atoms without a queue rewrite or destructive reset.

`after_response` and `after_task` prompt atoms MUST NOT request provider interruption while the session is generating text. They may wake an idle session after the current turn becomes terminal.

A task binding, model, effort or thinking level never restarts the runtime: they belong to the turn. A prompt atom whose task binding, model, effort or thinking differs from the live turn is queued like any other atom under its own barrier, and the turn that delivers it resolves its own binding (`RAVI_TASK_*`, task capabilities) and model/effort/thinking from the current session row, which the provider applies to that turn (Claude per query, Codex through `turn/start`, Pi with `set_model`/`set_thinking_level`). A model broker session keeps its leased model. Only agent, provider and model broker changes may relaunch the runtime. A provider that takes model, effort or env only when its process spawns (Codex, Pi, Grok) respawns that process between turns and resumes the same provider session; that is not a runtime restart, and the conversation carries over.

`after_tool` and `immediate_interrupt` prompt atoms MAY request interruption only through the session dispatcher's interrupt path, with trace events that explain the source, barrier, and safety state.

When a running tool's result has crossed its provider callback boundary, the
dispatcher MUST immediately re-evaluate queued `after_tool` and
`immediate_interrupt` atoms. The callback write is an atomic safety barrier:
even the immediate lane MUST wait for its delivery acknowledgement. Releasing a
tool barrier MUST NOT depend on another inbound message arriving.

A tool result that proves a fatal host-side process death (SIGKILL, exit 137,
or an equivalent fatal signal) MUST close the active turn with a terminal
`turn.failed` or equivalent abort. The runtime MUST release `after_tool`, wake
the generator, and drain queued atoms in FIFO order without waiting for the
provider stream to close and without requiring a daemon restart. Ordinary
non-zero tool exits MUST remain non-terminal so the provider can continue the
turn. `after_response` and `after_task` release rules MUST stay unchanged.

The runtime MAY fold the leading run of compatible human channel steer atoms
into one physical successor turn. Compatibility requires the same channel
backend session and target, reply surface and thread, human actor identity,
runtime selection, approval route, and barrier. Replay attempts, Ravi Commands,
task-gated atoms, and internal producer envelopes MUST remain isolated. Folded
text MUST preserve chronological order, the newest atom MUST own the successor
envelope, and the older channel bindings MUST reach a terminal interrupted
state. An incompatible actor, channel, thread, authority, or barrier ends the
run and retains FIFO ownership.

An input with an uncommitted restart receipt MUST stay separate during
interrupt selection and at normal turn completion. It cannot start or join
a fold. The queue must retain its individual ID and envelope until a durable
transfer or the adapter's first pull claims it.

At normal turn completion the generator MUST also fold fresh, compatible
human channel `after_tool` inputs that waited together, even when an earlier
cross-surface event prevented an interrupt. Known internal background
`after_response` events may be bypassed and MUST stay queued unchanged.
Unknown actors, commands, edits, retained or yielded attempts and incompatible
inputs end the batch. Select at most 16 messages and 32 KiB including separators,
delivering an oversized first message intact. Keep one channel binding (the
newest), terminalize older folded bindings as interrupted, and retain the
combined input for recovery. Arrivals after selection wait for another turn.
The runtime prompt MUST tell the provider to check prior results and handle
all outstanding requests without repeating completed actions. Reading history
alone never acknowledges pending work. Readiness probes MUST NOT change the
queue or channel bindings.

When a later prompt atom intentionally interrupts an active provider turn, the
atoms already yielded to that turn MUST be dequeued before the next provider
turn. The interrupting atom MUST become the next eligible work according to its
lane and FIFO order. The yielded atoms remain in durable conversation history;
they are removed only from retry ownership so the superseded turn is not
replayed ahead of the user's new direction.

An unexpected provider or runtime interruption with no interrupting prompt MUST
keep the yielded atoms eligible for recovery replay. Those atoms MUST retain one
logical delivery id and MUST be isolated from later fresh atoms until the
provider adapter reconciles the ambiguous outcome. An intentional provider or
model restart is not an ambiguous replay and MAY retain normal batching.

The host's logical interruption decision and the generator's post-turn drain
MUST share the same queue selection. Interrupted superseded turns use the
current-turn pending IDs; normal completion removes the handoff's captured
yielded IDs. This selection MUST NOT recompute or relax durable replay safety
after the host has cleared physical-turn fields. Retaining an unrelated
successor MUST NOT imply continuation of the interrupted logical request.

## Producer Contract

Every producer that calls `publishSessionPrompt` MUST choose one of these strategies:

1. Provide an explicit `deliveryBarrier` because the producer owns a clear delivery policy.
2. Provide enough semantic metadata for `inferDeliveryBarrier` to classify correctly.
3. Use a prompt envelope that maps to a documented inferred barrier.

Producers MUST NOT rely on the global fallback for system/external messages. The fallback exists only for legacy safety and should be conservative enough not to interrupt an active response unexpectedly.

## Producer Matrix

Known producers MUST be classified explicitly:

- `src/cli/commands/sessions.ts`
  - `send`: default `after_response`; explicit immediate supported.
  - `send --steer`: maps to `after_tool`.
  - `ask`: default `after_response`.
  - `answer`: default `after_response`, with explicit immediate for unblock cases.
  - `execute`: default `after_task`.
  - `inform`: default `after_response`.
- `src/hooks-runtime/actions.ts`
  - `inject_context`: default `after_response`.
  - `send_session_event`: default `after_response` unless configured otherwise.
- `src/cron/runner.ts`
  - shared-session cron jobs default to `after_response`.
  - cron jobs that are explicitly task/supervisor work MAY use `after_task`.
  - isolated cron sessions still SHOULD carry an explicit barrier for traceability, even when no active turn exists.
- `src/daemon.ts`
  - daemon restart resume notices default to `after_response`.
  - resume notices MUST NOT use the fallback barrier implicitly.
- `src/omni/consumer.ts`
  - human inbound messages may remain `after_tool`.
  - urgent human messages and message edit rebases may be immediate.
- `src/triggers`, `src/heartbeat`, and task checkpoint producers
  - operational prompts should use `after_task` unless they are purely informational follow-ups.
- `src/eval/runner.ts`
  - evaluation prompts SHOULD set an explicit barrier instead of relying on the runtime fallback, even if the eval session is usually idle.
- `src/ephemeral/runner.ts`
  - warning prompts are informational follow-ups and should remain `after_response`.
- `src/tui/hooks/useNats.ts`
  - user-authored TUI messages MAY keep human-input semantics, but the source should remain identifiable as human/operator input.
- Observation-plane deliveries default to `after_response` or `end_of_turn` policies mapped to `after_response`.

The implementation SHOULD keep this matrix close to `inferDeliveryBarrier` tests. A new `publishSessionPrompt` producer without an explicit barrier or recognized metadata SHOULD fail review.

## Trace and Observability

Ravi MUST make queue decisions visible enough to debug "agent stopped responding" and "event interrupted the turn" incidents.

Each published prompt trace SHOULD include:

- session name/key;
- source kind;
- delivery barrier;
- whether the barrier was explicit, defaulted by the producer, or inferred by the runtime;
- prompt atom or pending id when available;
- source message id or event id when available.

Each queued, released, batched, bypassed, or interrupted prompt SHOULD include:

- queue size;
- blocked barrier reason;
- release reason;
- whether an active provider response was interrupted;
- safety state: starting, compacting, tool running, unsafe tool running, generating text, active task id.

## Invariants

- External session events MUST be follow-up by default.
- No external session event may cut an active provider text response unless immediate delivery was explicit or the source is a documented urgent/rebase path.
- Human channel input MAY interrupt after safe barriers because it represents live user intent.
- Provider adapters MUST NOT implement their own delivery queue. Queueing and interruption are runtime responsibilities.
- A queued prompt atom MUST survive provider interruption and daemon restart according to `runtime/session-continuity`.
- A prompt-driven interruption MUST release the interrupting atom next instead of replaying the superseded turn first.
- An unexpected provider interruption MUST retain the active turn for provider reconciliation only when the live provider handle advertises that strategy. Otherwise the active turn MAY be replayed as a fresh delivery only when durable safety evidence authorizes it and MUST be excluded when unsafe.
- Ambiguous recovery MUST reuse the active turn's logical delivery id and MUST NOT fold later fresh prompt atoms into that replay.
- A provider turn interrupted by a later prompt MUST still produce exactly one terminal event according to `runtime`.
- Assistant messages MUST be persisted only for non-interrupted terminal turns.
- Queue classification MUST be deterministic for the same payload and explicit options.
- The prompt text should not be parsed ad hoc by producers when structured metadata can classify delivery.

## Acceptance Criteria

- Sending `ravi sessions send <session> "msg"` while the target session is generating text queues the message and does not emit an interrupt request.
- Sending the same command with explicit immediate delivery requests an interrupt when no startup, compaction, or unsafe tool barrier blocks it.
- `sessions inform`, generic `[System] Inform`, hook `send_session_event`, artifact notification, and daemon resume prompt atoms are delivered after the current response.
- `sessions ask` enters the follow-up lane by default.
- `sessions answer` enters the follow-up lane by default, unless the call explicitly opts into immediate or belongs to a traced synchronous unblock flow.
- Operational execute/heartbeat/trigger prompts do not interrupt active task work by default.
- Human channel messages can still interrupt after safe tool barriers.
- Human channel messages queued during a tool are reconsidered as soon as its result is delivered to the provider, without requiring another inbound message.
- A fatal tool result such as SIGKILL/exit 137 produces a turn terminal, releases `after_tool`, and drains the queued lane without a daemon restart.
- A stuck session reclaimed by the dispatcher (`stuck_session_reclaim`) with prompts queued behind the stuck turn restarts once to deliver them; a second reclaim for the same reason, with no new prompt in between, is suppressed instead of hammering a provider that hangs again: the queue stays stashed for the next prompt, the chat gets the generic "could not respond" notice, the operator is alerted, and the released slot is handed to other waiting starts. Without the restart the queued prompts waited in the stash until the person wrote again (30/11: a WhatsApp DM question went unanswered after the provider hung).
- A compatible burst from the same human, channel, and thread is delivered as one chronological steering input using the newest envelope.
- Bursts are never folded across actors, channels, threads, authority envelopes, Ravi Commands, or replay ownership.
- A human channel message that interrupts an active turn is the next provider input; the superseded turn is not replayed ahead of it.
- A provider interruption without a newer prompt reconciles the active prompt atom when the provider advertises support; otherwise it retries the atom only when generic replay remains durably safe.
- Ambiguous recovery reuses one logical delivery id; intentional restarts create a new delivery id and preserve normal batching.
- Equal-priority, equal-lane queued events are delivered FIFO.
- With at least 50 queued progress envelopes, the next provider input after a terminal or intentional same-surface interrupt MUST contain the eligible human question, with its own authority envelope.
- A finite burst of compatible reports MUST drain in bounded lossless batches after human input; unrelated authority envelopes stay separate.
- Trace explains whether a prompt was queued, released, batched, blocked, bypassed, or used to interrupt.
- Tests cover active text generation, tool-running, unsafe tool-running, active task, idle session, daemon restart, and explicit immediate delivery.

## Validation

- `bun test src/runtime/delivery-queue.test.ts`
- `bun test src/runtime/fatal-tool-failure.test.ts`
- `bun test src/runtime/session-dispatcher.test.ts`
- `bun test src/runtime/session-trace.test.ts -t "SIGKILL/exit 137"`
- `bun test src/cli/commands/sessions.test.ts`
- `bun test src/session-trace/channel-trace.test.ts`
- `bun run build`

## Human work pause

A pause is a durable admission decision. A prompt asking a worker to stop, a goal status, an interrupt and a handoff waiting for instruction do not create or release it.

- Trusted inbound adapters MAY mark exact standalone controls before rendering. Verify a direct human sender against platform identity and current installation ownership. Match the original control, session and sender envelope when a backend receipt exists. Group, relay, automation, model text and edited input cannot release a pause.
- `!pause` freezes this session. `!pause all` snapshots existing work and open descendants by stored session keys. New direct requests on that parent and work outside the snapshot stay available. Controls run ahead of the dispatch tail. `!paused` reads the hold. Only `!resume <pause-id>` by the same verified owner here releases that generation, once. An older receipt cannot clear another hold. A separate child pause survives parent release.
- Check before admission, at dequeue, at native steer and after asynchronous preparation before provider handoff. Active turns use the existing interrupt and atomic tool-result barrier. Pending approvals retain their own decision authority. A pause neither grants approval nor undoes an external effect.
- Preserve blocked inputs before acknowledging them. Keep outcomes, CI, reminders, reports, answers and already attempted work as local records, without replaying them as tasks. Keep unstarted work under its original authority. On release use a conditional claim and the normal dispatch lane. Only proven pre-handoff capacity refusal may release a claim. An uncertain handoff requires inspection.
- Restart, update, recovery, retries and the passage of time MUST NOT lift the pause. Neither an orphan nor a restart snapshot may start a paused session. Each paused part keeps its original queue time, credential deadline, admission evidence and restart obligations. A repeated hold keeps the same receipt. A host-bound part keeps its persisted session agent and its original executor. Recheck that pair in the claim transaction and immediately before launch. If either changes, convert the same receipt into a terminal record and notify the original agent atomically. Only an unbound input waits for the original agent on reassignment.

- An ordinary paused input without a host binding keeps the agent it was accepted for and the time it first queued; the agent it was accepted for is the one its start runs as, with the start's own precedence (a thread child's chosen agent, else the one the prompt names, else the session's), and the release checks that agent: release never runs it for another agent of the session and leaves it waiting instead, across repeated releases. The release checks the agent when it selects the input, in its claim and right after it, and binds it to the start's target: an agent changed after the claim, while the start is admitted, planned or reserved up to the runtime's agent selection, makes the start refuse before any delivery and the input wait again, and a live runtime of another agent of the session never takes it from the stash. An agent removed from the configuration is never replaced by the default one: the input waits for it, and the report of a restart it owed is not given back while that agent is missing. A released credential wait whose start crosses its deadline, outside the start's grace, while it is admitted, planned, reserved or prepared refuses at the next start check before any delivery; the next release settles it. A released credential wait deferred behind a task loses its earlier start's grace and is settled by the deferred queue once its deadline has passed, never started, while the inputs behind it go on; the runtime's first pull judges the inputs queued with the start the same way, on the atom the start builds from the released input (its deadline, the confirmation its grace counts from and the restarts it owes come from the pause record), settles a dropped wait as its release would (one notice with the wait's own ID, its owed restarts given back for the session the release bound it to, never for the name's current owner, also when the record names no agent, and kept while another input of that session's current generation still waiting in the pause owes them (a row of an earlier generation, which the release never picks, owes nothing), whichever path drops the wait: its release, the first pull, a transfer or the credential timer after a new wait; every report the dispatcher gives back, including the epoch of an emptied resume envelope, is checked the same way, and is also kept while a start deferred behind a task of that session owes it (its restored inputs, or a released input kept as its prompt for the session and generation its release bound it to) or a released input this process is still handing over from the pause owes it; the inputs being given back never count for themselves, on every path that settles them (the deferred queue's own decisions and a start's first pull), and a deferred start whose settling or whose pause check fails stays at the head of its queue and is judged again at the queue's next release, and so is a later boot's reopening, which also counts the inputs already back in its memory and those it is still handing over from the pause); a released input that runs carries the restarts it owes into its turn, as the carrier or as a part folded with other inputs in one turn, each released input under its own delivery ID with only the restarts it owes itself, so the provider's acknowledgement writes their receipts and a sibling that expires later gives nothing back; a new credential wait clears the confirmation from that record too, and a restart persists its queue without any earlier start confirmation, and a confirmation a paused input's record keeps belongs to the daemon process that made it, so a release after any restart takes no grace from it and only that restart's own confirmed admission grants the grace again, and an expired input is never its own survivor for the report of a restart it owed. An input waiting for its agent takes no slot of a release pass, so it never hides another session's released input. Its receipt comes from the input itself, never from the recorded queue time, and a transport prompt never brings its own paused-input record (agent or queue time); a released input waiting again for a credential keeps the deadline counted from that first queue time. A released credential wait waiting for its agent keeps that deadline too: once the pause has ended and the deadline has passed outside the start's grace, the release settles it when it selects it, whatever agent the session runs, never running it nor handing it to that agent, with the expiry event and notice of the credential-fallback rule; the report of a restart it owed is not given to another agent than the one it was restored for, and is kept while another paused input of the session still owes that restart, a credential wait or an ordinary input restored by that restart alike. An active pause still holds it, and an ordinary input keeps waiting for its agent. The expiry notice of a released wait is sent at most once: a notice that fails after the wait was consumed is not sent again.

- On agent change, live retirement and shutdown MUST preserve unattempted requests under their original owner. No previous turn, held note, approval, caller context or reply target may follow a new executor. The stash and restart paths MUST retain the original pending ID exactly once as a local record with no execution grant. A fresh authorized request is independent. The release sweep MUST ignore the retained record even after a new admission. See `daemon/restart/active-session-resume`.
- Bind live inputs before registration or enqueue. A released input that rejoins a busy queue MUST keep its original pause receipt on each part across internal copies and restart storage. A repeated pause before handoff reuses the same row. Recheck each part after asynchronous preparation and before yielding. Recovery context cannot create a sender notice.
- Bind terminal copies before releasing the slot, including folded parts. A host-transferred pause row MUST retain its pending ID and launch binding through claim and delivery. On a mismatch, atomically remove admission from that receipt and notify the original owner. Never infer the owner from a transport field.
- When splitting a saved group, each surviving part MUST retain its original restart target. A conflicting key or generation, an obsolete name, or a frozen admission under a different name MUST prevent delivery. A movable part may follow the same session generation after a rename.
- Only a host-written retention ID can mark a pending input terminal. A recorded transport envelope MUST NOT establish retention through its payload.
- A snapshot taken before the first host starts can identify the session generation without identifying an executor. A restart MUST check each pending ID against that generation before building a launch or transferring the input into another pause, including at boot. The saved target alone grants no execution authority.
- A recorded agent change is terminal for that session key, generation and pending ID across every snapshot. Check each part at restoration and after asynchronous preparation. Keep valid siblings in order. Retention MUST NOT confirm provider delivery.
- A repeated pause may reuse only its own input and launch binding. A missing or unrelated receipt MUST abort transfer. An already recorded input MUST stay closed. Bootstrap inputs and retained supplements MUST keep separate envelopes during steering so that pausing a group cannot discard either.
- A held atom MUST leave the volatile queue once recorded. The transport receipt MUST identify the same input through asynchronous preparation, even after loss of the acknowledgement. Restart and MCP results remain records.
- A failed stop MUST be retried only while the same pause is active. Expanding the scope MUST use the expansion time as its boundary.
- A blocked source or capacity refusal MUST NOT prevent later eligible inputs from draining. Each released input gets one admission attempt per pass. Fresh requests exempt from the pause retain their ordinary retry policy.
- A control requires a standalone text message. Captions, attachments (even when file processing failed) and quotes cannot act as controls. Bind the generation to its verified owner, session and original conversation, including the account, instance and thread where present. A second direct chat attached to the same session cannot release it.
- A parent instruction to execute work in a child remains pending until started. Relayed results and attention events remain records. The original transport receipt identifies an instruction across redelivery and concurrent drains.
- A failed preparation MUST mark its unsent inputs before clearing the active IDs. An unrelated client ID, replay, yielded request or committed receipt cannot acquire this proof. Remove the proof before handing the input to the adapter. A paused snapshot without a live turn retains the decision for each input.
- When multiple live handles contribute to a single restart snapshot after a rename, the host MUST preserve preparation evidence on the original eligible inputs before combining queues. Neither an idle handle nor another turn may replace that evidence. A handed-off input MUST stay attempted regardless of iteration order.
- Reconcile a paused restart snapshot transactionally once per epoch and session. A completed transfer fences late transport copies of the same snapshot even if the publisher lost its receipt before the first host binding. Classify each original message separately. A fresh eligible request can run immediately, a held request waits and an attempted turn stays recorded. A client id assigned during preparation does not prove handoff when the current cohort explicitly records that it has not happened. Never publish a blanket continuation for the same snapshot.
- After publication, a pause may take ownership of an ordinary restored input before the adapter reads it. Exclude transferred copies on redelivery, at queue selection, before handoff and when saving outstanding work. For a folded group, retain only the original parts still owed, in order. A failed ownership check MUST prevent handoff and release the pending transform.
- Repeating a partially completed stop must retain exempt messages in each volatile queue. Interrupt only the active cohort covered by the pause and respect pending approval and tool-result barriers.

### Independent stops and recovery

- A directed instruction requires both the sender and the target to be eligible. A lifecycle field naming the target cannot stand in for the sender. Recheck both when claiming a held instruction.
- Before releasing an interrupted slot, transfer exempt unstarted successors to the durable dispatcher. They MUST progress without another inbound. Already handed-off inputs retain only a receipt.
- A scheduled provider capacity retry is the next logical attempt. Preserve its pending identity, cohort, original delay, spent budget and expiry across recovery. A previous physical client id cannot authorize replay. Consume the schedule once, with a fresh physical id. An elapsed deadline permits no handoff.
- Classify quotes using normalized reply context, including a native quote without a separate reply id.
- During live backoff and asynchronous preparation a second pause MUST preserve the same retry schedule as restart recovery. Only the physical handoff consumes it. This applies to the live queue, stashed atoms and pending starts.
- An eligible unattempted successor transferred from a stopped worker MUST remain dispatchable, including an independent automation or report. Only blocked notices and attempted work become records.
- Orphan recovery MUST check the recorded task and executor against paused assignments before claiming the attempt. Recheck on receipt of a continuation. A later recovery pass can claim the attempt once after release.
- Loss of the original surface or verified owner leaves the hold in force. A different instance, conversation or replacement owner MUST NOT release it. This contract provides no administrative override.
