---
id: runtime/observation-plane
title: "Observation Plane"
kind: capability
domain: runtime
capability: observation-plane
capabilities:
  - observation-plane
  - session-observers
  - observer-fanout
  - observer-events
tags:
  - runtime
  - sessions
  - observers
  - tasks
  - events
applies_to:
  - src/runtime
  - src/session-trace
  - src/events
  - src/tasks
owners:
  - ravi-dev
status: draft
normative: true
---

# Observation Plane

## Intent

The Observation Plane is the runtime capability that lets Ravi attach zero or more auxiliary observer sessions to a source session. Observer sessions receive selected canonical events from the source session and can run their own prompts, state, permissions, and tools without contaminating the source session.

The capability exists so monitoring, summarization, quality checks, memory extraction, task reporting, cost controls, and future supervision behavior can be added as separate responsibilities instead of being embedded into the main agent prompt.

## Terms

- **Source session**: the Ravi runtime session being observed.
- **Observer session**: a normal Ravi runtime session that consumes observation events for one source session.
- **Observer binding**: the durable relationship between one source session and one observer session.
- **Observer set**: all observer bindings attached to a source session.
- **Observer rule**: a declarative rule that decides when observer bindings are created. Rules are specified in `runtime/observation-plane/rules`.
- **Observer profile**: a declarative prompt-rendering profile that decides how observation events and deliveries are formatted for the observer session. Profiles are specified in `runtime/observation-plane/profiles`.
- **Observation event**: a canonical, Ravi-owned event selected for observer delivery.
- **Observation delivery**: a realtime or batched prompt sent to an observer session.
- **Observer mode**: the responsibility level granted to an observer: `observe`, `summarize`, `report`, or `intervene`.

## Core Model

The source session emits canonical runtime events as it already does today. The Observation Plane consumes those canonical events, matches observer bindings, applies event filters and delivery policies, and dispatches composed observation prompts to observer sessions through the normal Ravi session runtime.

The source session MUST NOT know which observer sessions exist. It MUST NOT receive observer prompts, observer state, or observer tool results.

Observer sessions are ordinary Ravi sessions with extra metadata:

- `observedSession`: source session key or id.
- `observedTaskId`: task id when the source session belongs to a task.
- `observerBindingId`: durable binding id.
- `observerMode`: `observe`, `summarize`, `report`, or `intervene`.
- `observerRuntimeProviderId`: optional runtime provider override for this observer session.
- `observerModel`: optional model override for this observer session.
- `observerProfileId`: optional observer profile used to render event and delivery prompts.
- `eventBatch`: selected observation event ids and compact payloads.

Observer bindings MAY carry explicit observer instructions from rule metadata. Those instructions apply only to the observer prompt. They MUST NOT be injected into the source session.

Observer bindings MAY carry explicit runtime selection from the matched rule. Runtime selection applies only to the observer session and MUST follow the same precedence model used by normal agent runtime config: binding/rule override first, then observer agent provider/model, then global runtime defaults.

Observer bindings MAY carry an observer profile snapshot. Profile snapshots apply only to observer prompt rendering and MUST NOT change source session prompts, observer rule matching, runtime permissions, or source event generation.

## Observer Modes

- `observe`: MAY inspect events and persist internal state. MUST NOT call side-effecting tools on behalf of the source session.
- `summarize`: MAY write summaries, artifacts, comments, or internal notes when explicitly permitted.
- `report`: MAY update task, project, progress, or operational status using explicitly granted tools.
- `intervene`: MAY send messages, block work, request human input, or alter flow only through a future explicit policy. This mode is out of scope for the initial implementation.

Modes are policy labels. Tool authorization remains enforced by Ravi permissions and context keys.

## Event Contract

Observation events MUST be derived from canonical Ravi runtime, tool, prompt, response, trace, task, or system events. The Observation Plane MUST NOT depend on raw provider-specific events.

The initial canonical observation event names are:

- `message.user`: compact user/source input for the current turn.
- `message.assistant`: compact assistant response chunks for the current turn.
- `tool.start`: compact tool invocation metadata.
- `tool.end`: compact tool completion metadata.
- `turn.complete`: source turn completed normally.
- `turn.failed`: source turn failed terminally.
- `turn.interrupt`: source turn was interrupted or converted into a recoverable interruption.

