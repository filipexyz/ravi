---
id: tasks/attempts
title: "Tasks and attempts: commitment, execution, runtime and surface"
kind: capability
domain: tasks
capability: attempts
capabilities:
  - attempts
  - surfaces
  - implicit-tasks
  - waits
  - inbound-policy
tags:
  - tasks
  - attempts
  - threads
  - sessions
  - channels
  - decisions
  - handoffs
  - target-model
applies_to:
  - src/tasks
  - src/threads
  - src/decisions
  - src/handoffs
  - src/automation/child-runs.ts
  - src/channels/slack/thread-lifecycle.ts
  - src/channels/slack/thread-lifecycle-store.ts
  - src/router/router-db.ts
  - src/workflows/workflow-db.ts
  - src/cli/commands/tasks.ts
  - src/cli/commands/sessions.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Tasks and attempts

## Intent

Ravi is the operating system of the work, not one more coworker app. Its core owns the semantic objects of work: what was committed, each execution that tries to fulfil it, the runtime that executes, and where people see and answer it. Channels are drivers. Slack is the first driver, not the model.

This capability is the target model for those objects. It replaces the two unrelated "thread" objects (the task-owned canonical Thread and the Slack thread lifecycle), the two unrelated "handoff" objects, and the three parallel execution tables with one hierarchy:

```text
task (commitment)
 ├─ journal (entries, links, brief deliveries)     today: the task-owned `threads` row
 ├─ decisions[]                                    the question belongs to the commitment
 └─ attempts[] (executions, numbered)              today: task_assignments, slack_thread_lifecycle, automation_child_runs
      ├─ executor (one pinned session key, or a non-session executor)
      ├─ wait (at most one open)                   today: session_handoffs
      └─ surfaces[] (adapter + opaque surface_ref)  Slack thread, WhatsApp message, headless, ...
```

Status: `draft`. These rules bind new code and the migration phases listed below. Until a phase lands, the existing rules it replaces stand; each replaced rule carries a "Superseded by `tasks/attempts`" note in its own spec. This spec MUST NOT be read as authorizing a production migration.

## Rule 0: no channel in the core

This rule is above every lifecycle rule below and wins any conflict with them.

- S0.1 The core (task, attempt, journal, decision, wait, session) MUST NOT name a channel, store a channel-specific column, or branch on a channel. A surface is recorded only as `adapter` (a registered adapter id) plus `surface_ref` (an opaque string minted and interpreted by that adapter). `slack_thread_lifecycle` is the counter-example: an execution record whose columns are Slack's.
- S0.2 Slack, WhatsApp, terminal, email and voice are adapters. Every adapter MUST implement the same port, and the core MUST reach a channel only through it:
  - `open(attempt, target)` → a `surface_ref`, or `degraded`, or a typed refusal;
  - `post(surface_ref, update)`;
  - `read(surface_ref)` for adapters that can read back their own surface;
  - `close(surface_ref, outcome)`;
  - `correlate(externalRef)` → attempt id, for every external reference the adapter emits or receives (`thread_ts`, topic id, message id, call id, `Message-ID`).
- S0.3 Inbound correlation MUST be per message. A whole chat MUST NOT be bound to one attempt: a shared DM carries many attempts.
- S0.4 A channel without native threads (for example a plain WhatsApp DM) MUST run the attempt with a degraded surface: one status message that the adapter edits when it can, and replies correlated to it per message. The core MUST NOT change for the degraded case.
- S0.5 A channel that cannot host even a degraded surface MUST fail closed with a typed error (`ATTEMPT_SURFACE_UNSUPPORTED`) before any task, attempt or outbound record is written.
- S0.6 An attempt MAY have zero surfaces (headless: cron, trigger, background work) and MAY have several, on different adapters, over its life (it starts in Slack and is answered on WhatsApp). Updates MUST go to every active surface; a human reply MUST be answered on the surface it arrived on.
- S0.7 A `surface_ref` MAY become `lost` (deleted root message, expired `ts`, IMAP `UIDVALIDITY` change). Losing a surface MUST NOT lose, close or fail the task or the attempt; the adapter MAY bind a new surface to the same attempt.
- S0.8 The identity of whoever answers, approves or instructs MUST come from the adapter's verified platform sender, never from message text, button values or form metadata, on every surface.

