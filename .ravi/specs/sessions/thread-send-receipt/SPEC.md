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
