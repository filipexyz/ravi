---
id: cli/runtime-credentials
title: "Runtime credentials agent-first CLI contract"
kind: capability
domain: cli
capabilities:
  - runtime-credentials
tags:
  - cli
  - runtime-credentials
  - agent-first
  - error-envelope
  - exit-taxonomy
  - secret-hygiene
applies_to:
  - src/cli/commands/runtime-credentials.ts
  - src/cli/agent-contract.ts
  - src/runtime/credential-live-status.ts
owners:
  - ravi-dev
status: active
normative: true
---
# Runtime credentials agent-first CLI contract

## Intent

Make `ravi runtime credentials` reliable for agent consumers under the
agent-first contract defined by `cli`: typed error envelopes, the 0/1/2/3
exit taxonomy and compact discovery. The surface manages provider credential
POOLS (metadata, health, selection) — never secret values: the store only
exposes redacted serializations (`secretRef`, env names and auth-profile paths
are redacted at the source). The current surface has no destructive op, so no
new brake was introduced; every mutation is declared below.

## Invariants

1. With `--json`, every failure on a migrated op MUST return the envelope
   `{success:false, op, error:{code, message, retryable, suggestedAction, suggestions?}}`.
2. Exit codes MUST follow the taxonomy: `0` success · `1` error (not-found) ·
   `2` usage error · `3` blocked by policy.
3. `status <id>`, `usage <id>`, `enable`, `disable`, `reset-health` and `refresh <id>` on an
   unknown credential MUST exit 1 with `CREDENTIAL_NOT_FOUND` and up to 3
   `suggestions` built from credential ids and labels — even though the
   underlying store throws plain `Error`s for the same case.
4. Secret hygiene: envelopes and suggestions MUST carry credential ids and
   labels only; secret env var names, secret values and unredacted auth
   profile paths MUST NEVER appear in an envelope.
5. `runtime credentials list` MUST accept `--fields a,b,c` for compact JSON
   output; human output stays complete.
6. All mutations on the current surface stay unbraked and MUST be listed as
   declared in the write classification below. If a destructive `remove` op is
   ever added (it is already referenced by
   `.ravi/specs/runtime/providers/credential-fallback/SPEC.md`), it MUST ship
   with the `--execute` write brake from day one.

## Write classification (brake decision per op)

| op | class | brake |
|---|---|---|
| add | creates a managed pool entry (reversible via disable) | not braked (declared) |
| import | references an existing provider-native profile (reversible via disable) | not braked (declared) |
| enable / disable | reversible pair | not braked (declared) |
| reset-health | recoverable health-state maintenance | not braked (declared) |
| refresh | health maintenance / provider hook recovery | not braked (declared) |
| usage | uses the stored credential against the provider's account endpoint; writes no pool state (the Codex app-server may refresh its own login token in the profile) | not braked (declared); `mutate`/`high` so read grants never reach it |
| remove | DOES NOT EXIST on the current surface | future op MUST be born braked |
| exec | DOES NOT EXIST on the current surface | n/a |

## Official error cases

| case | code | exit |
|---|---|---|
| credential not found (status / usage / enable / disable / reset-health / refresh) | `CREDENTIAL_NOT_FOUND` + id/label suggestions | 1 |
| invalid flag/arg (once the domain is registered in the usage-contract list) | `USAGE_ERROR` + acceptedFlags | 2 |

## Internal consumers

The daemon selects and refreshes credentials through the service layer
(`credential-pool.ts`, `credential-refresh.ts`), not through the CLI, so the
contract changes affect operator/agent CLI calls only. No skill currently
teaches this surface.

## Validation

- `bun test src/cli/commands/runtime-credentials.test.ts` green (contract block
  included), no new failures vs the `dev` baseline.
- Live checks (isolated `RAVI_STATE_DIR`): `runtime credentials status rc-nope
  --json` → `CREDENTIAL_NOT_FOUND`, exit 1, no secret env names in the
  envelope; `runtime credentials list --json --fields id,label` narrows items.

## Known Failure Modes

- Parser-level usage errors use the global exit-2 `USAGE_ERROR` envelope with
  `acceptedFlags`.
- The store throws plain `Error("Runtime credential not found: ...")`; mapping
  by message pattern is intentional — wrapping only `getRuntimeCredential`
  would miss the enable/disable/reset-health/refresh paths.
- `runtime-credentials.test.ts` must mock `../context.js` with `hasContext`
  returning true, or the contract helpers call `process.exit` in tests.

## Optional status id

`runtime credentials status` without an id MUST validate as the pool listing
(`credentials`, `providerHealth`, pagination and total). With an id it MUST
validate as `{credential, health}`. The command return schema and generated
clients MUST express both variants. `reset-health` remains a single credential
response. Neither status variant mutates credentials or exposes secrets.

## Account usage (`usage`)

`ravi runtime credentials usage [id]` asks each provider for the account behind
a credential: masked account e-mail, plan, every usage window with the percent
used and the reset time, credit balance and whether the provider currently
allows ordinary use. `status` stays a read of the pool and never calls a
provider.

- Access: `usage` is declared `mutate runtime.credentials usage`, risk `high`,
  because it uses the stored credential against the provider's account
  endpoint (an HTTP call with the Claude token, or a short-lived
  `codex app-server` with the Codex login profile). A grant for `status`, or
  `read:runtime.credentials:*`, MUST NOT reach it. The operator holds it; no
  agent or contact receives it by default and this command adds no grant. The
  legacy group grant `execute:group:runtime_credentials` (the gateway joins the
  group segments with `_`; a grant spelled with a dot does not match) also reaches it, as
  it already reaches every mutation of the group (`add`, `import`,
  `refresh`): whoever holds it gains no new power.
