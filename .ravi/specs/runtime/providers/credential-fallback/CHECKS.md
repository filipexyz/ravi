---
id: runtime/providers/credential-fallback
title: "Runtime Provider Credential Fallback Checks"
kind: checks
domain: runtime
owners:
  - ravi-dev
status: draft
normative: false
---

# Checks

## Unit Fixtures

- OpenAI 429 rate limit with `x-ratelimit-*` headers -> `rate_limited`, cooldown from reset/retry headers.
- OpenAI quota or monthly spend exceeded -> `quota_exhausted` or `billing_blocked`, no same-credential retry.
- Anthropic 429 `rate_limit_error` with `retry-after` -> `rate_limited`.
- Claude SDK `rate_limit` or HTTP 429 with the native `You've hit your weekly limit` signature -> `quota_exhausted`, account scope, no capacity retry; retain reset/retry headers. A generic weekly-limit mention remains transient or unknown.
- Anthropic 529 `overloaded_error` -> `provider_overloaded`, no credential exhaustion.
- Google/Vertex 429 `RESOURCE_EXHAUSTED` with quota details -> `rate_limited` or `quota_exhausted`.
- Google/Vertex shared-capacity 429 without key/project quota detail -> provider/capacity classification, no credential exhaustion.
- OpenRouter 402 -> `billing_blocked`.
- OpenRouter 429 -> `rate_limited`.
- Groq 429 with `retry-after` and `x-ratelimit-*` -> `rate_limited`.
- Codex app-server `turn.failed` with structured auth/rate data -> classified.
- Codex unknown app-server error -> `unknown`, no automatic credential rotation.
- Pi RPC failure with upstream status/code/headers -> classified.
- Pi free-form error text -> heuristic with low confidence.
- Permission denied with model/request/safety/provider scope -> no credential retry.
- Permission denied with credential/account entitlement scope -> eligible for credential retry.

## Security Tests

- Raw secret values never appear in runtime traces.
- Raw secret values never appear in `ravi events stream`.
- Raw secret values never appear in daemon logs.
- Raw secret values never appear in `provider.raw` summaries.
- Raw secret values never appear in legacy provider event topics.
- Dynamic secret env names such as `CLAUDE_CODE_OAUTH_TOKEN_1`, `ANTHROPIC_API_KEY_1`, and custom Codex `env_key` values are redacted even when absent from the built-in sanitizer list.
- Codex shell environment does not inherit provider API key env vars by default.
- Claude remote spawn forwards only the selected credential's `remoteForwardEnvKeys`.
- Source secret env names and provider target env names are both redacted.
- Persisted credential rows and secret-binding rows never include resolved provider env values.
- Management CLI JSON redacts secret bindings, secret refs, and values.

## Host Retry Tests

- A pre-tool `rate_limited` failure retries with the next eligible credential and emits only one user-visible response.
- An auth failure on an OAuth credential tries provider-specific refresh before rotating away.
- A retryable credential failure does not emit a user-visible intermediate provider error before replay.
- A terminal refresh failure marks the slot `needs_reauth` or `invalid` and does not reseed the same token.
- Same-provider credential rotation happens before configured cross-provider fallback.
- Cross-provider fallback runs only when policy defines a fallback chain or explicit automatic mode.
- `invalid_request`, `context_limit`, unsupported tool schema, and safety/request-shape errors do not trigger credential or cross-provider fallback.
- A post-`tool.started` `rate_limited` failure does not auto-replay and surfaces an actionable blocked state.
- Retry uses the materialized failed attempt input and does not consume the next item from the live prompt generator.
- Retry attempts do not duplicate durable user messages.
- Attempts stop at configured maximum.
- Pool exhaustion produces `runtime.credential.pool_empty` and one user-facing failure.
- Manual disable prevents selection immediately.
- Cooldown expiry makes a credential eligible again.
- Expired cooldown recovery clears health before pool selection.
- Near-limit pressure records a soft cooldown and rotates to the next same-provider credential.
- Provider-unhealthy cooldown skips provider attempts without disabling individual credentials.
- Concurrent failures mark the credential id/fingerprint from each attempt binding, not the pool's latest selected credential.
- Resume/fork is allowed when the selected credential compatibility key matches the stored provider session.
- Resume/fork is suppressed when fallback selects a different credential compatibility key.

