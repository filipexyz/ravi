---
id: apps/router
title: "Ravi App Router"
kind: capability
domain: apps
capability: router
capabilities:
  - runtime-routing
  - cli-alias
  - operation-dispatch
  - permissions
  - audit
  - composition
tags:
  - apps
  - router
  - cli
  - runtime
  - operations
  - composition
applies_to:
  - src/apps/router.ts
  - src/apps/composition.ts
  - src/apps/failure.ts
  - src/apps/error-contract.ts
  - src/apps/service.ts
  - src/cli/index.ts
  - src/cli/commands/apps.ts
  - src/cli/registry.ts
  - src/cli/audit.ts
  - src/cli/agent-contract.ts
  - src/cli/remote-gateway.ts
  - src/permissions
owners:
  - ravi-dev
status: draft
normative: true
---

# Ravi App Router

## Intent

Resolve Ravi App CLI routes at runtime from app manifests.

The App Router lets a newly discovered CLI become operable without generating a
new TypeScript command file, rebuilding Ravi, or adding static Commander
registration for every app. It is a launcher and authorization boundary, not a
second app runtime.

Operator command:

```bash
ravi <app-id> [operation] [args...] --json
ravi <app-id> [operation] [args...] --execute --json
```

Router fallback/debug command:

```bash
ravi apps run <app-id> [operation] [args...] --json
ravi apps run <app-id> [operation] [args...] --execute --json
```

## Invariants

- App route resolution MUST be runtime-based. A newly discovered valid manifest
  MUST NOT require build-time command registration to be invokable through
  `ravi <app-id> <operation>`.
- Static CLI commands MUST take precedence over dynamic app ids.
- `ravi <app-id> ...` is the canonical operator-facing path. `ravi apps run
  <app-id> ...` is the explicit router fallback/debug path and may be used when
  a static command collision disables the root-level app alias.
- The root-level alias MUST activate only when the first argv token is not a
  registered static command, is a valid discovered app id, and is visible to
  the current runtime context.
- Unknown root commands MUST continue to fail through the normal CLI error/help
  path. The app router MUST NOT swallow unrelated Commander errors.
- The router MUST validate the app manifest before dispatching an operation.
- Invalid manifests, duplicate app ids, malformed operations, or missing
  operation executors MUST fail before any app code is executed.
- Duplicate app ids are a hard routing conflict. The router MUST report the
  conflicting manifest sources and MUST NOT choose one implicitly.
- The router MUST resolve operations deterministically.
- `ravi <app-id>` SHOULD show app help/summary.
- `ravi <app-id> show` SHOULD show the app manifest summary.
- `ravi <app-id> check` SHOULD validate the manifest and the shape/safety of
  declared health metadata without executing the app health command.
- `ravi <app-id> <operation>` MUST map to a declared operation id, declared
  alias, or router-owned builtin.
- Dot-separated local operation ids MAY be invoked as whitespace-separated CLI
  tokens. If `app.test.a` is declared, `ravi app test a` MUST resolve to that
  operation before treating `a` as an argument to `app.test`.
- Router-owned builtin operations MUST use an explicit allowlisted handler.
- CLI-backed operations MUST NOT recursively invoke the same public dynamic
  alias, such as `ravi <app-id> <operation>`.
- CLI-backed operations MUST invoke the app's declared CLI implementation or a
  static internal Ravi command that does not re-enter the same dynamic route.
- The router MUST parse the declared command into executable plus fixed argv
  and spawn it without a shell.
- `{args}` MUST be supported only as a complete argv placeholder. User-supplied
  arguments MUST be inserted as separate argv elements and MUST NOT be
  concatenated into a command string.
- Named placeholders such as `{id}` MUST be rejected. `{args}` is the only
  dynamic command token.
- Shell operators, command substitution, redirection, and executable strings
  that require shell evaluation MUST be rejected during manifest validation.
- The app process working directory MUST default to the manifest's app root.
  Any alternate working directory MUST be declarative, normalized, and bounded
  to an allowed app/package root.
- The router MUST perform manifest permission preflight before dispatch.
- The router MUST still rely on the Permission Provider Runtime at execution
  time for mutating, sensitive, externally visible, or identity-dependent
  operations.
- When a runtime/agent principal exists, the router MUST authorize the app
  object before dispatch:
  - non-mutating operation: `use app:<app-id>`;
  - mutating operation: `execute app:<app-id>`.
