---
id: doctor/check-catalog
title: "Doctor Check Catalog"
kind: capability
domain: doctor
capability: check-catalog
tags:
  - doctor
  - checks
  - catalog
  - governance
applies_to:
  - src/cli/commands/doctor.ts
  - src/permissions
  - src/router
  - src/costs
  - src/apps
  - src/skills
  - src/specs
owners:
  - dev
status: draft
normative: true
---

# Doctor Check Catalog

Status: draft
Owner: dev
Last updated: 2026-06-08

## Intent

The doctor check catalog defines the stable check ids and finding ids used by
`ravi doctor`.

Each check SHOULD be implemented as a pure, read-only module that returns typed
check results and findings.

## Check Definition

Each check MUST declare:

- `id`: stable machine id;
- `domain`: one doctor domain;
- `title`: human title;
- `defaultSeverity`: `error`, `warn`, or `info`;
- `mode`: `local`, `live`, or `composed`;
- `timeoutMs` when live or composed;
- dependencies or commands it composes;
- evidence fields it emits;
- redaction policy when data may contain sensitive values.

Checks MUST NOT mutate state.

## Omni Database Authentication

- `runtime.omni_db_auth` MUST warn when Omni's database (`server.databaseUrl`
  in Omni's config) lets Omni's user log in without a credential: a PostgreSQL
  `trust` rule exposes every WhatsApp message to any process on the host.
- The probe MUST send only a StartupMessage, never a password or a query, and
  MUST answer an AuthenticationOk with Terminate. It MUST probe only loopback
  hosts; a remote database is reported as `remote`, not probed.
- The verdict is per probed address, with states `accepts_without_password`,
  `password_required`, `rejected` (ErrorResponse before authentication),
  `no_listener` (connection actively refused) and `no_answer` (timeout or a
  non-PostgreSQL answer). The output MUST list the state of every address.
- Any address in `accepts_without_password` MUST warn. The check is `pass` only
  when no answering address accepts without a password and every address is
  `password_required`, `rejected` or `no_listener`, with at least one answering.
  A `no_answer` address, a TLS-only URL (`sslmode=require|verify-ca|verify-full`)
  or an unparseable URL MUST stay a skipped check, never `pass`.
- The probe is plaintext (no SSLRequest): the verdict covers connections without
  TLS only, and the output and message MUST say so. A `hostssl` rule is not seen.
- The URL MUST be printed with its password and any secret-looking query
  parameter redacted.
- Ravi does not install that database, so the check reports and never rewrites
  pg_hba.conf.

## NATS Exposure And State Directory

- `runtime.nats_exposure` MUST report network exposure using bounded probes and
  redact credentials from every NATS URL in its output.
- Failed interface enumeration MUST remain `unknown`, distinct from a successful
  enumeration with no external interfaces. Enforced private NATS startup MUST
  refuse the unknown result instead of treating it as loopback-only.
- Operational probe failures (including EMFILE), exceptions, and inconclusive
  timeouts MUST remain `unknown`; only an actual connection refusal establishes
  non-reachability. Known unauthenticated exposure takes precedence over unknown;
  otherwise any inconclusive local endpoint MUST prevent a private verdict.
- Server lists MUST inspect every distinct local port on every non-loopback
  host address before reporting loopback-only. IPv4-mapped loopback URLs MUST
  remain local after URL normalization to hexadecimal IPv6 notation.
- URL userinfo MUST be removed before reports or logs are serialized, including
  passwords with spaces. Malformed URLs MUST use conservative redaction rather
  than falling back to the raw credential-bearing input.
- A raw comma in a credential-bearing group MUST NOT be split into server
  fragments. Ambiguous or invalid lists MUST be fully redacted and reported as
  `unknown`, without resolving or probing fragments. Authenticated lists SHOULD
  use an explicit scheme per server; literal commas in userinfo MUST use `%2C`.
  Unauthenticated bare-server lists and fully qualified lists remain supported.
  One invalid entry MUST invalidate the whole list rather than certify a subset.
