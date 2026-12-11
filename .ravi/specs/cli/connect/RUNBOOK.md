# One-step provider connect / RUNBOOK

## Connect a Claude code (the whole procedure)

    ravi connect claude

Paste the code (`sk-ant-oat...` from `claude setup-token`, or `sk-ant-api...`
from the Anthropic console) at the hidden prompt and press Enter. No restart.

- No interactive terminal (script, CI): `ravi connect claude --stdin < file`.
- No network: `ravi connect claude --skip-verify` (the first real turn tests it).

## Which credential Ravi uses

The pool picks by priority: a subscription joins at 0, an API key (billed per
use) at -10. A credential Ravi used outside the pool (for example
`CLAUDE_CODE_OAUTH_TOKEN` in `~/.ravi/.env`) is used only while the Claude pool
is empty; once anything is in the pool, only what is listed counts. Check with:

    ravi runtime credentials status

To keep using that subscription, connect it too (`ravi connect claude`, paste
the `sk-ant-oat` code).

## When it fails

- `SECRET_NOT_CLAUDE`: the code is from another provider or was cut. Copy it again.
- `SECRET_REJECTED`: Anthropic refused it (revoked, typo, wrong account). Generate a
  new one; nothing was saved.
- `INPUT_REQUIRED`: no terminal attached; use `--stdin`.
- `OWNER_REQUIRED`: only the installation owner connects, at the terminal of the
  machine where Ravi runs (not from an agent turn or a chat).
- `ENV_FILE_BUSY`: another `ravi` is writing `~/.ravi/.env`. Run again in a few
  seconds. A lock left by a writer that died is reclaimed automatically after
  10 s; if it stays busy and no `ravi` is running, delete `~/.ravi/.env.lock`.
- `ENV_WRITE_UNCERTAIN` or an interrupted run: run the same command with the
  same code again; it completes what is missing (one credential, the slot line).
- Env-file errors (`ENV_FILE_UNAVAILABLE`, ...): `~/.ravi/.env` or its directory is
  not writable or not owned by you; fix the permission and run again.

## Inspect / disconnect

- The connect output prints the credential id and the slot name
  (`RAVI_CLAUDE_<12 hex>`; a hash prefix, not the code). `credentials list`
  redacts the slot name, so keep the connect output or run `--json` (`slot`).
- See it in the pool: `ravi runtime credentials status` (label
  `claude-assinatura-<id>` or `claude-api-<id>`).
- Disconnect, effective at once, no restart:

      ravi runtime credentials disable <id>
      ravi runtime env unset RAVI_CLAUDE_<12 hex>

- The connect output says whether another usable Claude credential remains. If
  none remains, Claude conversations do not start after the disconnect. Restore:
  `ravi connect claude` with the same code, then
  `ravi runtime credentials enable <id>`.
- Reconnecting a disabled credential's code reports it as disabled; enable it
  with `ravi runtime credentials enable <id>`.

## From chat

Ravi never receives the code in Slack or WhatsApp; the Slack credential intake
refuses a connect slot as a target. If someone pastes one in a
chat, treat it as exposed: revoke it at Anthropic and connect a new one from the
terminal.
