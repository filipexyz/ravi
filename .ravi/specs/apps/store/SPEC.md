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
- A command of the package MUST NOT name a file outside the package in the
  forms below. The router runs each command with the installed copy as its
  working directory, and the tree hash covers only that copy, so the
  executable is a bare name looked up in `PATH` or a path relative to the app
  folder, and no static argument of the template (a token, or the value after
  `=` in a token that starts with `-`) is an absolute path, a home path (`~`)
  or a relative path with a `..` segment. This is a static check of those
  token forms, not a guarantee that the command reads nothing outside the
  copy. It does not see: a value glued to a short flag (`-r/abs/x.js`), a
  `file:` URL, an assignment that does not start with `-` (`env FOO=/abs`,
  `NODE_OPTIONS=--require=/abs`), a value inside a compound token
  (`--out=a:/abs`), or code and shell passed inline (`sh -c '...'`,
  `bun -e '...'`). Nor does it see what the app's own code imports or
  reads at run time. Being lexical, it also refuses some forms that do not
  escape: an absolute system executable (`/usr/bin/env`, `/usr/bin/python3`:
  write the bare name), a `~` the spawn never expands (`--out=~/x`) and a URL
  with a `..` segment. `ravi` (by name or as the last path segment) is exempt: the router
  runs it as the running CLI. Arguments the caller passes through `{args}` are
  data and are not checked. Every command site counts: `interfaces.cli.command`
  and `interfaces.cli.health`, `health.checks[].command`, CLI operations and
  script handoffs. Install, update and rollback refuse such a package with
  `APP_COMMAND_OUTSIDE_PACKAGE` (exit 1) before the active copy or the receipt
  changes (the inspection's temporary folder is removed; an official install or
  update may already have refreshed the source cache). The fix is an
  interpreter from `PATH` with a relative script (`bun ./cli.ts {args}`).
  Passing this check does not make a file executable: package files are
  written with mode 0644, so a relative executable (`./bin/run.sh`) passes the
  check but cannot be started directly.
- The official index MUST list only `compose` apps. A local `code` app needs
  `--allow-code`.
- `grants.connections` MUST be derived from the manifest's `credentials` block
  (spec apps/manifest, "Credential Rules"): the sorted provider ids, never a
  connection id, which belongs to each installation. Declaring credentials
  grants nothing and does not change the class. `grants.hosts` stays empty; it
  is reserved for the `connector` class.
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
  agents still see the app. `apps index sign` is a gateway and SDK command:
  from a turn it is an owner request (`owner-command` plan `apps.index.sign`)
  for `index.json` or `blocklist.json` only, by absolute path. `keys.json`
  (the root of trust) MUST NOT be signed from a turn. The key MUST be inside
  the Ravi signing-key folder (`RAVI_APP_SIGNING_KEYS_DIR`, default
  `~/.ravi-keys`). The card shows the resolved path, size, full sha256 and
  what the signature vouches for (serial and the apps and versions, or the
  blocked entries), marked as from the file the agent gave, plus a digest
  of every entry with its tree (`sha256` of the sorted `id@version:tree`,
  16 hex), so two files with the same names and other trees read
  differently. The approval
  reads the file once, checks the sha256 of those bytes and signs those same
  bytes (no second read), and writes the `.sig` atomically; a changed key
  signs nothing. The private key never leaves the host. The other `apps index *`
  commands are still `@CliOnly` and refuse a runtime context with
  `APP_STORE_OPERATOR_ONLY`, exit 3.
- An agent an `allow` or `install --allow` plan names MUST exist when the plan
  is built (`APP_ALLOW_AGENT_NOT_FOUND`, nobody is asked) and when it is
  applied. The exposure write checks the installed tree hash on the same
  receipt read it writes (`setExposure(..., { expectedTreeHash })`), so an
  approval never exposes a version the owner did not see.
