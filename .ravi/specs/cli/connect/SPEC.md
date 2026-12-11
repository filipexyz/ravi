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
2. The mutation MUST check the installation owner
   (`permissions/source/owner-check`, `callerIsInstallationOwner`) before the code
   is read or anything is written; anyone else gets `OWNER_REQUIRED` (exit 2).
   The authority this proves at the terminal is the local operator: a process
   with no runtime context and no agent, run by the OS account that owns the Ravi
   state. Ravi does not verify a human identity beyond that OS account; an agent
   turn, a non-owner contact's turn and a process marked with `RAVI_AGENT_ID` are
   refused. The owner's own direct turn passes the check but never reaches the
   command (rule 1).
3. The code MUST be read from a hidden TTY prompt (raw mode, no echo) or from
   redirected stdin with `--stdin`. There is no flag or body field that takes the
   code as a value (it would land in shell history or audit).
4. The kind MUST come from the prefix: `sk-ant-oat` → `claude-oauth` bound to
   `CLAUDE_CODE_OAUTH_TOKEN`; `sk-ant-api` → `api-key` bound to
   `ANTHROPIC_API_KEY`. Anything else fails with `SECRET_NOT_CLAUDE` (exit 2)
   and nothing is written.
5. Unless `--skip-verify`, the command MUST verify the code with Anthropic
   (`GET /v1/models?limit=1`, no model turn) BEFORE writing anything. 401/403 →
   `SECRET_REJECTED`, nothing written. A network failure or another status MUST
   NOT be reported as verified: the code is saved and the message says it was
   not verified, with a fixed reason (timeout or "falha de rede"), never a field
   of the error object.
6. The code MUST be stored in its own managed `.env` slot
   (`RAVI_CLAUDE_<first 12 hex of SHA-256>`, mode `0600`) and the pool credential
   MUST bind `env:<slot>` → the provider-facing variable. The file is written
   first, the pool record second, so a failed write leaves the pool unchanged.
   The same code twice is idempotent (`already_connected`, one credential found
   by exact `secretRef`, whatever the pool size; the slot line rewritten if it was
   lost), so running the command again completes an interrupted run. Two codes are
   two credentials. The Slack credential intake MUST refuse a connect slot as a
   target (`INTAKE_TARGET_INVALID`). An admin can still write a slot with
   `ravi runtime env set` (gateway, value redacted); the resolver accepts any
   `sk-ant-` value there, so the name is a convention of `connect`, not a proof
   that the value hashes to it.
7. A slot MUST NOT live in any process environment (`cli/runtime-env`): the
   loader drops it, the writer does not copy it into the caller, and the PM2
   launch env strips it, so no child (supervisor, provider, tool shell) inherits
   it and a supervisor dump cannot persist it. The resolver reads the slot from
   the managed file at each resolution: the credential is usable from the next
   resolution and stops resolving once the slot is unset, both without a daemon
   restart (`runtime/providers/credential-fallback`).
8. The code MUST NOT appear in stdout, stderr, `--json`, error envelopes,
   diagnostics, the router database or a process environment.
9. Priority is explicit: a subscription token (`oauth`) joins at priority 0; an
   API key (billed per token) joins at -10. The pool picks by priority and the
   command promises nothing beyond that: it adopts no other credential and does
   not claim a fallback. The output MUST say (a) what was connected (kind, label,
   id), (b) that the order of use is the pool priority, that a credential Ravi
   used outside the pool (such as `CLAUDE_CODE_OAUTH_TOKEN`) is used only if it
   is in the pool list, and the command to check it (`ravi runtime credentials
   status`), and (c) how to disconnect.
10. Reconnecting the code of an existing credential MUST report its real state:
    disabled → says so and prints `ravi runtime credentials enable <id>`;
    `invalid`/`needs_reauth` → the Ravi does not use it and where to see why;
    `exhausted`/`cooldown` → in the pool, not picked until the limit frees.
    `usable` in the JSON is true only when the selector would accept the
    credential now (enabled and not cooldown, exhausted, invalid, needs_reauth or
    disabled). Connect never re-enables a credential on its own.
11. The disconnect MUST be printed as exact, executable commands:
    `ravi runtime credentials disable <id>` then `ravi runtime env unset <slot>`,
    effective at once with no restart (rule 7). The output MUST say whether
    another Claude credential the selector accepts now remains (`otherUsable` in
    the JSON). When none remains, it MUST say that Claude conversations do not
    start after the disconnect and print the restore: run `ravi connect claude`
    with the same code, then `ravi runtime credentials enable <id>`.
12. A stale write lock (`.env.lock`) left by an interrupted writer MUST be
    recoverable without breaking mutual exclusion: each writer stamps the lock
    with its PID; a later writer reclaims only a private lock of this user, older
    than 10 s, whose stamp names a process that no longer exists. An unstamped
    lock or a running writer's lock is never touched (`ENV_FILE_BUSY`, and the
    output says how to recover by hand).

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
| caller is not the installation owner | `OWNER_REQUIRED` | 2 |
| another writer holds `.env.lock` | `ENV_FILE_BUSY` | 1 |
| the write may or may not have finished | `ENV_WRITE_UNCERTAIN` (run again) | 1 |
