---
id: tasks
title: "Tasks"
kind: domain
domain: tasks
capabilities:
  - profiles
  - threads
  - lifecycle
  - dispatch
  - reporting
  - dependencies
  - automations
  - decisions
  - attempts
tags:
  - tasks
  - runtime
  - agents
  - profiles
  - artifacts
  - events
applies_to:
  - src/tasks
  - src/cli/commands/tasks.ts
  - src/cli/commands/tasks-profiles.ts
  - src/cli/commands/tasks-deps.ts
  - src/cli/commands/tasks-automations.ts
  - design/ravi-task-runtime-v0.md
  - design/task-profiles-catalog-v1.md
owners:
  - ravi-dev
status: active
normative: true
---

# Tasks

## Intent

The Tasks domain is Ravi's operational control plane for tracked work distributed across agents and sessions.

A task is a durable lifecycle object. A task profile is the process contract. Artifacts carry the rich body of work. Sessions execute turns. The task runtime coordinates those surfaces without collapsing them into one Markdown file or prompt convention.

## Boundaries

Tasks own:

- task lifecycle: `open`, `dispatched`, `in_progress`, `blocked`, `done`, and `failed`;

  > Superseded by `tasks/attempts` (draft target model, 29/11/2026): task status becomes the commitment's only (`open|blocked|done|failed|cancelled`); `dispatched` and `in_progress` become derived readings of the task's attempts. This enum stands until migration phase 5 lands.
- assignment, dispatch, comments, archive/unarchive, dependencies, and automations;
- decisions: pending questions with an owner, a stable key and an answer record;
- task events and task stream snapshots;
- profile resolution at creation and dispatch time;
- task-level runtime overrides for model, effort, and thinking;
- explicit progress, blocked, done, and failed state synchronization.

Tasks do not own:

- provider session continuity;
- external channel delivery semantics;
- agent configuration, cwd, or permissions;
- workflow graph semantics, except task nodes attached to workflow runs;
- observer prompt rendering, except selecting task/profile metadata that observers may consume;
- the contents of every artifact beyond the profile contract that declares it;
- decision/stall detection (attention reads decisions; a future runtime/signals producer owns detection).

## Core Model

- `task` = lifecycle object and durable substrate.
- `profile` = declarative process contract.
- `artifact` = body of work, such as `TASK.md`, a report, or a domain-specific file.
- `session` = execution context for one agent.
- `worktree` = contextual workspace hint; it MUST NOT replace the agent/session cwd.
- DB and events = authoritative task state substrate.

`TASK.md` is not the task. It is only an artifact used by profiles that declare it.

## Invariants

- Every task MUST own one canonical channel-independent Thread. Creation, assignment admission, atomic completion and import follow `tasks/threads`.

  > Superseded by `tasks/attempts` (draft target model, 29/11/2026): the task-owned Thread becomes the task's journal, with no status of its own; executions become numbered attempts; "thread" stops naming a core object. This rule stands until migration phases 2 and 6 land.

- The task runtime MUST resolve a profile before create or dispatch can apply profile-specific behavior.
- Unknown profile ids MUST fail early. They MUST NOT silently fall back to `default`.
- Invalid profile templates, inputs, artifacts, workspace bootstrap, or runtime defaults MUST fail before durable side effects when possible.
- Task creation MUST persist the resolved profile id, version, source, snapshot, initial state, and input payload for that task.
- Updating the live profile catalog MUST NOT silently mutate old tasks that already pinned a profile snapshot.
- `TASK.md` MUST only be materialized, displayed, or required when the effective profile contract declares task-document usage.
- `show` and `watch` MUST be side-effect free. They MUST NOT create `TASK.md` or mutate task state.
- Dispatch MUST resolve the effective session cwd from the assigned agent/session. Worktree metadata MAY add context but MUST NOT override cwd.
- A task-linked runtime turn MAY receive `RAVI_TASK_*` environment only when the turn is bound to a dispatched or resumed task, explicitly or by inheritance.
- A prompt without a task binding (inform, send, ask, task comment steer, checkpoint reminder) that reaches a session holding a `dispatched` or `in_progress` task assignment MUST inherit that task's binding (`RAVI_TASK_*`, task runtime options, capabilities), preferring the live runtime's task. A `blocked` task or assignment is not inherited, and `after_task` prompts never inherit, because a task id would exempt them from waiting for the task.
- Turns without a task binding MUST NOT inherit stale `RAVI_TASK_*` state from earlier task work: once the task is done, failed or blocked, later task-less turns run unbound.
- The task binding, task runtime effort and thinking are per turn: entering, leaving or switching tasks MUST NOT relaunch the session's runtime. Task comment steers and checkpoint reminders carry their task id.
- Prompts the task runtime sends to the assignee (dispatch, resume, comment steer, observer nudge, checkpoint reminder) MUST name the assigned agent, so a missing work session is never cold-started on the default agent. Dispatch, restart recovery and a recreated session's brief also carry the task id as their task binding.
- A comment that steers a dispatched, in-progress or blocked task MUST check or recreate the assignee's session under the assigned agent before it resumes the task. When that session cannot be resolved for the assignee (it belongs to another agent, or the agent is gone), the comment MUST be kept, the task MUST stay as it was, and the result MUST carry the reason it was not steered.
- Dispatch MUST refuse a session owned by another agent with a typed `TASK_SESSION_OWNERSHIP_CONFLICT` error before it auto-resumes a blocked task.
- A scoped caller reusing an existing worker session MUST hold current-session
  authority or `modify session:<name-or-key>`, even if both sessions belong to
  the same agent. Read access alone MUST NOT permit publishing task instructions.
  Unauthorized workers MUST appear missing. New worker sessions remain subject
  to the agent-target boundary. CLI/stream create MUST preflight explicit worker
  targets before task insertion; dispatch MUST check the resolved target before
  its preview, and service dispatch/launch-plan preparation MUST check it before
  session/profile writes, assignment, auto-resume or prompt publication.
