# One-step provider connect / RUNBOOK

## Connect a Claude code (the whole procedure)

    ravi connect claude

Paste the code (`sk-ant-oat...` from `claude setup-token`, or `sk-ant-api...`
from the Anthropic console) at the hidden prompt and press Enter. No restart.

- No interactive terminal (script, CI): `ravi connect claude --stdin < file`.
- No network: `ravi connect claude --skip-verify` (the first real turn tests it).

## API key next to a subscription

An API key is billed per token, so it stays behind the subscriptions in the pool.
If your Ravi already runs on a subscription in `CLAUDE_CODE_OAUTH_TOKEN` and the
pool is empty, connecting a code (API key or another subscription) also puts
that subscription in the pool (`claude-assinatura-herdada`, by reference): in
front of a key, behind a new subscription; the output says so. A Claude Code login without that variable is not detected: connect a
`sk-ant-oat` code (`claude setup-token`) to keep a subscription in front.

## When it fails

- `SECRET_NOT_CLAUDE`: the code is from another provider or was cut. Copy it again.
- `SECRET_REJECTED`: Anthropic refused it (revoked, typo, wrong account). Generate a
  new one; nothing was saved.
- `INPUT_REQUIRED`: no terminal attached; use `--stdin`.
- Env-file errors (`ENV_FILE_UNAVAILABLE`, ...): `~/.ravi/.env` or its directory is
  not writable or not owned by you; fix the permission and run again.

## Inspect / undo

- The connect output prints the credential id and the slot name
  (`RAVI_CLAUDE_<12 hex>`; a hash prefix, not the code). `credentials list`
  redacts the slot name, so keep the connect output or run `--json` (`slot`).
- See it in the pool: `ravi runtime credentials list --provider claude`
  (label `claude-assinatura-<id>` or `claude-api-<id>`).
- Stop using it: `ravi runtime credentials disable <id>` (takes effect at once).
  If connect adopted the subscription Ravi already used
  (`claude-assinatura-herdada`), the next conversation goes back to it. If the
  output said this was the first credential of the pool, disabling it leaves
  Claude conversations without a credential until you connect another one.
- Remove the stored code: `ravi runtime env unset RAVI_CLAUDE_<12 hex>`, then
  `ravi daemon restart`: a daemon that booted with the slot keeps the code in
  its process environment until it restarts.
- Reconnecting a disabled credential's code reports it as disabled; enable it
  with `ravi runtime credentials enable <id>`.

## From chat

Ravi never receives the code in Slack or WhatsApp; the Slack credential intake
refuses a connect slot as a target. If someone pastes one in a
chat, treat it as exposed: revoke it at Anthropic and connect a new one from the
terminal.
