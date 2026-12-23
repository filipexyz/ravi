# Runtime Delivery Queue Checks

## Defaults

- `sessions send` defaults to `after_response`.
- `sessions send --steer` maps to `after_tool`.
- `--barrier followup` maps to `after_response`.
- `--barrier steer` maps to `after_tool`.
- `sessions notify` or equivalent notification commands default to `after_response`.
- `sessions inform` defaults to `after_response`.
- `sessions ask` defaults to `after_response`.
- `sessions answer` defaults to `after_response` unless an explicit immediate/unblock path is used and traced.
- `sessions execute` defaults to `after_task`.
- Cron jobs in shared sessions default to `after_response`.
- Cron jobs that intentionally act as task/supervisor work set `after_task` explicitly.
- Daemon restart resume notices default to `after_response`.
- Hook `inject_context` and `send_session_event` default to `after_response`.
- Trigger and heartbeat runners remain `after_task`.
- Task dispatch/resume keeps `after_task`; task comment/report steering keeps `after_response`.
- Human channel input keeps the documented live-interrupt behavior.
- Generic external producers do not rely on the global fallback.

## Interrupt Safety

- Check a pending restart receipt on the active input during preparation and on the first eligible successor before provider acknowledgement. Neither may supersede the active turn. Check selection after acknowledgement. Refuse the final active claim while a fresh interrupt is waiting, require both pending IDs in the stash, then read both bodies once in order and check the single claim.
- Vary the active IDs and true, absent and false handoff states. Check the marker on prepared inputs only, exclude replay, yielded and committed inputs, and assert removal at the first successful adapter pull.

- Slack DM X with default output Y MUST finish before Y's thread notification
  can run, including after tool completion and with an immediate barrier.
- A different chat, thread, account, or source-less prompt MUST leave the active
  source/reply target and pending queue intact; no continuation is synthesized.
- A later same-surface prompt MUST NOT bypass an earlier different surface.

- The shared post-turn selection preserves normal yielded-ID removal,
  unexpected-interruption retention and superseded-ID removal exactly. An
  unrelated successor cannot authorize deferring the original request's
  logical interruption, and no safety flag is reset to allow replay.
- `after_response` / `followup` never calls provider interrupt during text generation.
- `after_task` never calls provider interrupt during text generation or active task work.
- `after_tool` / `steer` waits for startup, compaction, and tool barriers before interrupting.
- Provider tool-result delivery immediately re-evaluates queued `after_tool` / `steer` atoms; no later inbound message is required.
- A fatal in-process tool failure (SIGKILL / exit 137) terminalizes the turn, releases `after_tool`, wakes the generator, and drains queued atoms FIFO without a daemon restart. Ordinary tool errors stay non-terminal so the provider can continue.
- A pending provider callback write blocks every interrupt lane, including `immediate_interrupt`.
- `immediate_interrupt` still respects startup, compaction, and unsafe tool barriers.
- An inform, send, ask, task comment or checkpoint reminder that reaches a live task turn is queued under its barrier and never restarts or interrupts the runtime, whatever its task binding, effort or thinking (`src/runtime/session-dispatcher.test.ts`, "task-bound live sessions").
- A second task dispatched to a session whose task turn is still running waits for that turn to end on the same runtime.
- Entering and leaving a task on one live runtime changes the turn's `RAVI_TASK_*` env, model and effort per turn (`src/bot.runtime-guards.fixture.ts`); Codex switches the model through `turn/start` and Pi through `set_model` (`codex-provider.test.ts`, `pi-provider.test.ts`).
- Grok respawns its ACP process and reloads the same session (`session/load`, history replay drained) when a turn changes model, effort or `RAVI_TASK_*` (`src/runtime/grok-provider.test.ts`).

- A transport-only scheduled followup ahead of a canonical human message from
  the same chat does not prevent the human message from interrupting.
- Different accounts, instances, chats, threads and conflicting canonical ids
  remain separate interrupt surfaces.

## Queue Integrity

