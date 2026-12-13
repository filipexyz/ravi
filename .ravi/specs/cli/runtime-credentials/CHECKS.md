# Runtime credentials agent-first CLI contract / CHECKS

## Checks

- `runtime credentials status <unknown-id> --json` MUST exit 1 with the
  `CREDENTIAL_NOT_FOUND` envelope and up to three `suggestions` built from
  real credential ids and labels.
- `runtime credentials enable|disable|reset-health <unknown-id> --json` and `runtime credentials rename missing novo --json` MUST
  exit 1 with `CREDENTIAL_NOT_FOUND` even though the store raises a plain
  `Error` for that case.
- `runtime credentials refresh <unknown-id> --json` MUST exit 1 with
  `CREDENTIAL_NOT_FOUND` on the async path too.
- Every error envelope and suggestion list in this domain MUST carry only
  credential ids and labels — secret env var names, secret values and
  unredacted auth-profile paths MUST NOT appear.
- `runtime credentials list --fields a,b,c --json` MUST return credential
  items containing only the requested fields.
- `runtime credentials rename <id> <label>` MUST write nothing without `--execute`; with it, only `label` changes (id, fingerprint, `sessionCompatibilityKey`, status, health, priority and `updated_at` stay identical), a rename MUST be refused with `RENAME_BLOCKED_ORDER` (message in Portuguese, naming no other credential) if it would change the credential's position among those of the same runtime provider and priority under the pool's own comparator (a tripwire: today the comparator reads no label, so it never fires; a rename inside a 501-entry same-priority group MUST be accepted and leave the candidate order and `updated_at` unchanged), a label already used in the same runtime provider or an invalid one (empty, over 80 characters, control or bidi characters) MUST fail without writing, and no secret value may appear in the result. A clash exits 1 with `CREDENTIAL_LABEL_CONFLICT`, an invalid label exits 2 with `USAGE_ERROR`, a label that spells the not-found phrase is never reported as `CREDENTIAL_NOT_FOUND`, and renaming a `claude`, `codex` or `grok` credential MUST return a `notices` entry with the provider setup command (with `<login-id>` for codex and grok and `--stdin` for claude) and the new label shell-quoted byte for byte, while a provider id outside those three never gets one; provider setup MUST find a credential by the whole key (provider, label, auth method, profile or source) even when 500 higher-priority homonyms with another profile precede it.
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
  every Codex credential (login profile or API key) within the call's budget
  answered `unsupported` with the Portuguese message and no call; Claude 200 bodies outside the
  strict schema as `unknown_shape` with no windows and null permission (empty
  object, renamed fields, non-numeric, negative, above 100, NaN or infinite
  utilization, a window that is not an object, every key outside the window
  allowlist including `toString` and new `seven_day_*` names, an undeclared key
  in a window, an own `__proto__` key at the top, in a window or inside
  `extra_usage`, null utilization with a reset, only windows not started,
  array or null body); Claude reset times that are free-form, a day that does
  not exist, hour 24, minute 60, no offset or a date only, and years 0–99 kept;
  0 and 100 kept as readings; an oversized `Retry-After` as null with a valid
  answer; a 403 whose body carries an own `__proto__` key not taken as the
  inference-only answer; no provider key in any diagnostic; binding choice;
  disabled credential not probed; cache key per secret source; command
  deadline; the fetch's own timeout (`TimeoutError` or `AbortError`) as
  `timeout`, also when it runs out while the body of a 200 or a 403 is read
  (local server that sends headers and stalls the body); 5xx `provider_error` retryable and 4xx not; a provider rate limit
  cached until retry-after with the one-hour cap (still cached just under one
  hour, asked again just over); at most four reads in flight across nine
  credentials; `Retry-After` negative, signed or decimal as null; the real
  transport against a local server: 301, 302, 303, 307 and 308 answered as a
  not-retryable `provider_error` and the redirect target never receives a
  request (so never the token), and a 200 and a 429 read with the bearer and
  beta headers sent; an answer nested to depth 32 read and one nested to
  depth 33 refused, in the 200 (`unknown_shape`) and in the 403 (not taken as
  inference-only); each of the eight known windows read with its own length.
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
- The reader tests MUST also cover: a provider-returned `unsupported` served
  from cache on the second read; `Retry-After` missing, empty or an HTTP date
  as null; redaction of bearer values, JWTs and long opaque tokens.
