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
  - src/cli/commands/sessions.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Session Queue State

Read-only. This capability tells, for each session, whether it is running, queued or waiting, and why. It does not change admission, ordering or eviction (priority is a separate, later capability).

## Naming

Everything in this capability is in English: command, flags, values, states, CLI text and error text. The vocabulary is fixed:

- states: `running`, `queued`, `waiting`, `idle`;
- reasons for `queued`: `no_slot` (no runtime slot: a start waiting in the pool, or a saved capacity refusal not yet resumed), `no_credential` (held until a credential of its pool is usable), `behind_own_turn` (messages held for a live session between turns);
- reasons for `waiting`: `ci`, `review`, `decision`, `parent` (merge, dispatch, instruction: the parent has to act), `task` (the session's own background task);
- activity of `running`: `starting`, `turn`, `tool`, `compacting`, `resuming` (a saved request claimed by a resume run).

## Rules

- There MUST be one reader, `deriveSessionQueueState`, that derives the state from the existing sources of truth; it MUST NOT create a new store of queue state. Sources: the live runtime pool (running sessions, messages held behind a turn), starts waiting for a slot, credential holds, open `runtime_start_rejected` local inbox items, and the thread wait (`readThreadWait`: open handoffs, open decisions, CI follows, background tasks).
- Precedence, first match wins: `running` (live runtime starting, in a turn, a tool or compacting; or a claimed saved request), `queued/no_slot` (pending start, then saved refusal), `queued/no_credential`, `queued/behind_own_turn`, `waiting/<reason>`, `idle`. A session in a turn with messages held behind it stays `running` and reports `heldMessages`.
- A saved refusal not yet claimed MUST carry its place in the next resume pass (`position`, 1-based) and the number of saved requests ahead (`ahead`), in the order the pass reads them: oldest refusal first, a session placed by its oldest request. A claimed request takes no place.
- The live part lives in the runtime host's memory. The host MUST answer a request on `ravi.session.queue.snapshot` with plain values only, and only to a reply topic in the `ravi._reply.` namespace. The caller MUST wait at most `SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS` (3 s).
- When the host does not answer, the reader MUST say the live part is unknown (`live.known: false`, `live.error` with the cause; `liveKnown: false` on each state; text "live state unknown: ...") and MUST NOT report sessions as idle because of it. Durable sources (saved refusals, thread waits) still decide.
- Command shape: the session is OPTIONAL in every command of this front (operator's rule, 2026-12-05 13:15Z). `ravi sessions queue [<session>] [--json]`: with `<session>`, only that session (`focus.source: "explicit"`; a session that is not visible gets the generic not-found); without it, the whole queue with the CURRENT session highlighted (`focus.source: "current"`, a `*` marker and a "this session (...)" line). The current session is the session of the calling turn (runtime context); with no current session the whole queue is shown with `focus: null`, never an error (`SESSION_REQUIRED` is for commands that change a session, not for this read). A focused idle session is shown as `idle`, not omitted.
- `ravi sessions queue [--json]` MUST print the pool (runtimes in use, limit, background limit, reserved interactive slots, starts waiting, saved requests waiting) and every non-idle session with one English line from `describeSessionQueueState`. `ravi sessions threads` MUST add the same `queue` state to each open thread (JSON field `queue`, text in brackets), without mutating the stored thread summary.
- A scoped caller MUST see only sessions it may read (`canAccessSession`); the others are counted in `hiddenSessions` and never named. Pool numbers are aggregate and visible.
- The core does not know any channel. A channel adapter MAY render the state on its own thread card from the same reader.
