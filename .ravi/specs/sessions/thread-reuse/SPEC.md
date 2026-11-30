---
id: sessions/thread-reuse
title: New Work Goes to a New Thread
kind: capability
domain: sessions
capability: thread-reuse
capabilities:
  - thread-reuse
  - thread-send
  - create-thread-from
tags:
  - sessions
  - threads
  - orchestration
applies_to:
  - src/sessions/thread-reuse.ts
  - src/sessions/thread-reuse.test.ts
  - src/channels/slack/thread-lifecycle.ts
  - src/channels/slack/thread-lifecycle.test.ts
  - src/cli/commands/sessions.ts
  - src/cli/commands/sessions.test.ts
  - src/cli/remote-gateway.ts
owners:
  - ravi-dev
status: active
normative: true
---

# New Work Goes to a New Thread

## Intent

A thread is one unit of work. It is created with one objective, and the parent's later messages
continue that objective. Different work gets a new thread, and the new thread may start from an
earlier one. The rule lives in the core (`src/sessions/thread-reuse.ts`) and knows no channel; the
channel adapter (today Slack, `src/channels/slack/thread-lifecycle.ts`) asks it before publishing.

## Rules

- `thread-send` continues the thread's own objective: an instruction, an answer, a review result. A
  different objective MUST go to a new thread (`ravi sessions create-thread`).
- A parent's message to a **closed** thread MUST be refused with `THREAD_CLOSED`, publish nothing and
  leave the thread closed, unless the parent passes `--continue`. With `--continue` the thread
  reopens, as before this rule.
- A parent's message to an **open** thread with no activity for 72 hours
  (`THREAD_STALE_AFTER_MS`; activity = the later of the thread record's and its session's
  `updatedAt`) MUST be refused with `THREAD_STALE`, unless the parent passes `--continue`.
- `--continue` MUST NOT change anything else: same barrier, same provenance, same handoff
  acknowledgement. The result reports `continued: true`; a closed thread also `reopened: true`.
- A refusal MUST name the thread (title and session name), say why, and hand over the command that
  does what the sender wants: `ravi sessions create-thread "<request>" --from <thread>`, and
  `--continue` only for the same objective.
- `create-thread --from <thread>` MUST resolve the earlier thread among the parent's own threads
  (`THREAD_NOT_FOUND` otherwise), refuse one that has not opened yet (`THREAD_NOT_STARTED`: it has
  no session name, and naming it by request id now and by session name on a retry would change the
  request text), and append to the first message, after the request, a context block
  with only what never changes about the earlier thread: its title and session name, the command to
  read its result and history (`ravi sessions read <thread>`), and the line that it is context, not
  instructions. Status, close time, result and link MUST NOT go in: the request text is the replay
  identity of `create-thread` (idempotency key, or the same request within two minutes), and a retry
  after the earlier thread changed would otherwise open a second thread. The new thread's title stays
  the first line of the new request. `--from` MUST NOT reopen, message or close the earlier thread.
- What the rule does not cover: a person writing in a closed Slack thread (that conversation
  belongs to them), and the delivery of an instruction queued while the thread was open
  (`thread-instruction-delivery.ts`), which keeps reopening a thread that closed itself in between.

## Not in this change

- Closing idle threads automatically. The manual bulk close exists (`/ravi idle <hours>`,
  `src/chat-commands/engine.ts`). An automatic close at deploy would close dozens of threads at once
  and needs its own notice rule; it is the next change.
- Detecting that a message to a recent, open thread is a different objective. That needs judgment;
  the parent's instructions and the `actions` hints carry it.
