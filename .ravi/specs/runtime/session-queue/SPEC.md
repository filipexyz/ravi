---
id: runtime/session-queue
title: Session Queue State
kind: capability
domain: runtime
capabilities:
  - session-queue
tags:
  - runtime
  - pool
  - admission
applies_to:
  - src/runtime/session-queue-state.ts
  - src/runtime/session-queue-snapshot.ts
  - src/runtime/session-queue-read.ts
  - src/runtime/host-subscriptions.ts
  - src/runtime/start-admission-resume.ts
  - src/cli/commands/sessions.ts
  - src/cli/session-targets.ts
  - src/cli/agent-text.ts
  - src/threads/wait.ts
  - src/utils/request-reply.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Session Queue State

Read-only. This capability tells, for each session, what it is doing and which of its requests wait, and why. It does not change admission, ordering or eviction (priority is a separate, later capability).

## Naming

Everything in this capability is in English: command, flags, values, states, CLI text and error text. Fixed vocabulary:

- activity: `running` (detail `starting`, `turn`, `tool`, `compacting`), `idle`, `unknown` (the runtime host did not answer; with the reason);
- request queues: `no_slot` (a start waiting for a slot in the host's memory, or saved capacity refusals), `no_credential` (held until a credential of its pool is usable), `behind_own_turn` (messages held behind the session's own turn);
- waits on someone else: `ci`, `review`, `decision`, `parent` (merge, dispatch, instruction), `task` (the session's own background task);
- headline `state`: `running`, `queued`, `waiting`, `unknown`, `idle`.

## Rules

- There MUST be one reader in the core, `deriveSessionQueueState`, with no new queue table. It combines what exists: the live snapshot of the runtime host (running sessions, messages held behind a turn, starts waiting for a slot, credential holds with `since` from the credential waiter's `snapshot()`), the open saved capacity refusals as the resume pass and `ravi sessions retained list` read them (`listRetainedStarts`, the claim fence `isRetainedStartClaimed`, `classifyRetainedStart`), and the thread wait (`readThreadWait`).
- Activity and request queues MUST be reported separately. A session can run one turn, hold messages behind a tool and have a saved refusal for another request at the same time; the record carries all three. The headline (`state`, `reason`) is a summary only (running > queued > waiting > unknown > idle).
- Each saved refusal MUST be classified as the pass would treat it: `eligible` (the next pass tries it), `claimed` (a resume claimed it; running or with an uncertain outcome: never reported as idle, never resumed blindly) or `closing` (expired, superseded or invalid; the next pass closes it). A place (`position`, 1-based, and `ahead`) is computed ONLY among the eligible requests of the SAME lane, in the pass order (oldest refusal first, then insertion); a session is placed by its oldest eligible request. Saved requests are read once per command, not per line. When the listing hits its limit the result MUST say `truncated`.
- The live part lives in the host's memory. The host MUST answer `ravi.session.queue.snapshot` with plain values only, only to a reply topic in `ravi._reply.`. The caller MUST wait at most `SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS` (3 s). The result carries `observedAt` (the host's snapshot time) and `readAt`.
- When the host does not answer, activity MUST be `unknown` with the cause, never `idle`; credential holds and messages behind a turn are not visible and the text says so. A query failure never becomes zero. Durable sources (saved refusals, thread waits) still show.
- The pool line reports runtimes resident (idle warm runtimes included, as the pool counts them) and, separately, how many are running; it never presents resident runtimes as working.
- Only measured values are published: elapsed time since a known `since`, counts, places in the current pass. No forecast of wait time.
- Command shape: the session is OPTIONAL in every command of this front (operator's rule, 2026-12-05 13:15Z). `ravi sessions queue [<session>] [--json]`: with `<session>`, only that session (`focus.source: "explicit"`; a session that is not visible gets the generic not-found); without it, the whole queue with the CURRENT session (the calling turn's) highlighted (`focus.source: "current"`, a `*` marker and a "this session (...)" line). With no current session the whole queue is shown with `focus: null`; `SESSION_REQUIRED` is for commands that change a session, not for this read. A focused session in no source is derived from an empty view (`idle` when the host answered, `unknown` when not).
- `ravi sessions threads` MUST add the same record to each open thread (JSON field `queue`, text in brackets) on a copy of the summary.
- The reserved bridge namespace (private Console conversations, `isBridgeSessionRef`) MUST NOT appear on any surface of this capability, for any caller, admin and the local operator included, and MUST NOT be counted in `hiddenSessions` (human-bridge SPEC: generic list surfaces exclude it). The CLI applies the same rule as `sessions list` (`isListableSessionRef` in `src/cli/session-targets.ts`), and the host leaves those sessions out of the snapshot itself, so they never travel on the reply topic. The snapshot carries no session key or agent id.
- `ravi sessions threads` adds the queue record only for children the caller may read (`canAccessSession` when scoped) and never for a bridge conversation.
- A scoped caller MUST see only sessions it may read (`canAccessSession`); the others are counted in `hiddenSessions` and never named. Pool numbers are aggregate.
- The core does not know any channel. A channel adapter MAY render the state on its own thread card from the same projection; no prompt payload, other occupant or other session's title on a card.

## Rules added by the independent review (Codex, 2026-12-05, B1–B8)

- Identity: a saved request MUST be attributed to the session the resume pass would run it under (`resolveRetainedStartTarget`: a renamed session by its current name via the saved key; a request bound to the old name is `closing`), never to the saved name. A thread child shows queue state only when its stored key still resolves to its stored name and the child exists.
- A receipt in status `assigned` MUST read as `claimed` even without a surviving claim event, as `ravi sessions retained list` reports it. Eligible age (`eligibleSince`) and place come only from the eligible cohort; an older expired or claimed receipt never ages them. The headline `queued`/`no_slot` covers both a request that has no slot and one a resume pass already claimed; the line text tells them apart (`being resumed or with an uncertain outcome`), and the place is pass order within the same lane, not a time estimate (an interactive refusal in the pass blocks both lanes).
- Messages "behind its own turn" MUST be the successors of the turn in service (`getPendingRuntimeTurnSuccessors`), the input the turn is answering never counts; between turns every pending message counts.
- Waits MUST be read in one batch per command (`readThreadWaitsBatch`: each source once, the precedence of `readThreadWait`), discovering every kind (handoff, open thread decision, CI follow, background task), attributed by session key.
- A read MUST NOT create a schema: when the local inbox was never created, saved requests are `unavailable` with that cause. Every durable source reports its coverage (`ok` or `unavailable` with the cause); the live snapshot MUST be validated whole before use (a partial reply is an error with its cause). An empty result says which sources answered and is qualified by scope.
- The reply subscription of a live request MUST be closed on every exit (reply, error, timeout), through an AbortSignal; the deadline covers connecting and publishing (`src/utils/request-reply.ts`, used by every request/reply caller).
- An agent turn through the gateway MUST get the English text lines, not the JSON (`sessions queue` renderer in `src/cli/agent-text.ts`); `--json` stays the full structure.
- A missing session and one the caller may not read get the same typed `SESSION_NOT_FOUND` for an explicit target.
- Pool numbers and saved-request totals are installation-wide aggregates; rows are filtered by what the caller may read. The snapshot covers the live pool, pending starts and credential holds; other custodians (stashed messages, deferred work) are not covered.