- A request with no agent behind it (a contact's turn, an automation) shows
  the owner its session, channel and contact instead of "an agent".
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
  `--trust` included.
- An official-index `install <id>` and `update <id>` from a turn are owner
  requests too (`app-install` plan, `origin: official`). The turn picks the
  version, downloads it and verifies it against the signed index (size,
  SHA-256, tree hash, class and grants), applying the 24-hour wait unless
  `--now` is passed, which the owner's card states. The verified files are kept
  in the store's staging folder (`<store>/requests/`, one folder per version
  and tree), so the approval downloads nothing. Two pending requests can share
  a copy, so applying one MUST NOT remove it: copies are pruned when one is
  staged or applied, after one hour (a request waits 10 minutes) and past 20
  copies, oldest first. One asker (agent, or session when there is no agent)
  MUST NOT keep more than 3 official requests waiting; a fourth is refused
  with `APP_OFFICIAL_REQUESTS_PENDING` before anything is downloaded or
  staged. The quota is the agent's, not the person's: on a shared agent one
  contact can hold the three places. At approval the staged copy MUST still
  hash to the approved tree,
  the version MUST NOT be in the cached blocklist, and the installed version
  MUST be the one the plan replaces; otherwise nothing is applied. When the
  grants change, the card says that every agent that sees the app loses it,
  and lists the ones that saw it when asked (an agent allowed in between
  loses it too). Without
  `--execute` nothing is staged and the index cache is not saved.
- `rollback` from a turn is an owner request (`origin: rollback`): the plan
  pins the kept version and its package folder. At approval the store's
  rollback target MUST still be that version and folder, and the installed
  version the one the plan replaces.
- Installing MUST check the bundle's size and SHA-256 against the index, the
  tree hash, the manifest id and version, and that the derived class and grants
  (`connections` included) equal the ones the index shows.
- A provider added to or dropped from `grants.connections` is a change of
  grants. The owner's card names every one, as `credential provider <id>`,
  ahead of context and operations, and caps only those other entries, so no
  number of providers or operations hides a provider. Each id the broker
  accepts is shown whole, never cut and with its `_` kept; one whose `_` could
  pair into italics (`legacy_`) is shown as inline code. A card too long for
  one Slack section goes out in several, so every provider still reaches the
  owner (see `permissions/profiles`). The terminal plan
  prints `credentials: <providers>`. The diff of providers is computed apart
  from `grantsDiff`, whose shape the `update` and `rollback` results already
  declare, and the plan carries it apart from `grantsAdded` and
  `grantsRemoved` (`credentialProviders`).
- `engines.ravi` binds installs. Without `--version`, an official `install`
  or `update` picks the newest version whose range the running Ravi satisfies
  and skips the others; when none is left it fails with
  `APP_NO_INSTALLABLE_VERSION`. A version named with `--version`, and an
  install from a folder, whose range the running Ravi does not satisfy fail
  with `APP_ENGINE_MISMATCH`.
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
- After the tree hash matches, the router MUST refuse a store app whose
  installed manifest names a file outside its copy with
  `APP_COMMAND_OUTSIDE_PACKAGE`, exit 3, naming the relative form
  (`bun ./cli.ts`) and the reinstall step with `--allow-code`; the public
  contract of `apps run` and of the `ravi <app>` alias keeps that code, exit
  and next step, and names no host path. This covers apps installed before
  the install check existed; nothing is repaired automatically. Discovery keeps
  listing such an app as valid, so the refusal is this typed one and not a
  generic invalid manifest.
- `ravi apps verify` MUST list each such command as a problem of the installed
  app, read from the same files its tree hash was computed on, so the report of
  one app does not depend on any other app root being readable, and `ravi apps check` MUST report it as an error for a store app and as
  a warning for any other app (a sideloaded or repository app has no approved
  copy, but the store would refuse to install it as it is).
- Not covered here: the turn-hook runner (spec apps/hooks) spawns a store app's
  hook command without the tree-hash or command-path checks of the router.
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