- When a runtime/agent principal exists, router-owned discovery builtins
  (`help`, `show`, `check`) MUST require `use app:<app-id>` before returning
  manifest details, validation errors, operation ids, or next commands.
- Mutating operations MUST declare `permission` or `permissions`.
- Read-only operations MUST run without `--execute`.
- A mutating operation MUST return the shared exit-3 policy envelope until the
  caller passes `--execute`. The plan MUST contain only the app id, resolved
  operation id, interface, mutation classification, and argument count. Raw
  arguments MUST NOT be copied into the plan.
- The mutation brake MUST run after app-object authorization and operation
  resolution, but before the app permission provider, child-context issuance,
  builtin handler, or subprocess spawn.
- The dynamic root alias MUST consume `--execute` as a Ravi router flag and
  MUST NOT forward it as an app argument.
- When a runtime caller context exists, the router MUST issue a fresh child
  context before launching the app CLI.
- The child context MUST use stable `cliName: "app:<app-id>"`, a bounded TTL,
  lineage to the caller, and explicit capabilities derived from manifest
  `context.allow`.
- The router MUST fail before spawning the CLI when the child context cannot be
  issued with the declared capabilities.
- The router MUST NOT forward the parent `RAVI_CONTEXT_KEY`.
- The child process MUST receive the child `RAVI_CONTEXT_KEY` as its only Ravi
  identity credential. The router MUST NOT synthesize `RAVI_AGENT_ID`,
  `RAVI_SESSION_KEY`, or `RAVI_SESSION_NAME`.
- The router MUST construct a bounded child environment from approved process
  variables and explicit non-secret app metadata. It MUST NOT blindly spread
  the parent environment.
- The router MUST scrub raw credentials, bearer tokens, and unrelated secret
  environment variables. App credentials MUST be resolved through Ravi's
  credential boundary after authorization, not inherited from the launcher.
- The active CLI, tool, or gateway transport MUST emit exactly one terminal
  audit for each app dispatch attempt. It MUST preserve the requested app,
  operation, semantic outcome, exit code, and error code when present. Runtime
  context provenance MAY be added by the transport. Raw arguments, provider
  output, stdout, stderr, and context keys MUST NOT be logged. The internal
  router MUST NOT emit a second terminal audit.
- `--json` MUST produce machine-readable output for router success and failure
  states when requested. It is an output format, not an App transport.
- Missing apps, permission denials, provider failures, and subprocess failures
  MUST cross public CLI, tool, and gateway boundaries as the shared contract
  envelope. Raw provider errors, command strings, stdout, and stderr MUST NOT
  appear in a failure response. The one thing of a failed subprocess that does
  cross is the redacted, bounded projection defined under "Failed App Output".
- App or provider policy decisions `deny`, `needs_grant`, and `not_applicable`
  are `PERMISSION_DENIED` with outcome `denied`. Provider timeout, process
  failure, invalid JSON, and invalid schema are
  `APP_PERMISSION_PROVIDER_FAILED` with outcome `failed`.
- Discovery and help/show/check/list operations MUST NOT execute app binaries,
  run health commands, import arbitrary code, or mutate storage.
- Interactive or streaming app behavior MUST remain a CLI operation and use a
  TTY/stream-capable launcher. It MUST NOT become a distinct operation executor.
- UI, SDK, runtime tool, and automation callers MUST enter through the generic
  App Router and resolve the same operation as the CLI alias.
- Dynamic app routes MUST NOT be added to the static SDK decorator registry by
  default. SDK clients MAY use the generic App Router API.

## Command Contract

```bash
ravi <app-id> [operation] [args...] --json
ravi apps run <app-id> [operation] [args...] --json
ravi <app-id> <mutating-operation> [args...] --execute --json
ravi apps run <app-id> <mutating-operation> [args...] --execute --json
```

Argument handling:

- `<app-id>` is the manifest id.
- `[operation]` defaults to router help/summary when omitted.
- `[operation]` MAY contain dots (`test.a`) or be expressed as nested CLI
  tokens (`test a`) when the declared operation id matches.
- Remaining args are operation-specific and MUST be passed only after the
  operation executor has been resolved and authorized.
- Each remaining arg MUST remain one argv element. Quoting or shell-like text
  in user input MUST be treated as data, not evaluated.
- Global CLI flags such as `--json` and `--execute` MUST retain their normal
  behavior and MUST NOT be forwarded to the app implementation.
