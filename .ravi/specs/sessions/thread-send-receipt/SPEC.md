---
id: sessions/thread-send-receipt
title: A thread-send Always Says What Happened to the Instruction
kind: capability
domain: sessions
capability: thread-send-receipt
capabilities:
  - thread-send
  - idempotent-send
tags:
  - sessions
  - threads
  - orchestration
applies_to:
  - src/omni/session-stream.ts
  - src/sessions/thread-reuse.ts
  - src/channels/slack/thread-lifecycle.ts
  - src/channels/slack/thread-lifecycle.test.ts
  - src/cli/commands/sessions.ts
  - src/cli/commands/sessions.test.ts
  - src/cli/commands/sessions-create-thread-receipt.test.ts
  - src/cli/commands/sessions-create-thread-gateway.test.ts
  - src/sessions/thread-send-timeout.ts
  - src/cli/remote-gateway.ts
  - src/cli/registry.ts
  - src/utils/event-loop-lag.ts
  - src/cli/agent-contract.ts
owners:
  - ravi-dev
status: active
normative: true
---

# A thread-send Always Says What Happened to the Instruction

A parent that sends an instruction to a thread must be able to tell afterwards whether the
instruction is queued, and must be able to repeat the command without queueing it twice.

## Rules

- `sessions thread-send` returns a `receipt` in the JSON result and prints a `Receipt:` line in the text
  output: `state` is `queued` (the delivery stream took the instruction) or `duplicate` (an identical
  send already put it there inside the stream's duplicate window and nothing new was queued).
- The receipt carries the `messageId`, what made the send repeatable (`deduplicatedBy`: `key` or
  `content`), the caller's `idempotencyKey` (or `null`) and the `dedupeWindowSeconds` (60).
- A send is repeatable by construction. The message id is derived from the thread and either the
  caller's `--idempotency-key` or, without one, the sender session, the delivery barrier and the message
  text. The same id inside the stream's duplicate window is collapsed by the stream, and the stream's
  verdict reaches the receipt (`PublishSessionPromptOptions.onAck`).
- Therefore, after a `TIMEOUT`, a lost job log or any outcome the sender did not see, repeating the same
  command inside 60 s is safe: it either queues the instruction or reports `duplicate`. A different
  text, a different barrier or a different key is a different instruction and is queued.
- A blank `--idempotency-key` is no key: the content is used.
- The core derives and reports this without knowing any channel; the stream and the receipt are the
  same for every thread transport.

## A busy daemon is a typed timeout, never silence

Under load (02/12, daemon at 96% CPU) the stream's ack did not arrive in time, `thread-send` answered
`UNHANDLED_ERROR` "failed internally, do not retry", and two other attempts printed nothing with exit 0.

- An idempotent prompt publish (one with a message id, as every `thread-send` has) repeats an ack `TIMEOUT` with
  the same id, up to 3 attempts of 7 s each, inside the CLI gateway's 30 s budget. The stream's duplicate window
  drops a second copy, so a retry never queues twice. A publish without a message id is never repeated.
- A `duplicate` ack after this call's own timed-out attempt is that attempt's copy: the receipt says `queued`.
  Only a `duplicate` on the first attempt means an earlier send queued it.
- When every attempt times out, `thread-send` fails with `THREAD_SEND_TIMEOUT`: `retryable`, `transient`,
  `mayHaveRun`, and the advice to repeat the exact same command inside 60 s. It is never `UNHANDLED_ERROR`.
- Every prompt publish that times out is typed (`PROMPT_PUBLISH_TIMEOUT`), for every command, not only
  `thread-send`, and never a bare `TIMEOUT`: the error carries the phase where it stopped (`connect`,
  `infrastructure`, `budget` or `publish`), the attempts, the time waited, whether it may have run (only
  `publish`) and whether a repeat is safe. A repeat is safe only when the caller marks the publish `repeatable`:
  its message id comes from the content or a key, so running the same command again carries the same id
  (`thread-send`, an automation run's return). A message id alone is not enough: `sessions report` publishes a
  new random id on every run, which collapses that call's own retries but not a second run. The gateway maps it
  centrally (`promptPublishTimeoutToContractError`): without a repeatable id the advice is to check the session's
  history before repeating; a stop before the publish says nothing was queued.
- `thread-send` gives the publish a deadline (`THREAD_SEND_BUDGET_MS`, 25 s from the start of the command): each
  attempt waits only what is left, no attempt or retry pause starts without 1 s left, and a budget used up before
  the publish fails as `budget` (nothing sent) instead of running into the gateway's own 30 s timeout.
- A retry that finds the message already in the stream after this send's own timed-out attempt is `queued` with
  `confirmedAfterTimeout`; the text output says the copy is either that attempt's or an identical send's inside the
  window, and the `--json` receipt carries `confirmedAfterTimeout: true` (absent otherwise). Only a first-attempt
  `duplicate` is reported as `duplicate`.
- The CLI keeps `transient` and `mayHaveRun` of a remote failure: an agent in a turn sees the same flags as the
  terminal.
- A 2xx gateway answer with no body is `GATEWAY_EMPTY_RESPONSE` (retryable, may have run), never an empty
  exit 0: the dispatcher answers every success with JSON (at least `{}`).
- The daemon measures its own event-loop lag and, when it runs more than 500 ms late, logs the worst lag, its CPU
  share and the oldest gateway commands in flight (at most one line per 10 s), so the next saturation names
  what kept it busy. The in-flight list is what was running, not proof of what blocked.
- The same line carries `topSql`: the router database time of the current and the previous whole minute and its top three
  statements (normalized SQL, calls, total and worst time, and the `src/file.ts:line` call sites of the calls of
  50 ms or more), as flat fields: `topSql` is the window total, `topSql1`..`topSql3` one statement each, each
  printed whole up to 1,800 characters and past that cut with the marker `…(cut at 1800 chars)` (the diagnostic
  redactor drops any value over 2,048). The daemon has no other log: PM2 writes that terminal line to its out file,
  and the JSON file log is never enabled; a nested object there would be cut at 80 characters. Every slow-query line
  names its `src/file.ts:line` call site (checked by structure: no `..` or `.` segment, no control or format
  character; spaces, combining marks and `..` inside a name are kept; past 600 characters, `…` plus the tail, cut on a
  code point, never inside a surrogate pair; one function, `callSiteForLog`, checks and cuts it for both levels) and time, at
  warning and at error level; the SQL text itself is printed only below error level, normalized by a one-pass
  tokenizer that replaces every literal and quoted name and withholds the statement when a token never closes (`$` is
  code: SQLite has no dollar-quoting, `$a$` is a parameter). The tokenizer reads at most 65,536 UTF-8 bytes (a
  longer statement prints as `(statement not shown)`) and at most one loop turn per unit plus one per token; a turn
  that does not move forward, or a pass past its turns, withholds the statement. The call site passes the diagnostic redactor at every
  level, like any printed value. At
  error level the lag line keeps its numbers (`maxLagMs`, `lateTicks`, `inFlightCount`) and prints `topSql=omitted at
  error level ...` instead of the statements, so it never reads as "no slow statement".

## create-thread receipt

- `sessions create-thread` already accepts `--idempotency-key` and answers a repeat with the request that exists
  (`replayed`); its JSON result carries `requestId`, `status` and the key. The text output now prints a
  `Receipt:` line too (`queued` or `duplicate`, the request id and the request status) and the command to
  follow it (`ravi sessions thread-send <requestId> "<instructions>"`), so a caller that lost the JSON can
  still tell which thread it asked for.
- The receipt promises a safe repeat only with the `--idempotency-key` the caller passed, and prints that
  key. Without one it states the repeat window (2 minutes, only while the request is queued,
  root_delivered, starting or open) and says to pass a key to repeat later. It never prints the `idempotencyKey`
  of the JSON payload: that is the key of the outbox job, and passed back as `--idempotency-key` it creates a
  second thread.
- A thread that is still being created has no session name yet; its request id is the handle until it opens.

## Not covered

- Delivery to the thread's turn (the instruction is consumed after the current turn) is not part of the
  receipt: `queued` means accepted by the delivery stream, not read by the thread.
- A repeat after the 60 s window is a new instruction; to repeat safely beyond it, pass the same
  `--idempotency-key` only inside the window or check the thread's history first.
