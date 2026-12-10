# Runtime credentials agent-first CLI contract / CHECKS

## Checks

- `runtime credentials status <unknown-id> --json` MUST exit 1 with the
  `CREDENTIAL_NOT_FOUND` envelope and up to three `suggestions` built from
  real credential ids and labels.
- `runtime credentials enable|disable|reset-health <unknown-id> --json` MUST
  exit 1 with `CREDENTIAL_NOT_FOUND` even though the store raises a plain
  `Error` for that case.
- `runtime credentials refresh <unknown-id> --json` MUST exit 1 with
  `CREDENTIAL_NOT_FOUND` on the async path too.
- Every error envelope and suggestion list in this domain MUST carry only
  credential ids and labels — secret env var names, secret values and
  unredacted auth-profile paths MUST NOT appear.
- `runtime credentials list --fields a,b,c --json` MUST return credential
  items containing only the requested fields.
- The declared unbraked mutations (`add`, `import`, `enable`, `disable`,
  `reset-health`, `refresh`) MUST keep immediate-write behavior; any future
  `remove` op MUST ship with the `--execute` write brake from its first
  release.
- The test suite `bun test src/cli/commands/runtime-credentials.test.ts`
  SHOULD pass after any change to this contract surface.

## Status response variants

- `bun test src/cli/commands/runtime-credentials.test.ts` validates empty/nonempty status listings and a selected credential with health; incomplete objects MUST fail.
- Generated TypeScript, Dart and Swift status responses MUST expose credential/health and listing fields as named properties, never degrade the whole result to an untyped JSON alias. `sdk client check`, `sdk dart check`, `sdk swift check` MUST show no drift.

## Account usage

- `bun test src/runtime/credential-live-status.test.ts` MUST pass. It covers:
  Codex JSON-RPC error, missing snapshot and empty snapshot as error states;
  Claude 200 with an empty object, renamed fields, non-numeric utilization or
  a non-object body as `unknown_shape`; a refused Codex `account/read` next
  to valid rate limits as `provider_error` with its code; every out-of-shape
  usage field as `unknown_shape` with no windows, no credits and null
  permission (percent below 0, above 100, NaN, infinite or not a number;
  window length or reset of the wrong type or sign; window, bucket or credits
  that are not objects; empty `credits`; credits without both flags;
  permission, limit-reached type or spend-control flag of the wrong type;
  missing utilization next to a valid or exhausted window; only an inherited
  name such as `toString`; only windows not started; array or null body);
  the JSON-RPC envelope through the real reader with a fake app-server (error
  object with code, error string, error null, error beside result, no result,
  non-integer code, undeclared key, a response to an id never sent) as
  `provider_error`, never a read; every key outside the Claude window allowlist
  (including `toString` and new `seven_day_*` names) as `unknown_shape`; a null
  per-limit bucket, a bucket key that is not an identifier, an e-mail with a
  control character, an account plan outside the protocol, undeclared keys at
  any level; years 0–99 kept; an oversized `Retry-After` as null with a valid
  answer; every per-limit bucket validated before dedup (a bucket repeating the main
  id with a window above 100, another bucket with empty credits, a
  deduplicated bucket with a broken flag); a Codex reset past what a Date can
  hold; Claude reset times that are free-form, a day that does not exist, hour
  24, minute 60, no offset or a date only; provider strings with spaces or line
  breaks (limit id, plan, account type, e-mail) and a non-decimal balance; no
  provider key, id or RPC text in any diagnostic (sentinel test);
  0 and 100 kept as readings; an account without a limit read from its
  credit flags; strict window allowlist; binding choice; disabled credential not
  probed; cache key per secret source; command deadline; and, with a fake
  `codex` on PATH, that a timeout or an early answer leaves no process of the
  app-server's group alive (SIGTERM, then SIGKILL when TERM is ignored).
- `bun test src/cli/commands/runtime-credentials.test.ts` MUST show that a
  `read:runtime.credentials:status` or `read:runtime.credentials:*` grant is
  denied on `usage`, that `mutate:runtime.credentials:usage` is allowed, that
  the legacy group grant `execute:group:runtime_credentials` (the spelling the
  gateway checks) reaches `usage` exactly as it reaches `refresh`, that an
  empty id is `INVALID_ARGUMENT` and never reads the pool, that the text output
  prints `?` for a time a Date cannot hold and keeps listing the next
  credentials, that
  `status` returns only `{credential, health}` or the listing, and that
  `usage` passes a 90 s probe budget, declares a 120 s gateway wait and
  answers at most 500 credentials with `truncated`.
- The reader tests MUST also cover: a refused `initialize` and a refused
  `account/read` reported with their JSON-RPC code; a provider-returned
  `unsupported` served from cache on the second read; `Retry-After` missing,
  empty or an HTTP date as null; redaction of bearer values, JWTs and long
  opaque tokens.
- Each guard above has a mutant that turns a test red (removing the group
  kill, the SIGKILL escalation, `detached`, the unknown-shape branches, the
  allowlist, each schema rule (strictness, ranges, tokens, enums, envelope),
  the account-error branch, the empty-id guard, the disabled check, the cache key, the deadline, the exit
  listener, the RPC error, or declaring `usage` as `read/low`).

