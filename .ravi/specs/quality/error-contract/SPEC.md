---
id: quality/error-contract
title: "Error Contract"
kind: capability
domain: quality
capability: error-contract
tags:
  - errors
  - observability
  - agents
applies_to:
  - src/cli/agent-contract.ts
  - src/sdk/gateway/errors.ts
  - src/sdk/gateway/dispatcher.ts
  - src/cli/remote-gateway.ts
  - src/utils/error-diagnostic.ts
  - src/utils/infrastructure-failure.ts
  - src/runtime/public-failure.ts
  - src/channels/slack/driver.ts
  - packages/ravi-os-sdk/src/diagnostic-redactor.ts
owners:
  - dev
status: draft
normative: true
---

# Error Contract

Every failure that crosses a boundary MUST explain itself: what happened, where it failed, why, and what to do next. A boundary is any place where a failure stops being code and becomes something an agent or a person reads: CLI output, the gateway HTTP response, a tool result returned to an agent, a turn failure delivered to a chat, a channel delivery failure, a detached job outcome, a cron run error, an approval card. The contract lives in the core and knows no channel; channels only render it.

## Fields

A failure at a boundary MUST carry:

- `code`: stable and specific (`BUS_TIMEOUT`, `DISK_FULL`, `PERMISSION_DENIED`, `THREAD_SEND_TIMEOUT`). A generic code (`UNHANDLED_ERROR`, `COMMAND_FAILED`, `INTERNAL`) is allowed only when no classification exists. Each recurring generic case is a defect to classify.
- `message`: one sentence that names the operation and states what happened, with the real cause in redacted form. It MUST NOT be a fixed sentence that hides a usable cause.
- `cause`: the redacted cause chain (`errorDiagnostic`). "No error cause was supplied" is allowed only when the failure really has none.
- `context.operation` and, for multi-step operations, the `phase` that failed (examples: credential selection, session start, first response; preflight, objects, ref, follow).
- `suggestedAction`: a concrete next step, either a command to run or a person to ask. "Report to the operator" is allowed only for unclassified failures, and only with the `requestId` or operation that lets the operator find the log line.
- `retryable`, plus `transient` for Ravi infrastructure failures (bus, gateway, daemon restarting). `mayHaveRun` MUST be set whenever the effect may already have happened. A failure that may have run MUST NOT tell the caller to repeat a write blind.
- `requestId` when the failure went through the gateway.

## Rules

- **No masking.** A boundary MUST NOT replace a usable cause with a generic headline. An unclassified failure states its redacted cause in the headline (`<op> failed: <cause>`). The generic "failed internally" headline is reserved for failures with no usable cause.
- **Known infrastructure failures are classified.** A request on the internal bus (NATS) that timed out is `BUS_TIMEOUT` (transient, retryable, may have run). A request nobody received is `BUS_UNAVAILABLE` and says nothing was run; a request whose link dropped after sending is `BUS_UNAVAILABLE` and may have run. A full disk (`SQLITE_FULL`, `ENOSPC`, "database or disk is full") is `DISK_FULL` and points to `ravi doctor`. Memory exhaustion stays `SQLITE_CAPACITY`. Detection walks the cause chain: the failure is usually wrapped by the command that hit it.
- **A wait that ends is an error, never silence.** A CLI that waits on the gateway settles exactly once: the answer, a transport error, or its own deadline. When the deadline passes, the command was already sent, so the error is `GATEWAY_TIMEOUT` (not retryable, may have run, names the wait and says to check the state before repeating). A promise that only listens for `error` after `req.destroy(error)` never settles in Bun, and the process exits 0 with no output while the daemon keeps running the command (02/12, `ravi apps run blog publish`). A command that legitimately runs longer than the 30 s default declares `remoteTimeoutMs` (`apps run` waits 600 s).
- **Redaction removes values, not explanations.** Secrets, user content, request bodies and local paths are redacted. Status lists, refusal reasons, credential health (`status:exhausted`, `disabled`, `cooldown`), error codes and phase names are explanations, not secrets, and MUST survive. A redactor that erases a whole line because a label looks sensitive (for example `Rejected credentials:`) violates this rule.
- **Persisted reasons stay readable.** A refusal or failure persisted for later diagnosis (permission denials, cron runs, job outcomes) MUST keep its structured reason (capability, source, who approves). Storing it only as `[REDACTED:content]` violates this rule.
- **No silent success.** A command MUST NOT print nothing and exit 0 when its result is unknown. An empty or cut answer is a typed, retryable failure that says the command may have run.
- **No error after the effect.** A command whose effect was applied MUST NOT answer with a failure for a response-shape problem. That is drift telemetry (see `sdk/gateway/errors`).
- **Codes are not messages.** An error whose message is only a code or an internal diagnostic (`INTAKE_DENIED`, `TIMEOUT`, `terminated`, `[ede_diagnostic] ...`) MUST be wrapped in a sentence that says what happened.
- **Network failures name the target.** A connection failure MUST name the host or service and the operation that was trying to reach it.
- **Third parties keep their words.** A failure from GitHub, a model provider, Slack, WhatsApp or the Omni gateway MUST carry that party's name, status and sanitized message.
- **Agent and operator see the whole cause.** What reaches a person outside the organization (a client in a chat) MAY be shorter. It MUST still say the class of failure, and when known how long until it recovers. It MUST NOT expose paths, credential names, secrets or internal identifiers. The exact wording for people outside the organization is pending the owner's decision (`dec_51454dff79b149eda3ea514ba4483c12`).

## Enforcement

- `bun scripts/error-cause-scan.ts` (see `quality/ci-gates/error-causes`) keeps rejecting new swallowed causes.
- Contract tests prove each classified family and the headline rule at the CLI, tool and gateway boundaries (see CHECKS).
- The ratchet MUST grow to reject new code that masks a cause at a boundary, throws a code as a message, or prints an empty success. Until it does, those rules are enforced by review.