- Dispatch, assignee session resolution and restart recovery MUST refuse, with a typed `TASK_SESSION_THREAD_IDENTITY_CONFLICT` error and before they write a session, a session name that belongs to an open channel thread whose session is gone or now resolves under another key than the thread's (`<parent>:thread:<ts>`). They MUST NOT recreate such a session under the bare name. `src/tasks` reads thread identity through the router (`src/router/thread-identity.ts`), not through channel code.
- Task-level and dispatch-level runtime overrides MUST NOT be implemented by mutating session model or thinking preferences.
- Reporting, blocking, completing, and failing a task MUST write through the task runtime so DB state and task events stay authoritative.
- External channel messages are not the task runtime's primitive. If a task report needs to reach a person or session, it MUST use the explicit report delivery path.
- A decision is task metadata, not a task status. The task status enum MUST stay `open|dispatched|in_progress|blocked|done|failed`, and a decision command MUST NOT change it. See `tasks/decisions`.
- The target model for task, attempt, session and surface is `tasks/attempts` (draft). New code MUST NOT add channel columns, a new "thread" core object, or a retry that creates a new task.

## CLI Surface

Canonical task runtime commands:

```bash
ravi tasks create "..." --instructions "..." --profile <id>
ravi tasks dispatch <task-id> --agent <agent>
ravi tasks show <task-id>
ravi tasks watch <task-id>
ravi tasks report <task-id> --message "..."
ravi tasks done <task-id> --summary "..."
ravi tasks block <task-id> --reason "..."
ravi tasks fail <task-id> --reason "..."
ravi decisions ask --task <task-id> --key <k> --ask "..." [--owner human:<contact>|agent:<id>] [--blocks]
ravi decisions answer <decision-id> --text "..." [--by <actor>]
ravi tasks attention [--agent <id>] [--owner human|agent|unassigned] [--task <id>]
```

Canonical profile catalog commands:

```bash
ravi tasks profiles list
ravi tasks profiles show <profile-id>
ravi tasks profiles preview <profile-id> --title "..." [--input k=v]
ravi tasks profiles validate [profile-id]
ravi tasks profiles init <profile-id> --preset <doc-first|brainstorm|runtime-only|content>
```

## Acceptance Criteria

- A task can be created with a resolved profile and a pinned profile snapshot.
- A task can be dispatched to an agent session without mutating that session's default model settings.
- `show` and `watch` can render profile, workspace, assignment, artifacts, dependencies, and history without materializing missing artifacts.
- `report`, `done`, `block`, and `fail` update durable task state and emit task events.
- A profile that does not use `TASK.md` can run without task-document side effects.
- A task with dependencies can defer dispatch until readiness is satisfied.
- A decision can be opened, re-asked in place, answered once, and folded by `attention` without ever changing the task status.
- `bun test src/tasks/decisions.test.ts` covers the decision primitive.

## Validation

- `bun test src/tasks/service.test.ts src/tasks/task-db.test.ts src/tasks/runtime-options.test.ts`
- `bun test src/tasks/profiles.test.ts src/cli/commands/tasks.test.ts src/cli/commands/tasks-profiles.test.ts`
- `bun test src/tasks/automations.test.ts src/tasks/checkpoint-runner.test.ts`
- `bun run typecheck`

## Known Failure Modes