## Objects

One sentence each, and where each existing object goes. Nothing is dropped; storage is renamed only in a later phase, if at all.

| object | what it is in the target model | today |
|---|---|---|
| `task` | The commitment: what must be true when it ends, who asked, who answers for it, its deadline, its result and its decisions. It exists with zero attempts. | `tasks` (`src/tasks/task-db.ts:407`) |
| `attempt` | One execution that tries to advance one task (or one automation run), with a fixed number, one executor, at most one open wait, an outcome and an optional return. Stored in a core `attempts` table (A.0). | split across `task_assignments` (`src/tasks/task-db.ts:453`), `slack_thread_lifecycle` (`src/router/router-db.ts:1969`) and `automation_child_runs` (`src/router/router-db.ts:3472`) |
| `session` | The runtime of one agent: provider state, queue, turns. It is not a unit of work. An attempt pins one session key; the runtime behind that key MAY be recreated many times, and one key MAY host several attempts in sequence. | `sessions` |
| `surface` | Where an attempt is shown and where people answer it: an adapter plus an opaque `surface_ref`, stored in a core `attempt_surfaces` table. Adapter-specific delivery state stays in the adapter's own records, which reference the attempt by id. | Slack thread lifecycle rows, root cards, WhatsApp chats |
| journal | The task's operational context: entries, links, brief deliveries. It is 1:1 with the task and has no lifecycle of its own. | the task-owned `threads` row with `thread_entries` and `thread_links` (`src/router/router-db.ts:2153-2217`) |
| brief delivery | Audit fact "this context was sent to this session when this attempt started". | `thread_handoffs` (`src/router/router-db.ts:2235`) |
| wait | The fact "this attempt waits for its parent or owner to act": review, merge, dispatch, instruction, decision, ci, task. At most one open per attempt. | `session_handoffs` (`src/router/router-db.ts:2067`), keyed by child session instead of by attempt |
| decision | A question owned by the task, recording the attempt that asked it. | `decisions` with origin `task` or `thread` (`src/decisions/types.ts:5-10`) |

The word "thread":

- T.1 The core MUST NOT use "thread" for a core object. It MAY appear only as the name of an adapter surface (a Slack thread) and in provider ids kept as provenance.
- T.2 The generic subject object ("fio de assunto", `threads/SPEC.md`) becomes the task journal. A subject recorded without any execution is a task with zero attempts. `ravi threads ...` MAY remain as a read alias of the journal.
- T.3 "Handoff" MUST NOT name two objects. The `thread_handoffs` fact is a brief delivery of an attempt; the `session_handoffs` fact is the attempt's wait.
- T.4 In the product, the Slack surface is still called "thread", because that is what works for people. Vocabulary in specs, schemas and core code: `task`, `attempt`, `session`, `surface`, `journal`, `wait`.

## Task

- K.1 A task MUST NOT carry execution state. Its status is the commitment's: `open`, `blocked`, `done`, `failed`, `cancelled`. `dispatched` and `in_progress` MUST stop being written and MUST become derived readings of the task's attempts (`running`, `waiting <kind>`, `parked`, `no execution`). A derived reading MUST NOT be stored as status. `cancelled` does not exist today (`TaskStatus` in `src/tasks/types.ts`): phase 5 adds it to the enum, the CLI, the SDK and OpenAPI together; until then nothing writes it.
- K.2 `blocked` MUST mean an external blocker declared on the commitment. A pending question MUST be a decision, never `blocked --reason`.
- K.3 A task MUST have a stable id for life. Retry, reassignment, a new executor or a new surface MUST NOT create another task.
- K.4 A task MUST record its result once. Reopening appends history and MUST NOT rewrite an earlier result.
- K.5 A task has its own deadline (`due_at`), distinct from every attempt deadline. Expiry of an attempt deadline MUST NOT move or expire the task deadline.
- K.6 Closing a task MUST NOT delete its journal, decisions or attempt history.

