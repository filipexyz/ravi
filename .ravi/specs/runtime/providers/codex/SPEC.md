---
id: runtime/providers/codex
title: "Codex Runtime Provider"
kind: feature
domain: runtime
capabilities:
  - providers
  - codex
  - cli-context
  - runtime-control
tags:
  - runtime
  - codex
  - cli
  - app-server
applies_to:
  - src/runtime/codex-provider.ts
  - src/runtime/codex-hooks.ts
  - src/runtime/codex-hook-guard.ts
  - src/plugins/codex-skills.ts
  - src/runtime/codex-provider.test.ts
  - src/runtime/codex-hooks.test.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Codex Runtime Provider

## Intent

The Codex provider adapts the Codex app-server transport into Ravi's canonical runtime contract while preserving Ravi-owned permissions, CLI context, session state, traces, and response delivery.

## Current Shape

- Provider id: `codex`.
- Execution mode: subprocess app-server JSON-RPC transport.
- Fallback transport: JSON CLI exec exists in code but the app-server path is the active rich integration.
- Session state: thread/session id plus cwd in `RuntimeSessionState.params`.
- Resume: supported only when stored cwd matches current cwd. Ambiguous delivery recovery resumes the same thread and reconciles the logical delivery id before any replay.
- Fork: not supported by provider capabilities, even though native control can fork threads operationally. Canonical fork requires the `runtime/session-continuity/forks` materializer to map Codex threads/turns back to Ravi prompt atoms.
- Partial text: supported through `agent_message.delta`.
- Dynamic tools: disabled. Ravi CLI registry commands MUST NOT be advertised as Codex native dynamic tools.
- Ravi CLI access: model-initiated Ravi operations MUST go through shell commands such as `ravi tasks ...` or `bin/ravi tasks ...` with `RAVI_CONTEXT_KEY` in the shell env.
- Shell env bridge: the Codex app-server receives Ravi runtime env and is launched with an explicit `shell_environment_policy` that allows the shell to inherit only core shell env plus `RAVI_*`, including `RAVI_CONTEXT_KEY`.
- Approvals: mapped into Ravi `RuntimeApprovalRequest`.
- Runtime control: thread list/read/rollback/fork, turn interrupt, and goal get/set/clear through `ravi sessions runtime`. The provider also implements `turn.steer`, used only by the host dispatcher for implicit native steer; the host refuses an explicit `turn.steer`/`turn.follow_up` with `RUNTIME_CONTROL_DISABLED` until the durable attempt-input journal exists (`daemon/restart/crash-recovery`), and host-facing operation lists report them under `disabledOperations`.
- Tool access requirement: `tool_surface`.
- Host session hooks/plugins/spec server/remote spawn: not supported.

## Event Mapping

- `thread/started` -> `thread.started`
- `turn/start` response -> `turn.started` binding when the response carries the native turn before a notification
- `turn/started` -> `turn.started`
- `item/started` -> `item.started` and optionally `tool.started`
- `item/completed` -> `item.completed`, `assistant.message`, and optionally `tool.completed`
- `item/agentMessage/delta` -> `text.delta`
- `turn/completed` completed -> `turn.complete` when the logical delivery is finished; an active goal emits a non-terminal `turn.goal_continuation` raw event and retains the consumer for the next native turn
- `turn/completed` interrupted -> `turn.interrupted`
- `turn/completed` other status -> `turn.failed`
- JSON-RPC approval request -> `approval.requested` / `approval.resolved`
- JSON-RPC dynamic tool call -> defensive synthetic `item.started` / `item.completed` plus protocol-safe semantic failure. It MUST NOT execute a Ravi CLI registry command.

## Native goal controls

`goal.get/set/clear` map to the experimental app-server `thread/goal/get/set/clear` API, documented at https://learn.chatgpt.com/docs/app-server#manage-a-thread-goal. They operate on the same persisted goal as native model tools and `/goal`. Updates without an objective preserve native accounting; `createOnly` reads the existing goal before attempting creation.

Native `budgetLimited`/`usageLimited` map to `budget_limited`/`usage_limited`; native timestamps in seconds map to Unix milliseconds. Full goal notifications and resume snapshots emit canonical `goal.updated` events. A malformed response MUST fail explicitly.

Stored goal control initializes an experimental app-server connection without `thread/start` or `thread/resume`, sends the metadata RPC, then closes the connection. It MUST NOT load the thread: setting an active goal on a loaded idle thread can start native work immediately. Opaque session params preserve a custom `CODEX_HOME` locator for stored control.

## Skill Visibility

