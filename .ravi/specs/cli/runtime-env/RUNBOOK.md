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

A write to `~/.ravi/.env` that is interrupted (Ctrl-C, power loss, killed
process) leaves `~/.ravi/.env.lock` and possibly `~/.ravi/.env.<uuid>.tmp`
(mode 0600, may contain secrets). Every later write fails `ENV_FILE_BUSY`. By
spec nothing is removed automatically: a live writer and a dead one look the
same from outside. The error message names the exact command, for example:

```bash
rm '/Users/<you>/.ravi/.env.lock' '/Users/<you>/.ravi/.env.<uuid>.tmp'
```

Run it only after confirming no `ravi` is running (no open `ravi` command and
no credential being received by the daemon). Delete the temporary too: it may
hold a secret. Then repeat the original command. An explicit maintenance
command is backlog, not part of this contract.

## Validation

```bash
bun test src/runtime/ravi-env-file.test.ts src/cli/commands/runtime-env.test.ts
```

## Hub

`POST /api/v1/runtime/env/set` with Bearer `rctx_*` and body
`{ "key":"CLAUDE_CODE_OAUTH_TOKEN", "value":"<token>", "json":true }`.
Do not put the token in a query string or log line.
