---
id: security
title: "Security Audit"
kind: domain
domain: security
tags:
  - security
  - secrets
  - audit
  - cli
applies_to:
  - src/security/audit.ts
  - src/cli/commands/security.ts
owners:
  - dev
status: draft
normative: true
---

# Security Audit

Status: draft
Owner: dev
Last updated: 2026-12-01

## Intent

`ravi security audit` gives the operator one read-only report of where this
install exposes sensitive data: secret files, secrets kept in plain text, what an
agent's shell can read or send, and who holds break-glass power.

## Rules

- The command MUST only read. It MUST NOT chmod, delete, revoke, restart or
  write any file, row or setting. A `--fix` mode is out of scope for v1.
- A finding MUST name where a risk is (path, env key name, agent id, contact id,
  profile, scope) and MUST NOT carry a secret value. Values read from `.env` or
  the process env are only classified (`isSecretShapedEnvName`,
  `isSecretShapedEnvValue`); they never enter the report, a log or an error.
- A check that throws MUST be reported as `skip` with its error class only,
  never with the error message (a message can carry data).
- The audit MUST NOT read through a symlinked `.env`: its target is not the
  install's to read.
- The group is admin-only (`scope: "admin"`): the report names who holds power
  and which files hold secrets.
- Who holds power MUST be read the way `ravi tags doctor` reads it
  (`buildTagDoctorReport` power sections), not with a second implementation.
- An agent counts as having a shell unless `agentConfigHasNoExec` says it has
  none (`chat-only`, or `explicit-only` without exec capabilities).
- The core does not know channels: no check depends on Slack, WhatsApp or any
  other adapter.

## Severity

- `high`: a secret is exposed now to another local user or to a full-access
  agent shell, or a broker secret file breaks the broker's own rule.
- `medium`: a secret is reachable by an agent shell or a remote party under the
  current configuration (passthrough, provider token in the process env, no
  egress policy, off-loopback bind, break-glass held globally).
- `low`: protected but worth reducing (plain text at rest under 0600, leftover
  temp files, break-glass granted per conversation).
- `info`: context the operator should know; never a problem by itself.

`ok` is true when there is no `high` and no `medium` finding. The command
exits 0 either way: it is a report, not a gate.

## Check Catalog (v1)

| Check id | Finds |
|---|---|
| `state_dir.permissions` | `~/.ravi` symlinked or open to group/other |
| `env_file.permissions` | `.env` symlinked, foreign owner, group/other bits, more than one hard link |
| `env_file.plaintext_secrets` | secret-shaped keys stored in `.env` (names only) |
| `credentials.local_files` | broker secret directory not 0700; `.secret` files that fail regular/0600/one-link/owner; leftover `.tmp` |
| `agent_env.passthrough` | secret-shaped names in `RAVI_AGENT_ENV_PASSTHROUGH` |
| `agent_env.provider_login_tokens` | provider login variables set for a provider that runs an agent with a shell |
| `agents.shell_reads_secrets` | agents with a shell and no OS sandbox, split by break-glass, with the secret paths that exist |
| `network.egress_policy` | agents with a shell and no proxy variable (and a proxy that Ravi cannot verify) |
| `network.http_bind` | `RAVI_HTTP_HOST` off loopback |
| `grants.global_break_glass` | contacts whose global tags confer break-glass |
| `grants.chat_break_glass` | conversation grants whose profile confers break-glass |

Evidence lists are capped at 50 entries; the cut is stated as the last entry.

## Out of scope (v1)

Network probes (NATS and Omni database exposure stay in `ravi doctor`), any
automatic fix, OS sandbox and egress enforcement (separate work).
