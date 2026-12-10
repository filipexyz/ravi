# Runtime credentials agent-first CLI contract / RUNBOOK

## Debug Flow

1. Read the rules: `ravi specs get cli/runtime-credentials --mode rules --json`.
2. Reproduce the failing call with `--json` and read `error.code` first.
3. Exit `1` + `CREDENTIAL_NOT_FOUND`: read `error.suggestions` — live
   credential ids and labels similar to what was asked. Retry with one of
   them, or list with `ravi runtime credentials list --all --json`.
4. If an envelope ever contains a secret env var name, a secret value or an
   unredacted auth-profile path, that is a security regression against
   invariant 4 of the SPEC — fix before anything else ships.
5. Health confusion (credential exists but is skipped by selection): use
   `ravi runtime credentials status <id> --json` and
   `ravi runtime credentials select --provider <id> --json` to see the
   rejection reasons; `reset-health` or `refresh` recover state without
   destroying anything.

6. "When does this account come back?": `ravi runtime credentials usage <id> --json`
   (needs `mutate:runtime.credentials:usage`; the operator has it). Read
   `usage[].error.code` before any number:
   - `unsupported`: this credential cannot be read live (API key, or a Claude
     `setup-token` without the profile scope). The pool's own `resetAt`
     (`status <id>`) is the only source.
   - `provider_rate_limited`: the provider limits usage queries; wait
     `retryAfterMs`. Repeating the command inside that time returns the cached
     error without a call.
   - `unknown_shape`: the provider changed its answer (a field missing, of
     another type or out of range: the message names it); fix the reader, do
     not read it as "nothing used".
   - `timeout` / `provider_error`: retry later; a Codex child left running
     after a timeout is a bug (look for `codex app-server` without a parent).
   Otherwise `windows[].resetAt` is the reset time. `usageAllowed` is the
   backend's own answer for Codex (null = it did not say) and is derived from
   the windows for Claude (whose endpoint does not say).

## Validation

```bash
bun test src/cli/commands/runtime-credentials.test.ts
```

Live checks against the local CLI (read-only; use an isolated
`RAVI_STATE_DIR`):

```bash
ravi runtime credentials status rc-nope --json         # expect exit 1 + id/label suggestions
ravi runtime credentials list --fields id,label --json # expect compact items
ravi runtime credentials select --provider claude --json  # expect selection preview
# Account usage calls the provider: run it only against your own credentials.
ravi runtime credentials usage --json                  # expect one entry per credential, errors named
```
