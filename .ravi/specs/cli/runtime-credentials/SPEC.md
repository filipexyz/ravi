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
are redacted at the source). The current surface has no destructive op; the only
braked op is `rename` (a dry run unless `--execute`); every mutation is declared below.

## Invariants

1. With `--json`, every failure on a migrated op MUST return the envelope
   `{success:false, op, error:{code, message, retryable, suggestedAction, suggestions?}}`.
2. Exit codes MUST follow the taxonomy: `0` success · `1` error (not-found) ·
   `2` usage error · `3` blocked by policy.
3. `status <id>`, `usage <id>`, `enable`, `disable`, `rename`, `reset-health` and `refresh <id>` on an
   unknown credential MUST exit 1 with `CREDENTIAL_NOT_FOUND` and up to 3
   `suggestions` built from credential ids and labels — even though the
   underlying store throws plain `Error`s for the same case.
4. Secret hygiene: envelopes and suggestions MUST carry credential ids and
   labels only; secret env var names, secret values and unredacted auth
   profile paths MUST NEVER appear in an envelope.
5. `runtime credentials list` MUST accept `--fields a,b,c` for compact JSON
   output; human output stays complete.
6. All mutations on the current surface stay unbraked, except `rename`, which
   is a dry run unless `--execute` is given. Every op MUST be listed in the
   write classification below. If a destructive `remove` op is
   ever added (it is already referenced by
   `.ravi/specs/runtime/providers/credential-fallback/SPEC.md`), it MUST ship
   with the `--execute` write brake from day one.

## Write classification (brake decision per op)

| op | class | brake |
|---|---|---|
| add | creates a managed pool entry (reversible via disable) | not braked (declared) |
| import | references an existing provider-native profile (reversible via disable) | not braked (declared) |
| enable / disable | reversible pair | not braked (declared) |
| rename | changes only the display label (reversible by renaming back); operators and scripts address credentials by label | braked: dry run without `--execute` (declared) |
| reset-health | recoverable health-state maintenance | not braked (declared) |
| refresh | health maintenance / provider hook recovery | not braked (declared) |
| usage | uses the stored credential against the provider's account endpoint; writes no pool state | not braked (declared); `mutate`/`high` so read grants never reach it |
| remove | DOES NOT EXIST on the current surface | future op MUST be born braked |
| exec | DOES NOT EXIST on the current surface | n/a |

## `rename`

`runtime credentials rename <id> <label> [--json] [--execute]` changes only the
`label` of one credential. It MUST NOT change the id, secret bindings, `fingerprint`,
`sessionCompatibilityKey`, status, health, priority, `updated_at` or allow/deny lists
(the stored `fingerprint` is frozen at creation and still encodes the original
label). Leaving `updated_at` alone matters: the pool reads the first 500 entries
ordered by priority and `updated_at`, so bumping it could move a credential in or out
of that page and change which credential is selected.

**Order rule (fail closed, no simulation).** The pool orders candidates by priority, active
attempts, request count, last success and then credential `id` (`compareRuntimeCredentialSelectionKeys`
in `credential-pool.ts`, the same function the selector sorts with); the label is not part of it. A
rename that changes the label is nevertheless REFUSED, with `RENAME_BLOCKED_ORDER` (exit 1) and a
message in Portuguese, if it would change the position of the credential among the credentials of the
same runtime provider and the same priority (enabled or disabled), computed with that real comparator
before and after the new label. The refusal names no other credential, id or signature and writes
nothing. The selector's sort and the SQL page read no label (proved by a test that flips the alphabetical
order inside a same-priority group and compares the selector's candidates with and without an agent scope),
so no selection changes. Today the comparator reads no label, so the rule never fires:
it is a tripwire that keeps the invariant if the comparator ever starts reading one. There is no clock, no
scope and no snapshot of the pool. A rename to the stored label is a no-op (`changed: false`) and is never refused, even when that stored label is a duplicate or over 80 characters (add/import accept both): the no-op is recognized before the label rules and the clash check, which only apply to an effective change. The ordering inputs (attempts in flight, request counters) are read once per credential and reused for both orders, so concurrent traffic can never make the preview or the rename look like a reorder. The
preview applies the same rule and writes nothing (on a database that has never held a credential it may
initialize the empty credentials schema).

