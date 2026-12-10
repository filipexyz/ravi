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
3. `status <id>`, `enable`, `disable`, `rename`, `reset-health` and `refresh <id>` on an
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

**Pool selection.** Inside the same transaction, `rename` computes the pool selection
(with the pool's own `selectRuntimeCredential`, for the unscoped request and for each
upstream provider of the credential's runtime provider) before and after the write. If
the ordered candidates differ, the rename is rolled back and refused with
`RENAME_WOULD_CHANGE_POOL_SELECTION` (exit 1). Otherwise the result carries
`selection {checked, unchanged, requests}` and the human output says "Pool selection:
unchanged (verified)". The preview runs the same check inside a transaction that is
always rolled back, so it writes nothing (on a database that has never held a
credential it may initialize the empty credentials schema).

**Label rules.** The label is trimmed, 1 to 80 UTF-16 code units, with no control, C1,
line/paragraph separator or bidi override/isolate characters, and MUST be unique among
credentials of the same runtime provider. That uniqueness is a precondition of `rename`
only: `add`, `import` and provider setup do not enforce it. Labels are public text:
do not put secrets in them.

**Provider setup.** The setup commands (`runtime providers claude configure`,
`runtime providers codex login complete`, `runtime providers grok login complete`)
look a credential up by label (plus auth method and profile or source), in SQL across
all pages. After a rename, reconfiguring with the old label creates a second
credential, so a rename of a `claude`, `codex` or `grok` credential MUST return a
`notices` entry with the exact setup command and the new label quoted for a POSIX shell
(single quotes, a single quote written as `'\''`), byte for byte.

Without `--execute` it prints the before and after and writes nothing; the result
always carries `executed`, `rename {credentialId, runtimeProvider, previousLabel,
label, changed}`, `selection`, `notices` and the redacted credential. Renaming to the
current label is a no-op (`changed: false`). A clash fails with
`CREDENTIAL_LABEL_CONFLICT` (exit 1) and an invalid label with `USAGE_ERROR` (exit 2);
neither writes. It uses the existing `mutate:runtime.credentials` access class (new
action name, no new capability group).

## Official error cases

| case | code | exit |
|---|---|---|
| credential not found (status / enable / disable / rename / reset-health / refresh) | `CREDENTIAL_NOT_FOUND` + id/label suggestions | 1 |
| invalid flag/arg (once the domain is registered in the usage-contract list) | `USAGE_ERROR` + acceptedFlags | 2 |
| rename: invalid label (empty, over 80, control or bidi characters) | `USAGE_ERROR` | 2 |
| rename: label already used in the same runtime provider | `CREDENTIAL_LABEL_CONFLICT` | 1 |
| rename: the new label would change the pool selection | `RENAME_WOULD_CHANGE_POOL_SELECTION` | 1 |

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