- Each guard above has a mutant that turns a test red (each schema rule:
  strictness of the body and of a window, percent range, ISO reset, the
  null-utilization rule, the reserved-key guard; the Codex `unsupported`
  branch; the empty-id guard; the disabled check; the cache key; the deadline;
  declaring `usage` as `read/low`).
- `runtime credentials add`, `import` and provider setup (`claude configure`, `codex|grok login complete`) MUST refuse a label with a control, separator, bidi, zero-width or invisible character, Unicode tag or lone surrogate with `USAGE_ERROR` (exit 2) and write nothing, checking the value as given before any trim or default (a control at an edge, or a value made only of controls, is refused; `rename` likewise); Claude configure MUST refuse it before the token is written to the env file and `login complete` before the login is read (USAGE_ERROR, not LOGIN_NOT_READY, on a pending login). Every point that prints a stored label (created before this rule or not validated by the current call) MUST go through `displayRuntimeCredentialLabel`/`displayRuntimeCredentialText`: `runtime credentials` output including `warning=`/`error=` and `select` refusal reasons, `doctor` credential pools, the Slack owner Home, the turn's no-credential failure, the secret-shape and provider-failure messages; a message that interpolates a label validated by the same call (rename conflict, rename notice command) need not. No label may put a line break, a control character or a forged line into human output (unsafe characters, edges included, shown as `\uXXXX`, `\u{XXXXX}` above U+FFFF); a label in its own field also shows each run of two or more spaces of the listed class (U+0020, U+00A0, U+1680, U+2000–U+200A, U+202F, U+205F, U+3000, U+3164) as one ASCII space; `--json` keeps the stored value. The spacing of a label embedded in a message or stored diagnostic, the copyable setup command of a rename notice, blank-looking characters outside the class, literal `\uXXXX` text in a label and terminal wrapping are not part of this check. Proved by `src/runtime/credential-label.test.ts` (escapes, the listed-space table, one logical line per message family, edge characters kept in diagnostics, and a source sweep of the printing files), the CLI tests "refuses a label with a line break or control character on add, writing nothing", "refuses a label with a control character on import with USAGE_ERROR, writing nothing", "prints a stored label with control characters escaped on one line in status and list", "keeps the warning and error lines of a stored forged label on one line too", the store tests "refuses a control, separator or bidi character on create, and writes nothing", "refuses it through provider setup too", "checks the raw value, so a control at an edge is refused instead of trimmed away" and "displays every unsafe character as the escape of that exact code point", and ops-home "shows a credential label with a line break on one line, escaped", and the providers tests "refuses a Claude --label with a line break before writing the token to the env file" and "starts, authorizes, and completes a Codex device login" (bad label before LOGIN_NOT_READY).
- The store MUST refuse on create a runtime provider, upstream provider or auth method outside the identifier grammar (lowercase letter or digit first, then up to 63 of lowercase letters, digits, `.`, `_`, `-`); `runtime credentials add` (`--provider`, `--upstream`, `--auth-method`) and `import` (`--provider`) MUST refuse such a value whenever the option is given (empty or blank included), as given before any trim, with `USAGE_ERROR` (exit 2) and the field name in `error.field` of the JSON envelope, write nothing and not echo the value; the store MUST also refuse an empty or blank value of any of the three fields. A stored value outside the grammar MUST print as one token (controls, whitespace and `=` as `\uXXXX`) in the `provider=`/`upstream=`/`auth=` fields of `status` and `list` and the `doctor` credential-pool lines; `--json` keeps the stored value; other messages that interpolate these fields are not part of this check. Proved by `src/runtime/credential-label.test.ts` "credential identifier fields (provider, upstream, auth method)" (accepted values, refused values, one-token display, and the doctor pool details, healthy-pool summary and ended-usage-window summary) and the CLI tests "refuses --provider, --upstream and --auth-method outside the identifier grammar on add, writing nothing", "accepts add with --upstream and --auth-method omitted", "refuses an import --provider outside the grammar, edges and blanks included, writing nothing", "refuses a forged, empty or blank identifier at the store, so no caller can insert it" and "prints stored legacy provider, upstream and auth method as one token in status and list".