`turn.interrupt` is the Observation Plane event name even when lower runtime traces use provider/runtime-specific names such as `turn.interrupted`.

The default observer rule event filter MUST be intentionally small:

- `message.user`
- `message.assistant`
- `turn.complete`
- `turn.failed`
- `turn.interrupt`

Rules MAY opt in to tool events explicitly. The default MUST NOT include `tool.start` or `tool.end`.

Every observation event delivered to an observer MUST include:

- stable event id;
- source session id/key;
- event type;
- source turn id when available;
- monotonic source sequence when available;
- timestamp;
- redacted payload;
- payload hash when payload is truncated;
- provenance for task, agent, project, route, chat, or command when available.

Observation payloads SHOULD be compact. Full prompt text, tool outputs, attachments, or channel metadata MUST be redacted or summarized unless the observer binding explicitly permits them.

An event MAY carry `payload.detail`: the full assistant text (up to 12,000 characters) on `message.assistant` and a one-line summary of the tool input (up to 200 characters) on `tool.start`. Only a binding with `metadata.observationDetail: true` reads it; for every other binding the renderer strips `detail` before rendering, and profiles see it as `{{event.detailText}}` (falling back to the preview) and `{{event.toolInput}}`. Tool outputs are never carried.

Observation events MAY be stored, traced, or audited as structured data. The primary observer prompt MUST be rendered into human-readable Markdown through an observer profile. Structured payload dumps MUST NOT be the default observer-facing format.

## Delivery

Observation delivery MUST be asynchronous by default. The source session MUST NOT wait for observer execution, observer completion, or observer tool calls.

Delivery policies:

- `realtime`: deliver one event or a small batch as soon as possible.
- `debounce`: collect matching events for a configured duration.
- `end_of_turn`: deliver after source `turn.complete`, `turn.failed`, or `turn.interrupt`.
- `manual`: materialize binding state but deliver only when explicitly invoked by an operator or scheduler.

A binding with `metadata.pulseMs` also receives the events gathered so far every `pulseMs` while a long source turn runs (trigger `pulse`); the end-of-turn delivery then carries only events the pulses did not. Each delivery's `_observation` metadata carries `deliveryId`, `trigger` and, for a task source, `taskId`.

Each delivery MUST be idempotent. The observer session MUST be able to ignore duplicate event ids.

Every way a source turn ends MUST reach end-of-turn observers with a terminal event, including the inactivity recovery that aborts and closes the runtime itself (`turn.interrupt`, or `turn.failed` when the recovery budget is spent). A late provider terminal for that aborted turn MUST NOT produce a second delivery.

### Conditions

A binding MAY carry `metadata.when`, a list of conditions from `src/runtime/observation-conditions.ts`. Such a binding delivers only at end of turn and only when one of its conditions holds for the finished turn; it is skipped otherwise (`no_condition`), and never evaluated on a realtime, debounce or pulse view of a turn. Conditions are computed by the daemon from event types and runtime-set payload fields, never from message text:

- `turn.no_final_reply`: the turn ended with no agent reply after the person's message, or the agent worked (tool events) after its last reply. An intentional silence (`turn.complete` with `silent: true`) does not count.
- `chat.narration`: two or more agent replies in one turn that a chat could see (commentary and replies of a turn whose chat emit is suppressed, such as a work thread, are excluded; `message.assistant` carries `chatEmitted`).
- `turn.failed`, `turn.interrupt`: the terminal type, with the runtime reason code (`reason` or `abortReason`), never provider error text, because condition lines sit outside the data boundary.
- `tool.idle`: a `tool.inactive` event in the turn.

A provider `turn.failed` event carries `payload.error`, the failure's cause as agents and the operator read it (credential-shaped values redacted). When capacity retries run out, the chat gets the capacity sentence while `payload.error` keeps the retry outcome and the provider's own text (`provider_capacity_exhausted: <provider text>`). The digest shows `payload.error` on its `end:` line, whole (the cause is already bounded at 600 characters), inside the data boundary; condition lines never use it.

The delivery carries the condition lines (`⚠ <condition> (turn <id>): <detail>`) outside the data boundary and the condition names in its metadata. A rule with `metadata.when` MUST use `end_of_turn` delivery; unknown condition names are rejected. A condition-gated binding MUST NOT arm a pulse. When the binding's profile has no `{{delivery.conditions}}` placeholder (another profile or an older snapshot), the condition lines MUST be prepended to the prompt.

