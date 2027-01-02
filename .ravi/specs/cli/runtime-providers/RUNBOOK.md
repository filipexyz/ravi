# Runtime provider auth agent-first CLI contract / RUNBOOK

## Claude (OAuth token or API key)

```bash
printf '%s' "$TOKEN" | ravi runtime providers claude configure --stdin --json
# Hub:
# POST /api/v1/runtime/providers/claude/configure
# { "token":"...", "setProvider":true, "agents":"main" }
```

- `sk-ant-oat…` → `CLAUDE_CODE_OAUTH_TOKEN` in the env file (`secretStore: env`).
  Outside the daemon (the operator's CLI) `daemonReloadRequired` is true.
- Any other `sk-ant-` key → Ravi's runtime secret store only
  (`secretStore: ravi-secret`, `daemonReloadRequired: false`). No `.env` edit,
  no restart: the next session start uses it. A session already started keeps
  its credential; `ravi sessions reset <session> --execute` to switch.
- Rotate: run the same command with the new value (same `--label`). A
  credential a 401 left invalid becomes usable; a disabled one stays disabled
  until `ravi runtime credentials enable <id>`.
- An agent whose provider runs on another host (`remote`) cannot use an API key
  stored this way: the start is refused (the key never leaves this host).

## Codex / Grok (device code)

1. `POST /api/v1/runtime/providers/codex/login/start` `{ "json":true }`
2. Show `login.verificationUrl` + `login.userCode` in Hub UI.
3. Poll `.../login/status` `{ "id":"<login.id>", "json":true }` until
   `authorized` or `failed`.
4. `POST .../login/complete` `{ "id":"<login.id>", "json":true }`.
5. On abandon: `POST .../login/cancel`.

Same paths under `/api/v1/runtime/providers/grok/login/...`.

Default homes: `$RAVI_STATE_DIR/codex` and `$RAVI_STATE_DIR/grok`
(usually `~/.ravi/codex` and `~/.ravi/grok`). Override with `CODEX_HOME` /
`GROK_HOME` via `runtime.env.set`.

## Validation

```bash
bun test src/runtime/provider-device-login.test.ts src/cli/commands/runtime-providers.test.ts
bun test src/runtime/runtime-secret-store.test.ts src/runtime/runtime-request-builder.local-secret.test.ts
```