- Redaction and exposure classification MUST consume the same per-server parse,
  including scheme detection and canonicalization. Raw C0 controls and DEL MUST
  invalidate the entire input before splitting or WHATWG normalization. They
  MUST NOT reach URL/report/log output or DNS/TCP probes.
- An input containing `@` whose interpretation includes a path, query, fragment
  or no parsed userinfo MUST be withheld as ambiguous. Delimiters inside actual
  userinfo SHOULD be percent-encoded; diagnostic code MUST NOT expose a suffix
  merely because a URL parser interpreted it as a non-credential component.
- `substrate.state-dir-permissions` MUST inspect ownership and POSIX permissions
  without changing them. State-directory hardening belongs to startup/setup.

## Apps, Specs, And Skills

Initial checks:

- `apps.manifest.invalid`
- `apps.registry.meta_only`
- `specs.draft_applies_to_production`
- `skills.spec_reference_missing`
- `sdk.returns.missing_public`
- `sdk.returns.weak_public_new`

Expected severity:

- invalid app manifests SHOULD be `error` when the app is installed/enabled;
- meta-only app registry drift SHOULD be `warn` or `info` based on whether the
  missing app is expected in source control;
- draft specs applying to production code SHOULD be `warn`;
- missing skill spec references SHOULD be `warn`, or `error` if the skill is
  installed and required by active runtime prompts;
- missing public return schemas SHOULD be `error`;
- new weak public return schemas SHOULD be `warn` until the SDK spec upgrades
  the gate to `error`.

## Permissions

Initial checks:

- `permissions.command_mutation_unclassified`
- `permissions.command_mutation_without_permission`
- `permissions.provider_runtime_default_chain`
- `permissions.provider_runtime_boundaries`
- `permissions.local_operator_explicit`
- `permissions.runtime_bootstrap_scope`

The command registry SHOULD expose explicit metadata for:

- whether the command mutates state;
- risk level;
- required permission scope;
- guard function or service path;
- whether direct local CLI execution is allowed without agent context.

Until explicit metadata exists, verb/path heuristics MAY mark commands as
unclassified `warn` findings. They MUST NOT be reported as unsafe `error`
solely from a name heuristic.

Retired permission storage drift belongs to migration tooling, not the default
doctor permissions domain. The default doctor MUST validate the active
Permission Provider Runtime chain, boundary invariants, explicit
operator-control semantics, and runtime bootstrap scope.

## Costs

Initial checks:

- `costs.pricing_unpriced_usage`
- `costs.pricing_catalog_stale`
- `costs.event_incomplete_usage`
- `costs.event_pricing_inconsistent`

Usage with tokens and no price SHOULD be at least `warn`. It SHOULD become
`error` in release/deploy contexts if cost accounting is a required gate.

Provider/model rows with zero tokens MAY be `info` unless they indicate missing
usage accounting.

## Runtime

Initial checks:

- `runtime.daemon_offline`
- `runtime.isolation`
- `runtime.bundle_mismatch`
- `runtime.branch_drift`
- `runtime.dirty_worktree`
- `runtime.schema_missing`
- `runtime.migration_unverifiable`
- `runtime.disk_space_low`

Runtime checks MUST normalize process names and known aliases before reporting
failures. For example, renamed Omni process names MUST not be reported as
missing when the replacement process is healthy.

### Execution plane (`runtime.isolation`)

Provider sandboxes (Codex shell and other isolated CLIs) can see host state
files while being unable to see `pm2` or reach Console. Doctor MUST report
that plane without blaming unused built-in providers.

- `id`: `runtime.isolation` (domain `runtime`).
- `defaultSeverity`: `info` on the host plane, `warn` inside a provider
  sandbox. This check MUST NOT fail the host because a sandbox probe is
  isolated.
- Evidence MUST include `plane`, host-evidence booleans, and sandbox markers.
  Evidence MUST NOT name unused providers such as `pi`.