- Codex skills are provider-native files under the Codex skills directory. Ravi synchronizes plugin-backed skills during `prepareSession` through `syncCodexSkills`.
- `syncCodexSkills` proves `synced`, not `loaded`.
- The Codex system prompt catalog proves `advertised`, not `loaded`.
- App-server `skills/list` MAY be used to refresh `available` skill metadata for one or more cwds. `skills/changed` MUST be treated as metadata invalidation and SHOULD trigger a later `skills/list` refresh when visibility needs fresh metadata.
- `UserInput` entries with `type=skill` prove a requested skill reference. They MUST be recorded as `requested` unless a later provider signal proves the skill content was loaded.
- Thread start/resume `instructionSources` MAY prove loaded instruction files for a thread. The adapter MAY mark a skill `loaded` only if an instruction source path is matched to a canonical `SKILL.md` path for that skill.
- Codex currently has no stable dedicated `skill.loaded` notification in the app-server event stream. Until one exists or `instructionSources` are matched to canonical skill paths, Codex MUST expose synchronized Ravi skills as `synced`/`advertised` and keep `loadedSkills` empty.

## Invariants

- The provider MUST initialize or resume one native thread before starting a turn.
- The provider MUST pass the stable logical delivery id as `clientUserMessageId` on `turn/start`.
- The provider MUST capture the native turn id from the `turn/start` response even when `turn/started` is delayed or absent.
- The live Codex session handle MUST advertise `ambiguousTurnRecoveryStrategy=reconcile_by_client_message_id`.
- Before replaying an ambiguously delivered turn on resume, the provider MUST reconcile `clientUserMessageId`: hydrate a completed match, reattach to an in-progress match, or inspect an interrupted/failed match. It MAY fork immediately before that terminal turn and replay once only when the host supplied terminal replay authority; otherwise it MUST terminate reconciliation without a second `turn/start`.
- The provider MUST NOT issue a second `turn/start` for an ambiguous delivery before reconciliation finishes. A legacy exact-prompt fallback MAY match only the newest native turn that lacks a client id.
- The provider MUST NOT start overlapping turns on one app-server transport.
- The provider MUST NOT send Ravi dynamic tool definitions to Codex.
- The provider MUST NOT route Codex app-server dynamic tool calls through `hostServices.executeDynamicTool`.
- The provider MUST pass Ravi-owned runtime env, including `RAVI_CONTEXT_KEY`, into the Codex app-server process.
- A reused Codex app-server process MUST be respawned before the next turn when its Ravi env signature differs from the current runtime env.
- The provider MUST launch the Codex app-server with `shell_environment_policy.inherit=all`, `shell_environment_policy.ignore_default_excludes=true`, and an `include_only` glob allowlist that includes `RAVI_*` plus minimal core shell variables. This is required because Codex default shell env exclusions can strip env names containing `KEY`.
- The global Codex Bash hook command MUST resolve to a stable Ravi CLI entrypoint such as `bin/ravi` or the bundled CLI, never to a test file or transient runner script.
- Generated hooks MUST emit `ravi context codex-bash-hook` as the preferred command. They MUST NOT emit `codex-tool-hook` as the preferred command.
- The CLI MUST accept `ravi context codex-tool-hook` as a deprecated alias of `codex-bash-hook` with the same access and payload so stale `~/.codex/hooks.json` files and in-memory Codex workers cannot hard-block Bash, including `ravi pages list|published|publish`.
- The global Codex Bash hook matcher MUST be exactly `^(Bash|shell)$`. It MUST cover both Codex tool names currently observed for shell execution: `Bash` and `shell`.
- Rematerializing hooks MUST replace legacy Ravi groups (old status `ravi codex native tool permission gate`, old command `codex-tool-hook`, or a non-canonical matcher) instead of appending a second group beside them.
- Writing `hooks.json` MUST NOT count as proof that the Bash gate runs. Before starting, resuming or forking a thread on a real `codex` app-server, Ravi MUST call `hooks/list` for the session cwd and require exactly one Ravi gate from the generated file: same command, matcher `^(Bash|shell)$`, event `preToolUse`, enabled, not async. An untrusted gate is trusted for its exact current hash only (`config/batchWrite` of `hooks.state.<key>.trusted_hash`) and listed again. When any of this cannot be confirmed (including a Codex without `hooks/list`), the session MUST fail closed before `thread/start` with an error that says the gate is unverified. Ordinary sessions send `features.hooks=true` and the legacy `features.codex_hooks=true`.
- A reused Codex app-server process MUST be respawned before the next turn when `hooks.json` changes. Thread/resume MUST keep session history.
- The global Codex Bash hook MUST enforce Ravi shell permissions and runtime skill gates only. It MUST NOT rely on `PreToolUse.updatedInput` to inject env because current Codex rejects unsupported updated input for this hook.
- Ravi provider-owned grants such as `full-access` authorize Ravi's permission layer only. They MUST NOT be documented as a bypass for provider-native hooks, global Codex hooks, or external PreToolUse transforms that may still deny a shell command after Ravi allows it.
- The shell env bridge MUST NOT print or embed `RAVI_CONTEXT_KEY` directly in user-visible command text or traces.
- Ravi operations requested by the model MUST execute through the shell/CLI path under the current Ravi context.
- Command/file/permission/user-input approval requests MUST route through Ravi approval handlers.
- An unexpected dynamic tool JSON-RPC response MUST always include normalized `contentItems`; missing output MUST become text fallback, but the semantic result MUST remain a failed tool event.
- A completed native turn without an active goal MUST produce `turn.complete` with provider session state.
- Goals are thread-scoped. The adapter MUST track `thread/goal/updated` and `thread/goal/cleared` independently of physical turn ids and probe `thread/goal/get` on resume with a bounded timeout for older servers.
- While a goal is active, successful physical turn completion MUST NOT close the event queue, mark the host idle, release the logical delivery, or inject another `turn/start`. Codex owns automatic continuation. Successor events MUST retain native thread/turn metadata under the same logical Ravi delivery.
- The adapter MUST accept a successor only on the bound thread after a completed predecessor; late predecessor and child-thread events MUST remain excluded.
- Usage for completed physical goal turns MUST be accumulated into the logical terminal usage. A paused, cleared, blocked, limited, or completed goal MUST release a delivery waiting between physical turns. A failed or interrupted native turn MUST terminate immediately, even when goal state remains active.
- Start/resume notifications MUST remain buffered until the explicit `turn/start` response binds the accepted native turn. An automatic resume turn MUST NOT seize the incoming delivery before that binding.
- A native interrupted turn or interrupt request MUST produce `turn.interrupted`, not `turn.failed`, unless the native process actually fails before interruption can be established.
- A native exit without terminal event MUST become recoverable `turn.failed`. When Codex sent no error event, the failure MUST carry `failureKind=transport` whatever stderr holds, and an app-server connection that drops before the exit is observed MUST end the same way. Failures before the connection is ready (a missing executable, no listener) are setup errors and MUST NOT be classified as transport.
- The provider MUST NOT leak provider stderr to channel responses. The `turn.failed` error MUST be stable text (`Codex CLI exited without a terminal event (code N | signal S)`); the ANSI-stripped stderr tail, exit code and signal go only to logs and the failure `rawEvent` that the trace records.
- The `turn/interrupt` timeout fallback (SIGINT, then SIGKILL after the grace) MUST signal only the process that ran the interrupted turn, and only while that turn is still the active one. Settling the turn, starting the next turn or closing the transport MUST cancel a pending kill from an earlier interrupt.
- A turn whose runtime env carries `RAVI_TURN_HELD_BELOW_AGENT=1` (a person held below the agent; see `cli/context`) MUST run in the `workspace-write` sandbox, never above the agent's own (an agent on `read-only` keeps `read-only` for held turns): it may edit files only inside the turn's cwd, with no extra writable roots, not the host's shared tmp (`excludeSlashTmp`, `excludeTmpdirEnvVar`: other sessions keep files there) and the network off (owner decision 28/11: a held person "precisa conseguir editar"; before that, held turns were `read-only`). `turn/start` MUST send an explicit `sandboxPolicy` on every turn (`workspaceWrite` with `writableRoots: []`, `networkAccess: false`, both tmp exclusions on, or `readOnly`, or `dangerFullAccess`, since an override sticks to later turns), and a thread such a turn starts, resumes or forks MUST open with `sandbox: "workspace-write"` (or the agent's `read-only`) and the restricted native switches (`web_search: "disabled"`, `tools.web_search: false`, `tools.view_image: false`), which run outside the sandbox. A turn without the mark opens with the agent's own security (a restricted agent profile keeps its switches). The provider MUST read the mark from the env the daemon refreshes, never from the agent's process.
- The provider MUST include metadata with thread, turn, and item ids whenever the native event carries them.
- The provider MUST sync Codex skills during `prepareSession` and include the skill catalog in provider instructions.
- Codex `thread.fork` MUST remain a provider-native runtime control until a canonical fork materializer proves parent/child thread mapping, optional child rollback, prompt atom replay, and provider state persistence.
- A provider-local fork used only to recover one failed ambiguous turn MUST NOT advertise canonical `supportsSessionFork`.

