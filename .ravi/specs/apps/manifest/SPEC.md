---
id: apps/manifest
title: "Ravi App Manifest"
kind: capability
domain: apps
capability: manifest
capabilities:
  - manifest
  - discovery
  - permissions
  - interfaces
  - operations
  - routing
  - health
  - composition
tags:
  - apps
  - manifest
  - discovery
  - permissions
  - ui
  - ecosystem
  - composition
applies_to:
  - .ravi/specs/apps
  - src/apps/composition.ts
  - src/apps/service.ts
  - src/plugins
  - src/cli
  - src/sdk/gateway
  - src/runtime/context-registry.ts
  - src/permissions
owners:
  - ravi-dev
status: active
normative: true
---

# Ravi App Manifest

## Intent

Define the machine-readable contract that lets Ravi discover, reason about, and
operate apps as first-class ecosystem units.

The manifest binds one CLI implementation to Ravi OS. It declares the app id,
CLI, operations, caller permissions, child-context ceiling, the credential
providers its CLI uses, the Ravi versions it supports, optional semantic UI,
storage, events, artifacts, skills, health checks, and versioning rules. It
does not grant permissions and does not execute code by itself.

Canonical manifest file name: `ravi.app.json`.
Canonical manifest schema: `ravi.app/v1`.

## Invariants

- A Ravi App manifest MUST be declarative metadata. Discovery MUST NOT execute
  app binaries, run health checks, import arbitrary code, or mutate storage.
- A manifest MUST include a stable `id` that matches `^[a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)*$`.
- A manifest MUST include `schema: "ravi.app/v1"`.
- A manifest MUST include `name`, `version`, and `description`.
- A manifest MUST declare one canonical CLI implementation under
  `interfaces.cli`.
- `interfaces.cli.command` MUST identify the real app CLI entrypoint and MUST
  NOT resolve through the public dynamic alias `ravi <app-id>`.
- `interfaces.cli.command` MAY be a registered static Ravi command even when
  its text is `ravi <app-id>`, but only when static command precedence
  guarantees that invocation cannot re-enter the dynamic App Router.
- A manifest MAY declare `interfaces.ui` as a semantic presentation descriptor.
- `interfaces.sdk`, `interfaces.tool`, and `interfaces.stream` MAY describe
  discovery metadata, but MUST NOT define operation executors. New manifests
  SHOULD omit them unless another surface consumes that metadata.
- A manifest MUST declare `context.allow` as an array of explicit Ravi
  capabilities requested for the launched child context. An empty array is
  valid for an app that does not call Ravi services.
- A missing `context` block MUST fail validation. The runtime MUST NOT infer or
  inherit capabilities.
- `context.allow` MUST NOT contain `inherit`, wildcard-by-default behavior,
  context keys, tokens, or credentials.
- A manifest MUST declare `permissions.required`, `permissions.optional`, and
  `permissions.mutating` arrays. Empty arrays are valid.
- Mutating, sensitive, or identity-dependent operations MUST declare
  operation-level `permission` or `permissions`, and each declared capability
  MUST appear in the appropriate manifest permission array. These
  declarations are requirements, not grants.
- A manifest MAY declare `permissions.provider` for app-owned domain
  authorization. Provider declarations MUST satisfy `apps/permission-providers`
  and remain decision hooks, not grants.
- A manifest MAY declare `credentials`: for each credential provider its CLI
  resolves through the credential broker, the flag that picks the connection,
  the health operation and the provider actions each operation performs. The
  block declares and never grants (see "Credential Rules").
- A manifest MAY declare `engines.ravi`, the range of Ravi versions it supports
  (see "Engine Rules").
- A manifest MUST NOT contain secrets, bearer tokens, raw context keys, private
  API keys, or user-specific credentials.
- A manifest SHOULD declare storage ownership when the app persists state. This
  includes database path/table names or file locations, migration notes, and
  retention expectations where useful.
- A manifest SHOULD declare artifacts the app creates, including type, storage
  surface, and lineage fields.
- A manifest SHOULD declare events the app emits or consumes so other agents
  and UIs can observe the app without scraping stdout.
