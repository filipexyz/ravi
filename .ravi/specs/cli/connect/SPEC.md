---
id: cli/connect
title: "One-step provider connect from the operator terminal"
kind: capability
domain: cli
capabilities:
  - connect
tags:
  - cli
  - credentials
  - secret-hygiene
  - operator
applies_to:
  - src/cli/commands/connect.ts
  - src/runtime/provider-connect.ts
  - src/cli/secret-input.ts
owners:
  - ravi-dev
status: active
normative: true
---
# One-step provider connect from the operator terminal

## Intent

A person who has a provider code (today: a Claude code starting with `sk-ant-`)
connects it to Ravi with one command and no technical decisions:
`ravi connect claude`. The command replaces five manual steps (pick the auth
method by prefix, edit `.env` with the right variable, build
`runtime credentials add`, restart the daemon, reset sessions).

## Contract

`ravi connect <provider>` is the generic shape. Only `claude` exists now; other
providers join the same group when they need it (Codex and Grok already have
device-code login under `runtime providers <p> login`).

1. The command MUST be terminal-only (`@CliOnly`): it has no gateway route, so an
   agent turn, Slack or WhatsApp can never carry the code. In chat, Ravi only
   explains the command.
2. The code MUST be read from a hidden TTY prompt (raw mode, no echo) or from
   redirected stdin with `--stdin`. There is no flag or body field that takes the
   code as a value (it would land in shell history or audit).
3. The kind MUST come from the prefix: `sk-ant-oat` → `claude-oauth` bound to
   `CLAUDE_CODE_OAUTH_TOKEN`; `sk-ant-api` → `api-key` bound to
   `ANTHROPIC_API_KEY`. Anything else fails with `SECRET_NOT_CLAUDE` (exit 2)
   and nothing is written.
4. Unless `--skip-verify`, the command MUST verify the code with Anthropic
   (`GET /v1/models?limit=1`, no model turn) BEFORE writing anything. 401/403 →
   `SECRET_REJECTED`, nothing written. A network failure or another status MUST
   NOT be reported as verified: the code is saved and the message says it was
   not verified.
5. The code MUST be stored in its own managed `.env` slot
   (`RAVI_CLAUDE_<first 12 hex of SHA-256>`, mode `0600`) and the pool credential
   MUST bind `env:<slot>` → the provider-facing variable. The same code twice is
   idempotent (`already_connected`, one credential); two codes are two
   credentials.
6. The connected credential MUST be usable from the next resolution without a
   daemon restart: the resolver reads a connect slot from the managed file when
   the resolving process does not have it (only connect slots; see
   `runtime/providers/credential-fallback`).
7. The code MUST NOT appear in stdout, stderr, `--json`, error envelopes,
   diagnostics or the router database. A fetch error is reduced to its class
   name before it leaves the verifier.
8. Output is plain Portuguese for the person at the terminal: what was done,
   whether Anthropic accepted it, and that open conversations use it after they
   are reopened. Errors say what to do next.

## Not in scope

- Pool tuning (priority, model/agent allowlists): `ravi runtime credentials add`
  stays the low-level command. There is no second write path for the same thing.
- `ravi runtime providers claude configure` (gateway, Hub) keeps its contract.

## Official error cases

| case | code | exit |
|---|---|---|
| not `sk-ant-oat` / `sk-ant-api` | `SECRET_NOT_CLAUDE` | 2 |
| Anthropic returned 401/403 | `SECRET_REJECTED` | 1 |
| no TTY and no `--stdin`, empty input, or prompt cancelled | `INPUT_REQUIRED` | 2 |
| env file not writable | `ENV_FILE_UNAVAILABLE` (or the env-file code) | 1 |
| run from an agent/runtime context (gateway) | `CLI_ONLY_COMMAND` | 2 |
