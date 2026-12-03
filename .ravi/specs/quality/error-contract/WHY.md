---
id: quality/error-contract
title: "Error Contract Rationale"
kind: capability
domain: quality
capability: error-contract
status: draft
---

# Rationale

The owner asked on 02/12/2026: "every error needs an explanation for the agent; review all cases". A client-facing model switch had just failed with `RUNTIME_PROBE_FAILED`, and nobody could say why.

The inventory of that day (`research/2026-12-02-erros-genericos-inventario.md` in the main workspace; 30 days of production data) found that Ravi almost always has the cause, and loses it at the boundary:

- The gateway replaced every `UNHANDLED_ERROR` message with "<op> failed internally ... do not automatically retry". 94 responses in 30 days hid real causes. 69 of them were NATS timeouts (`sessions report`, `thread-send`). The others included a full disk, invalid input ("Use an ISO timestamp") and an expired credential. Agents read the headline, stopped, and asked the operator.
- Turn failures reached chats as a fixed English sentence ("The agent is temporarily unavailable"). Behind it were a weekly limit with a known reset time, an empty provider balance, or an invalid key.
- The diagnostic redactor erased "Rejected credentials: tf-1: status:exhausted; ..." because the label contains "credential". That was the explanation of the failed model switch.
- All 569 permission refusals of the period were persisted as `[REDACTED:content]`.
- `ravi sessions thread-send` printed nothing and exited 0 under load, so the orchestrator believed instructions were delivered.

The scanner that existed (`error-cause-scan`) checks only `catch` sites. A boundary that keeps the cause in a field but hides it behind a generic headline passes it. So does a redactor that erases the explanation, and so does an empty success. This contract names those failure shapes so they can be tested and, next, gated.
