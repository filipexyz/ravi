---
id: quality/error-contract
title: "Error Contract Checks"
kind: capability
domain: quality
capability: error-contract
status: draft
---

# Checks

- An unclassified failure with a cause ("Invalid trace time: 12:00. Use an ISO timestamp ...") produces `<op> failed: <cause>` in the CLI envelope and in the gateway response. It never produces "failed internally" (`src/cli/agent-contract.test.ts`, `src/sdk/gateway/error-contract.test.ts`).
- A cause chain renders on one line (`...; caused by: ...`), is bounded at 400 characters plus `[truncated]`, and keeps the redaction: a token in the cause never reaches the headline.
- Only a failure with no usable cause ("No error cause was supplied", "Error object has no message or cause", empty) keeps the generic headline.
- A NATS `TIMEOUT` behind a wrapper becomes `BUS_TIMEOUT` with `retryable`, `transient` and `mayHaveRun`. NATS `503` / `CONNECTION_REFUSED` becomes `BUS_UNAVAILABLE` saying nothing was run. `CONNECTION_CLOSED` / `DISCONNECT` becomes `BUS_UNAVAILABLE` and may have run. A bare `TIMEOUT` text without the NATS error shape is not guessed (`src/utils/infrastructure-failure.test.ts`).
- `SQLITE_FULL`, `ENOSPC` and "database or disk is full", also behind a wrapper, become `DISK_FULL`, with `mayHaveRun` and a next step naming `ravi doctor`. Memory exhaustion stays `SQLITE_CAPACITY`.
- Through the gateway, a bus timeout answers `BUS_TIMEOUT` with `transient` and `mayHaveRun`, and the remote CLI keeps the code.
- Mutants that restore the fixed headline, drop the infrastructure classifier, stop walking the cause chain, mark an undelivered request as possibly run, or guess from a bare `TIMEOUT` text each fail at least one of these tests.