## Validation

- `bun test src/runtime/codex-provider.test.ts`
- `bun test src/runtime/codex-hooks.test.ts`
- `bun test src/runtime/public-failure.test.ts`
- `bun test src/runtime/provider-contract.test.ts`
- `bun test src/runtime/model-catalog.test.ts`
- `bun test src/plugins/codex-skills.test.ts`
- `bun test src/runtime/session-trace.test.ts`

## Known Failure Modes

- Dynamic tool call response shape changes can make the native runtime keep waiting after the tool completes; `contentItems` is the app-server contract.
- Reaction-only or silent turns can finish natively but remain active in Ravi if `turn.complete` is not normalized.
- Native raw events may continue while the logical turn is stuck; missing `turn/completed` is an adapter/runtime bug, not normal completion.
- A dropped callback after `turn/start` creates an ambiguous delivery outcome. Resume reconciliation and the host circuit breaker MUST prevent duplicate starts and unbounded recovery loops.
- Synthetic and native dynamic tool item events can both appear from unexpected app-server requests; the adapter MUST dedupe canonical tool lifecycle by tool call id and keep the request non-operational.
- The app-server transport rejects overlapping turns; dispatcher must queue/interrupt instead of yielding concurrent prompts.
- Synthetic tool starts are needed when a completed item arrives without a previous start.
- Cwd mismatch on stored session state must disable resume to avoid attaching to the wrong native thread.
- Model provider/model metadata may be absent and must not break terminal persistence.
- If a shell command cannot see `RAVI_CONTEXT_KEY`, treat it as a runtime/tool-boundary bug. Do not compensate by re-enabling Codex native dynamic tools.
- Runtime control/capability metadata regressions can break dispatcher decisions; `RuntimeCapabilities` coverage must stay aligned with provider behavior.
- Skill sync can be mistaken for loaded state. The adapter MUST not populate `loadedSkills` from `syncCodexSkills` or prompt catalog text alone.

