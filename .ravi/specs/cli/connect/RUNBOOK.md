# One-step provider connect / RUNBOOK

## Connect a Claude code (the whole procedure)

    ravi connect claude

Paste the code (`sk-ant-oat...` from `claude setup-token`, or `sk-ant-api...`
from the Anthropic console) at the hidden prompt and press Enter. No restart.

- No interactive terminal (script, CI): `ravi connect claude --stdin < file`.
- No network: `ravi connect claude --skip-verify` (the first real turn tests it).

## When it fails

- `SECRET_NOT_CLAUDE`: the code is from another provider or was cut. Copy it again.
- `SECRET_REJECTED`: Anthropic refused it (revoked, typo, wrong account). Generate a
  new one; nothing was saved.
- `INPUT_REQUIRED`: no terminal attached; use `--stdin`.
- Env-file errors (`ENV_FILE_UNAVAILABLE`, ...): `~/.ravi/.env` or its directory is
  not writable or not owned by you; fix the permission and run again.

## Inspect / undo

- See it in the pool: `ravi runtime credentials list --provider claude`
  (label `claude-assinatura-<id>` or `claude-api-<id>`).
- Stop using it: `ravi runtime credentials disable <id>`.
- Remove the stored code: `ravi runtime env unset RAVI_CLAUDE_<12 hex>` (the slot
  name is the credential's binding source; the value is never shown).

## From chat

Ravi never receives the code in Slack or WhatsApp. If someone pastes one in a
chat, treat it as exposed: revoke it at Anthropic and connect a new one from the
terminal.
