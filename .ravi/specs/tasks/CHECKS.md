# Tasks Checks

- `bun test src/tasks/worker-session-authorization.test.ts` MUST reject an
  unauthorized same-agent worker by name and key, including with read access;
  CLI/stream create leave no task, dispatch leaves no assignment or prompt,
  and deferred work leaves no launch plan. Resolved default targets are checked
  even in previews. Current sessions and explicit modify grants remain allowed.

## Runtime State Checks

- Task creation MUST persist the resolved profile id, version, source,
  snapshot, and input payload before dispatch.
- Dispatch MUST apply task-level model, effort, and thinking overrides without
  mutating the assigned session defaults.
- Entering or leaving a task on a live session applies its effort and thinking
  to that turn without relaunching the runtime.
- A turn without task binding MUST NOT inherit stale `RAVI_TASK_*` environment
  from previous task work.
- A task-less prompt that is not `after_task` and reaches a session with a
  `dispatched` or `in_progress` assignment runs with that task's binding; a
  `blocked`, done or failed task is not inherited
  (`src/runtime/session-dispatcher.test.ts`, "task-bound live sessions").
- `show` and `watch` MUST be side-effect free and MUST NOT materialize missing
  task artifacts.
- `report`, `done`, `block`, and `fail` MUST update durable task state and task
  events through the task runtime.
- A comment on a blocked task whose session is gone MUST recreate the session
  under the assigned agent when that agent still exists (otherwise the task
  stays blocked) and steer it with that agent and the task binding; a
  session owned by another agent MUST leave the task blocked with a "not
  steered" reason, and dispatch into it MUST fail with
  `TASK_SESSION_OWNERSHIP_CONFLICT` before resuming (`src/tasks/comment-steer.test.ts`).
- [ ] Dispatch into the name of an open Slack thread whose session is gone, or
  whose name resolves under another key, MUST fail with
  `TASK_SESSION_THREAD_IDENTITY_CONFLICT` and write no session or assignment;
  assignee resolution MUST not recreate it; dispatch into the thread's own
  session MUST work (`src/tasks/dispatch-thread-identity.test.ts`,
  `src/router/thread-identity.test.ts`).

## Commands

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/tasks/checkpoint-runner.test.ts src/tasks/observer.test.ts src/tasks/thread-core.test.ts` MUST pass in disposable state. Observer and checkpoint fixtures use their resettable publisher hooks rather than replacing `session-stream`; loading task admission in the same process MUST retain the stream's named exports, including `SESSION_STREAM`.
- `bun test src/tasks/service.test.ts src/tasks/runtime-options.test.ts`
- `bun test src/cli/commands/tasks.test.ts src/cli/commands/tasks-profiles.test.ts`

- Run `bun test src/tasks/thread-core.test.ts src/runtime/prompt-subscription.test.ts` in isolated state to verify channel-free creation and assignment admission.

## VM admission

- `src/tasks/vm-executor.test.ts` checks a lost response, competing local
  dispatch, unavailable observation, changed request, changed requester,
  revocation, pause, invalid receipt and terminal failure.
- Assert no local assignment, worker session or prompt publication. The
  originating turn and a possible subsequent synthesis are separate costs.
- Refuse a child relationship and a satisfied prerequisite independently.
- Vary grant, destination, origin context, requester age, receipt key, run ID
  and outcome one at a time. Test dispatch, done and fail permissions separately.
- Local admission must preserve blocked tasks on refusal and recheck remote
  exclusion before worker session creation.
- Exercise the terminal journal with the real task service, a recording
  topic transport and an enabled task automation. Verify rollback, suspension,
  ownership change and restart without a second child task.

- Interrupt terminal planning before and after commit, document receipt and
  each related topic. Verify readiness only on success, one parent callback
  per outcome and one logical publication per event.
- Abort the automation claim, child link, child publication, finalization
  and watcher receipt separately. Check the linked child, status, fire count
  and ACK. A legacy claim without a child must stay unresolved.
- Reject a same-timestamp instruction change before accepting a VM receipt.
  Check worker setup suspension for both automatic launch paths. Simulate a
  denied guard named TIMEOUT and budget exhaustion with and without an ID.

- Archive the worker task between publication and admission. Verify no worker starts.
- Interrupt TASK.md before rename and race a second update. Verify that the
  prior note and each independently committed event survive exactly once.

- An open decision preserves the blocked task, assignment and absence of
  a replacement session. Naming a keyed recipient preserves plan equivalence.

- Configure a report via task creation and a queued launch. Rename the
  destination and verify a matching manual dispatch without SQL fixture edits.
- Overlap two publishers before the first topic receipt. Verify two physical
  handoffs of one ID, no further publication after receipt and one worker prompt.