- Effects: it MUST NOT start a turn, spend model quota or write the pool.
  The Codex app-server may refresh its own login token in the profile it
  reads, the same as any Codex run with that profile.
- Not on the turn dispatch path: the command is the only caller.
- Every credential in the answer carries `error` or a read. A failed read, an
  answer whose shape the reader does not know (`unknown_shape`), or a
  credential that was not read MUST NOT come back as zero usage or as allowed.
  A refused Codex account read (`account/read` JSON-RPC error) is a
  `provider_error` with its code even when the rate limits came back.
- Shape: each provider answer is parsed ONCE against a strict schema (an
  allowlist: an undeclared key, a missing required key, a wrong type or a value
  out of range fails the whole answer) BEFORE any field is read. The mappers
  read only the parsed object. An answer that does not match is
  `unknown_shape` with no windows, no credits and `usageAllowed` null. There is
  no second, per-field validation path. The schemas live in
  `src/runtime/credential-live-status.ts`:
  - Codex: the app-server protocol v2 as generated by
    `codex app-server generate-ts` (codex-cli 0.174.0): `GetAccountResponse`,
    `GetAccountRateLimitsResponse`, `RateLimitSnapshot`, `RateLimitWindow`,
    `CreditsSnapshot`, `SpendControlLimitSnapshot`, `Account`, `PlanType` and
    `RateLimitReachedType` (enums as in the protocol). Narrowed where the value
    reaches the output: used percent 0–100; window length positive; reset
    positive epoch seconds whose milliseconds a Date can hold; limit ids and
    per-limit bucket keys short identifiers (`[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}`);
    a bucket value is a snapshot object, never null; credit balance a decimal
    string; account e-mail `local@domain` without spaces or control characters.
    Fields never read (reset credits, the backend banner) are declared as any
    JSON. A newer app-server that adds a field answers `unknown_shape` until the
    schema is updated: a safe failure, never a guessed reading.
  - Claude (undocumented endpoint): an object whose only keys are the windows
    Claude Code itself knows (`five_hour`, `seven_day`, `seven_day_oauth_apps`,
    `seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`,
    `seven_day_omelette`, `seven_day_cowork`) plus `extra_usage` (any JSON,
    never read). A window is `{utilization: 0–100 | null, resets_at: ISO 8601
    instant with explicit offset and a real calendar day | null}`, nothing
    else; null utilization only with a null reset (a window not started, then
    skipped). Any other key makes the answer `unknown_shape`.
  An answer with no window and no credit balance is `unknown_shape`.
- JSON-RPC envelope (Codex): every response is validated before its result is
  read: exactly `{id, result}` or `{id, error: {code: integer, message?,
  data?}}` (optional `jsonrpc: "2.0"`). An `error` that is a string or null, an
  `error` beside a `result`, no `result`, a non-integer code or an undeclared
  key is a malformed response; a response to an id the reader did not send
  ends the read. Both are `provider_error`, never "no error". A refused call is
  `provider_error` with its code.
- An empty id (`""` or blank) is `INVALID_ARGUMENT`; it never reads the whole
  pool. Omitting the id reads every credential.
- `usageAllowed` source: for Codex it is the backend's own
  `ordinaryUsageAllowed` (null when it does not say; never inferred). Claude's
  endpoint has no such field, so for Claude it is DERIVED from the windows:
  `false` when one is at 100 %, `true` otherwise (every window was read, or the
  answer is `unknown_shape`).
  A derived `true` does not rule out another block (e.g. an inference 429).
- `retryAfterMs` is null when the provider sends no usable `Retry-After`
  (missing, empty or an HTTP date); it never reads as "retry now".
- Error codes: `unsupported` (no reader for this provider or credential kind,
  e.g. API keys and inference-only Claude tokens), `disabled` (not probed),
  `secret_unavailable` (the bound env var is unset in the daemon),
  `provider_rate_limited` (with `retryAfterMs`), `provider_auth_rejected`,
  `provider_error` (non-200, JSON-RPC error with its code, child exited),
  `unknown_shape`, `timeout`. `retryable` says whether trying later can help.
- Cost bounds: 15 s per credential; at most 4 at a time; the whole call stops
  probing after 90 s and answers the rest as `timeout` without a call; the
  gateway waits 120 s. At most 500 credentials per call (`truncated` when the
  pool has more). Answers are cached 60 s per credential and secret source,
  including errors the provider returned (e.g. an inference-only token's
  `unsupported`); a provider rate limit is cached until its retry-after (at
  most 1 h). Errors decided before any provider call (`disabled`, no reader,
  API-key shape, unset variable) are not cached.
- A probe that ends, early or by timeout, MUST stop the `codex app-server` it
  started: the child runs in its own process group, which gets SIGTERM and,
  2 s later, SIGKILL. No orphan may outlive the command.
- Secrets: the token is sent only to the provider's account endpoint; the
  Codex child receives only `CODEX_HOME`, `PATH` and `HOME`; e-mails are
  masked (first two characters and the domain); error text is redacted
  (provider keys, bearer values, JWTs and long opaque tokens).

