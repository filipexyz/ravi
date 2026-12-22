---
id: quality/error-contract
title: "Error Contract Runbook"
kind: capability
domain: quality
capability: error-contract
status: draft
---

# Runbook

## When a new failure must cross a boundary

1. Throw a typed failure (`CliExpectedError`, or `contractFail` with a diagnostic built from the caught error), not a plain `Error`. Give it a specific `code`, a sentence with the operation and the cause, a `suggestedAction`, and `retryable` / `transient` / `mayHaveRun` when they apply.
2. For a multi-step operation, include the phase that failed.
3. For a third-party failure, keep the party's name, status and sanitized message.

## When an infrastructure failure shows up as `UNHANDLED_ERROR`

1. Read the headline: it now states the redacted cause. The full chain is in `cause`, and the log line is keyed by `requestId` (`Gateway command exception ... requestId=<id>` in `~/.pm2/logs/ravi-error.log`).
2. If the cause is a known family (bus, disk, credential pool, provider), add it to `src/utils/infrastructure-failure.ts` or to the matching mapper in `src/cli/agent-contract.ts`, with a test that walks a wrapped cause and a mutant that proves the test catches its removal.

## When a redacted value hides the explanation

Redact the value, not the line. Credential labels, statuses, codes and phase names are not secrets. Add a fixture where the explanation survives and the secret does not.

## Checking the contract locally

`bun test src/utils/infrastructure-failure.test.ts src/cli/agent-contract.test.ts`, and `bun test --preload ./src/test/isolated-runtime-preload.ts src/sdk/gateway/error-contract.test.ts`. Inside a runtime session, unset the `RAVI_*` variables first, or the CLI fixtures take the gateway path.