`runtime.providers` MUST check only providers used by registered agents
(or the default provider when no agents exist). A built-in provider that is
registered but unused, including `pi`, MUST NOT fail doctor.

`runtime.daemon` MUST distinguish "daemon offline on the host" from "daemon
not visible from this provider sandbox while host `ravi.db` is present". The
sandbox case is `skip`/`warn`, not a host-offline error.

`permissions.provider_runtime_boundaries` MUST skip when cwd is not a Ravi
source tree (agent/sandbox workspace), and MUST fail only when the source
tree is present and the boundary file is missing or imports a retired engine.

Dirty worktree SHOULD be `info` in development contexts and `warn` or `error`
only in release/deploy contexts.

### Disk And Temp Pressure (`runtime.disk_space_low`)

Recurring cron blindness has a durable operational root cause: when the host
runs out of disk or temp space, refinement/backlog crons fail with opaque
errors instead of a clear "out of space" signal. This check measures host
storage availability so operators see disk pressure before crons silently
degrade.

- `id`: `runtime.disk_space_low` (domain `runtime`).
- `defaultSeverity`: `error` on critical pressure or unusable temp/state dir,
  `warn` on operational-margin pressure, `info`/`pass` otherwise.
- `mode`: `local`. The check MUST remain read-only. Its only side effect is a
  minimal write/remove smoke test of a self-created temp file that it removes
  immediately; it MUST NOT delete, prune, vacuum, or otherwise mutate any
  pre-existing file, cache, or state.

Measured targets:

- current working directory (`cwd`);
- OS temp directory (`temp`);
- Ravi state dir (`state`).

Evidence per target MUST be bounded and sanitized:

- `label` (`cwd` / `temp` / `state`), not a raw private path when avoidable;
- `path` with the home directory redacted to `~`;
- `freeBytes` and `totalBytes`;
- `percentUsed`;
- `deviceId` (mount/device) when available;
- `writeProbeOk` — whether a minimal temp write/remove smoke check succeeded;
- the thresholds applied.

Evidence MUST NOT expose secrets, env values, context keys, or raw private
paths.

Thresholds (applied per target; worst target wins) are absolute free space,
never a percentage: 10% of a 460 GiB disk is 46 GiB and says nothing about
running out (02/12/2026: a 15%-free notice opened on 01/12, never closed, and
the drop to 226 MiB free warned nobody). The bands are shared with the owner
notice and the heavy-command guard (`src/runtime/disk-space.ts`):

- `error` when a target cannot create and remove a minimal temp file, or when
  free space is below the critical band (`disk.critical_free_gib`, default
  `5` GiB);
- `warn` when free space is below the warning band (`disk.warn_free_gib`,
  default `15` GiB);
- `pass` otherwise.

A critical band at or above the warning band MUST fall back to the defaults.
`percentUsed` stays in the evidence for context only.

When the state disk is out of the `ok` band, `runDoctor` MUST also report, under
a time budget and at low priority, what uses the disk (`data.storage.areas`),
each area labelled `state` (never cleaned by hand: databases, JetStream,
credentials, backups, loose `backup-*.db` copies), `retention` (owned by a
service: update snapshots, tasks, artifacts, jobs, logs) or `cache`
(rebuildable, outside `~/.ravi`), and the dry-run retention candidates counted
by age (`data.storage.retentionCandidates`). It MUST NOT delete anything
(`data.storage.deletes` says so).

When free space cannot be measured on the platform, the target degrades to
`warn` rather than silently passing. A target whose path does not yet exist is
reported as `warn`, not `error`.

The fix hint MUST point at the operator cleanup runbook and MUST make clear
that `ravi doctor` never deletes files; any destructive cleanup stays behind
explicit human approval.

## Sessions And Routes

Initial checks:

- `routes.agent_missing`
- `routes.instance_missing`
- `routes.duplicate_effective_route`
- `sessions.agent_missing`
- `sessions.aborted_last_run`
- `chats.eligible_without_route`