### Observer memory

A binding MAY carry `metadata.memory`: `"rolling"` (default) keeps one provider conversation for the observer session across deliveries; `"none"` makes every delivery start a fresh conversation with only the observer's own instructions and that delivery. The delivery carries `_observation.memory = "none"`, and four things follow from it: the plane drops the observer session's stored provider state; the dispatcher retires a live observer runtime before delivering (an idle runtime at once; a busy one after its current turn, since the delivery's barrier is `after_response`; a delivery that waits more than 10 minutes falls back to the live conversation, logged); the session resolver never resumes a stored conversation for that delivery (a busy turn that ends while the delivery waits writes its conversation id back over the cleared state, so the decision is made where the id is read, not where it was cleared); and a cold start for that delivery recovers no saved history. A delivery that arrives while an earlier one waits for the same observer queues behind it, so deliveries keep their order. The wait queue lives in the daemon's memory: a restart during the wait drops those deliveries, whose events were already claimed (observation is best effort; the window is one observer turn, at most 10 minutes). Deliveries stay saved for audit. A long-lived rolling observer re-reads every earlier delivery on each one (measured on 23/11 at about 556 thousand cache tokens per delivery for the voice observer of `main`, against a delivery of about 400 tokens). Values other than `"none"` and `"rolling"` (including `null`) are rejected.

### Delivery to a live session

A binding MAY carry `metadata.deliverTo`, a session key; each delivery is published to that session's current name, and a key that no longer exists skips the delivery (`receiver_missing`). Its deliveries go to that session as a normal `[System] Inform: [from: ravi observer] …` prompt instead of an `_observation` prompt to a dedicated observer session. A rule with `deliverTo` MUST be session-scoped with a source session, and `deliverTo` MUST NOT be the source. A scoped caller setting `deliverTo` (through `ravi sessions observe` or `observers rules set --metadata`) MUST reach the receiver session, and the receiver's agent MUST be the caller's own or one it may mutate; an unreachable receiver is reported as not found. A source that is a trigger's own session or holds owner reads MUST NOT feed a live receiver: rejected on write and skipped on delivery (`source_holds_owner_reads`). This is how `ravi sessions observe` (spec `sessions/observe`) reaches a conversation.

The Observation Plane SHOULD support per-observer budgets for max events, max payload bytes, max prompt tokens, max runtime cost, and max executions per source turn.

Delivery rendering MUST happen in two phases:

1. Render each selected observation event with an event-type template from the observer profile.
2. Render the delivery envelope for the selected delivery policy with the rendered events and source/binding metadata.

If a profile does not define an event-specific template, the renderer MAY use a profile-level `event.default` template. The fallback MUST still produce readable Markdown and MUST NOT expose a raw structured dump as the primary format.

## Permission and Isolation

Observer sessions MUST have their own agent, session state, prompt, context key, runtime provider/model resolution, and permissions. They MUST NOT inherit tools, loaded skills, runtime context, source runtime provider/model, or channel permissions from the source session by default.

An observer MAY receive source metadata and compact event payloads because the binding grants that read capability. This read grant MUST be explicit and auditable.

Observer sessions MUST NOT be routed to external channel delivery unless their binding explicitly grants outbound behavior. Task-reporting observers SHOULD report through task/project tools, not through chat messages.

Observer sessions MUST NOT trigger observer bindings by default. Cascaded observation MAY be supported later, but it MUST require explicit opt-in to avoid recursive fan-out.

## Task Integration

Task execution uses observers to remove reporting burden from worker prompts. Every task whose profile sets `observer.enabled` gets the built-in task observer without a stored rule; its contract (verdict, scoping, nudge, stall) is specified in `tasks/reporting`. The binding has role `task-observer`, rule id `builtin:task-observer`, profile `task-observer`, the worker's agent, the grant `none` (no tools: the turn is constrained to a capability nothing matches), detail on, tool events on and a five-minute pulse. It is skipped when a user rule in `report` mode already observes the session, delivers only while its source session works an observed task, and is disabled at the next launch once the session has no such task.

The section below describes rule-based task observers, which remain supported.

For a task source session:

- the worker session SHOULD receive only the task objective, constraints, and working context needed to execute;
- a task progress observer MAY receive task objective, acceptance criteria, profile metadata, and selected source events;
- only the observer MAY be granted `tasks.report`, `tasks.block`, `tasks.done`, or `tasks.fail` when the task profile delegates reporting to observers;
- observer reports MUST be idempotent and tied to source event ids or source turn ids.

The task service MUST NOT rely on hidden prompt instructions in the worker session to maintain status when an observer profile is configured for reporting.

The canonical initial task-reporting use case is:

- task profile `observed-task` keeps the worker focused on execution and asks it to state progress, blockers, done, and failure clearly in ordinary responses;
- observer profile `tasks` renders task-source events as a status-synchronization prompt;
- an observer rule with `scope=profile` and `sourceProfileId=observed-task` attaches the status observer;
- the observer rule uses `mode=report` and MAY grant task mutation permissions to the observer session;
- the worker prompt MUST NOT include the default task-sync protocol when status reporting is delegated to the observer.

Example operator setup:

```bash
ravi observers rules set observed-task-status <observer-agent> \
  --scope profile \
  --source-profile observed-task \
  --role task-status \
  --mode report \
  --profile tasks \
  --delivery end_of_turn \
  --permissions tasks.report,tasks.block,tasks.done,tasks.fail
```

## Invariants

- The Observation Plane MUST be event-driven. It MUST NOT poll provider internals.
- Source sessions MUST NOT wait for observer sessions in the default mode.
- Observer sessions MUST be isolated runtime sessions with their own state and permissions.
- Observer prompts MUST be composed from selected observation events and explicit observer instructions. They MUST NOT mutate the source session prompt, system prompt, loaded skills, or delivered user messages.
- Observer prompts MUST be rendered through observer profiles when a profile is configured. Hardcoded prompt envelopes are acceptable only as a system fallback profile.
- Observer runtime overrides MUST be carried as observer prompt metadata and resolved by the normal runtime launcher/dispatcher path. Provider adapters MUST NOT implement observer-specific runtime selection.
- Observer failures MUST be isolated. A failed observer MUST NOT fail or interrupt the source session unless a future explicit blocking-supervisor policy is enabled.
- Observer fan-out MUST be bounded by filters, delivery policies, budgets, or quotas.
- Observer selection MUST be deterministic for a given source session, rule set, and tag set.
- Observation events MUST be auditable through session trace, event replay, or a dedicated observation CLI.
- Observer sessions MUST NOT create recursive observers unless cascaded observation is explicitly enabled.
- Provider adapters MUST NOT implement observer behavior directly.

## Validation

- `bun test src/runtime/observation-plane.test.ts`
- `bun test src/runtime/runtime-event-loop.test.ts src/session-trace/session-trace.test.ts`
- `bun test src/tasks/service.test.ts`
- `bun run typecheck`
- `bun run build`

## Acceptance Criteria

- A source session can have zero, one, or many observer bindings.
- A source session with 30 configured observers continues its turn without waiting for observer execution.
- An observer binding can subscribe only to selected event types.
- An observer receives deterministic event batches rendered as readable Markdown with source session metadata and event ids.
- An observer rule can set observer runtime provider and model without creating a dedicated observer agent.
- An observer rule can select an observer profile without changing event matching or source session behavior.
- A failed observer run is recorded but does not fail the source turn.
- A task progress observer can update task progress without status-report instructions in the worker prompt.
- An observer cannot call tools unless its own runtime context grants those tools.
- Observer runs are visible through trace/events with source session and binding provenance.

## Known Failure Modes

- **Prompt contamination**: observer context is injected into the source prompt and changes worker behavior.
- **Synchronous fan-out**: source turns slow down or fail because the runtime waits for many observers.
- **Recursive observation loop**: observer sessions trigger observers which trigger more observers.
- **Permission leakage**: observer inherits source tools or channel authority unintentionally.
- **Event flood**: all events are sent to all observers without filters, causing high cost and noisy prompts.
- **Structured prompt leakage**: structured event payloads are dumped directly into the observer prompt, making profiles hard to iterate and increasing prompt noise.
- **Template drift**: profile templates diverge from available event fields and silently render empty or misleading prompts.
- **Provider coupling**: observer logic reads provider-specific stream data and breaks across adapters.
- **Duplicate reports**: retry delivery causes task progress or completion to be reported multiple times.
- **Privacy leak**: unrelated session, chat, contact, or task metadata is included in observation payloads.