- Pending prompt atoms keep source, context, pending id, barrier, queue time, task barrier metadata, and launch metadata.
- Same-priority, same-lane prompt atoms are delivered FIFO.
- `delivery-queue.test.ts` hands human input to the generator next after 64 progress reports, both after terminal completion and an intentional interrupt; all four questions survive.
- The same test drains all 64 reports in four bounded batches, retaining each full message and pending id exactly once.
- Different caller contexts, principals, reply surfaces, completion events and replay attempts end progress batching.
- Oversized blockers remain intact; arrivals during a batch remain pending after that batch is acknowledged.
- `thread-lifecycle.test.ts` verifies new progress defaults to `after_response`.
- A leading compatible burst from the same human channel authority may be folded chronologically under the newest channel envelope.
- Different actors, chats, threads, authority envelopes, commands, and replay attempts are never folded together; incompatible atoms in the same releasable lane retain FIFO order.
- Bypassing a blocked prompt atom is traceable.
- Batched prompt atoms keep their internal order.
- Daemon restart resume preserves queued prompt atoms.
- Ambiguously interrupted atoms retain their logical delivery id.
- Later fresh atoms remain separate from an ambiguous recovery replay.

## Observability

- Publish traces include delivery barrier and explicit/default/inferred classification.
- Queue traces include blocked reason and queue size.
- Interrupt traces include source and barrier.
- Terminal turn traces show whether the previous turn completed, failed, or was interrupted.

## Regression Tests

- Canonical barriers round-trip through inference and strict parsing. In
  particular, `p0` normalizes to `immediate_interrupt`, which the session
  publisher accepts without an `UNHANDLED_ERROR`.