- A manifest SHOULD name the skills that teach agents to operate the app.
- A manifest SHOULD expose health checks for operational readiness. Health
  checks MUST be safe, non-destructive, and support `--json` when CLI-backed.
- A manifest SHOULD declare top-level `operations` for humans, agents, UI, SDK,
  runtime tools, or automations. Every client surface resolves the same
  operation through the App Router.
- A manifest MAY declare operations with `interface: "builtin"` for
  router-owned allowlisted operations such as app help, manifest show, or
  manifest check, and with `interface: "script"` for JavaScript the router runs
  in its sandbox (see `apps/router`).
- App UI declarations MUST satisfy `apps/ui`. They MUST NOT include raw CSS,
  HTML, JavaScript, React components, class names, Tailwind classes, or frontend
  bundles in `ravi.app/v1`.
- Duplicate app ids are a hard conflict. The runtime or discovery index MUST
  reject the later declaration and report both source paths.
- A plugin MAY package one or more apps, but the plugin is only the container.
  The app manifest defines the operational capability. The plugin manifest
  defines packaging and install/discovery behavior.
- An app manifest MUST NOT bypass the Permission Provider Runtime, context-key
  authorization, skill gates, runtime provider boundaries, or plugin
  association rules.
- A CLI operation whose command begins with `ravi` MUST execute the entrypoint
  of the current Ravi process. It MUST NOT resolve an older or different Ravi
  installation from `PATH`, because that creates version skew between app
  discovery and operation execution.
- CLI command declarations MUST be tokenizable into executable plus argv and
  MUST NOT require shell evaluation.
