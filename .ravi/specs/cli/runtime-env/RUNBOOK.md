# Runtime env agent-first CLI contract / RUNBOOK

## Debug Flow

1. `ravi runtime env get CLAUDE_CODE_OAUTH_TOKEN --json` — expect
   `present` / `redacted`, never the token.
2. Unknown key → `ENV_KEY_NOT_ALLOWED` plus `allowedKeys`.
3. After a successful `set` or `unset`, inspect `warnings`. A newer env file
   leaves live processes stale even when disk and running versions are equal.
   Reconcile the named processes explicitly: `ravi daemon restart -m
   "reload runtime environment"`, then `ravi channels restart` when reported.
   `daemonReloadRequired` refers to the write, not proof that siblings reloaded.
4. If an envelope ever contains a token, rctx, or secret value, treat that
   as a security regression.

## Known limit: interrupted write (`ENV_FILE_BUSY`)

`ENV_FILE_BUSY` persists only while `~/.ravi/.env.lock` exists. Either a write
is running (wait and retry) or a write was interrupted (Ctrl-C, power loss,
killed process) and left the lock behind, possibly with a
`~/.ravi/.env.<id>.tmp` (mode 0600, may contain secrets). By spec Ravi removes
nothing and prints no command: a live writer and a dead one look the same from
outside.

Recovery is manual maintenance, in a maintenance window:

1. Stop every writer: no open `ravi` command and the daemon not receiving
   credentials. Keep the tree stable (no directory replaced meanwhile).
2. Inspect `~/.ravi/` by hand. Remove the lock only if it is a regular file
   you are sure no writer holds. Inspect any `.env.<id>.tmp`: it may hold a
   secret; delete it once you are sure it is a leftover.
3. Repeat the original command.

An explicit maintenance command is backlog, not part of this contract.

## Validation

```bash
bun test src/runtime/ravi-env-file.test.ts src/cli/commands/runtime-env.test.ts
```

## Hub

`POST /api/v1/runtime/env/set` with Bearer `rctx_*` and body
`{ "key":"CLAUDE_CODE_OAUTH_TOKEN", "value":"<token>", "json":true }`.
Do not put the token in a query string or log line.