## Credential Store Tests

- Explicit attempt/session/task credential binding wins over process env.
- When a managed pool exists, process env fallback is ignored unless represented as a tracked read-only slot or allowed by policy.
- Provider-native discovered credentials are not selected unless that runtime provider or fallback policy allows them.
- Imported Codex auth can be read-only and does not write to `~/.codex/auth.json` by default.
- Managed provider-native refresh writes back only to the selected credential's allowed source.
- A fresher external provider-native token is adopted before Ravi spends a stale refresh token.
- OAuth refresh is locked per credential/profile boundary.
- Refresh and rotation do not change the active provider metadata.
- `runtimeSessionParams.runtimeCredential` stores only redacted credential continuity metadata.
- Redacted fingerprints are stable across restarts and do not reveal secret values.

## Provider Adapter Tests

- Claude selected credential env reaches `buildClaudeCodeEnvironment` without leaking into logs.
- Claude OAuth credential slots are preferred over Anthropic API key slots by default.
- Claude OAuth credential selection strips conflicting `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` from the provider env unless a credential explicitly declares multi-auth.
- Claude API key credential slots are opt-in or explicitly scoped, not the default Claude Code pool shape.
- Claude remote spawn rejects credentials whose selected auth method cannot be forwarded safely.
- A turn start for a remote agent with a selected `ravi-secret` credential not marked `remoteForward` is refused before anything is sent (SSH and NATS), and the attempt ends `abandoned`.
- A `ravi-secret` binding resolves from the runtime secret store with an empty process environment; a missing store file rejects the credential as `missing_secret:ravi-secret:[redacted]`.
- Codex selected credential/profile changes the app-server env signature and triggers respawn before retry.
- Codex imported profile state is represented as a credential slot with source kind, health state, and session compatibility key.
- Codex selected credential/profile mismatch prevents existing thread/session resume.
- Codex shell env allowlist excludes selected credential env keys.
- Pi selected upstream provider/model matches `provider/model` selectors and default provider env.
- Pi classifier receives upstream provider/model on failures.
- Composite credentials with multiple secret bindings are resolved atomically and injected only after every binding is available.

## CLI Tests

- `ravi runtime credentials add/list/status --json` outputs stable redacted JSON.
- `disable` and `enable` update metadata and health deterministically.
- `test` records preflight success/failure without printing secrets.
- Invalid secret refs fail validation before storage.
- `--secret-env <source> --target-env <provider-env>` stores source/target mapping explicitly and injects only the target key into `resolvedEnv`.
- Repeated `--secret-env/--target-env` pairs create one credential with multiple secret bindings.
- Unmatched, duplicated, or order-ambiguous `--secret-env/--target-env` pairs fail validation before storage.
- Provider-native import commands create explicit slots and show whether the source is read-only or managed-refresh.
- `status --json` distinguishes credential health from provider health.
- `refresh <id> --json` reports recovered/refreshed/unsupported without printing secrets.
- `refresh --provider <id> --upstream <id> --json` recovers expired pool entries before selection.
- CLI output never prints provider-native profile token contents, even in debug mode.

## Manual Smoke

1. Configure two fake credentials for a fake provider test adapter.
2. Force the first credential to emit `rate_limited`.
3. Confirm the host retries once with the second credential.
4. Confirm the trace contains two attempts and one final terminal turn.
5. Confirm no secret literal appears in logs, events, or traces.

## Transient Capacity Regression