- External follow-up arrives during active text generation and waits for turn completion.
- External immediate arrives during active text generation and interrupts once safe.
- External follow-up arrives while a tool is running and waits.
- Immediate arrives while an unsafe tool is running and waits.
- Operational event arrives during active task and waits for the task barrier.
- Human channel input arrives during active text generation and can interrupt after safe barriers.
- Multiple compatible human messages arrive during one tool call and are released together immediately after tool completion.
- Different actors or threads queued during one tool call retain isolated FIFO turns.
- Human channel input that interrupts a turn is delivered next without replaying the superseded turn first.
- Unexpected provider interruption without a newer prompt retains the active prompt for recovery replay.
- Intentional provider/model restart is not marked as ambiguous and retains normal batching behavior.
- Edited-message rebase prompt can interrupt as a documented exception.
- A system notice (`source.actorType=system`) published with a default `after_tool` or `immediate_interrupt` is queued as `after_response`: it neither cuts a long tool nor preempts text between tools (`delivery-queue.test.ts`, "never lets a default system notice interrupt a running turn"; mutant removing the guard fails it).
- An explicit system `immediate_interrupt` and default human `after_tool` keep their barriers.
- A restart after `recoverable_interrupt_failure`, `idle_gap_stuck`, `stuck_session_reclaim` or `provider_turn_inactive` delivers the runtime notice, exactly once, on the first turn of the cut surface the provider takes, for stashes [background, human], [human, background], only background and only human, cut in a chat and cut on the internal surface; a turn of another surface never carries it and the notice keeps waiting; nine chats cut in turn all keep their notice and the first, back last, gets its own; past 64 waiting surfaces the newest cut is not recorded and the oldest is still delivered; `model_change_restart` and a restart past its limit record none; a newer cut of the same surface replaces the older reason; a session reset drops a waiting notice, and so does a person's stop (`user_interrupt`, `explicit_abort`, `channel_runtime_interrupt`) while a runtime-side abort (`task_terminal_release`) does not; the periodic reclaim collects a notice 24 hours old. The notice pins a plain-words reason per restart (never the internal reason name), names the provider cut results, says a real denial stands, says a person's current request (stopping included) comes first, names a plain cut tool name and never message text as one, and carries a 16-hex nonce for the turn. The marker is neutralized in twenty known spellings (exact, case, spacing, full-width bracket, zero-width inside the word, decomposed accent, Cyrillic look-alikes, parenthesis, colon, no prefix, soft hyphen, spacing accent, look-alike "d", precomposed accents, tag character, and five punctuation forms between or around the words), with and without a cut; a false start sharing the first letters is still found; neutralizing twice is a no-op (`session-dispatcher.test.ts`, "delivers to the model, through the real re-injection, that the runtime and not a person cut the previous tool").
- Through the real reclaim (`reclaimNonServingRuntimeSessions`) and the production generator: chat A cut with only chat B waiting gives B no notice and gives A's message that arrives after the queue ran empty the notice once, naming the cut tool; a cut turn with no chat gives a waiting chat none and the next turn with no chat one; a turn whose durable preparation throws, and a turn the adapter fails before the provider takes it, leave the notice, and the next taken turn carries it once; the real Pi adapter whose transport does not open writes nothing and leaves the notice; a marker in a block the prompt transform adds is neutralized with and without a pending notice (`session-dispatcher.test.ts`, "gives the restart notice of a reclaimed turn only to that turn's chat, through the real reclaim").
- Through the bot's real intake, event loop and restart: the notice survives nine other chats' turns and a provider that fails before taking A's turn, then reaches A once; a session that resets itself on "Prompt is too long" drops the waiting notice and the first prompt of the new history has none (`bot.runtime-guards.fixture.ts`, "keeps a restart notice for its chat through other chats' turns and a provider that fails before taking the turn", "drops a waiting restart notice when the session resets itself because its context overflowed").
- The bot's real intake, cut and restart deliver the notice to the cut chat whether both messages name it by canonical id or by transport address only (`bot.runtime-guards.fixture.ts`, "suppresses recoverable abort failures and retries the successor after prompt interruption (canonical|transport)").
- The provider takes the turn only with a turn-taking event: the real Pi adapter that reports a status (87% of the context) and then has the prompt rejected leaves the notice, and A's next turn carries it once (`bot.runtime-guards.fixture.ts`, "keeps a restart notice when the Pi adapter reports status and then has the prompt rejected").
- The TUI's and the CLI's reset, the TUI's stop and a CLI delete drop a waiting notice; a plain runtime-side abort keeps it (`bot.runtime-guards.fixture.ts`, "restart notice after a waiting cut and a tui reset|tui reset by key|cli reset|tui stop|cli delete|message edit|plain abort"); a stuck turn reclaimed with nothing queued and then an edited message gives the edited message no notice (`session-dispatcher.test.ts`, "through the real reclaim"); the reason of every call that aborts a session (`abortSession`, `abortRuntimeSession`, the abort bus; literals and constants, read around the call) is classified in `abort-reasons.ts`, and an unknown reason drops the notice (`session-dispatcher.test.ts`, "classifies every abort reason the code produces as keeping or dropping waiting restart notices").
- A provider that emits `turn.started` and then fails (the Grok adapter before its prompt RPC) does not consume the notice; a stuck turn reclaimed with nothing queued records it.
- An ordinary sentence ("Ninguém recusou nadar ontem.") stays as written, through the queue too; the marker followed by words is caught.
- The idle-gap restart binds the notice to the chat of the session's last turn (`session-dispatcher.test.ts`, "binds the idle-gap restart notice to the chat of the session's last turn").
- Neutralization is linear: ten hostile 64 KiB texts (prefix + spaces, tabs, zero-width or tag characters + `x`, repeated partial prefix, the phrase minus one letter repeated, each with and without a "d") take under 250 ms each (measured under 2 ms; the budget is for a loaded CI host), and a turn carrying one is delivered by the production generator in under 2 s; the backtracking pattern of `c843edf` fails it (`session-dispatcher.test.ts`, "neutralizes the runtime notice marker in linear time, whatever a contact sends").
- Native steering neutralizes the marker in the text it sends the provider (`session-dispatcher.test.ts`, "neutralizes the runtime notice marker in the text it steers into the running turn").
- In `delivery-queue.test.ts`, queue an `after_task` supplement before an exempt assignment to a dispatched task and before a human answer to a blocked task. Select only the eligible input, keep the supplement waiting, then complete the task and select the original supplement. Keep the same-surface interrupt and response ordering controls in `prompt-subscription.test.ts`.
- Queue a same-surface successor behind a note carrier. Before provider acknowledgement both remain intact. Afterwards the successor may interrupt without inheriting notes.

