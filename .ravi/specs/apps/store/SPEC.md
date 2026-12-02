---
id: apps/store
title: "Ravi Apps Store"
kind: capability
domain: apps
capability: store
capabilities:
  - install
  - signed-index
  - receipts
  - exposure
  - blocking
tags:
  - apps
  - store
  - marketplace
  - supply-chain
applies_to:
  - src/apps/store/
  - src/apps/service.ts
  - src/apps/router.ts
  - src/apps/permissions.ts
  - src/permissions/provider-config-paths.ts
  - src/cli/commands/apps-store.ts
  - src/daemon.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Ravi Apps Store

## Intent

Let the operator install Ravi apps from one trusted source, the official index
at `filipexyz/ravi-apps`, so that installing an app never widens what an agent
can do without the operator's explicit, per-agent decision.

## Invariants

### Trust

- The official source's root public keys MUST be compiled into Ravi. Nothing in
  the environment, state or the index MAY add a trusted root.
- `keys.json` MUST verify against a root key; `index.json` against a
  publication key it lists; `blocklist.json` against a block key it lists (or a
  publication key when it lists none). Signatures are detached Ed25519 over the
  exact file bytes.
- Every signed file MUST carry a serial and an expiry. A refresh MUST refuse a
  serial lower than one already accepted, a changed file with the same serial,
  and an expired file. `index.issuedAt` more than a day ahead MUST be refused.
- Fetches MUST be HTTPS (loopback HTTP only for tests), refuse redirects, send
  no credentials and cap sizes. The cache MUST be verified again when read.

### Package and classes

- A package is UTF-8 text files only: no dot files, no symlinks, at most 100
  files, 256 KiB each and 1 MiB in all, with `ravi.app.json` at the root. Its
  tree hash is the Library content hash.
- The class MUST be derived from the manifest, never declared. `compose`: every
  executable command is `ravi`, its target (resolved from the static tokens
  before `{args}`) is a registry command that is not `@CliOnly`, has an access
  contract and is outside the administration groups; a target that mutates, or
  a literal `--execute`/`--apply`, requires `mutating: true`; builtins are
  limited to the manifest readers; app code runs only as `script` operations
  in the sandbox (spec apps/router, "Script Operations"), whose `handoff.command`
  meets the same rules and does not itself set `handoff.outputFlag` or any
  `handoff.flags`. Anything else is `code`.
- The official index MUST list only `compose` apps. A local `code` app needs
  `--allow-code`.
- A published version MUST NOT change: a rebuild with other files for the same
  version MUST fail.

### Install

- `install`, `update`, `rollback`, `allow` are dry-run by default (exit 3) and
  act only with `--execute`. `uninstall` and `revoke` reduce authority and act
  immediately; they are gateway and SDK commands, and a turn runs them
  directly (nothing to approve when power only goes down). `uninstall` removes
  the app for every agent (its files go to the store trash, which only the
  operator restores); from a turn it publishes `ravi.audit.app_uninstall` with
  the agent and session that did it. That event stays in the audit stream:
  nothing notifies the owner, so a description MUST NOT promise that the owner
  sees it. From a turn, `revoke` answers only what it changed, not which
  agents still see the app. `update`, `rollback` and `apps index *` are still
  `@CliOnly` and refuse a runtime context with `APP_STORE_OPERATOR_ONLY`, exit
  3, until they get an owner plan (see `install`).
- `allow` is a gateway and SDK command. From a turn it never exposes the app by
  itself: `ravi apps allow <id> --agent <agent> --execute` records an
  `app-allow` plan (app, target agent, installed version and tree hash, the
  operations and `context.allow` the app carries, and its class) and offers it
  to the owner like `install`. A "no" closes that app for that agent for 30
  minutes, not for other agents. At approval the receipt is read again: an app
  that is gone, or whose tree hash is not the plan's, applies nothing and the
  request reads `failed` with the reason. From the operator's terminal it
  applies as before.
- `install` is not CLI-only: it is a gateway and SDK command. From a turn it
  never installs by itself and is never refused or sent to a terminal: `ravi
  apps install --from <absolute folder> [--allow <agents>] [--trust] --execute`
  records the exact plan (app, version, folder tree hash, the version it
  replaces, the grants it adds or drops, the agents that will see it, whether
  it is trusted) and offers it to the installation owner on the channel that
  reaches them (card on Slack, "aprovo" on WhatsApp; the core does not know the
  channel), and returns `pending` with the request id. Only a contact tagged
  `permission-owner` that holds admin decides; an agent never does. The plan is
  used once, expires in 10 minutes, and a "no" closes the same app (trust or
  install) for 30 minutes. At approval the folder is read again: a different
  tree hash, or an installed version that is no longer the one the plan
  replaces, applies nothing and the request reads `failed` with the reason.
  With `--trust`, the folder's manifest is checked against the approved sha256
  before anything is written, so a changed manifest installs nothing; a trust
  that still fails after the install (disk, permission) reads `failed` with
  "installed but not trusted", never as if nothing happened.
  From the operator's terminal `install` applies directly, `--allow` and
  `--trust` included. An official-index install from a turn is not offered yet
  (`APP_INSTALL_OFFICIAL_FROM_TURN_UNSUPPORTED`, follow-up).
- Installing MUST check the bundle's size and SHA-256 against the index, the
  tree hash, the manifest id and version, and that the derived class and grants
  equal the ones the index shows.
- An id that another source already declares MUST NOT be installed.
- An update MUST wait 24 hours after `publishedAt` unless the version is marked
  `security` or the operator passes `--now`. When the grants change, exposure
  MUST be cleared.
- The store keeps the current and two previous package trees; rollback MUST
  refuse a blocked version.

### Exposure

- Installing MUST expose the app to no agent. Only `ravi apps allow <id>
  --agent <agent> --execute` exposes it, or `install --allow <agents>` (from a
  turn, an owner-approved plan that names those agents).
- For an agent caller, a store app that is not exposed to that agent, or is
  quarantined, MUST be denied before any grant is consulted, including
  `full-access` and `use:app:*`.

### Discovery and run

- Once the store has written (its `sideloaded.json` baseline exists), a state
  app without a receipt that was not in the baseline MUST be invalid.
- A store app MUST live at `$RAVI_STATE_DIR/apps/<id>/`; a quarantined one is
  invalid.
- Before every run of a store app the router MUST check the tree hash against
  the receipt and the cached block list, and refuse on any mismatch.
- Agent file-write tools MUST NOT write `$RAVI_STATE_DIR/apps` or
  `$RAVI_STATE_DIR/app-store` without break-glass.

### Blocking

- The daemon MUST refresh the official source every 6 hours while an official
  app is installed and quarantine every installed version the block list names.
  A failed refresh keeps the last verified list.

## Boundaries

- Third-party sources, private sources and the Console mirror are out of scope.
- `connector` apps (core HTTP executor holding the secret) are reserved and
  refused in this release.
- Shell writes by an agent with a free shell are not covered; that needs an OS
  sandbox (see apps/router).