- Run `bun test src/runtime/provider-capacity-retry.test.ts` to verify exponential jitter, three-retry and elapsed budgets, Retry-After floor, and rejection of 400/auth/quota/free text.
- Run the focused Codex provider and credential-classifier tests: verify structured native errors survive terminal and RPC paths; sparse/summary item lists cannot authorize replay; a full list with only the unchanged original user input can.
- A dropped app-server connection MUST retain its nested cause in a redacted diagnostic while preserving the safe transport message and provider metadata. Failed optional `thread/read` evidence MUST log a redacted cause and MUST NOT authorize replay or replace the original capacity failure.
- Run the focused capacity host regressions: one capacity rejection then success; persistent capacity exhausts with session state intact; tools/output/input mutation fence retries; abort cancels waiting; queued successors retain order and authority.
- Run `src/channels/runtime-events.test.ts` with the isolated runtime preload: exhausted capacity projects one OVERLOADED safe error without raw provider diagnostics.

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/runtime/delivery-queue.test.ts` verifies authority release on restored retry expiry and cancellation during preparation.
- The same delivery-queue suite verifies live and restored report cohorts with and without queued human successors, retaining retry budget and excluding fresh reports.

## Empty Pool Hold

- `bun test src/runtime/credential-wait-dispatcher.test.ts`: an exhausted pool keeps the new message, tells the chat the outage and that the message waits (no label), and the waiter's own pool read resumes the held session after the credential's health is reset, without a restart.
- `bun test src/runtime/credential-wait.test.ts src/runtime/session-launcher-credential-hold.test.ts`: the hold resumes only with a usable credential, ends when nothing is held or another start owns the session, never holds automation turns, and schedules rechecks without sending chat notices. A failed reconciliation at the start of a recheck keeps the wait and schedules the next recheck (`keeps the wait and schedules the next recheck when reconciling the held inputs throws`).
- `src/runtime/credential-wait-dispatcher.test.ts` covers reservation contention, failed delivery, restart, action changes, recovery and isolation. `src/channels/runtime-events.test.ts` checks the failed terminal survives suppression. `src/runtime/session-trace.test.ts` checks normal answers, recovery and renewed failure.
- `bun test src/runtime/credential-unavailable.test.ts src/runtime/public-failure.test.ts`: the outage kind, since and next reset; chat text without labels.
- `bun test src/cli/commands/doctor.test.ts -t buildRuntimeCredentialPoolsCheck`: an empty provider pool fails `runtime.credential_pools` with labels, reasons and the first reset.

## Account window recovery

Run the focused credential-reset-time and session-trace files in the isolated runtime CI suites. Keep the credential-wait-dispatcher, session-dispatcher and capacity suites in the gate.

| Guard to remove in a disposable copy | Expected failure |
| --- | --- |
| Five-hour provider signature | Replayed SDK fixture enters transient capacity instead of quota, losing the 23:30 UTC decision |
| Recovery-only healthy requirement or agent/model/profile filtering | An unknown or unauthorized peer wins before the eligible slot exists |
| Active-window fence on late success or shared pressure | A second handle clears the original rejection |
| Switch compare-and-set or parent receipt | Concurrent claims or reopening SQLite produces another notice |
| Exact turn, owner or expiry match | An old turn, a different agent or an expired episode receives the hold |
| Frozen parent attention retry | Pending publication never reaches its consumer in thread-lifecycle.test |
| Provider reset provenance | A synthetic hourly recheck appears as a confirmed return time |
| Replay authority before restart | A started tool, modified input or event-only fence hides an uncertain failure |
| Cohort marker and successor retention | First input loses isolation or the second disappears |
| Reuse an incompatible credential binding | The root or child cold start with changed fingerprints loses bounded history or attempts resume |
| Bypass the idle check on ordinary after-response dispatch | The positive sibling rejection case keeps the idle handle or loses the original prompt |
| Ignore live ownership, managed slot, approval, activity, abort, pending IDs, crash, tool or background work | credential-wait-dispatcher observes shutdown, episode creation or loss of queued input in a protected case |
| Skip routing revalidation | An approval arriving during preflight no longer protects the live handle. A reset must also prevent retirement |
| Let an idle-gap timeout override a protected account handle | Running the delayed decision against the same queued session aborts the process or starts a replacement |
| Drop the model-specific weekly evidence | Generic rate-limit text with a rejected Opus or Sonnet weekly window loses its account scope |
| Clear the ordinary credential cooldown on a shared 429 | The synthetic minute loses its deadline and cannot recover on refresh at 60 seconds |
| Key the episode to the launch model | The turn after a model change loses its physical failure ID in session-trace |
| Omit launcher hold persistence | The real launcher leaves held false or loses the rejecting turn's provider reset |
| Publish on every start, or on internal, cron, sentinel, done or replaced handles | The launcher response count, target or generation differs |
| Omit success cleanup | The event loop retains the old generation and prevents an independent switch claim |
| Consume failed-turn attention before hold | The pending child publishes before its launcher decision |
| Reuse one generation across owners | A second model or agent replaces an existing claim or deadline |
| Treat synthetic throttle as an account window | A minute recheck permits retirement without a provider reset |
| Allow a later input to select the retained envelope | session-dispatcher observes the wrong destination, authority, barrier or text |

These are observable counterexamples, not a record of executed source mutations. The changed-fingerprint fixture does not isolate the compatible-key or parent-fork predicates. Replay fixtures exercise tool, mutation and uncertainty fences without isolating every interruption, supersession, trace-ID or empty-input predicate. Concurrent guards can also reject the same input.

Inspect the adapter's delivery receipt separately from provider attempts. For a held child verify a single parent notice, no generic terminal outcome per new message, and an independent claim after a successful recovery. Distinguish static mutation predictions from executed mutant runs.

- Run `bun test src/runtime/codex-profile-recovery.test.ts src/runtime/credential-wait.test.ts`. Verify one synthetic account check under concurrent requests, both orders of quota and refusal, stale evidence, backoff, expiry during verification and one resume.
- Verify a bindable slot skips all native reads, a changed revision waits 30 seconds from claim acquisition, and the clock advancing during an expiry notice cannot release an expired sibling.
- Exercise the default dispatcher with a synthetic Codex executable. Omit the upstream on a held request for a provider-specific profile and check one start. A healthy credential with a missing binding must leave the input held.
- Leave a synthetic reader busy past the eight-second deadline on POSIX. Check that the wrapper and reader both exit. Reject missing and null usage permission.
- Verify late limit pressure leaves a rejected profile blocked in `src/runtime/codex-profile-recovery.test.ts`. Reject symlinks, empty files and equal timestamps before any account read.
- Verify obsolete timers cannot check a replacement hold in `src/runtime/credential-wait.test.ts`, and a non-profile 401 still clears the old window in `src/runtime/credential-store.test.ts`.
- In `src/runtime/credential-refresh.test.ts`, compare generic failure and limit pressure writers at the reset boundary. Move each stored deadline forward independently and verify recovery waits for the last one.
- In `codex-profile-recovery.test.ts`, permute the 600 s and 60 s limits and a refusal. Require zero reads before 600 s and one at expiry. Insert a limit during a successful probe. Commit a refusal or a longer deadline from another SQLite connection before the generic reset takes the write lock and verify only explicit reset can clear the new state early.
- In `credential-wait-dispatcher.test.ts`, advance time during verification and notification. Count all expiry events and one successful notice per destination. Cover failed delivery, separate threads and chats, and automation.
- Change the synthetic login between successful verification and acquisition of the reset write lock. Verify the old result cannot recover the replacement. Its own successful check can recover after backoff.

### Native account protocol

With Codex CLI 0.179.0, run `codex app-server generate-json-schema --out "$OUT"` in a disposable directory. The generated `v2/GetAccountRateLimitsResponse.json` has SHA-256 `ac815e50a5ab09bf60a8821a080d46eca479ceb76cf25aaf404777cb2d946a3d`. Its top-level `properties.ordinaryUsageAllowed.type` is `["boolean", "null"]`. Require explicit true. This checks the protocol, not a live account. Recheck the field when changing supported versions. A different schema hash alone must not decide whether to restore a profile.