## Restricted app exception

- A held turn with its own `RAVI_CONTEXT_KEY` uses `approvalPolicy: on-request`; any other turn uses `never`.
- A held turn may take one literal call to the host's exact Ravi CLI outside its sandbox, for any command group except `apps` and an installed app's alias, which the CLI rewrites to `apps run` (apps keep their own trust gate). The call names the CLI by its absolute path or as exactly `ravi`. Codex runs an approved command through the shell its envelope names, often a login shell whose profile may rebuild `PATH`, so a bare `ravi` qualifies only when both the turn's `PATH` and that shell (`<shell> -lc|-c 'command -v ravi'`, the turn's `$SHELL` as a login shell when the envelope names none) resolve it to the host's CLI. Relative paths never qualify. Assignment prefixes, operators, redirects, expansions, subshells and alternate executables MUST NOT qualify. With a context key the CLI is a thin client of the daemon gateway and never runs a command locally, and the daemon authorizes the command as the held person; leaving the sandbox only lets the client reach the gateway socket, which the network-less Codex sandbox blocks on Linux (28/11, Convit: every `ravi` command of a held turn returned `GATEWAY_REQUIRED`). Native file changes outside the workspace (an approval request) and generic permission requests stay denied, and the agent's approval handler is never asked for a held turn.
- When the gateway socket exists and connect is refused outright inside a Codex network-less sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1`: probe `refused`, or `error` with `ECONNREFUSED`/`EACCES`/`EPERM`), `GATEWAY_REQUIRED` is `transient: false` / `retryable: false` and tells the agent to ask once to run the same command with escalated permissions (naming the CLI's absolute path as the fallback), and to report the block without repeating it if that escalation is refused. A timeout or any other failure keeps the transient retry path: a busy daemon is not a sandbox. Every turn writes its policy explicitly so an earlier exception cannot persist. The held sandbox and disabled native network/image tools stay unchanged.
- The daemon resolves that held turn's context key again for each native command approval and applies the shared restricted-app matcher. It responds `accept` for that invocation only, never `acceptForSession`. Every file, permission or other request is denied on this path.
- Whatever leaves the held sandbox MUST NOT take code or configuration from the cwd the held turn can write. `bin/ravi` runs Bun with `--no-env-file --config=/dev/null`, so a `bunfig.toml` (with `preload`) or `.env` in the cwd is never loaded by the escalated CLI (security review of #1089, B1). An app whose folder lives inside the agent's workspace never counts as trusted for a held turn and never runs from one, by escalation or through the gateway: the app router refuses with `APP_IN_HELD_WORKSPACE` (B2).
- Native shell argv MUST be decoded only as an exact system-shell `-c`/`-lc` envelope; flattening arbitrary argv into a shell string is forbidden. Ordinary turns retain their existing approval handler.