## Work pauses

Run the focused work-pause, delivery-queue and start-admission-resume tests in CI. Check a pause while a transform awaits, a retained request, database reopen, duplicate release, spoofed sender, stale generation, nested holds, unrelated human input and simultaneous resume passes. Count both provider handoffs and parent or owner notifications.

- In the lifecycle tests, redeliver one child instruction twice and race two drains. Require one dispatch after release and zero before.
- In the dispatcher tests, fail a child write after stopping the parent, enqueue new parent work and retry the control. Check debounce, deferred, stashed and active inputs.
- In the work pause tests, boot twice with mixed pending and attempted inputs, release and boot again. Count deliveries and local records. Repeat the verified owner's release in another DM on the same session and require refusal.
- Mix a pending credential receipt with a folded ordinary group containing one consumed part and one owed part. Refuse the second write, verify full rollback and retry. After release, repeat the wake and queue a late copy beside fresh work. Only the owed part, credential input and fresh work may be read, once each. Check transfer claims separately from provider receipts.
- In the adapter tests, check standalone text, an unprocessed attachment and a media caption.

- Pause both sides of a directed instruction, release only the receiver and race drains. Require zero delivery until the sender is released.
- Inject a failed stop before abort, then enqueue an exempt successor. Drain without new input and require one delivery even after release.
- Recover a scheduled retry and a consumed attempt twice. Advance a controlled clock to the retry time and beyond expiry in separate cases. Expect one new attempt and zero expired attempts.
- Complete an admitted task while its prompt transform awaits. Require zero handoffs. Exercise channel-free dedicated, shared, independent and later assignments.
- Exercise a native quote with no normalized reply id and require no control marker.
- Pause again from the dispatcher during restored backoff. Drain twice, then check the original eligibility time and expiry. In a shared executor stop one handed-off assignment and a blocked report with a cron behind them. Only the cron runs, once.
- Recover an orphaned task on a shared executor before and after release. Check the independent task is eligible and the paused orphan only publishes once across subsequent recovery passes.
- A paused input records the agent it was accepted for and its first queue time; with the session's agent changed during the pause, release runs nothing and keeps it waiting across repeated releases, and with the original agent back it runs once, with that queue time (`credential-wait-dispatcher.test.ts` › `B24 a paused input runs only for the agent it was accepted for, with its first queue time — (agentChanged|agentStable)`).
- An agent changed after the release claimed the input, while the start is admitted, planned or reserved: nothing starts, the input waits across repeated releases, and with the original agent back it starts once for that agent (`credential-wait-dispatcher.test.ts` › `B24 a released paused input never starts for an agent changed after its claim — (afterClaim|planning|reservation|stable)`); the runtime's agent selection refuses another agent than the released input's (`session-resolver.test.ts` › `selects a released paused input's agent only when the session runs it`).
- The agent is read in the claim and right after it: changed between selection and claim, the row is never claimed; changed during the claim, the row goes back to waiting; either way nothing runs and it runs once when the agent returns (`work-pause.test.ts` › `never claims an input whose agent changed between its selection and its claim` and `keeps a claimed input waiting when the agent changes during its claim — (afterClaim, stable)`).
- A released input of a session reaches its run in the same pass behind 100 inputs waiting for an agent their sessions no longer run, which stay waiting (`work-pause.test.ts` › `reaches a released input behind (100|0) inputs held for another agent`).
- The same envelope held twice without a receipt, a millisecond apart, is one row (`work-pause.test.ts` › `holds the same envelope twice as one input when no receipt is given`); a restored atom moved into a pause keeps the agent it was restored for and its own queue time (`work-pause.test.ts` › `keeps a transferred restored atom's agent and first queue time`); a transport prompt reaches dispatch without `_workOriginal` (`prompt-subscription.test.ts` › `drops a transport-supplied paused-input origin before dispatch`).
- A released input accepted for `main`, with `main` removed from the configuration before the release or while the start is planned and the default being another agent: nothing starts across releases, and with `main` configured again it starts once for `main`, as the runtime's own resolver selects it (`credential-wait-dispatcher.test.ts` › `B24 a released paused input never starts for the default agent when its agent is removed — (beforeRelease|duringPlanning)`).
- A credential wait released one millisecond before its deadline whose start crosses the deadline (by 0, 1 ms or past the grace) while it is planned, reserved or prepared never reaches the provider; the next release settles it with one notice carrying the wait's own ID, its restart's report goes back once and the ordinary sibling runs (`credential-wait-dispatcher.test.ts` › `B25 a released credential wait that crosses its deadline before the start never runs — (planning|reservation|preparation) — offset (0|1|300001) ms`).
- A credential wait restored by restart E1 and again by E2, then taken by an owner pause, owes both restarts: released past its deadline it never runs, its origin is told once, and each restart's report goes back once across a second pause and release; with another paused wait still owing E1 only E2's goes back, and with E1's report already delivered only E2's (`credential-wait-dispatcher.test.ts` › `COR-B1 a wait restored by two restarts and paused gives each restart's report back once at expiry — (alone|e1Sibling|e1Delivered)`); a second pause keeps the atom's own start confirmation (`COR-B1 a second pause keeps the atom's own confirmation — (cleared|confirmed)`).
- A released wait expiring while another paused input of the session owes the same restart (a credential wait, or an ordinary input published by that restart and moved into the pause by its wake) keeps that restart's report; with no such input the report goes back once (`credential-wait-dispatcher.test.ts` › `COR-N3 a released wait expiring beside a paused input that owes its restart keeps the report — (owes|ordinary|none)`); the ordinary input's paused row records the restart that published it (`an ordinary input published by a restart and moved into a pause keeps the restart it owes`).
- A paused input whose prompt names its agent records that agent and its release runs it as that agent; the start's target checks the agent the prompt names, not the session's (`work-pause.test.ts` › `releases a paused input that names its agent as that agent`; `session-resolver.test.ts` › `checks a released input that names its agent against that agent (target (main|other-agent))`).
- In a thread child opened to run as its chosen agent, a paused input that names another agent is recorded for the chosen agent, released once as that agent, and its start is checked against it (`work-pause.test.ts` › `records a paused input of a thread child for the child's chosen agent`; `session-resolver.test.ts` › `checks a released input of a thread child against the child's chosen agent (target (main|reviewer))`).
- A released credential wait deferred behind a task, due when the task ends or while its start is prepared, is settled by the deferred queue: never started, its origin told once, the valid input behind it runs, and its earlier start confirmation gives no grace after the task (`credential-wait-dispatcher.test.ts` › `B25 a released wait deferred behind a task never starts past its deadline — (beforeRelease|duringStart)`).
- The runtime's first pull judges the start's own queued inputs: an unconfirmed released wait due by then never reaches a turn, its origin is told once, its restart's report goes back once and the valid input runs; a start confirmed before the deadline keeps its grace through five minutes after the confirmation and loses it after, an authenticated review never; the atom is the launcher's own, built from the pause record with no field set by hand, the notice carries the wait's own ID, and each restart only the dropped wait owed goes back once for the session the release bound it to, also when the record names no agent, never for the name's current owner, and not while a queued sibling or another input still waiting in the pause owes it (`B25 the first pull judges a released wait queued with the start — (unconfirmed|confirmed|graceEdge|graceOver|twoEpochs|siblingOwesFirst|pausedSiblingOwesFirst|unnamed|nameMoved)`; `keeps a restart's report while another paused input of the session owes it, through two independent pauses`; the same holds when the released wait finds no credential again and the credential timer drops it, on that check and the next, and the shared restart goes back once if the other input expires, while an other input still valid at its release is not settled and gives nothing back (its later run is not observed here) (`the credential timer keeps a restart's report another paused input owes — S (expires|runs)`); a paused input of an earlier generation of the session never keeps it (`a paused input of the (earlier|same) generation keeps a restart's report only while it can be released`); when the released input runs and the provider acknowledges its turn, the restart it owed is taken and a sibling expiring later gives nothing back; without the acknowledgement it goes back once (`a released input the provider took keeps its restart's report from a later sibling expiry — (acknowledged|unacknowledged)`), also when it ran as one turn with another message of the same chat, as a part (`a released input folded under a newer carrier keeps its restart's report once the provider took the turn — (acknowledged|unacknowledged)`) or as the carrier, with no receipt for the fresh message (`a released carrier keeps its restart's report and a fresh part takes none — (acknowledged|unacknowledged)`), and two released inputs in one turn each get only their own restart's receipt (`two released inputs in one turn each keep their own restart's report — (acknowledged|unacknowledged)`); each runs through the dispatcher, the launcher, the generator and the host event loop, where a status event writes no receipt and the first text event writes them; a restart give-back is also kept while a released input deferred behind a task, kept as its prompt, owes it, at the boot and on the dispatcher's own timer, and goes back once when the task ends after that input's deadline, while a deferred start bound to another session or generation owes nothing (`a released input deferred behind a task keeps an earlier restart's report — (boot|timer|otherKey|otherGeneration|exclusiveToW)`); a released wait the deferred queue settles gives back the restart it owes once, whether it is due before its start or only once its start is prepared, and stays queued when its settling throws (`a released wait settled by the deferred queue gives back the restart it owes — (duringStart|beforeRelease|settleThrows|pauseReadThrows|siblingOwes|receipt)`), and so does one that becomes due inside its start, at the generator's first pull (`a released wait due at its deferred start's first pull gives back the restart it owes — (atFirstPull|siblingOwesAtFirstPull|receiptAtFirstPull)`); a released input in its handover from the pause keeps a sibling's restart on the dispatcher's give-back, while its own settling gives its restart back once (`a released input in its handover keeps a sibling's restart report on the dispatcher's give-back — (sibling|self|none)`); a later restart's persisted queue carries no earlier start confirmation, so a pause taken before that restart confirms leaves no grace and one taken after it counts from the new confirmation (`a second restart never lends the first start's confirmation — (unconfirmed|confirmed)`); a confirmation already in a pause record when the daemon restarts gives no grace after the restart and keeps it, through five minutes after the confirmation and not a millisecond more, without one (`a paused record keeps its start confirmation only in (the confirming process|the process after a restart)`); `never lets the release grace keep an authenticated review past its deadline (B28 through the pause)`); a new credential wait clears the confirmation from the record the atom carries too (`a new credential wait clears the confirmation the released prompt carried`; `the dispatcher hands the start its first-pull judgment`; `the launcher hands the first-pull judgment to the request builder`; `hands the launcher's first-pull judgment to the start's generator`).
- The daemon hands the prompt intake the dispatcher's released-wait rule (`credential-wait-dispatcher.test.ts` › `the daemon wires the released-wait rule of the dispatcher into the prompt intake`).
- A released credential wait held for `main` while the session runs another agent (or one that no longer exists): an active pause past its deadline holds it; released before the deadline nothing runs and nobody is told; once the deadline passes it is settled at selection, never run nor redirected, its origin told once, a later pass adds nothing, the restart's report stays unclaimed for `main`, and an ordinary sibling keeps waiting and runs once `main` is back (`credential-wait-dispatcher.test.ts` › `N5 a released credential wait held for another agent expires at its deadline — (other-agent|gone-agent|removed)`).
- A released input held in the stash stays out of a live runtime of another agent of the session, when that runtime opens its generator or receives a transfer, and goes to a runtime of its own agent (`credential-wait-dispatcher.test.ts` › `B24 a held released input stays out of a live runtime of another agent — (generator|transferToLive) — (other-agent|main)`).