- Treating `TASK.md` as the task source of truth and bypassing DB/events.
- Falling back to `default` when a requested profile is missing.
- Changing a profile and accidentally changing old task behavior that should be snapshot-pinned.
- Using `ravi sessions set-model` or `ravi sessions set-effort` to implement task runtime overrides.
- Reading or writing stale task context in a later non-task turn.
- Reporting task progress only in chat without mutating durable task state.
- Encoding a pending question as `blocked --reason` instead of a decision with an owner and a key.
- Responding to a decision from the worker's own assignment session.
- Making `show` or `watch` create files as a display side effect.

## Explicit executor admission

The service MUST select the executor before materializing a local session.
Local admission and remote claims share a SQLite writer boundary. A pending
or active remote start MUST prevent local dispatch, including launch plans.
Remote dispatch MUST refuse blocked, archived, terminal or unready tasks,
open decisions, local assignments and launch plans. No transport exception
may select the local executor.

The VM pilot is an internal host capability for one independent default-profile
task comparing a public version change. It MUST NOT be selected by task text,
queue pressure or a channel. The trusted host supplies the transport and verifies
the exact public digest, destination, scoped authority, pause and zero additional
spend. A missing grant or a missing, expired, revoked or different verified
requester MUST stop dispatch and result acceptance. The host MUST authenticate
the worker and keep the same destination for observation.

Only the opaque key, SHA-256 digest and projected base/head SHA, line and version
strings may cross the boundary. The core MUST persist a single attempt before
submission and use observation only after uncertainty. It MUST check the same
task revision, requester, authority, destination and digest before accepting
a bound receipt. Terminal receipt and task transition MUST commit together.
The pilot stores the outcome without waking a worker. A missing receipt needs
reconciliation. This capability does not authorize general remote access,
production activation or automatic redistribution.

Independence excludes parent and child links and all incoming and outgoing
dependency edges, including satisfied dependencies. Local dispatch prepares
the workspace and renders templates outside the writer transaction. Before
materializing the session it MUST recheck executor exclusion, task snapshot,
assignment, launch plan, readiness, agent and worker identity, target authority
and report destination under the writer lock.

For a watched cloud termination, the durable task event and its pending
publication reference MUST commit together. An interrupted watcher resumes
the stored event by task and event ID. Completion and failure share this
contract. The watcher checks ownership and suspension after connecting
to the event broker and before claiming automation work.

The watcher MUST commit the dependency edges, satisfaction and readiness
events, parent callbacks, observer shutdown, workflow synchronization
and their required delivery plan with the terminal transition. Document
sections for that plan use the persisted event ID on replay. Document I/O
and network publication follow the commit.

For watcher automations, a filter skip is terminal. The claim, child task
and child link MUST commit together. A creation-only run may resume the
same child's creation event. Finalizing the run and incrementing the rule
counter MUST commit together. Unlinked claims, failed runs and interrupted
worker dispatches without a final outcome require reconciliation and MUST
block acknowledgement. Never infer a completed action from a unique claim.
SQLite rollback does not undo filesystem preparation.

The VM binding MUST cover the local task snapshot, including instruction
edits that do not advance the millisecond timestamp. Only its public
projection leaves the host. For watcher-driven worker prompts the source
lease and suspension guard MUST run after setup on every broker attempt.
A guard denial is outside broker timeout classification and time spent
in admission counts against the publication deadline.

## Recovery of a consumed launch

Compare the durable assignment to the effective launch settings, including
inherited worktree, checkpoint interval, reporting target, report event set
and runtime override. Store a match with the dispatch event ID in the
assignment transaction. Topic publication has its own receipt. Recheck the
recipient task, live assignment and frozen worker identity before each send
and reject suspended work at admission.

Each Ravi writer of TASK.md MUST serialize the full read, update and replace
cycle on a stable sibling lock. Write a complete file in the same directory,
sync it and replace by atomic rename. Preserve previous body sections and
progress notes. Detect visible external edits before rename and retry from
a fresh snapshot. A non-cooperating editor racing the final rename is outside
the locking guarantee. The guarantee covers process interruption, not power loss.

Local dispatch MUST check open decisions before auto-resume and session
materialization in the admission transaction. Use resolved session keys to
compare launch report recipients. On a visible document conflict, rebuild
from the latest snapshot for up to three attempts. Exhaustion fails the
write and leaves a journaled document effect pending.

## Stable report references and topic receipts

Creation, planning and assignment MUST persist an explicitly configured
report recipient by session key. Resolve the display name for transport.
The plan and manual assignment compare that identity even after a rename.
A topic handoff can repeat the same event ID if publishers overlap before
the receipt commits, as well as after a crash. Consumers must tolerate
physical duplicates. The dispatch receipt does not prove worker execution.
