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
- A restart after `recoverable_interrupt_failure`, `idle_gap_stuck`, `stuck_session_reclaim` or `provider_turn_inactive` delivers the runtime notice, exactly once, on the first yielded turn of the cut surface, for stashes [background, human], [human, background], only background and only human, cut in a chat and cut on the internal surface; a turn of another surface never carries it and the notice keeps waiting; `model_change_restart` and a restart past its limit record none; a newer cut of the same surface replaces the older reason; a session reset drops a waiting notice. The notice pins a plain-words reason per restart (never the internal reason name), names the provider cut results, says a real denial ("Plano rejeitado pelo usuário", a denied card, `approval_denied`, `PERMISSION_DENIED`) stands, and carries a 16-hex nonce for the turn. The marker in message text is neutralized in six spellings (exact, case, spacing, full-width bracket, zero-width inside the word, decomposed accent), with and without a cut (`session-dispatcher.test.ts`, "delivers to the model, through the real re-injection, that the runtime and not a person cut the previous tool").
- Through the real reclaim (`reclaimNonServingRuntimeSessions`) and the production generator: chat A cut with only chat B waiting gives B no notice and gives A's message that arrives after the queue ran empty the notice once; a cut turn with no chat gives a waiting chat none and the next turn with no chat one; a turn whose preparation throws leaves the notice, and the next delivery of the same queue carries it (`session-dispatcher.test.ts`, "gives the restart notice of a reclaimed turn only to that turn's chat, through the real reclaim").
- The bot's real intake, cut and restart deliver the notice to the cut chat whether both messages name it by canonical id or by transport address only (`bot.runtime-guards.fixture.ts`, "suppresses recoverable abort failures and retries the successor after prompt interruption (canonical|transport)").
- Native steering neutralizes the marker in the text it sends the provider (`session-dispatcher.test.ts`, "neutralizes the runtime notice marker in the text it steers into the running turn").