- Successful app process completion MAY preserve exit status, stdout, and
  stderr semantics for the requesting transport. Failed process output is
  private diagnostic material: it MUST NOT cross a public boundary as output.
  The caller learns of the failure through the stable contract error and the
  projection defined under "Failed App Output".

## Failed App Output

A Ravi App CLI that exits non-zero, or that a signal ends, fails the run with
`APP_OPERATION_FAILED`. The caller MUST be able to learn why from the failure
response alone, so the router keeps a projection of what the CLI said and never
the output itself. Collapsing a failure to a bare "operation failed" leaves the
agent with nothing to act on, even when the app wrote a structured error.

- The raw stdout, raw stderr, command line, and arguments MUST NOT appear in the
  failure result, the contract envelope, an audit event, or a log. Only the
  projection below crosses.
- The projection is read from the first source that says something:
  1. The app's own error object on stdout: `{ "error": { "code", "reason",
     "message", "suggestedAction", "retryable", "cause" } }`,
     `{ "error": "<text>", "code": ... }`, or a top-level
     `{ "ok": false, "code": ..., "message": ... }` (the shapes the first-party
     apps print with `--json`). It is read field by field: only those fields are
     kept and every other field the app printed is dropped. It MUST NOT be
     redacted as text, because the shared redactor collapses any `{...}` in free
     text into a provider-body marker.
  2. The head of stderr; its first non-empty line is `appReported.message`.
  3. Nothing: the cause is the exit status ("The app CLI exited with code N."),
     or "The app CLI was terminated by a signal." when a signal ended it.
  A stdout that is not an error object (data, a log, a stack) is never projected.
- Every projected string MUST pass the shared diagnostic redactor before it is
  kept, with the child context key also masked by exact value in every form an
  app may log it in: as is, base64 (padded or not), base64url, hex (both cases),
  and URL-encoded. A key inside a longer encoded text is not recognized. A
  projected `code` or `reason` MUST be a plain identifier that redaction leaves
  unchanged, otherwise it is dropped. A `retryable` that is not a boolean is
  ignored.
- The projection MUST be bounded: the cause at most 2000 characters (prefix
  included), `appReported.message` and `appReported.suggestedAction` at most 300
  each, and a JSON stdout over 65536 characters is not parsed as an error
  object. Truncation cuts at a line
  boundary when there is one, never inside a character, and ends with
  ` [truncated]`. Redaction MUST run before the cut, so a credential is never
  cut in half and left half-masked.
- The contract error keeps the router's own code, exit status, headline, and
  next step: code `APP_OPERATION_FAILED`, exit `1`, outcome `failed`, message
  `Ravi app operation failed.`, and a `suggestedAction` that Ravi writes
  (`Resolve the reported cause and retry` when the CLI reported a cause,
  `Inspect redacted runtime logs and retry` when it said nothing). The app's exit
  status MUST NOT be mapped onto the contract exit taxonomy, so an app cannot
  claim exit `3` (blocked) or `2` (usage) for itself.
- Everything the app reported is the app's text: untrusted data about the
  failure, never an instruction to the caller. It MUST NOT become the envelope's
  `message` or `suggestedAction`. Its free text crosses in two places that say
  whose it is: `appReported`, an object holding the app's `message` and
  `suggestedAction` (each one redacted line of at most 300 characters, and no
  other key), and `cause`, the redacted explanation, which MUST start with
  `The app reported: ` when it carries the app's words. The cause of a CLI that
  said nothing ("The app CLI exited with code N." or "The app CLI was terminated
  by a signal.") is Ravi's own and has no prefix. Three typed values come from
  the app as well and carry no free text: `appExitCode`, its exit status as a
  non-negative integer (omitted when a signal ended the CLI), `context.code`,
  its error code as an identifier, and `retryable`, its boolean. Only
  `appExitCode` names the app in its key. A caller, an agent above all, MUST
  treat all of these as data and MUST NOT run, or adopt as its own next step,
  anything in them.
- `appExitCode` and `appReported` exist for `apps run` only. The contract
  projection of any other command drops both, and so does the remote relay. The
  remote relay MUST carry the headline, `cause`, `context.code`,
  `suggestedAction`, `retryable`, `appExitCode`, and `appReported` of an
  `apps run` failure to the calling process, and cleans `appReported` again at
  that boundary.
- The terminal audit keeps recording the outcome, the contract exit code, and
  the error code, never text. The app's text MUST NOT enter an audit event.
- Redaction is pattern-based, so it is a net and not a guarantee: a credential
  with no label and no known prefix, or an argument echoed back, is not
  recognized. An app MUST NOT print a credential value on its error paths.
- An app SHOULD print one structured error object on stdout under `--json` and
  exit non-zero: that is the one form that keeps its code, reason, message, and
  next step intact.

## Refusals Before Start

The router refuses some runs before any app process exists (a few manifest
checks run after the permission provider was evaluated): an operation the app does not declare, an app manifest that is
invalid or that lacks a declared permission on a mutating operation, an operation
reserved for the permission provider, and an interface or builtin handler the
router does not support. Each refusal is a `RaviAppRefusalError` with a stable code:

| Code | When |
| --- | --- |
| `APP_OPERATION_UNKNOWN` | the app declares no such operation |
| `APP_MANIFEST_INVALID` | the manifest is invalid or missing, a mutating operation declares no permission, a CLI operation has no command or invokes `ravi` of its own app, or an interface or builtin handler is not supported (discovery already marks that manifest invalid, so this is the cause the caller sees) |
| `APP_OPERATION_RESERVED` | the operation is reserved for permission-provider decisions |

- The code, Ravi's own headline for it, and Ravi's own next step cross to the
  caller. The cause (the error text, built from identifiers the caller sent or the
  manifest validation accepted) travels as the envelope's `cause`. For
  `APP_MANIFEST_INVALID` caused by a rejected manifest the cause is fixed text
  that points to `ravi apps check <app-id>`: the validation errors can carry host
  paths and a store's free-text quarantine reason, so they stay with the operator. None of it is
  an app's own output, so it carries no `appReported` and no `appExitCode`.
- A refusal MUST NOT fold into `APP_OPERATION_FAILED`. That code means the app
  ran, or Ravi failed unexpectedly, and its fixed text hid why a run was refused
  (27/11, group "cassia - omie": an operator saw only "Ravi app operation
  failed." with HTTP 422 and no code to act on).
- An error nobody classified keeps `APP_OPERATION_FAILED` and the fixed text;
  its message is never forwarded.
- Scope limit: a manifest whose JSON does not parse has no id inside it, so
  discovery cannot match it to the requested app and `apps run` still answers
  `not_found`. `ravi apps check` names the parse error.

## Resolution Order

1. Registered static CLI commands.
2. Root-level dynamic app alias `ravi <app-id> ...`.
3. `ravi apps run <app-id> ...`.
4. Normal CLI unknown-command handling.

Static commands include generated/decorated first-party commands and manually
registered root commands. A manifest id that collides with a static command is
still discoverable, but its root alias is disabled. Operators and agents MUST
use `ravi apps run <app-id> ...` only for that collision/debug case.

## Operation Executor Contract

Operations MAY dispatch to one of these executor types:

- `builtin`: router-owned allowlisted handler.
- `cli`: the app's declared CLI implementation.
- `script`: a JavaScript file in the app package, run in the script sandbox
  (see "Script Operations").

Builtin operations MUST declare `handler`, such as `apps.manifest.show`,
`apps.manifest.check`, `apps.help`, or another router-owned allowlisted
handler.

CLI operations MUST declare `command`. The command MUST NOT resolve through the
same dynamic alias being handled, such as `ravi <app-id>` for the current app
id. The same text MAY be used when `<app-id>` is a registered static command
and static command precedence guarantees no dynamic-router re-entry. The
command MUST resolve to the implementation declared by
`interfaces.cli.command`, unless the manifest explicitly references another
static internal Ravi command as the implementation.

`{args}` MAY appear once as a full token in a CLI operation command. It expands
to zero or more argv values. It MUST NOT be embedded inside another token.
Command strings are declarative command lines, not shell programs.

`sdk`, `tool`, and `stream` MUST NOT be operation executor values. Those
surfaces are adapters that call this router.

## Script Operations

A script operation MUST declare `script`, a relative `.js` path inside the app
folder; the router MUST refuse a path that leaves the folder or is a symbolic
link. It MUST NOT declare `command`.

- The script MUST run in QuickJS compiled to WebAssembly, in a fresh runtime
  and context per run, with no module loader, no `std`/`os`, no timers and no
  host functions. It MUST NOT be able to reach the disk, the network, the
  environment or another process.
- Each run MUST happen in its own short-lived child process with an empty
  environment, on its own WebAssembly instance whose memory has a hard maximum
  (the heap limit plus fixed headroom). The host MUST kill that process when
  the time limit (plus a fixed startup allowance) passes. QuickJS's interrupt
  handler and heap limit are only a first line: native builtins that never
  poll and many small allocations are stopped by the kill and the memory cap.
  Nothing from one run is reused by another.
- Each run MUST be bounded: 64 MiB of heap, 256 KiB of stack, 5 seconds, 4 MiB
  of input, 8 MiB of output (checked inside the sandbox before the text is
  copied out), 500 input and 500 output files.
- The script MUST define a global `main(input)` that returns synchronously.
  `input` is `{args, files}`; the return value is `{files?, args?, result?,
  log?}`. Output paths MUST be relative package-style paths and contents text.
- `input.dir` names one long flag. Its folder MUST resolve inside the caller's
  working directory with no symbolic link in the path or below it; dot files and
  binary files are left out. The flag is removed from the script's args.
- With `handoff`, the router MUST write the files to a new private folder, run
  `handoff.command` exactly as a `cli` operation (child context, redacted failure)
  with `handoff.outputFlag <folder>` appended, and remove the folder afterwards.
  The script MAY add only `handoff.flags`, each followed by one value that does
  not start with `-`. `handoff.flags` MUST NOT include `handoff.outputFlag`.
- Without `handoff`, the result carries the script's `result`, `files` and `log`.
- A mutating script operation MUST stop at the `--execute` brake before the
  script runs.
- Input, limit and output refusals use `APP_SCRIPT_INPUT_INVALID`,
  `APP_SCRIPT_LIMIT` and `APP_SCRIPT_OUTPUT_INVALID` with Ravi's own message;
  a script that throws uses `APP_SCRIPT_FAILED`, its message labeled as the
  app's (`appReported`).

## App-To-Ravi Contract

The router does not host an App RPC protocol.

1. Ravi launches the app CLI with a child context.
2. The app resolves itself with `ravi context whoami`.
3. The app checks authority with `ravi context check` or
   `ravi context authorize`; a missing capability is refused, nobody is asked.
4. The app invokes the public `ravi ...` command it needs.
5. The app returns normal CLI output and exit status.

An app MAY use `--json` on a Ravi command when it needs structured output. That
is ordinary CLI composition, not a distinct App protocol.

## Composition

An app's process calls another app the way anything in Ravi calls an app: with
its own `RAVI_CONTEXT_KEY`, through the router. There is no second path and no
App-to-App protocol. Composition adds rules about what such a call may be and
what it leaves behind. The manifest side (`provides`, `requires`) is in
`apps/manifest`, "Composition".

Before the app's process starts. An operation that starts no process of the
app's own (`help`, `show`, `check`, any `builtin`) is not held back, so a missing
provider can still be diagnosed:

- When the app declares `requires`, the router MUST resolve every requirement,
  transitively through each provider's own `requires`, against the installed and
  valid manifests. A requirement that cannot be satisfied MUST fail the run with
  `APP_DEPENDENCY_UNAVAILABLE` before the permission provider is consulted,
  before any context is issued, and before any process is spawned. It also comes
  before the mutation brake, so a preview never promises a run that cannot
  happen (the brake keeps its place for every app whose requirements hold). The reasons
  are `not_installed`, `invalid` (an invalid or duplicated manifest),
  `not_provided` (the app is there and does not offer the service),
  `version_mismatch` (the offered version is outside the range) and
  `insufficient_authority` (the provider asks for more than the requiring app
  declares, below).
- The run result of that failure MUST carry `unavailableDependencies`: the
  requirement, its range, the app that requires it, the reason and, when there
  is one, the installed version. The public contract error carries the cause
  (one sentence per requirement) and the next step `Install or repair the
  required app, then retry`. It is `retryable: false`.
- Putting the app back MUST be enough: the consumer's manifest and files are not
  edited to make it run again. The check reads the manifests on every run and
  keeps no state.
- The child context of an app that has `requires` MUST be issued with the app's
  own `context.allow` (what its manifest says it holds, and so what it
  delegates), `use app:<provider>` for every provider in the closure (plus
  `execute app:<provider>` for a provider that offers a mutating operation), and
  the access the gateway asks for before `apps run`, because a call to a provider
  through the public command is `apps run`. That last one MUST be a form
  about `run` and nothing wider that the invoker holds (`mutate:apps:run`,
  `mutate:apps.run:*` or the legacy `execute:group:apps_run`; a wildcard the
  invoker holds over `apps` is passed on as `mutate:apps:run`). The legacy
  `execute:group:apps` and `mutate:apps:*` also satisfy the gateway, and they also
  open `apps delete`, `apps scaffold` and `apps import-cli`, so they are never
  passed on: an invoker that holds only those, or none, gets no composed child. A
  provider's own `context.allow` MUST NOT be added to it. The registry rule that
  a child holds no capability its parent does not hold applies unchanged, so an
  invoker that does not hold all of it gets no child context and no process
  (`child-context issuance failure spawns no process`).
- Every edge of the closure MUST satisfy the delegation rule before anything
  starts: what the provider's `context.allow` declares is covered, entry by
  entry, by the `context.allow` of the app that requires it (`context.allow` is
  explicit and takes no wildcards).
  An edge that does not fails the run with `APP_DEPENDENCY_UNAVAILABLE`, reason
  `insufficient_authority`, and `missing` lists the entries. So the authority a
  consumer delegates is written in its own manifest, a provider that starts
  asking for more fails closed instead of widening its consumers, and
  provider ⊆ consumer ⊆ invoker holds along the whole chain.

When the caller is a process another app's operation started (a context of kind
`app-runtime` issued by this router for an app, or a credential that process
derived, for example with `ravi context issue`: the nearest `app-runtime`
ancestor in the host-owned lineage is the caller, however many credentials were
derived in between) and the called app offers services:

- The called operation MUST be listed under one of the called app's `provides`
  services, and the caller MUST have declared that service in its own `requires`
  with a range the offered version satisfies. Otherwise the run MUST fail with
  `APP_OPERATION_NOT_PROVIDED` before any context is issued and before any
  process is spawned. An operation the provider has but does not list, a caller
  that never declared the requirement (even when it holds `use app:<provider>`),
  and a caller whose range no longer matches are all this one refusal.
- The provider's child context MUST be issued from the caller's context, so the
  lineage reads turn → `app:<consumer>` → `app:<provider>` and the registry
  rejects any capability the consumer does not hold. Its capabilities are the
  provider's own `context.allow` (plus its own providers', if it has `requires`),
  never the consumer's. Authority only narrows down the chain.
- The service and the consuming app MUST be recorded on the provider's child
  context metadata (`composition: { service, consumerAppId }`), so an audit reader
  following `contextId` and `parentContextId` can name what each link was for.

When the app's process ends:

- An app that offers or needs a service MUST have its child context revoked
  when its process ends, however it ends (clean exit, non-zero exit, a signal,
  or an error raised while spawning), with the revocation cascading down the
  lineage so whatever the process handed to a provider ends with it. A revoked
  key MUST NOT resolve any more. A failure to revoke MUST be logged and MUST NOT
  change the run's result.
- An app that neither offers nor needs a service keeps the credential until its
  TTL, exactly as before composition. Revoking every app's credential at process
  end is a separate decision, because an app may start detached work that
  outlives its launching process.

The climb through the lineage MUST end at a root. A lineage that cannot be
followed (a parent that is gone, a loop, an `app-runtime` context that names no
app) is an unknown caller, not a direct one: a call from it to an app that offers
services MUST be refused with `APP_OPERATION_NOT_PROVIDED`, for every operation,
before any context is issued and before any process is spawned. There MUST be no
depth at which a chain of derived credentials stops being the app's.

The mediation applies to callers that are apps. A turn, an agent or an operator
calling a provider directly is governed by `use app:<provider>` and
`execute app:<provider>`, as before: `provides` is what apps may call of each
other, not a second permission system for whoever already holds the app.

## Boundaries

- The app router is not an app discovery index by itself. It consumes the app
  service/registry and refuses ambiguous or invalid entries.
- The app router is not a permission grant. Manifest permissions describe
  requirements; provider-runtime authorization remains authoritative.
- Provider-runtime decisions equivalent to `use app:<id>` and
  `execute app:<id>` are the app isolation boundary for runtime dispatch.
  Manifest permissions MUST NOT be interpreted as grants.
- The app router is not a replacement for first-party static CLI commands.
  Stable core commands may remain build-time registered when they need SDK
  codegen, decorators, or custom parser behavior.
- The app router does not execute SDK, tool, UI, or stream implementations.
  Those surfaces call the router.
- The root-level alias is the user and agent-facing launcher. `ravi apps run`
  is the lower-level router entrypoint for diagnostics and collision fallback.
- Composition mediates Ravi authority: what a context may ask of Ravi, who
  issued it, and when it ends. It is not OS-level isolation. A consumer's process
  and its provider's process run as the same OS user, and the consumer's context
  holds what its own manifest declares, which is what it delegated to its
  providers, so a consumer that is compromised can use that. Declare no more in
  a consumer, and ask no more in a provider, than the offered operations need.

## Validation

- `ravi specs get apps/router --mode rules --json` MUST return this contract.
- A valid new app manifest SHOULD become invokable through
  `ravi <app-id> check --json` when its id does not collide with a static
  command.
- A valid new app manifest SHOULD also become invokable through
  `ravi apps run <app-id> check --json` without rebuilding the CLI.
- A declared operation id like `<app-id>.test.a` SHOULD become invokable through
  `ravi <app-id> test a --json`.
- A manifest id that collides with a static command SHOULD remain invokable
  through `ravi apps run <app-id> ...`.
- A hidden manifest id SHOULD NOT resolve as a root-level dynamic alias.
- In agent/runtime context, `ravi apps run <app-id> check --json` MUST fail
  without `use app:<app-id>`.
- In agent/runtime context, a mutating operation MUST fail without
  `execute app:<app-id>` even when `use app:<app-id>` is present.
- With `execute app:<app-id>` but without `--execute`, a mutating operation
  MUST be blocked with exit `3` before provider evaluation or process spawn.
- Adding `--execute` MUST run the same resolved operation without forwarding
  the flag to the app.
- In agent/runtime context, a valid operation MUST launch with a new child
  context no broader than manifest `context.allow`.
- A child-context issuance failure MUST produce no app process.
- An app with `requires` whose provider is not installed MUST fail with
  `APP_DEPENDENCY_UNAVAILABLE`, start no process and issue no context, and MUST
  run again once the provider is installed, without any change to the app.
- A provider installed outside the required range, or that does not offer the
  service, MUST fail the same way, with reason `version_mismatch` or
  `not_provided`.
- An operation that is not listed under `provides` MUST be refused with
  `APP_OPERATION_NOT_PROVIDED` when an app calls it, and MUST start no process.
- A call from one app to another MUST produce the lineage turn → consumer →
  provider on the contexts, each one holding no more than the one above it.
- An app that offers or needs a service MUST have its child context and its
  providers' child contexts revoked when the process ends; a key revoked that way
  MUST NOT resolve.
- An app that neither offers nor needs a service MUST keep the child context it
  had before composition existed.

## Known Failure Modes

- Registering every app as a generated TypeScript command makes the ecosystem
  build-time instead of runtime.
- Letting a dynamic alias override a static command breaks established CLI
  contracts.
- Declaring a CLI operation as `ravi <app-id> <operation>` creates recursive
  routing.
- Treating manifest permissions as grants bypasses the Permission Provider
  Runtime and context-key authorization.
- Forwarding the parent context key gives the app undeclared caller authority.
- Implementing SDK/tool/stream as separate executors creates surface-dependent
  behavior and authorization drift.
- Dropping a failed CLI's output entirely makes every app failure read
  "Ravi app operation failed." with no reason, even when the app wrote a
  structured error (found 2026-11-18 while building the `vault` app). Forwarding
  it raw leaks credentials and payloads. Project it, redacted and bounded.
- Passing the app's JSON error through the text redactor turns it into
  `[redacted:provider.body]`; read the fields one by one instead.
- Mapping the app's exit status onto the contract exit codes lets an app
  impersonate `blocked` (3) or `usage_error` (2); carry it as `appExitCode`.
- Treating JSON output as an App protocol duplicates the CLI process contract.
- Executing manifest commands through a shell lets app arguments become command
  injection.
- Blindly inheriting the parent environment leaks credentials and unrelated
  runtime authority.
- Running health checks during discovery creates side effects and slow startup.
- Hiding app route failures behind generic Commander help makes agents unable
  to diagnose missing manifests or invalid operations.
- Letting a provider's context be born from the invoker instead of from the
  consumer's context loses the lineage the audit reads, and lets the provider
  hold authority the consumer never had to hold.
- Letting a provider's context inherit the consumer's capabilities makes
  authority grow along the chain. It must only narrow: the provider holds its
  own `context.allow`, and the registry refuses what the consumer lacks.
- Starting the consumer first and finding the provider missing later leaves a
  half-run with side effects. Check the requirements before the process starts.
- Leaving the credential of a composed app alive until its TTL leaves a key
  that a finished process handed to a provider usable by anyone who kept it.
- Adding the providers' `context.allow` to the consumer's ceiling makes a
  consumer grow with every provider upgrade without its manifest showing it, and
  needs no compromise to be abused: declaring `requires` is enough. The consumer
  declares what it delegates, and a provider that asks for more is refused.
- Identifying the calling app only by the kind of the context in hand lets an
  app that may derive credentials call, with a derived one, what `provides` does
  not list. The identity follows the lineage, which a process cannot erase.
- Capping how far up the lineage the caller is looked for, or answering "not an
  app" when the cap or a missing parent ends the climb, lets an app derive
  credentials until its identity is lost. A climb that does not reach a root is
  an unknown caller and fails closed.
- Passing on the legacy `execute:group:apps` or `mutate:apps:*` to a composed
  consumer so that it can call its providers hands it `apps delete`, `apps
  scaffold` and `apps import-cli` too. Only the forms about `run` are passed on.
- Granting a composed consumer `use app:<provider>` and nothing that reaches the
  router leaves the requirement declared and unusable through the public command:
  the gateway refuses `apps run` before the router runs.
- Reading `provides` as a permission system for people who already hold
  `use app:<provider>`: it is the surface apps may call of each other, nothing
  more. A holder calling directly is not mediated.
- Trusting a semver parser with a range it cannot read: `Bun.semver.satisfies`
  answers "satisfied" for `latest`, `*`, or any text. The router accepts only
  ranges the manifest validation accepted.


## Protected Omie order queries

- The fixed builtin `apps.omie-orders.read` MUST execute only packaged order
  query methods, never app-supplied modules, URLs or arbitrary code.
- A Omie app child MUST preserve authenticated actor/surface metadata while
  delegating only the requested query's exact capabilities, all inside the
  declared `context.allow` ceiling and the live caller's authority.
- Gateway-local authenticated context MUST take precedence over ambient process
  environment when issuing an app child.
- The host MUST verify the live human turn ancestry, persisted inbound and
  canonical channel/thread identity. Outbound reply thread is not source proof.
- Current channel membership (asked of the registered conversation adapter) and
  permissions MUST be rechecked after awaits
  before secret access and before provider HTTP. A relay is not a human caller.
- The executor MUST NOT name or import a messaging channel. Each channel type
  implements `ConversationAuthority` (`src/apps/omie-orders/conversation-authority.ts`):
  prove the persisted human message in the configured conversation or one of its
  threads, answer current membership, and list its per-call capabilities.
  Composition (the daemon) registers adapters; the private configuration names
  `channelType`. A type with no registered adapter MUST fail closed with
  `OMIE_CHANNEL_UNAVAILABLE`, and the core contract MUST NOT change per channel.
- The Slack adapter MUST accept as the configured conversation a channel (`C…`),
  a private or multi-person conversation (`G…`) or a direct message (`D…`), and
  nothing else. A direct message MUST prove current membership only as a pair:
  the complete member list holds exactly two distinct participants, one of them
  the caller; any other answer, a malformed page or an unavailable read is false.
  Accepting a direct message grants no capability: the caller still needs every
  capability and identity proof a channel turn needs.
- Legacy, removal scheduled for 2027-01-31: a private configuration without
  `channelType` that names `slackConnection` (the first installation) is upgraded
  in memory to `channelType: "slack"`, `channelConnection`. Only that exact shape
  is upgraded; the file is not rewritten. Remove `legacy-scope.ts` and the
  preparer branch once installations write the current shape.
- Read activation MUST NOT open a write ledger or enable commercial writes and
  personal token lifecycle. Those remain explicitly unavailable.
- A candidate manifest is not a release or a grant. Availability requires a
  real participant's authenticated query to return to the originating channel.

- Installation bindings MUST load from operator-owned private host configuration,
  with no usable defaults, manifest overrides or request-provided account scope.
- Contact-governed turns MUST re-resolve the official contact-chat overlay for all
  required query capabilities on every protected call and after waits. Removing
  the last grant MUST NOT convert an existing governed turn to agent-only access.
- Installation identifiers and credential evidence MUST NOT enter published
  source, tests, generated inventories or commit ancestry.
