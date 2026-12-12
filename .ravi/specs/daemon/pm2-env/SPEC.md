---
id: daemon/pm2-env
title: Daemon PM2 Environment
kind: capability
domain: daemon
capabilities:
  - pm2-env
tags:
  - pm2
  - secret-hygiene
  - restart
  - update
applies_to:
  - src/pm2-env-allowlist.ts
  - src/pm2.ts
  - src/cli/commands/daemon.ts
  - src/cli/commands/channels.ts
  - src/managed-runtime-rebind.ts
  - src/update-rollback.ts
owners:
  - dev
status: active
normative: true
---

# Daemon PM2 Environment

## Intent

PM2 stores the environment of whoever runs `pm2 start`, prints it in `pm2 jlist` and writes it to `dump.pm2`. No value
that Ravi loads from `<state dir>/.env`, and no credential exported in the operator's shell, may reach PM2. The daemon
and the channel runner read `.env` themselves at boot (`src/cli/env.ts`, with override), so they need none of its values
from PM2.

## Invariants

- Every `pm2` call Ravi makes (start, delete, save, `jlist`, `info`, `logs`; sync, async or streaming) MUST get an
  environment built from an empty object with only the allowed names below (`src/pm2-env-allowlist.ts`). A name off the
  list MUST NOT reach PM2, whatever composed the environment (the shell, the `.env` loader, an override, a parent that
  only inherited it).
- The list is applied after every override (`buildPm2Env`), so an override cannot bring a value back.
- The runtime context names (`clearedPm2ContextEnv` in `src/pm2.ts`) go to PM2 empty: PM2 merges a restarted process's
  environment with the stored one, and an empty value is what clears an old copy.
- A Ravi CLI started as a child (the update supervisor) is not a PM2 call: it keeps the caller's environment
  (`composeRuntimeCliEnv`), and its own `pm2` calls get the list.
- Adding a name to the list MUST add its line here; `src/pm2-env-allowlist-spec.test.ts` compares both.

## Allowed names

- `PATH` — where the tools are; Ravi appends the directories it knows hold them.
- `HOME` — the account's home, where `~/.ravi` is found.
- `USER` — the account name.
- `LOGNAME` — the account name.
- `SHELL` — the account shell.
- `TMPDIR` — the temporary directory.
- `LANG` — locale.
- `LANGUAGE` — locale.
- `TZ` — time zone.
- `TERM` — terminal type.
- `COLORTERM` — terminal color support.
- `NO_COLOR` — color off.
- `FORCE_COLOR` — color on.
- `__CF_USER_TEXT_ENCODING` — macOS text encoding.
- `SSH_AUTH_SOCK` — a socket path: agents sign with the operator's SSH keys without reading them.
- `IS_SANDBOX` — the operator's declaration that the host is a sandbox (Claude Code needs it to run as root).
- `XDG_CONFIG_HOME` — configuration directory.
- `XDG_DATA_HOME` — data directory.
- `XDG_STATE_HOME` — state directory.
- `XDG_CACHE_HOME` — cache directory.
- `XDG_RUNTIME_DIR` — runtime directory.
- `CODEX_HOME` — where Codex keeps its configuration.
- `CLAUDE_CONFIG_DIR` — where Claude Code keeps its configuration.
- `GROK_HOME` — where Grok keeps its configuration.
- `PI_CODING_AGENT_DIR` — where Pi keeps its configuration.
- `NODE_ENV` — runtime mode.
- `BUN_INSTALL` — where Bun is installed.
- `PM2_HOME` — which PM2 the process belongs to.
- `NATS_URL` — where the broker listens.
- `NATS_PORT` — where the broker listens.
- `OMNI_API_URL` — where Omni listens.
- `OMNI_API_PORT` — where Omni listens.
- `RAVI_STATE_DIR` — the state directory (where `.env` is read from at boot).
- `RAVI_HOME` — Ravi's home directory.
- `RAVI_PM2_EXECUTABLE` — the Bun the PM2 launcher runs.
- `RAVI_BUNDLE` — the bundle the process runs.
- `RAVI_DAEMON_CWD` — the daemon's working directory.
- `RAVI_REPO` — the source checkout, when the bundle runs from one.
- `RAVI_CHANNELS_CONSUME_OUTBOUND` — channel runner behavior kept across recreations.
- `RAVI_LOG_LEVEL` — channel runner behavior kept across recreations.
- `RAVI_SLACK_SUBSCRIPTION_SCOPE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_THREAD_REPLY_MODE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_ROOT_REPLY_MODE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_WORKING_REACTION` — channel runner behavior kept across recreations.

Prefix: `LC_` followed by upper-case letters only (`LC_ALL`, `LC_CTYPE`) — locale categories.

## Not part of this contract

- A registration stored before this release keeps its old environment until it is recreated: `ravi daemon restart`,
  `ravi channels restart` and `ravi update` start new registrations and remove the old ones. `dump.pm2.bak` keeps the
  previous dump until the next `pm2 save`.
- A rollback to an earlier release starts that release's CLI, which hands PM2 its whole environment again.
- `pm2` run by hand, or by an agent's own shell command, gets whatever environment that shell has.
- A value exported only in the operator's shell and not listed above no longer reaches the daemon or the runner; it
  belongs in `<state dir>/.env`.