- A manifest MAY declare `hooks` (today only `hooks.prompt`): a CLI operation of
  the same manifest that Ravi runs on every turn of an agent the hook was
  switched on for, putting named blocks in the turn. The hook operation is
  reserved (it never runs as `ravi <app> <op>`), is validated by `apps check`
  without running, and runs only after `ravi apps hooks on` (terminal or the
  owner's approval), pinned to the manifest's sha256. Rules in `apps/hooks`.

## Manifest Shape

The initial manifest contract is:

```json
{
  "schema": "ravi.app/v1",
  "id": "music",
  "name": "Music",
  "version": "0.1.0",
  "description": "Manage playback and playlists.",
  "interfaces": {
    "cli": {
      "command": "musicctl",
      "json": true,
      "health": "musicctl check --json"
    },
    "ui": {
      "routes": [
        {
          "id": "main",
          "path": "/apps/music",
          "label": "Music",
          "icon": "music",
          "view": "library"
        }
      ],
      "views": [
        {
          "id": "library",
          "type": "table",
          "title": "Library",
          "query": {
            "operation": "music.library.list"
          },
          "refreshOn": ["ravi.apps.music.updated"],
          "actions": [
            {
              "id": "sync",
              "label": "Sync",
              "icon": "refresh-cw",
              "operation": "music.library.sync",
              "placement": "toolbar"
            }
          ]
        }
      ]
    }
  },
  "operations": {
    "music.help": {
      "interface": "builtin",
      "handler": "apps.help",
      "mutating": false
    },
    "music.manifest.show": {
      "interface": "builtin",
      "handler": "apps.manifest.show",
      "mutating": false
    },
    "music.permissions.decide": {
      "interface": "cli",
      "command": "musicctl permissions decide --json",
      "mutating": false,
      "inputSchema": "schemas/permission-request.v1.json",
      "outputSchema": "schemas/permission-decision.v1.json"
    },
    "music.library.list": {
      "interface": "cli",
      "command": "musicctl library list --json",
      "mutating": false,
      "outputSchema": "schemas/music-library-list.v1.json"
    },
    "music.library.sync": {
      "interface": "cli",
      "command": "musicctl library sync --json",
      "mutating": true,
      "permission": "music:write",
      "outputSchema": "schemas/music-library-sync.v1.json"
    }
  },
  "context": {
    "allow": [
      "execute:group:artifacts",
      "execute:group:events"
    ]
  },
  "permissions": {
    "required": ["music:read"],
    "optional": [],
    "mutating": ["music:write"],
    "provider": {
      "id": "music.local",
      "version": "0.1.0",
      "interface": "cli",
      "operation": "music.permissions.decide",
      "decisionSchema": "schemas/permission-decision.v1.json",
      "requestSchema": "schemas/permission-request.v1.json",
      "timeoutMs": 500,
      "failClosed": true
    }
  },
  "credentials": {
    "spotify": {
      "connection": { "flag": "--connection", "default": "default" },
      "actions": {
        "music.library.list": ["library.list"],
        "music.library.sync": ["library.list", "playlists.update"]
      }
    }
  },
  "engines": { "ravi": ">=3.261" },
  "storage": {
    "sqlite": [
      {
        "id": "state",
        "kind": "state",
        "path": "$RAVI_STATE_DIR/apps/music/state.db",
        "tables": ["playlists", "tracks"],
        "migrations": "migrations/sqlite",
        "retention": "durable"
      }
    ],
    "files": []
  },
  "artifacts": [],
  "events": {
    "emits": [
      {
        "topic": "ravi.apps.music.updated",
        "when": "playlist changes",
        "durability": "logged",
        "schema": "events/music-updated.v1.json"
      }
    ],
    "consumes": []
  },
  "skills": [],
  "health": {
    "checks": []
  },
  "versioning": {
    "compatibility": "semver",
    "migrations": []
  }
}
```

Fields not used by an app MAY be omitted or left empty, except required fields
listed in `Invariants`.

## Discovery

Discovery SHOULD consider these locations, in order, when the relevant runtime
surface supports them:

- `<repo>/src/apps/<app-id>/ravi.app.json`
- `<plugin-root>/apps/<app-id>/ravi.app.json`
- `$RAVI_HOME/apps/<app-id>/ravi.app.json`
- `<agent.cwd>/.ravi/apps/<app-id>/ravi.app.json` only when future runtime-sync
  explicitly enables workspace app discovery

Discovery MUST parse metadata, validate schema, resolve relative paths, and
build an index. It MUST NOT spawn declared binaries or execute health checks
during indexing.

Manifests generated from CLI import are still ordinary `ravi.app/v1`
manifests. Any import provenance, confidence, or review-required metadata
belongs in the import report, generated spec, generated skill, or explicit
manifest extension supported by the validator; discovery MUST NOT infer trust
merely because a manifest was generated.

## Interface Rules

- `interfaces.cli.command` MUST reference the real implementation CLI, such as
  `musicctl` or a registered non-recursive static Ravi command.
- The public operator command is derived from the app id:
  `ravi <app-id> <operation>`. It MUST NOT be used as the implementation
  command when it would resolve through the dynamic App Router.
- A registered static command MAY be textually identical to the app route,
  such as `ravi apps` for the `apps` manifest, only when static resolution
  wins and the command cannot dispatch back into the same dynamic route.
- `interfaces.cli.json` SHOULD be true for machine-consumed CLIs.
- `interfaces.cli.health` MAY point at a safe non-mutating health command under
  the real CLI implementation, such as `musicctl health --json`. It MUST NOT
  point at the public dynamic alias or at the router-owned
  `ravi <app-id> check`.
- SDK, tool, automation, and Web OS callers SHOULD use the generic App Router
  API. They do not require a separate manifest executor.
- Long-running and interactive behavior remains part of the app CLI and SHOULD
  declare CLI launch/display hints rather than a separate stream executor.
- Compatibility `interfaces.sdk`, `interfaces.tool`, or `interfaces.stream`
  metadata MUST NOT be referenced by `operations.*.interface`.
- `interfaces.ui` SHOULD satisfy `apps/ui` when the app has a visual surface.
  It SHOULD declare semantic routes and views that Ravi Web OS can render with
  the unified design system.
- `interfaces.ui` MUST NOT declare raw styling, frontend code, component
  bundles, HTML, CSS, JavaScript, class names, or Tailwind classes.

## Operation Rules

- `operations` MAY declare named app operations used by any caller surface.
- Operation ids SHOULD be fully qualified dot ids such as `apps.list` or
  `music.library.sync`.
- Each operation MUST declare `interface` as `builtin`, `cli` or `script`.
- Builtin operations MUST declare an allowlisted router `handler`.
- CLI operations MUST declare `command` and SHOULD support `--json`.
- `{args}` MAY appear once in a CLI operation command, only as a complete argv
  token. It expands to separate user-supplied argv elements and MUST NOT be
  embedded in another token.
- Named placeholders such as `{id}` MUST fail validation. `{args}` is the only
  dynamic command token.
- CLI operation commands MUST NOT contain shell operators, command
  substitutions, redirections, or other constructs that require a shell.
- CLI operation commands MUST resolve to `interfaces.cli.command` or to an
  explicitly declared non-recursive static Ravi implementation command.
- CLI operations generated from imported command metadata SHOULD be reviewed
  before agents or UIs rely on them, especially when mutation risk, permission
  metadata, input schema, or output schema came from heuristics.
- CLI operations MUST NOT command back into their own public dynamic alias,
  such as `ravi <app-id> <operation>`, when that prefix is dynamically routed,
  because that recursively re-enters the app router.
- CLI operations MAY use `ravi <app-id> ...` when `<app-id>` is a registered
  static Ravi command and static resolution guarantees no App Router
  re-entry.
- Operations SHOULD declare `mutating` as a boolean.
- Mutating operations MUST declare `permission` or `permissions`.
- Operations SHOULD declare input and output schema references when the
  operation is consumed by UI or automation.
- Operations MAY declare `authorization.resource` to describe the app-domain
  resource protected by a permission provider. Supported derivations are static
  `id`, positional `idFromArg`, named `idFromOption`, and canonical owner
  principals via `ownerFrom: "actor" | "surface" | "executorAgent"`.
- Operations MAY declare `authorization.input.includeArgs` and
  `authorization.input.includeOptions` to expose selected, sanitized operation
  input fields to an app permission provider. Raw payloads and secret-like
  options MUST NOT be sent by default.
- Discovery MUST validate operation metadata without executing operations.

## Composition

An app MAY offer services to other apps (`provides`) and MAY need services from
other apps (`requires`). Both are declarative and read without running anything,
and neither adds an executor or a transport: one app still calls another through
the router, with its own child context (spec `apps/router`, "Composition").

```json
{ "id": "md-render",
  "provides": { "md-render/html": { "version": "1.0.0", "operations": ["md-render.html"] } } }
```

```json
{ "id": "blog",
  "requires": { "md-render/html": "^1" } }
```

- A service key MUST be `<app-id>/<service>`: the id of the app that offers it,
  a `/`, and a service name matching `^[a-z][a-z0-9-]*$`.
- `provides` MUST be an object keyed by service keys, and every key MUST start
  with the declaring app's own id. An app does not offer another app's service.
- Each `provides` entry MUST have `version`, an exact `x.y.z` (digits only, no
  leading zeros, no prerelease, no build metadata), and `operations`, a
  non-empty list of operation ids declared in this manifest, without duplicates.
  An operation that is not listed is not offered to other apps.
- The permission provider operation (`permissions.provider.operation`) MUST NOT
  be offered.
- A change to what an offered operation accepts or returns that breaks an
  existing caller MUST change the service's major version.
- `requires` MUST be an object mapping a service key to a version range. A
  range is one to three space-separated comparators, each one an optional `^`,
  `~`, `>=`, `<=`, `>`, `<` or `=` followed by `x`, `x.y` or `x.y.z`. Anything
  else (`latest`, `*`, `1.x`, a prerelease, an empty string) MUST be a validation
  error, because the semver parser the runtime uses answers "satisfied" for
  text it cannot read.
- An app MUST NOT require one of its own services.
- A cycle in `requires` MUST be a validation error on every app on the cycle,
  and the error MUST name the path (`requires cycle: a -> b -> a.`). An app that
  only leads into a cycle stays valid; it is told, as a warning, that what it
  needs is invalid.
- An app that requires a service MUST declare, in its own `context.allow`,
  everything the providers of that service (and the providers they require)
  declare in theirs: their contexts are issued from its own, so it delegates
  that authority and the manifest is where it is written. `context.allow` is
  explicit and takes no wildcards, so coverage is by the same entry. A
  provider that asks for more is reported like any other unsatisfied
  requirement (`insufficient_authority`, with the entries missing), as a
  discovery warning, and the run is refused.
- A requirement that nothing satisfies (no app with that id, an invalid or
  duplicated one, one that does not offer the service, an offered version outside
  the range) MUST NOT make the manifest invalid. It MUST be a discovery warning
  that names the requirement and the reason, because an app is installed before
  or after what it needs, and the run (not the install) is where it is held back.
- Discovery MUST NOT install, start or query any app to resolve a requirement.
  The answer comes from the manifests discovery already read.
- Requirements and cycles MUST be resolved over every installed source (repo,
  plugin, state), whatever source a listing is asked to show. A source filter
  decides what is returned, not what is satisfied: a state app requiring a plugin
  app is satisfied in the `--source state` view too, and a circle across sources
  is found in both. A duplicate id is flagged over every source for the same
  reason: it is a conflict whichever source a listing shows.
- A manifest that does not parse is still the app its directory names. A
  requirement on it is reported as `invalid` (its manifest is invalid or
  ambiguous), not as `not_installed`, so the operator repairs it instead of
  installing it again.
- An app that neither offers nor needs a service MUST behave exactly as it did
  before these fields existed.

## Permission Rules

- `permissions.required` are authorization requirements the caller must satisfy
  before using the app.
- `permissions.optional` are capabilities that unlock extra app behavior.
- `permissions.mutating` are capabilities required for write, delete, send,
  publish, or externally visible operations.
- The runtime MAY use manifest permissions to preflight, explain, or route an
  operation. It MUST still perform the actual authorization check at execution
  time.
- `permissions` and `context.allow` are different boundaries:
  - `permissions` gates the caller and app-domain action;
  - `context.allow` bounds what the launched CLI may ask Ravi to do.
- Neither declaration is a grant.
- The App Router MUST issue a fresh child context from `context.allow`, bounded
  by parent authority and runtime policy, before launching the CLI.
- The launcher MUST pass only the child `RAVI_CONTEXT_KEY` as Ravi identity.
  It MUST NOT forward the parent key or synthesize session/agent identity env
  vars.
- Apps MUST use `ravi context ...` and public `ravi ...` commands to consume the
  delegated capability.

## Credential Rules

- `credentials` is an object keyed by credential provider id, the id the
  credential broker knows and the one used in
  `use:credential:<provider>:<connection>`. Provider ids follow the broker's
  identifier rule, as connection ids do: lowercase letters, numbers, dot,
  underscore or dash (`^[a-z0-9][a-z0-9._-]*$`), so `google_ads` and
  `my.provider` are provider ids. It has one entry per provider the app's CLI
  resolves through the broker.
- An entry has only `connection`, `health` and `actions`; each is optional.
- `connection.flag` is the long flag the app's CLI reads to pick the broker
  connection (`--connection`); `connection.default` is the connection the CLI
  uses without the flag, written as a broker connection id
  (`^[a-z0-9][a-z0-9._-]*$`). Connection ids belong to each installation: the
  default is a suggestion, and the installer picks another connection with the
  flag.
- `health` names a declared, non-mutating operation that reports the state of
  the connection (configured, active), such as `youtube.health`.
- `actions` maps a declared operation id to the provider actions that
  operation passes to the broker, spelled as the broker receives them, including
  the reads a write performs before or after it. An operation that resolves no
  credential is left out. An operation MAY appear under several providers.
- The block declares and MUST NOT grant. The caller still needs
  `use:credential:<provider>:<connection>` and `execute:<provider>:<action>`;
  the broker alone decides whether an action is a read (provider integrations
  register their reads in code), and a sensitive action still fails in an
  agent turn as `approval_required` (`credentials/broker`).
- The block holds provider ids, operation ids, action names, a flag and a
  default connection name. It MUST NOT hold a secret, a secret path, a token or
  a connection id that only one installation uses.
- The store derives `grants.connections` from the provider ids (spec
  `apps/store`); connection ids never reach the index.

## Engine Rules

- `engines.ravi` is a version range such as `>=3.261` or `^3.261.0`, read by
  the same strict parser as `requires` (one to three comparators).
- The index copies it into the version entry. Installs and updates from the
  official index pick only a version whose range the running Ravi satisfies,
  and an install from a folder refuses a range the running Ravi does not
  satisfy (`APP_ENGINE_MISMATCH`, spec `apps/store`).
- The router does not check `engines` when it runs an operation.

## CLI Process Rules

- App input is argv plus any stdin explicitly documented by the app CLI.
- App output is stdout, stderr, and exit status.
- `--json` is a machine-readable output mode. It is not an App host protocol.
- The manifest MUST NOT declare a private App callback URL, JSON-RPC endpoint,
  or raw runtime socket as a requirement for ordinary operation.
- If a CLI command begins with `ravi`, the router MUST execute the current Ravi
  entrypoint rather than resolving another installation from `PATH`.
- The router MUST execute the command without a shell. User input remains argv
  data even when it contains quoting, substitutions, operators, or redirection
  characters.
- The process working directory MUST default to the app root. Any override
  MUST normalize to a bounded allowed app/package root.
- The launcher MUST build an allowlisted environment and MUST NOT inherit
  unrelated parent credentials or secret environment variables.

## Storage Rules

- Ravi core storage (`ravi.db`) is the OS substrate for agents, sessions,
  routes, permissions, context keys, and core runtime state. It MUST NOT become
  a generic database for arbitrary app domain data.
- The app registry/index MAY be shared. It SHOULD be rebuildable from manifests
  and MAY store manifest path, source, hash, version, validation status,
  health status, and `lastCheckedAt`.
- Domain data belongs to app-owned storage. Stateful apps SHOULD declare
  SQLite databases under `$RAVI_STATE_DIR/apps/<app-id>/<db-id>.db`.
- Apps MUST NOT write unrelated domain state into a shared generic
  `app_data` table.
- `storage.sqlite[]` SHOULD declare:
  - `id`: stable database id such as `state`, `cache`, or `ledger`;
  - `kind`: `state`, `cache`, `artifact-index`, `config`, or `ledger`;
  - `path`: concrete or tokenized path;
  - `tables`: tables owned by the app;
  - `migrations`: migration location or strategy when schema changes exist;
  - `retention`: `ephemeral`, `cache`, `durable`, or a domain-specific policy.
- `storage.files[]` SHOULD declare owned file paths or directories, kind,
  retention, and whether entries are cache, config, generated output, or
  artifact backing files.
- App storage paths SHOULD be relative to the app root or use approved tokens
  such as `$RAVI_STATE_DIR`. They MUST NOT rely on operator-specific absolute
  paths unless the app is explicitly local-only.

## Event Rules

- Events belong to the shared Ravi event plane. Apps declare what they emit and
  consume; they do not own the event ledger itself.
- Artifact metadata belongs to the shared artifact ledger. Apps MAY create
  artifacts, but artifact lineage should stay observable through Ravi artifact
  surfaces.
- `events.emits[]` SHOULD declare `topic`, `when`, `durability`, and payload
  schema or schema reference.
- `events.consumes[]` SHOULD declare `topic`, handler/interface, expected
  payload schema, and whether replay is supported.
- Event durability SHOULD be one of `ephemeral`, `logged`, or `replayable`.
- App-emitted events SHOULD carry `appId`, `correlationId`, and relevant
  `artifactId`, `sessionKey`, `contextId`, or domain entity ids when available.
- Apps MUST NOT require agents or UIs to scrape stdout for state transitions
  that should be observable as events.

## Versioning Rules

- `versioning` is optional. When present it SHOULD be an object; `apps check`
  warns when it is not and does not fail.
- `versioning.compatibility` names the version policy the app follows; the
  scaffold writes `"semver"`. Ravi does not interpret this field: the store
  identifies an installed version by its exact `version` and tree hash, and
  `update` and `rollback` move between exact versions.
- `versioning.migrations` is an array the app owns: identifiers or notes of the
  schema or data migrations between its versions, for reviewers and operators.
  Ravi does not read or run entries of this array. The migrations a declared
  database needs live where `storage.sqlite[].migrations` points, and the
  app runs them, for example through its own CLI; the scaffold, discovery, `apps check` and the store
  never run migrations.
- A `version` change without an entry in `versioning.migrations` is valid; the
  array documents the app's upgrade path, it is not a trigger.

## Validation Rules

- Manifest validation MUST fail on invalid id, missing required fields, unknown
  schema, duplicate app id, malformed interface declarations, or executable
  discovery behavior.
- Manifest validation MUST fail when UI routes, views, queries, or actions
  reference undeclared operations or undeclared views.
- Manifest validation MUST fail when UI declarations include raw styling,
  component, HTML, JavaScript, class, Tailwind, or bundle keys.
- Manifest validation MUST fail when operations have malformed ids, undeclared
  interface targets, invalid target metadata, or invalid `mutating` shape.
- Manifest validation MUST fail when CLI commands require shell evaluation,
  contain an embedded placeholder, contain more than one dynamic placeholder,
  or cannot be parsed into an executable plus argv.
- Manifest validation MUST fail when an operation interface is not `builtin`,
  `cli` or `script`.
- Manifest validation MUST fail when `interfaces.cli` is missing or its command
  resolves to the same dynamic app alias. It MUST accept a textually identical
  registered static command only when static resolution prevents router
  re-entry.
- Manifest validation MUST fail when `context.allow` is present but malformed,
  contains secrets/raw keys, or requests implicit inheritance. A missing block
  in an already-installed v1 manifest MUST warn and resolve to an empty
  capability set; authoring and generation checks MUST still require it.
- Manifest validation MUST fail when router-executed CLI operations recursively
  resolve through `ravi <app-id> ...` for the same app id. It MUST accept that
  text only for registered static commands that cannot enter the dynamic
  route.
- Manifest validation MUST fail when `interfaces.cli.health` resolves through
  the public dynamic alias, targets `ravi <app-id> check`, or invokes a
  mutating/non-health operation.
- Manifest validation MUST fail when builtin operations use handlers outside
  the router allowlist.
- Manifest validation MUST fail when `provides` or `requires` is malformed, when
  a `provides` service key does not start with the app's own id (a `requires` key
  names another app's service), when an offered version is
  not an exact `x.y.z`, when an offered operation is undeclared, duplicated or
  the permission provider operation, when a range cannot be read, when an app
  requires its own service, and when `requires` forms a cycle.
- Manifest validation MUST fail when `credentials` is not an object, a provider
  key is not a provider id, an entry is not an object or has a key other than
  `connection`, `health` and `actions`, `connection` is not an object with only
  a long `flag` and a connection-id `default`, `health` is not a declared
  non-mutating operation, `actions` is not an object, an `actions` key is not a
  declared operation, or an action list is not a non-empty array of action
  names. It SHOULD warn when a provider declares no actions.
- Manifest validation MUST fail when `engines` is not an object or
  `engines.ravi` is not a version range.
- Manifest validation SHOULD warn on missing health checks, missing skill for
  agent-operated apps, missing storage ownership for stateful apps, missing
  event declarations for eventful apps, and human-only CLI interfaces.
- Generic SDK/UI/tool adapters SHOULD be tested against the same App Router
  operation rather than against app-specific executors.

## Validation

- `ravi specs get apps/manifest --mode rules --json` MUST return this
  contract.
- App manifest indexes SHOULD be testable without executing any declared
  binary.
- Duplicate manifest ids SHOULD be covered by a regression test.
- All manifests SHOULD be checked against `apps/cli`.
- UI-backed manifests SHOULD be checked against `apps/ui`.

## Known Failure Modes

- Treating plugin install as a permission grant.
- Executing app binaries during discovery and causing side effects.
- Allowing duplicate app ids and making agent routing ambiguous.
- Shipping a CLI app without `--json`, forcing agents to scrape prose.
- Putting secrets or raw context keys in declarative metadata.
- Declaring permissions in the manifest but skipping runtime authorization.
- Persisting state without declaring ownership, migration, or retention.
- Declaring UI actions that are not backed by operations.
- Letting apps ship raw UI code or styling under the manifest and fragment the
  Web OS design system.
- Defining an app in prose only, with no manifest that UIs, agents, and SDKs can
  inspect.
- Declaring SDK, tool, or stream as independent operation executors.
- Forwarding a parent context key because the manifest omitted a child ceiling.
- Treating `--json` as a private App-to-Ravi protocol.
- Declaring router-owned operations as CLI commands that call the same dynamic
  alias and recurse forever.
- Declaring health checks as the same dynamic app check command and causing
  check recursion.
- Treating declarative CLI commands as shell programs and exposing app args to
  command injection.
- Trusting the semver parser with a range it cannot read: `Bun.semver.satisfies`
  answers "satisfied" for `latest`, `*` or any text, so a typo in `requires`
  would silently accept every version.
- Resolving `requires` at discovery by starting or querying the provider, which
  turns listing apps into running them.
- Finding a cycle only at run time, when both apps are already running and each
  is waiting on the other.
- Adding a provider's `context.allow` to its consumer's at run time, so the
  consumer grows with every provider upgrade and its manifest never shows it.
- Making a missing provider invalidate the consumer's manifest, which forces an
  install order on the ecosystem instead of holding the run back.
- Writing one installation's connection id into `credentials`, so every other
  installation inherits a connection that is not theirs.
- Declaring only the write of an operation that also reads (an update that
  reads the current item first), so the operator grants less than the
  operation asks the broker for.
- Reading a declared action list as an approval or a grant: the broker decides.

## Restricted Turn Calls

- `sandbox` MAY contain only `callableFromRestrictedTurns`, a boolean. Unknown keys or invalid types MUST fail validation. It is a request, never a grant. An app whose folder lives inside the agent's workspace (its cwd), or that imports code from there, never runs from a held turn, trusted or not (`APP_IN_HELD_WORKSPACE`); a workspace that cannot be resolved counts as inside.
- Only the local operator terminal writes trust directly (`ravi apps trust <id> --execute`). `trust` previews without `--execute`. `untrust` revokes immediately without a confirmation brake; it only takes power away, so it is a gateway and SDK command and a turn runs it directly.
- `trust` is a gateway and SDK command. From a turn (gateway, tool, agent) it never writes trust and is never sent to a terminal: `ravi apps trust <id> --execute` records a plan pinned to the manifest path, its SHA-256 and the SHA-256 trusted before (if any), and offers it to the owner on whatever channel reaches them. Only the owner (a `permission-owner` contact with admin) approves, once, within 10 minutes; an agent never does. If the manifest moved or changed before the approval, nothing is trusted and the request reads `failed` with the reason. The turn gets `pending` with the request id.
- Trust pins the manifest path and SHA-256 bytes in private host state. Missing, invalid, changed or removed manifests MUST NOT be callable through this exception. Untrust and uninstall revoke the record. IDs use the same normalization as manifest lookup. Mutations for one app MUST NOT rewrite or restore another app's trust; a concurrent trust operation cannot undo revocation of a different app.
- A held turn that has the shell (spec `permissions/agent-identity`) may take only one literal `ravi apps run|show <id>` app command outside the sandbox, with the host's exact Ravi executable (the other exception, a literal non-`apps` Ravi CLI call, is defined in `runtime/providers/codex`); a turn without shell is not shown the shell and runs an app through the native `apps_run` tool (spec `runtime/native-tools`), which keeps this trust gate: a held turn runs only an app callable from restricted turns and trusted by the operator (`heldTurnAppRunDenial`). Assignment prefixes, operators, redirects, expansions, subshells, alternate executables and dynamic aliases MUST NOT qualify. Quoted literal arguments remain data.
- The matcher MUST require the live turn's `use app:<id>` and store exposure, and recheck trust for every approval. Trust never grants app access, child capabilities or executable power. Human-bridge turns keep their own protocol.
- The call keeps the held turn's credential. The existing router remains responsible for operation authorization, least-privilege child issuance, closed environment and shell-free argv. Protected executors still require their verified human and conversation authority.