### Implicit task: no ritual for conversational work

- K.7 Opening conversational work MUST create the task implicitly, in the same transaction as attempt #1: `sessions create-thread`, a human reply that opens a thread child, or any adapter's equivalent. The caller MUST NOT have to create, dispatch or choose a profile for conversational work.
- K.8 An implicit task MUST use the same storage, authority and audit as an explicit task, plus `implicit: true`, an origin (`conversation:<adapter>`, or `cron:<id>` / `trigger:<id>` when an automation run records a commitment under A.1) and a title from the first line of the opening message. Requester resolution follows `contacts/identity-graph/message-session-attribution`.
- K.9 An implicit task MUST stay out of default task lists, digests and attention until it needs to be seen: a second attempt, a decision, an explicit status query or a promotion. Promotion (explicit profile, deadline or human assignee) MUST keep the task id and every attempt.
- K.10 The conversation of a channel-root or DM session (the session that orchestrates, such as `main` or a per-person DM session) is not an attempt and MUST NOT create tasks by itself.
- K.11 An implicit task resolves from its attempts, and only when its last open attempt closes and no other attempt is open: outcome `returned` or `silent` makes the task `done` (the return, if any, is its result); `failed` makes it `failed`; `cancelled` makes it `cancelled`; `superseded` changes nothing, because a successor exists. An explicit task never changes status because an attempt closed, unless the caller asks for it explicitly in the same write.

PENDING DECISION (a), owner: Luís. Is an invisible implicit task acceptable? Recommendation: yes, provided it never asks for ritual (K.7-K.9). If rejected, the alternative is the red-team model: attempts without a task, with a task created only by explicit promotion. What depends on this answer: K.7, K.8, K.9, K.11, D.1, the implicit task creation in migration phase 2 and the implicit task creation in migration phase 3. What does not: Rule 0, A.0-A.9 except where they name the implicit task, waits, human input and the inbound policy.

## Attempt

