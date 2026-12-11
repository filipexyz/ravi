# Runtime provider auth agent-first CLI contract / RUNBOOK

## Claude (token)

```bash
printf '%s' "$TOKEN" | ravi runtime providers claude configure --stdin --json
# Hub:
# POST /api/v1/runtime/providers/claude/configure
# { "token":"...", "json":true, "setProvider":true, "agents":"main" }
```

## Connect a Claude code from the operator terminal

For a person with a code starting with `sk-ant-` and no agent to help. Run it on
the machine where Ravi runs. The code goes through stdin from the clipboard
(`pbpaste` on macOS): never as an argument, never into a chat. If it was pasted
in a chat, revoke it at Anthropic and use a new one. These commands do not verify
the code with Anthropic: the first conversation after the restart tests it.

1. Subscription (`sk-ant-oat...`, from `claude setup-token`). Copy the code, then:

   ```bash
   pbpaste | ravi runtime providers claude configure --stdin
   ```

   This writes `CLAUDE_CODE_OAUTH_TOKEN` in `~/.ravi/.env` (mode 0600) and
   creates the pool credential `claude-oauth` (priority 0) for agent `main` only.
   Other agents: add `--agents main,<agent>`. Running it again replaces the code.

2. API key (`sk-ant-api...`, billed per use). Copy the key, then:

   ```bash
   pbpaste | ravi runtime env set ANTHROPIC_API_KEY --stdin
   ravi runtime credentials add --provider claude --label claude-api --upstream anthropic --auth-method api-key --secret-env ANTHROPIC_API_KEY --target-env ANTHROPIC_API_KEY --priority -10
   ```

3. Apply. The daemon reads `~/.ravi/.env` only at boot:

   ```bash
   ravi daemon restart -m "connect Claude credential"
   ```

   Also run `ravi channels restart` if a warning names it.

4. Check what the pool will use. It picks by priority (higher first), so with the
   commands above the subscription (0) goes before the API key (-10). Once the
   Claude pool has any credential, a code that is only in `.env` and not in this
   list is not used.

   ```bash
   ravi runtime credentials status
   ravi runtime credentials select --provider claude --upstream anthropic --agent main
   ```

   `select` checks secrets against the terminal, not the daemon (it says so). A
   restart is needed before the daemon sees a new `.env` value.

### Disconnect

One command per line; `<id>` comes from `ravi runtime credentials status`.

```bash
ravi runtime credentials disable <id>
ravi runtime env unset CLAUDE_CODE_OAUTH_TOKEN
ravi daemon restart -m "disconnect Claude credential"
ravi runtime credentials select --provider claude --upstream anthropic --agent main
```

Use `ANTHROPIC_API_KEY` in the second line for an API key. `disable` takes effect
at once. The code stays in the daemon's memory until the restart. If the last
`select` prints `No eligible runtime credential selected.`, Claude conversations
for that agent will not start: connect a code again (steps 1–3), or bring back
the one you disabled with `ravi runtime credentials enable <id>` and the `.env`
line, then restart.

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
```
