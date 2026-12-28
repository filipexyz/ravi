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

PM2 stores the environment of whoever runs `pm2 start` in the registration, prints it in `pm2 jlist` and writes it to
`dump.pm2`. For registrations created or recreated by this release, Ravi forwards caller-supplied values to its
managed PM2 calls only under allowed names. It also sends the listed runtime-context names empty on mutation paths that
use `buildPm2Env`. Allowed names can carry any value, including a credential embedded in a URL. PM2 adds its own
registration metadata (`PM2_USAGE`, `PWD`, `unique_id`, the process name). Both service entry points load the
state-directory `.env` at boot (`src/cli/env.ts`, with override); the real-PM2 test observes its probe recover one file
value using `RAVI_STATE_DIR`.

The caller list filters by name only. A URL on the list (`NATS_URL`,
`OMNI_API_URL`) with credentials embedded in it would reach PM2. Do not put credentials in those URLs; the broker's
role credentials live in files under the state directory (`src/nats-auth.ts`).

## Invariants

- Every `pm2` call Ravi itself makes (start, delete, save, `jlist`, `info`, `logs`; sync, async or streaming) MUST get
  an environment built from an empty object with only the allowed names below (`src/pm2-env-allowlist.ts`). The calls
  are the ones in `src/` that spawn `pm2`: the callers of `buildPm2Env` (starts and mutations) and of `pm2ReadEnv` or
  `pm2JlistOptions` (reads, `save`, `delete`, `logs`).
- Ravi filters caller-supplied values by name on its managed PM2 calls. `buildPm2Env` applies the filter after
  overrides and sends the listed runtime-context names empty. The update supervisor may add allowed names or emptied
  context names after filtering.
- The runtime context names (`clearedPm2ContextEnv` in `src/pm2.ts`) go to PM2 empty: PM2 merges a restarted process's
  environment with the stored one, and an empty value is what clears an old copy.
- A Ravi CLI started as a child (the update supervisor) is not a PM2 call: it keeps the caller's environment
  (`composeRuntimeCliEnv`), and its own `pm2` calls get the list.
- The guarantee covers a registration created or recreated by a release with this list. A registration stored before
  it keeps the values PM2 stored until it is deleted and started again (`RUNBOOK.md`, once per installation).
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
- `RAVI_UPDATE_RESTART_EPOCH` — opaque forward-update launch identifier. A value persisted by PM2 alone MUST NOT identify a planned update. The daemon takes it before loading the state environment and removes it from its inherited environment.
- `RAVI_DAEMON_CWD` — the daemon's working directory.
- `RAVI_REPO` — the source checkout, when the bundle runs from one.
- `RAVI_CHANNELS_CONSUME_OUTBOUND` — channel runner behavior kept across recreations.
- `RAVI_LOG_LEVEL` — channel runner behavior kept across recreations.
- `RAVI_SLACK_SUBSCRIPTION_SCOPE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_THREAD_REPLY_MODE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_ROOT_REPLY_MODE` — channel runner behavior kept across recreations.
- `RAVI_SLACK_WORKING_REACTION` — channel runner behavior kept across recreations.

Prefix: `LC_` followed by upper-case letters only (`LC_ALL`, `LC_CTYPE`) — locale categories.

## Installation-only daemon names

- `NODE_EXTRA_CA_CERTS` — absolute path to the installation's additional trust roots, visible in PM2 and its dumps.

Bun initializes trust before the service loads its environment file. When creating a daemon registration (including
restart, upgrade replacement and update), Ravi MUST read this path from the current `<state dir>/.env` with the
daemon's parsing and override rules. The file read and the registration MUST use the same state directory.

- For a direct daemon launch, resolve a relative `RAVI_STATE_DIR` against the successor's PM2 `--cwd` derived
  from the bundle and pass the absolute directory to PM2.
- For `ravi update` outside the daemon's process tree, the CLI MUST resolve a relative `RAVI_STATE_DIR`
  against its own working directory before launching the supervisor.
- For an update handed off from inside the daemon's process tree, the CLI MUST resolve an inherited relative
  `RAVI_STATE_DIR` against the running daemon's working directory and pass the absolute path to the detached worker.
  If the daemon's working directory is unknown and the value is relative, the CLI MUST refuse the handoff with
  `UPDATE_DETACH_FAILED` before spawning the worker.

In both update paths, the supervisor MUST preserve the selected absolute path when it changes working directory.
Ravi MUST read the daemon's CA path from the `.env` file in the same state directory as the update lock, log,
snapshot and result (see [CLI update](../../cli/update/SPEC.md)). If an older CLI passes a relative path to the
supervisor, the supervisor MUST resolve it against its own starting directory before leaving it.

Ravi MUST omit missing, empty, relative or NUL/CR/LF-containing paths. Only the
path is passed. Ravi does not read or copy the certificate contents into PM2. The operator controls that file and
MUST keep it and the trust bundle protected. The path is public to readers of the registration.

Shell values, overrides and previous registrations MUST NOT supply the path. Runner registrations and PM2
administrative calls MUST NOT receive this addition. `SSL_CERT_FILE`, `NODE_OPTIONS` and `NODE_TLS_REJECT_UNAUTHORIZED`
remain outside both lists. TLS verification stays enabled. A saved registration carries its path through resurrection.
Changing or removing the path requires recreating the daemon registration and saving again.

## Not part of this contract

- A registration stored before this release. `pm2 start <name>` on an existing registration (the upgrade restart that
  adopts a registration already on the target: `src/cli/daemon-upgrade-restart.ts`,
  `src/threads/fence-adoption-live.ts`) does not replace what PM2 stored; only `pm2 delete` followed by a start does. Follow the
  RUNBOOK to replace both service registrations and read the names left, including on stopped entries; the RUNBOOK's
  comparison is manual.
  `dump.pm2.bak` keeps the previous dump until the next `pm2 save`.
- Values: a credential embedded in a URL on the list (see Intent).
- A `pm2` started by something other than Ravi's own calls: `pm2` run by hand, by an agent's shell command, or as the
  executable of a Ravi App operation (the app's environment, not this list). Those get whatever environment they have.
- A rollback starts the restored release's CLI. Releases before the PM2 allowlist can forward the entire environment.
  Releases with the allowlist but without the daemon CA exception omit the CA path even when present in `.env`.
- A PM2 addressed by its own sockets or ports (`PM2_DAEMON_RPC_PORT`, `PM2_DAEMON_PUB_PORT`) instead of `PM2_HOME`:
  those names are not on the list, so Ravi's calls reach the PM2 of `PM2_HOME` (the default one when unset).
- A value exported only in the operator's shell and not listed above no longer reaches the daemon or the runner; it
  belongs in `<state dir>/.env` (`RUNBOOK.md` lists what to check before the first restart).