- A.0 Attempts MUST be stored in a core `attempts` table and their surfaces in a core `attempt_surfaces` table (`attempt_id`, `adapter`, `surface_ref`, state `active | lost | released`). An adapter or executor table (the Slack lifecycle, the automation run, the task assignment, a cloud run) MAY reference an attempt by id and keep its own delivery state; it MUST NOT hold the attempt's identity, number, owner, state or outcome. An adapter with no table of its own (a WhatsApp DM) writes nothing but the core rows, which include the per-message correlation (S0.3) as opaque `(adapter, external_ref) → attempt_id` entries.
- A.1 An attempt MUST have exactly one owner: a task, or an automation job (`cron:<job>`, `trigger:<id>`). A recurring job is not a commitment: its runs MUST NOT create tasks unless a run produces a commitment, which it then records as a task explicitly.
- A.2 An attempt MUST have a number fixed at creation, unique and monotonic within its owner (`1, 2, 3...`), and MUST NOT be renumbered. A retry MUST create attempt `n+1` of the same owner. A retry MUST NOT create a new task or a new owner. (Implementation note: `workflow_node_run_tasks` in `src/workflows/workflow-db.ts:311` creates a new task per workflow node attempt; the node is the commitment and each try MUST become an attempt of it. Fix in the implementation phase, not in this spec PR.)
- A.3 An attempt has its own deadline, distinct from the task's. Expiry MUST close the attempt `failed` with reason `deadline`, except while D.4 blocks closing it: an open decision or an answer not yet admitted. In that case the attempt MUST stay open, be marked `overdue` (a flag, not an outcome), and the task's owner MUST be told once; the attempt closes `failed/deadline` when nothing blocks it any more and the deadline was not extended. An attempt failure MUST NOT fail an explicit task; an implicit task follows K.11.
- A.4 An attempt MUST pin its executor at creation and MUST NOT change it. A new executor is a new attempt. The executor is one of `session`, `cloud_run`, `call` or `human`; a session executor pins one session key for the attempt's life. Runtime recreation, provider or model change under that key MUST NOT create an attempt nor change its outcome.
- A.5 New session keys created by the core for attempt executors MUST NOT use a channel-derived segment (`agent:<agent>:attempt:<attempt-id>`). Existing session keys MUST be preserved, including `agent:<agent>:thread:<thread-id>` executors and `<parent>:thread:<ts>` Slack children.
- A.6 Publication, admission and execution MUST stay separate facts of the attempt, for every owner and executor: admission is `pending | accepting | refused | admitted | uncertain | legacy` (today's assignment receipt, `tasks/threads`). An `admitted` or `uncertain` attempt MUST NOT be republished automatically.
- A.7 An attempt's state is `starting | open | closed`; when closed, its outcome is one of `returned | silent | failed | superseded | cancelled` and MUST NOT change afterwards. A closed attempt MUST NOT reopen: work that resumes after it closed is attempt `n+1` of the same owner, which MAY reuse the same session key and surface (no runtime fork). Adapter delivery steps (`queued`, `root_delivered`) MUST NOT surface as attempt state.
- A.8 A task MUST have at most one active attempt per executor. Parallel attempts by different executors MAY exist only when the task declares it (a task field set at creation or promotion; its shape is defined in the implementation phase); otherwise opening a new attempt supersedes the open one.
- A.9 Closing an attempt MUST NOT delete its surfaces: a Slack card stays, with its final state.

PENDING DECISION (b), owner: Luís. A PR review: attempt of the author's task, or a sibling task? Recommendation: a sibling task linked to the author's task (`blocked-by` / `split-from` in the journal). A review has its own outcome, and closing a review must not close the author's commitment.

## Waits and human input

- W.1 A wait belongs to the attempt, not to a session. An attempt MUST have at most one open wait; a new wait from the same attempt supersedes the open one (today's `sessions/handoffs` rules, rekeyed).
- W.2 A wait closes only on an explicit reference: the awaited event (decision answered, PR merged or closed, instruction sent), an explicit acknowledgement, or the attempt closing.
- H.1 A human MUST enter an attempt as a typed event, never as untyped state: `answer` (to a decision), `instruction`, `approval`, `interrupt` or `cancel`. Each event MUST carry the verified sender (S0.8), the attempt id and, for `answer`, the decision id and revision.
- H.2 A typed human event MUST resume the attempt it targets through the attempt's frozen envelope and pinned session key; it MUST NOT be delivered by guessing a session from a name, and MUST fail closed if that key no longer resolves to the attempt's executor.
- H.3 Ordinary message text MUST NOT be parsed or guessed into an `answer`, `approval` or `cancel`.

### Inbound message while an execution runs

- Q.1 Every attempt MUST have an explicit inbound policy for a message that arrives while it is running: `enqueue`, `interrupt`, `reject` or `rollback`. Arrival of a message MUST NOT by itself decide the policy.
- Q.2 Default policy: `enqueue` with validity. A queued message MUST carry `valid_until`. A message whose validity ended before its turn MUST NOT run silently: it is returned to its sender as expired.
- Q.3 A later queued instruction from the same authority MAY supersede earlier queued ones on the same attempt; a superseded instruction MUST NOT run. A withdrawal of an earlier instruction MUST be able to overtake the queue.
- Q.4 `interrupt` MUST be explicit (an `interrupt` event by an authorized sender, or a policy set on the attempt). It MUST NOT be inferred from a message arriving.

## Decisions

- D.1 A decision MUST have origin `task`. It MUST record the attempt that asked it (`asked_in_attempt`) and pin the waiting session key (today's pinning rule in `decisions`). Origin `thread` MUST NOT exist as an identity in new rows. An attempt owned by an automation job that needs a decision MUST first record its commitment as a task (A.1); the decision's origin is that task.
- D.2 Scope stays `origin | agent:<id> | project:<id> | org`; `origin` means "this task".
- D.3 The asking attempt MUST NOT answer. Another attempt of the same task with another session key MUST NOT answer either: the human owner, the local operator or the authorized parent answers.
- D.4 An open decision, or an answer not yet admitted, MUST block closing the task and every open attempt of the task, atomically, with no force escape.
- D.5 The owner's answer card stays an adapter feature (`answerDecisionFromOwnerCard`); the core receives only the verified sender, the decision, its revision, the audience and the text.

## What closes what

| event | attempt | task |
|---|---|---|
Every row below is subject to D.4: while a decision is open or an answer is not yet admitted, nothing closes, and a deadline only marks the attempt `overdue` (A.3).

| event | attempt | task |
|---|---|---|
| close with return, implicit task, no other open attempt | `closed/returned` | `done`, result = the return (K.11) |
| close without return, same condition | `closed/silent` | `done`, no result; silence is an outcome, not a failure (K.11) |
| attempt fails, or its deadline expires with nothing blocking it, implicit task, no other open attempt | `closed/failed` | `failed` (K.11) |
| close on an explicit task | `closed/returned` or `closed/silent` | unchanged; MAY resolve it in the same transaction only when the caller asks explicitly (`--done`) |
| task done, failed or cancelled | every open attempt → `closed/superseded` (done) or `closed/cancelled` | `done`, `failed` or `cancelled` |
| new attempt on the same task | the previous open one → `closed/superseded`, unless parallel attempts are declared (A.8) | unchanged |
| human reply on a closed attempt's surface, task still open | stays closed (A.7); attempt `n+1` opens on the same surface and session key, never a runtime fork | unchanged |
| human reply on a closed attempt's surface, task finished | stays closed (A.7); attempt `n+1` opens only if the task reopens | PENDING DECISION (c) |
| wait answered (instruction, acknowledgement, decision answer, PR merged) | closes the wait, not the attempt | unchanged |
| session pruned, provider or model changed | unchanged (A.4); the orphan close path stays available | unchanged |

- C.1 Closing an attempt and resolving its implicit task MUST happen in one transaction, behind the decision guard (D.4) and a guard that refuses with a typed error while an automation (a CI follow, a trigger) still replies to the attempt. Today only the Slack adapter enforces that second guard, as `THREAD_TRIGGERS_PENDING`; phase 2 moves it to the core under a channel-free code.
- C.2 Every closing write MUST read back the state it promised and fail with a typed cause when the effect did not happen (the postcondition contract in `cli`).

PENDING DECISION (c), owner: Luís. Does a finished task reopen when a human answers on its surface? Recommendation: an explicit finished task does not reopen and no attempt opens; the message goes to the parent as a notice. An implicit finished task reopens with a `reopened` event and appended history (K.4), and the reply runs as attempt `n+1`, because the conversation is the commitment. Either way the closed attempt keeps its outcome (A.7).

## Migration (additive, nothing executed by this spec)

Each phase is a separate PR, validated on isolated fixtures, and runs in production only through the installed runtime with an operator-approved backup.

1. Spec and vocabulary (this capability). Zero code.
2. Core attempts: create the core `attempts` and `attempt_surfaces` tables (A.0). Every new execution writes its attempt there first, from any adapter, including one with no table of its own (a WhatsApp DM writes only the core rows). `task_assignments`, `slack_thread_lifecycle` and `automation_child_runs` gain a nullable `attempt_id` that references the core row and keep only their own delivery or admission state; attempt identity, number, owner, state and outcome MUST NOT be written to them. Existing rows are backfilled into `attempts` with the reference set. New conversational work creates its implicit task here, and the automation guard of C.1 moves to the core. A cron run on a Slack surface becomes one attempt with one Slack surface row, not two executions.
3. Decisions: every `thread` origin migrates to the task of the attempt bound to that lifecycle, with `asked_in_attempt`; when that lifecycle predates phase 2 and has no task, the migration creates its implicit task in the same transaction. The `slack-thread:<uuid>` lifecycle ids (8 rows on 29/11/2026, all `superseded`) are provenance, not identity: the mapping MUST be kept (`legacy_origin`), and the prefix MUST NOT survive as a key. The migration MUST be atomic, idempotent and fail on conflicts, like the `task_decisions` migration in `decisions`.
4. Waits: `session_handoffs` gains `attempt_id`, referencing `attempts.id` from phase 2; the task's `waiting <kind>` reading comes from it.
5. Task status: stop writing `dispatched` and `in_progress`; readers derive them. Add `cancelled` to the enum with its command (`tasks cancel`), in the CLI, SDK and OpenAPI together. CLI, SDK and OpenAPI keep a compatibility window that still accepts and reports the old values as derived.
6. Journal status: stop mirroring task status into the task-owned `threads` row. The rows written as `resolved`, outside the `threads` status enum (961 rows on 29/11/2026, `src/tasks/thread-state.ts:128`), MUST be rewritten to `closed` with `closed_reason = task.done` in one idempotent migration.
7. Workflow retries: `workflow_node_run_tasks` maps each node try to an attempt of one task per node (10 rows, all `attempt = 1`, on 29/11/2026).
8. Executor keys: new task executors use `:attempt:` keys (A.5).
9. Subject threads without a task (1 row with `scope_type = session` on 29/11/2026) become tasks with zero attempts.

## Anti-patterns

- A top-level "thread" object in the core, or "thread" naming two objects.
- Slack, or any channel, in the core: channel columns, channel branches, a channel id as identity.
- An attempt whose identity, number, state or outcome lives in an adapter or executor table instead of the core `attempts` table.
- A closed attempt that reopens and changes its outcome.
- An explicit task, profile or dispatch required for conversational work.
- A retry that creates a new task, a new owner or a renumbered attempt.
- Task status that copies execution state (`dispatched`, `in_progress`).
- A whole chat used as the binding of one attempt.
- A decision whose identity is an adapter id.
- A queued message that runs after it stopped being valid, or a message arrival treated as an interrupt.
- Copying one fact into two places (task status mirrored in the journal, the result written by both `close-thread --return` and `tasks done`).

## Acceptance criteria for the implementation phases

- A conversational thread opened from any adapter creates exactly one implicit task and attempt #1, with no task command; attempt #1 of an adapter with no table of its own (a WhatsApp DM) is stored only in the core rows.
- A human reply after an attempt closed runs as attempt `n+1`, and the closed attempt keeps its outcome.
- An attempt past its deadline with an open decision stays open and `overdue`, and closes `failed/deadline` only once nothing blocks it.
- A retry of the same work keeps the task id and increments the attempt number.
- A cron run creates an attempt owned by its job and no task.
- An attempt started in one adapter can be answered from another, and the answer resumes the same attempt.
- Losing a surface leaves the task and the attempt open and rebindable.
- A channel with no thread support runs a degraded surface; a channel with no surface at all fails closed with `ATTEMPT_SURFACE_UNSUPPORTED` and writes nothing.
- No core table, type or branch names a channel.

## Supersedes

The rules below stay in force until the phase that replaces them lands; each carries a note in its own spec pointing here:

- `tasks`: the status enum `open|dispatched|in_progress|blocked|done|failed` and "Every task MUST own one canonical channel-independent Thread".
- `tasks/threads`: the task-owned Thread as an object with its own status, and the executor key `agent:<agent-id>:thread:<thread-id>` for new executors.
- `threads`: "thread" as a core object, and the task-owned Thread invariant.
- `decisions`: origin `thread` with a managed lifecycle id, and "MUST NOT create a task merely to store a thread's question" (an implicit task already exists; no task is created for the question).
- `sessions/handoffs`: the wait keyed by child session.
- `channels/slack/threads`: the Slack lifecycle as the execution record; it becomes the Slack adapter's surface record.
- `cron` thread mode: the run as an `automation_child_runs` execution; it becomes an attempt owned by the job.
