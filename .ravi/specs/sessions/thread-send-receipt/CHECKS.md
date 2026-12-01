---
id: sessions/thread-send-receipt/checks
title: "A thread-send Always Says What Happened — Checks"
kind: capability
domain: sessions
capability: thread-send-receipt
status: active
normative: false
---

# Checks

- `src/channels/slack/thread-lifecycle.test.ts` ("makes a repeated thread-send safe"): without a key the same
  text sent twice reports `duplicate: false` then `duplicate: true` with the same message id
  (`deduplicatedBy: content`); another text is another id; with a key the same key stays one message even
  when the text is reworded and a new key queues again (`deduplicatedBy: key`); a blank key falls back to
  the content. Mutants killed: random id again, stream verdict ignored, key ignored.
- `src/omni/session-stream.test.ts`: the stream's verdict reaches the caller (`duplicate` true, false, absent ack
  and missing `duplicate` all read as stated) and the callback never reaches the NATS publish options.
- `src/cli/commands/sessions.test.ts`: the result carries `receipt` (`queued` first, `duplicate` on the
  repeated key, `null` key when none or blank, window 60); the receipt validates against the registered
  `sessionThreadSendReturnSchema`; the text output prints `Receipt: queued.` and `Receipt: duplicate.`.
- SDK and both `openapi.json` files carry `--idempotency-key` and the `receipt` shape (`sdk:check`,
  `sdk:dart:check`, the OpenAPI gate).
- `src/cli/commands/sessions-create-thread-receipt.test.ts`: the text receipt names the request id, the state
  (`queued` or `duplicate`), the status and the follow-up command; promises a safe repeat only with the caller's
  `--idempotency-key` (and prints it), states the 2-minute window and its states without one, never prints an outbox
  key, tells a pending publish apart and prints no empty quotes without a title. Mutant killed: the state always
  `queued`.
- `src/cli/commands/sessions-create-thread-gateway.test.ts`: the real handler prints the `Receipt:` in text mode,
  with the caller's key and without the outbox key. Mutants killed: no print, and the outbox key passed as the caller key.