**Label rules.** The label is trimmed, 1 to 80 UTF-16 code units, with no control, C1,
line/paragraph separator or bidi override/isolate characters, and MUST be unique among
credentials of the same runtime provider. That uniqueness and the length are preconditions of
`rename` only: `add`, `import` and provider setup do not enforce them. The character rule
applies everywhere a credential is created: `add`, `import` and provider setup refuse a
label with a C0/C1 control, soft hyphen, line/paragraph separator, bidi mark, override or
isolate, zero-width or invisible operator, BOM, Unicode tag character or lone surrogate with
`USAGE_ERROR` (exit 2) and write nothing. The rule reads the value as given, before any
trim or default: a control at the start or end is refused, not trimmed away, and a value made
only of controls never falls back to the default label; ordinary spaces are still trimmed.
`rename` applies the same raw check (repeating the stored label exactly stays a no-op).
Provider setup refuses it before the Claude token reaches the env file and before a device
login is read. One module, `src/runtime/credential-label.ts`, formats a label, or a line that embeds one,
for human output. Every point that prints a stored label (one created before this rule, or
not validated by the current call) uses it: the `status` header and `list`, the `warning=`,
`error=` and `select` refusal lines, `add`/`import`/`rename`/`select`/`usage` output,
`doctor`'s `runtime.credential_pools` details, the Slack owner Home, the turn's
no-credential failure and the secret-shape and provider-failure messages (source sweep and
per-family tests in `src/runtime/credential-label.test.ts`; CLI tests "prints a stored label
with control characters escaped on one line in status and list" and "keeps the warning and
error lines of a stored forged label on one line too"; ops-home "shows a credential label
with a line break on one line, escaped"). A message that interpolates a label validated by
the same call (the rename conflict message, the rename notice's setup command) does not need
it: that label already passed the character rule. The contract is: no label puts a line
break, a control character or a forged line into human output; in the points above each
unsafe character is shown as `\uXXXX` (`\u{XXXXX}` above U+FFFF), edges included, and
`--json` keeps the stored value. A label shown in its own field (the `status` header, `list`,
`select`, `doctor`, the turn failure, the Slack owner Home) also has each run of two or more
spaces of the listed class (U+0020, U+00A0, U+1680, U+2000–U+200A, U+202F, U+205F, U+3000,
U+3164) shown as one ASCII space ("label field: the listed Unicode spaces" in the label
test). Not part of this contract: the spacing of a label embedded in a message or a stored
diagnostic (`error=`, the rename conflict message keep it as given), the copyable
provider-setup command of a rename notice (it carries the new label exactly, shell-quoted,
as described below), other blank-looking characters outside the listed class, the
distinction between an escaped character and the same `\uXXXX` text typed literally in a
label, and how a terminal wraps a long line. A credential stored before this rule keeps its
label and is shown escaped, never refused (rename it to clean it). Labels are public text: do
not put secrets in them.

**Identifier fields.** The runtime provider, upstream provider and auth method of a credential
follow one grammar: a lowercase letter or digit, then up to 63 lowercase letters, digits, `.`, `_`
or `-` (`isRuntimeCredentialIdentifier` in `src/runtime/credential-label.ts`). The store refuses a
value outside it on create (`RuntimeCredentialIdentifierError`). `runtime credentials add` checks
`--provider`, `--upstream` and `--auth-method`, and `import` checks `--provider`, whenever the option is
given (an empty or blank value is refused, not treated as omitted), as given before any
trim, and answers `USAGE_ERROR` (exit 2) with the field name in `error.field` of the JSON envelope
(`runtimeProvider`, `upstreamProvider` or `authMethod`), writing nothing; the refusal never
echoes the value. A value stored before this rule is shown in the `provider=`, `upstream=` and
`auth=` fields of `runtime credentials status` and `list` and the `doctor` credential-pool lines through `displayRuntimeCredentialIdentifier`: a value inside the
grammar is printed as is; otherwise controls, whitespace (the listed space class included) and `=`
are written as `\uXXXX`, so the field stays one token. `--json` keeps the stored value. Not part of
this contract: any other message that interpolates one of these fields (provider registry, model
broker, secret-shape and pool-refusal texts).

**Provider setup.** The setup commands (`runtime providers claude configure`,
`runtime providers codex login complete`, `runtime providers grok login complete`)
look a credential up by the whole key (runtime provider + label + auth method + auth
profile or source), applied in SQL before the page limit, so a credential is found
however many homonyms or higher-priority entries precede it. After a rename,
reconfiguring with the old label creates a second credential (an API key one gets a
secret of its own: the runtime secret store derives it from the credential id, so the
renamed credential keeps its key), so a rename of a
`claude`, `codex` or `grok` credential MUST return a `notices` entry with the exact
setup command and the new label quoted for a POSIX shell (single quotes, a single quote
written as `'\''`), byte for byte: `claude configure --stdin --label '<label>'`, and
`codex|grok login complete <login-id> --label '<label>'`. Only those three provider ids
have an entry (own keys; an id such as `constructor` never does).

Without `--execute` it prints the before and after and writes nothing; the result
always carries `executed`, `rename {credentialId, runtimeProvider, previousLabel,
label, changed}`, `notices` and the redacted credential. A clash fails with
`CREDENTIAL_LABEL_CONFLICT` (exit 1) and an invalid label with `USAGE_ERROR` (exit 2);
neither writes. It uses the existing `mutate:runtime.credentials` access class (new
action name, no new capability group). Unknown credential ids still use the common
`CREDENTIAL_NOT_FOUND` envelope with its id/label suggestions (see the invariants).

## Official error cases

| case | code | exit |
|---|---|---|
| credential not found (status / usage / enable / disable / rename / reset-health / refresh) | `CREDENTIAL_NOT_FOUND` + id/label suggestions | 1 |
| invalid flag/arg (once the domain is registered in the usage-contract list) | `USAGE_ERROR` + acceptedFlags | 2 |
| rename: invalid label (empty, over 80, control or bidi characters) | `USAGE_ERROR` | 2 |
| add / import / provider setup: label with a control, separator, bidi or zero-width character | `USAGE_ERROR` | 2 |
| add: `--provider`, `--upstream` or `--auth-method`, import: `--provider`, given and outside the identifier grammar (empty or blank included) | `USAGE_ERROR` (`error.field`) | 2 |
| rename: label already used in the same runtime provider | `CREDENTIAL_LABEL_CONFLICT` | 1 |
| rename: the new label would change the credential's position among those of the same provider and priority | `RENAME_BLOCKED_ORDER` | 1 |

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

`ravi runtime credentials usage [id]` asks the provider, on demand, how much of
each usage window of a credential is spent and when it resets, and whether use
is allowed. `status` stays a read of the pool and never calls a provider.

- Providers read today: Claude subscription (OAuth) tokens bound to an
  environment variable, through the provider's fixed usage endpoint. Every
  other credential answers `unsupported` without any call. Codex answers
  `unsupported` with the message "a leitura de uso do Codex ainda não está
  disponível": its reader (JSON-RPC to a local `codex app-server`) was removed
  in #1404 after review rounds kept finding correlation and envelope defects;
  the direction to bring it back is in the backlog. The output fields
  `account`, `plan` and `credits` stay in the contract and are null for every
  credential read today. `windowMinutes` is the nominal length of the window
  named in the answer (300 for `five_hour`, 10 080 for the `seven_day*`
  windows), from a table in the reader, not a value the provider sends.
- Access: `usage` is declared `mutate runtime.credentials usage`, risk `high`,
  because it uses the stored credential against the provider's account
  endpoint. A grant for `status`, or `read:runtime.credentials:*`, MUST NOT
  reach it. The operator holds it; no agent or contact receives it by default
  and this command adds no grant. The legacy group grant
  `execute:group:runtime_credentials` (the gateway joins the group segments
  with `_`; a grant spelled with a dot does not match) also reaches it, as it
  already reaches every mutation of the group (`add`, `import`, `refresh`):
  whoever holds it gains no new power.
- Effects: it MUST NOT start a turn, spend model quota or write the pool.
- Not on the turn dispatch path: the command is the only caller.
- Every credential in the answer carries `error` or a read. A failed read, an
  answer whose shape the reader does not know (`unknown_shape`), or a
  credential that was not read MUST NOT come back as zero usage or as allowed.
- Shape: the 200 answer is parsed ONCE against a strict schema (an allowlist:
  an undeclared key, a missing required key, a wrong type or a value out of
  range fails the whole answer) BEFORE any field is read; the mapper reads only
  the parsed object. An answer that does not match is `unknown_shape` with no
  windows and `usageAllowed` null. The answer is an object whose only keys are
  the windows Claude Code itself knows (`five_hour`, `seven_day`,
  `seven_day_oauth_apps`, `seven_day_opus`, `seven_day_sonnet`,
  `seven_day_overage_included`, `seven_day_omelette`, `seven_day_cowork`) plus
  `extra_usage` (any JSON, never read). A window is `{utilization: 0–100 |
  null, resets_at?: ISO 8601 instant with explicit offset and a real calendar
  day | null}` (`resets_at` may be absent, read as null), nothing else; null utilization only with a null reset (a window
  not started, then skipped). Before the schema runs, an own `__proto__` key
  in any object down to depth 32 (the root is depth 0) fails the answer (the
  schema library drops that key silently), and so does any object deeper than
  32: what the guard cannot inspect is refused, never trusted.
  An answer with no started window is `unknown_shape`. A new key in the
  provider's answer makes `usage` answer `unknown_shape` until the schema is
  updated: a safe failure, never a guessed reading.
- A 403 is read through its own schema, only for
  `error.details.error_code`, after the same reserved-key and depth guard;
  `oauth_scope_insufficient` is `unsupported` (inference-only token), anything
  else `provider_auth_rejected`.
- Transport: the token is sent in one request to the fixed usage URL and
  nowhere else. A redirect is never followed (`redirect: "manual"`): a 3xx is
  `provider_error`, not retryable, with a Portuguese message saying the read
  did not follow it.
- Diagnostics: an `unknown_shape` message names where the answer left its
  schema by declared field names and positions only; a provider key shows as
  `*`.
- An empty id (`""` or blank) is `INVALID_ARGUMENT`; it never reads the whole
  pool. Omitting the id reads every credential.
- `usageAllowed` is DERIVED from the windows of a read answer (Claude's
  endpoint does not say): `false` when one is at 100 %, `true` otherwise. Any
  error, `unknown_shape` included, has `usageAllowed` null. A derived `true`
  does not rule out another block (e.g. an inference 429).
- `retryAfterMs` is null when the provider sends no usable `Retry-After`
  (missing, empty, an HTTP date, a negative, signed or decimal number, or
  seconds whose milliseconds are not a safe integer); only plain digits are
  read. It never reads as "retry now".
- Error codes: `unsupported` (no reader for this provider or credential kind,
  e.g. Codex, API keys and inference-only Claude tokens), `disabled` (not
  probed), `secret_unavailable` (the bound env var is unset in the daemon),
  `provider_rate_limited` (with `retryAfterMs`), `provider_auth_rejected`,
  `provider_error` (another non-200 status, or a call that threw), `unknown_shape`,
  `timeout` (the 15 s probe timer or the fetch's own timer ran out, before the
  headers or while the body was read).
  `retryable` is true for `timeout`, `provider_rate_limited` and a
  `provider_error` with a 5xx status or a thrown call, false for a 4xx
  `provider_error` and the other codes.
- Cost bounds: 15 s per credential; at most 4 at a time; the whole call stops
  probing after 90 s and answers the rest as `timeout` without a call; the
  gateway waits 120 s. At most 500 credentials per call (`truncated` when the
  pool has more). Answers are cached 60 s per credential and secret source,
  including errors the provider returned (e.g. an inference-only token's
  `unsupported`); a provider rate limit is cached until its retry-after (at
  most 1 h). Errors decided before any provider call (`disabled`, no reader,
  API-key shape, unset variable) are not cached.
- Text output: a time that a Date cannot print shows `?`, and a time is cut at
  the minute whatever the width of the year; one credential never stops the
  listing of the others.
- Secrets: the token is sent only to the provider's usage URL (no redirect is
  followed); error text is redacted (provider keys, bearer values, JWTs and
  long opaque tokens).
- Order of answers: a disabled credential is `disabled`; once the call's 90 s
  budget is spent, every remaining enabled credential (Codex included) is
  `timeout` without a call; otherwise Codex is `unsupported` and Claude is
  read.