Routes pointing to missing agents or instances SHOULD be `error` because they
can drop or misroute inbound messages.

Duplicate routes MUST compare effective routing keys, not only raw row ids.

Chats without routes SHOULD be `warn` only when the chat is eligible for active
routing. Passive, archived, or intentionally unowned chats MAY be `info`.

## Channels And Omni

Initial checks:

- `channels.instance_disconnected`
- `channels.instance_health_missing`
- `channels.provider_health_unavailable`
- `channels.inbound_actor_unresolved`
- `channels.inbound_contact_unresolved`
- `channels.runner_release`

Enabled production instances that are disconnected SHOULD be `error`.

Provider health missing SHOULD be `warn` unless a provider is known required
for the active runtime.

`channels.runner_release` MUST be `error` when the channel runner and the daemon
booted with different releases (PM2 reports the runner online while the state
guard refuses it) and `warn` when only the runner reports a refused guard on
matching releases. A release that cannot be verified, or a process that is not
online, MUST be `skip`, never an error, unless the runner itself reports a
refused guard: that is evidence on its own and is a `warn` when the releases do
not verifiably differ. Verified different releases are the error above, with or
without a refusal.

Recent inbound messages without resolved actor metadata SHOULD be `error`.
Recent inbound messages without contact or agent metadata SHOULD be `error`
unless the message type is explicitly anonymous/system.

## MCP

- `mcp.native_unregistered` lists the MCP server entries that a runtime's own
  configuration still declares and that no registered server covers
  (`.ravi/specs/mcp`, Import): `<agent cwd>/.mcp.json`, `~/.claude.json` user
  and project entries, the plugin files under `~/ravi/plugins`,
  `$CODEX_HOME/config.toml` and `<agent cwd>/.codex/config.toml`, read for
  every local (non-remote) agent. The Codex key and file warnings read, for
  each Codex agent's directory, the same layers the launch reads
  (`/etc/codex/config.toml`, `/etc/codex/managed_config.toml`,
  `$CODEX_HOME/config.toml` and the trusted project layers from the project
  root down to the cwd; `runtime/providers/codex`), so an untrusted project
  file is not warned about and a trusted parent layer is. Runtimes load only registered servers, so
  these entries no longer load. It is `warn` when any entry is unregistered,
  a source cannot be read, a Codex entry a Codex agent loads has a key the
  launch overrides cannot address (not a bare key: every such session is
  refused until the entry is removed from the file, whether or not a
  registered server covers it; the warning names the file and the key, never
  a value), a Codex file the launch reads cannot be used (the warning names
  the file), or Claude Code's enterprise MCP configuration
  (`managed-mcp.json`) exists where Claude Code reads it on the host's
  platform (`/Library/Application Support/ClaudeCode/` on macOS,
  `C:\Program Files\ClaudeCode\` on Windows, `/etc/claude-code/` on Linux
  and WSL; Claude Code's documentation of managed MCP)
  (with that enterprise MCP configuration present, Claude Code refused to
  start with `--strict-mcp-config`: "You cannot use --strict-mcp-config when
  an enterprise MCP config is present", so Ravi's Claude sessions cannot run
  on the host), `pass` otherwise.
- An entry counts as registered when a registry row shows the same values
  (transport, display URL, or command, args and env key names). The check
  reads only those columns of `mcp_servers`; it never reads a secret, and its
  evidence holds paths, native names, transports and reasons, never a URL or an
  env value.

## Evidence Standards

Evidence SHOULD include counts and representative examples.

Examples MUST be bounded. A check that finds thousands of rows SHOULD emit:

- total count;
- first few representative ids;
- relevant entity names;
- read command or table/source name.

Evidence MUST avoid raw secrets and long payloads.

## Extensibility

New domains MAY be added when the finding category is stable enough to act on.

New checks MUST be documented here before becoming a default doctor check.

Experimental checks MAY exist behind `--experimental` or an internal flag, but
they MUST NOT affect default exit codes.
