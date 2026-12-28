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
  authority, destination and instructions, revocation, pause, invalid receipt,
  terminal failure and scoped grants.
- "admission case N" tests each expect the named refusal of one predicate
  (status, local assignment, launch plan, open decision, parent, dependents,
  worktree, assigned agent, assigned session, active and delivered cloud runs);
  the local assignment case also leaves the assignee fields set, so the named
  message is what distinguishes it. The child, dependency, non-default profile,
  archived task and pending cloud claim cases have their own tests. An
  acknowledged cloud run admits the attempt.
- "refuses a public diff with ..." tests cover each field of the projected
  diff; "accepts the boundary line" covers 1 and 1,000,000; empty or blank
  authority and destination are refused before submit.
- An uncertain VM attempt refuses a launch plan and a cloud start claim (zero
  `startRun` calls); a pending cloud claim refuses VM and local dispatch; a
  SQLite trigger that claims the VM attempt while the worker session is
  materialized proves the check inside the assignment transaction.
- A cloud-owned dependent keeps its launch plan when its upstream completes,
  and the completion succeeds.
- A bookkeeping touch of `updatedAt` keeps an uncertain attempt observable; VM
  input without host functions and an unknown executor fail with clear errors.
- A blocked task with a reason and a previous assignment stays blocked, keeps
  both and gets no `task.resumed` when a cloud claim lands while the new
  session materializes (SQLite trigger); without competition it resumes once.
- Receipts persist for changed, unchanged and failed outcomes and stay empty
  when terminal acceptance is refused; a title edit after the claim is refused.
- Assert no local assignment, worker session or prompt publication.
