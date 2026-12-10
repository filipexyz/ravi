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
- Shape: every provider field the output reads is validated BEFORE any
  snapshot is chosen, deduplicated or displayed, and before `usageAllowed` is
  decided. One field in a shape the reader does not know makes the whole
  credential `unknown_shape` (no windows, no credits, `usageAllowed` null).
  Absent or null optional fields stay null. The guards:
  - used percentage (Codex `usedPercent`, Claude `utilization`): finite number
    from 0 to 100 (0 and 100 are readings);
  - Codex window length: positive finite number; Codex reset time: positive
    epoch seconds whose milliseconds a Date can hold (at most 8.64e15 ms);
  - Claude reset time: ISO 8601 instant with an explicit offset (`Z` or
    `±hh:mm`), a real calendar day, hour at most 23, minute and second at most
    59; other strings a JavaScript parser accepts are not reset times;
  - Codex snapshots: the main one and EVERY per-limit bucket, including a
    bucket that repeats the main id and is not shown, are read in full
    (windows, credits, plan, limit-reached type, spend-control flag); windows,
    buckets and credits must be objects; credits need boolean `hasCredits` and
    `unlimited` (an empty `credits` object is not "no credits"); the balance is
    a decimal string;
  - provider strings that reach the output (limit id, plan, limit-reached
    type, account type) are short identifiers
    (`[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}`); the account e-mail is `local@domain`
    without spaces or line breaks; usage permission and spend-control flag are
    booleans.
  An answer with no window and no credit balance is `unknown_shape`. Only
  `five_hour`, `seven_day` and `seven_day_[a-z0-9_]{1,40}` count as Claude
  windows, looked up as own names (an inherited name such as `toString` is not
  a window); other keys are ignored. A Claude window with null utilization and
  null reset is one the account has not started and is skipped.
- Diagnostics: an `unknown_shape` message names the field by its role and
  position ("per-limit bucket 2: primary window used percent"), never by a key,
  id or text the provider chose. A Codex JSON-RPC error is reported with its
  code only; the provider's free text is not copied.
- Text output: a time that a Date cannot print shows `?`; one credential never
  stops the listing of the others.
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

