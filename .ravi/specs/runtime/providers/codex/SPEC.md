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
  - src/runtime/codex-mcp-isolation.ts
  - src/runtime/codex-mcp-isolation.test.ts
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
- Dynamic tools: the short Ravi native set only (spec `runtime/native-tools`): `media_send`, `pages_ship` and `apps_run`, filtered by the authority of the current turn. The rest of the Ravi CLI registry (about a thousand commands) MUST NOT be advertised as Codex native dynamic tools. Until 28/12/2026 no Ravi tool was advertised (rule of May, commit ec977dcce, because the whole CLI would have filled the context); the short set was enabled at the operator's request (Slack DM, 28/12/2026 12:20Z: "liberando as ferramentas do ravi nativamente … ferramentas do ravi não devem nem aparecer na lista de ferramentas se não tiver a permissão").
- Ravi CLI access: model-initiated Ravi operations outside the native set MUST go through shell commands such as `ravi tasks ...` or `bin/ravi tasks ...` with `RAVI_CONTEXT_KEY` in the shell env.
- Shell env bridge: the Codex app-server receives Ravi runtime env and is launched with an explicit `shell_environment_policy` that allows the shell to inherit only core shell env plus `RAVI_*`, including `RAVI_CONTEXT_KEY`.
- Approvals: mapped into Ravi `RuntimeApprovalRequest`.
- Runtime control: thread list/read/rollback/fork, turn interrupt, and goal get/set/clear through `ravi sessions runtime`. The provider also implements `turn.steer`, used only by the host dispatcher for implicit native steer; the host refuses an explicit `turn.steer`/`turn.follow_up` with `RUNTIME_CONTROL_DISABLED` until the durable attempt-input journal exists (`daemon/restart/crash-recovery`), and host-facing operation lists report them under `disabledOperations`.
- Tool access requirement: `tool_surface`.
- Host session hooks/plugins/spec server/remote spawn: not supported.
- MCP: Codex's own MCP servers are disabled at launch. Registered servers
  (`mcp`) are reached only through `ravi mcp tools` and
  `ravi mcp call --execute` in the shell tool, under the same
  `use:tool:mcp__<server>__<tool>` check as every runtime.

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
- JSON-RPC dynamic tool call -> synthetic `item.started` / `item.completed` around the host call. A tool listed for the current turn runs through `hostServices.executeDynamicTool`, which authorizes it again with the turn's authority; any other name returns a protocol-safe semantic failure and runs nothing.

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
- The provider MUST send Codex only the native tools the current turn may use, read again for every turn (`listDynamicTools`); with none, `dynamicTools` is null.
- Codex keeps the tools a thread was opened with: when a turn's native tool list differs from the open thread's, the provider MUST respawn the app-server and reopen the thread with the turn's list before `turn/start`.
- The provider MUST route a Codex dynamic tool call through `hostServices.executeDynamicTool` only for a tool in the current turn's list; any other call is refused before the host.
- The provider MUST pass Ravi-owned runtime env, including `RAVI_CONTEXT_KEY`, into the Codex app-server process.
- A reused Codex app-server process MUST be respawned before the next turn when its Ravi env signature differs from the current runtime env.
- The provider MUST launch the Codex app-server with `shell_environment_policy.inherit=all`, `shell_environment_policy.ignore_default_excludes=true`, and an `include_only` glob allowlist that includes `RAVI_*` plus minimal core shell variables. This is required because Codex default shell env exclusions can strip env names containing `KEY`.
- The global Codex Bash hook command MUST resolve to a stable Ravi CLI entrypoint such as `bin/ravi` or the bundled CLI, never to a test file or transient runner script.
- Generated hooks MUST emit `ravi context codex-bash-hook` as the preferred command. They MUST NOT emit `codex-tool-hook` as the preferred command.
- From the installed bundle, the generated hook MUST run the minimal entry `dist/bundle/codex-hook.js` (`src/cli/codex-hook-entry.ts`) with the arguments `context codex-bash-hook` and the Bun guard flags, and MUST fall back to `dist/bundle/index.js` when that file is absent. Why: Codex starts one process per Bash call and the full bundle cost about 2 s of CPU and 410 MB per call only to forward the payload (study of 05/12/2026, O4a). The entry MUST take the same allow/deny decision as the full CLI for this command wherever the full CLI gives one: it dispatches to the gateway and refuses in JSON on any failure (unreadable gateway configuration, no gateway with or without a runtime context key, unexpected arguments, transport, 401, 403, invalid response); it never allows by itself. It first does what the full CLI does first, in the same order: it reads `<state dir>/.env` with the CLI's precedence (an inherited non-empty value wins), so a gateway configured only for the installation is reached and a `RAVI_CONTEXT_KEY` from that file counts as the process's own key; then it refuses an app hook child without its own context key (`APP_HOOK_NO_RAVI_ACCESS`) before any gateway configuration or default credential is read. The form of a refusal differs where the full CLI has no hook answer: the full CLI renders its contract error and exits (3 for the app hook guard, 1 for an unreadable env file), the entry answers a PreToolUse deny in JSON and exits 0.
- The entry MUST be STRICTER than the full CLI in exactly these cases, where the full CLI ends without a PreToolUse decision and Codex 0.174, under its default `onFailure: continue`, would let the Bash call run: (1) `<state dir>/.env` exists but cannot be read (`EACCES`): the full CLI exits 1 while loading it, the entry denies with the cause; (2) an app hook child without its own key and with a valid default credential, (3) without one, (4) with a context key made of blanks: the full CLI exits 3, the entry denies with `APP_HOOK_NO_RAVI_ACCESS`. In all four the gateway is never asked. Why: an exit with no decision is a skipped gate, not a refusal; the guard exists to stop a hook child from acting as the operator, so the hook must refuse, not step aside. These are the only intended differences; any other difference from the full CLI is a defect.
- The generated governance hook (matcher `Bash`, not the human bridge hook) MUST carry `onFailure: "block"`, and inspection MUST ask to rewrite a governance hook without it. Why: Codex 0.174 (`HookFailurePolicy`, `codex-rs/protocol/src/hooks.rs`; `apply_failure_policy` in `codex-rs/hooks/src/events/common.rs`) lets the call run when a PreToolUse hook fails (exit other than 0 or 2, no status, invalid JSON) unless the handler sets `block`; with it, a missing `codex-hook.js` after a downgrade (`Module not found`, exit 1) or a crash blocks the call. `dist/bundle/codex-hook.js` MUST still ship in every release from #1382 on.
- The CLI MUST accept `ravi context codex-tool-hook` as a deprecated alias of `codex-bash-hook` with the same access and payload so stale `~/.codex/hooks.json` files and in-memory Codex workers cannot hard-block Bash, including `ravi pages list|published|publish`.
- The global Codex Bash hook matcher MUST be exactly `^(Bash|shell)$`. It MUST cover both Codex tool names currently observed for shell execution: `Bash` and `shell`.
- Rematerializing hooks MUST replace legacy Ravi groups (old status `ravi codex native tool permission gate`, old command `codex-tool-hook`, or a non-canonical matcher) instead of appending a second group beside them.
- Writing `hooks.json` MUST NOT count as proof that the Bash gate runs. Before starting, resuming or forking a thread on a real `codex` app-server, Ravi MUST call `hooks/list` for the session cwd and require exactly one Ravi gate from the generated file: same command, matcher `^(Bash|shell)$`, event `preToolUse`, enabled, not async. An untrusted gate is trusted for its exact current hash only (`config/batchWrite` of `hooks.state.<key>.trusted_hash`) and listed again. When any of this cannot be confirmed (including a Codex without `hooks/list`), the session MUST fail closed before `thread/start` with an error that says the gate is unverified. Ordinary sessions send `features.hooks=true` and the legacy `features.codex_hooks=true`.
- A reused Codex app-server process MUST be respawned before the next turn when `hooks.json` changes. Thread/resume MUST keep session history.
- The global Codex Bash hook MUST enforce Ravi shell permissions and runtime skill gates only. It MUST NOT rely on `PreToolUse.updatedInput` to inject env because current Codex rejects unsupported updated input for this hook.
- Ravi provider-owned grants such as `full-access` authorize Ravi's permission layer only. They MUST NOT be documented as a bypass for provider-native hooks, global Codex hooks, or external PreToolUse transforms that may still deny a shell command after Ravi allows it.
- The shell env bridge MUST NOT print or embed `RAVI_CONTEXT_KEY` directly in user-visible command text or traces.
- Ravi operations requested by the model that are outside the turn's native set (`media_send`, `pages_ship`, `apps_run`, spec `runtime/native-tools`) MUST execute through the shell/CLI path under the current Ravi context. A turn without shell has no shell path, so it reaches Ravi only through the native set.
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
- The contact sandbox is OFF by default (Luís, 02/12/2026: "temos que desativar o sandbox. ele não funciona."). A turn whose runtime env carries `RAVI_TURN_HELD_BELOW_AGENT=1` (a person held below the agent; see `cli/context`), a chat grant included, runs with the agent's own sandbox and approval policy, exactly like a turn without the mark. The held env still reaches the Ravi gateway, which bounds every `ravi` call by the held person's ceiling. This hands the contact the agent's write power on disk (`apply_patch` does not pass the Bash hook) and the network the agent's sandbox allows. A chat grant MUST NOT move a contact into a sandbox as a side effect: before 02/12 the absent value meant "restricted", and a grant given on 01/12 22:09Z to a contact of the NBA agent `nba-front-gustavo` turned every one of his turns into a network-less sandbox where `ravi` never reached the gateway (22 failures in 6 turns, all reported as a retryable `SERVER_UNAVAILABLE`).
- Opt-in, per agent: an agent whose `runtimePermissions.contactSandbox` is `"restricted"` (`ravi agents permissions <id> --contact-sandbox restricted --execute`; an agent turn may set it, since it only narrows) runs its held turns in the `read-only` sandbox: `turn/start` MUST send an explicit `sandboxPolicy` on every turn (`readOnly` or `dangerFullAccess`, since an override sticks to later turns), and a thread such a turn starts, resumes or forks MUST open with `sandbox: "read-only"` and the restricted native switches (`web_search: "disabled"`, `tools.web_search: false`, `tools.view_image: false`), which run outside the sandbox. Lifting it (back to `agent`, which is stored as nothing) is break-glass: the operator terminal, or the owner's approval in their channel (`ravi permissions request contact-sandbox --to agent:<id>`); no agent turn lifts it, for another agent or for itself, and the storage sink applies the same rule. Fail closed: a held turn with no agent id, an agent row that is missing, a stored `contactSandbox` value nobody understands, or a read that fails twice keeps the contact sandbox. `ravi doctor` lists, as information, the codex agents whose contacts run in the agent's own sandbox (`agents.contact_sandbox`), so an operator learns about the default after an update. The provider MUST read the mark from the env the daemon refreshes, never from the agent's process.
- A `ravi` call that cannot reach the gateway from inside a provider sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1` or `CODEX_SANDBOX` set) MUST say so: a connect that never opened (`FailedToOpenSocket`, `ECONNREFUSED`, `EPERM`, `EACCES`, `ConnectionRefused`) is `GATEWAY_REQUIRED` with `retryable: false`, the connect error in the message, "nothing was run", and the way out (escalate the literal command once; the operator or owner lifts `contactSandbox restricted`). It MUST NOT be a retryable `SERVER_UNAVAILABLE`. A failure after the request left (reset, timeout) stays the may-have-run transport error.
- The provider MUST include metadata with thread, turn, and item ids whenever the native event carries them.
- The provider MUST sync Codex skills during `prepareSession` and include the skill catalog in provider instructions.
- Codex `thread.fork` MUST remain a provider-native runtime control until a canonical fork materializer proves parent/child thread mapping, optional child rollback, prompt atom replay, and provider state persistence.
- A provider-local fork used only to recover one failed ambiguous turn MUST NOT advertise canonical `supportsSessionFork`.

## MCP Isolation

- The provider MUST read the `[mcp_servers]` keys of every configuration
  layer Codex loads for the session: `/etc/codex/config.toml`,
  `/etc/codex/managed_config.toml`, `$CODEX_HOME/config.toml` (default
  `<HOME>/.codex`), and the project layers `<dir>/.codex/config.toml` for each
  folder from the project root (the nearest ancestor holding `.git`, else the
  cwd) down to the cwd. A project layer counts only when its folder is
  trusted: the folder's own `[projects."<path>"] trust_level` decides, and
  without one the git root's entry decides. Codex does not load an untrusted
  layer, and an override for a key no loaded layer defines makes Codex refuse
  to start.
- For each key the provider MUST append `-c mcp_servers.<key>.enabled=false`
  to the app-server launch arguments, and `-c features.apps=false` to turn
  Codex's apps (connectors) feature off, also when no server is configured.
  `-c mcp_servers={}` MUST NOT be relied on: Codex merges tables, so it does
  not clear configured servers.
- Codex splits a `-c` key path on every dot and does not read quotes, so only
  keys matching `^[A-Za-z0-9_-]+$` can be turned off. Any other key MUST fail
  the session start closed, before Codex runs, with an error that names the
  key and its file and points to `ravi mcp import`. One exported test,
  `isCodexOverridableMcpKey`, decides it, for the launch and for `ravi
  doctor`'s warning about such an entry (spec mcp); one exported walk,
  `collectCodexMcpConfigSources`, lists the layers and their keys for both.
- Codex also starts the MCP servers that installed plugins ship, and a
  per-server override cannot reach them (`-c mcp_servers.<plugin server>.enabled=false`
  makes Codex refuse to start with "invalid transport"). The provider MUST
  therefore read every installed plugin under
  `$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/` and append
  `-c plugins.<plugin>@<marketplace>.enabled=false` for each one that ships MCP
  servers in any form Codex loads. Verified against Codex 0.167.1 with a probe
  `$CODEX_HOME` (`codex mcp list`), Codex loads a plugin's servers from: a
  `.mcp.json` at the plugin root, with an `mcpServers` table or with the
  servers as its top-level keys; and an `mcpServers` entry (a table, a path,
  or a list of paths) in `.codex-plugin/plugin.json` or in
  `.claude-plugin/plugin.json`. A root `plugin.json` is not read. A
  `.mcp.json` without the wrapper counts every top-level key as a server, so
  a stray key (`$schema`, `name`) turns the whole plugin off, skills and hooks
  included: fail closed, by design. A manifest
  Ravi cannot read counts as shipping servers (turning a plugin off is
  harmless; missing one is not). A plugin without MCP servers stays on, so its
  skills still load. Only ids matching `^[A-Za-z0-9_-]+@[A-Za-z0-9_-]+$` can be
  turned off (`@` is an ordinary character for `-c`); any other id MUST fail
  the start closed (`key_not_overridable`), naming the plugin. A plugin
  directory that exists but cannot be listed MUST fail the start closed
  (`config_unreadable`), never read as "no plugin". Origin: on 04/12 the
  `claude-mem` plugin's `mcp-search` server made every Codex session on the
  operator's Mac fail (60 refusals in the daemon log); the first fix (#1351)
  missed the `.claude-plugin` manifest form, which a probe proved Codex loads.
- Every isolation refusal (`config_unreadable`, `key_not_overridable`,
  `server_active`, `status_failed`, `mcp_tool_call`) MUST end the turn as ONE
  `turn.failed` with code `RUNTIME_CODEX_MCP_ISOLATION`; it MUST NOT surface
  as a thrown error that closes the runtime event loop. The `error` and the
  `suggestedAction` reach the session and the chat: they are a Portuguese
  sentence with the cause and the code, naming a server or plugin when known,
  and they MUST NOT carry a local path or a value; the English message with
  the file or directory goes to the daemon log only. At most three server
  names are shown ("e outros N" for the rest), each stripped of control,
  mention (`<`, `>`, `@`, `!`) and backtick characters, cut to 60 characters
  and quoted with `JSON.stringify`. The failure is `recoverable: false` in
  every case: the host restarts a turn only for a transport failure
  (`failureKind: "transport"`), so the sentence MUST NOT promise a retry. A
  `status_failed` whose status call timed out (`CodexAppServerRequestTimeoutError`,
  the only `transient` case) says so and asks the person to send the message
  again; a JSON-RPC refusal (an older Codex without the method), a dropped
  connection or any other error says Codex did not report its servers.
- A leading UTF-8 byte order mark is dropped before a file is parsed (Bun's
  TOML parser reads such a file as an empty table). Bun's parser also rejects
  valid TOML that Codex accepts (offset and local date-times, local dates,
  local times, on Bun 1.3; Bun 1.4 accepts them), so when it throws, a strict
  line scan reads the file instead:
  every `[mcp_servers.<key>...]` and `[[mcp_servers.<key>...]]` header,
  every dotted `mcp_servers.<key>.` assignment (at the top level or under
  `[mcp_servers]`), the keys of a top-level `mcp_servers = { ... }` inline
  table, bare, basic-quoted and literal-quoted keys, and the
  `[projects."<path>"] trust_level` strings, while skipping strings of all
  four kinds, arrays and inline tables over several lines, comments and bare
  values (whitespace around a value, before a comment or the line's end, is a
  space or a tab, as in TOML). A line the scan cannot place, or a shape it cannot read
  (`mcp_servers` that is not a table, `projects` as an inline table), means
  it cannot decide.
- A configuration file that exists but cannot be read, that neither the
  parser nor the scan can read, or whose `mcp_servers` is not a table, MUST
  fail the session start closed, with an error naming the file and saying
  that Ravi could not read it (never that the file is invalid); it MUST NOT
  be read as "no servers". A file with no MCP server at all simply works.
- After `thread/start`, `thread/resume` and `thread/fork` (including the fork
  that recovers an ambiguous turn), the provider MUST call
  `mcpServerStatus/list` with the thread id (`detail: "toolsAndAuthOnly"`,
  following `nextCursor`, bounded wait). Codex still lists a disabled server,
  with `runtimeStatus: "disabled"` and no tools; any entry with another or a
  missing status, or with tools, MUST fail the session closed with an error
  that names the server(s) and points to `ravi mcp import`. Only a typed
  timeout for this read allows one retry across the entire verification,
  keeping the same thread, cursor and previous findings. A second timeout,
  any other error or an answer without a `data` list MUST fail the session closed; a
  failed call (a Codex too old to answer it, for example) says the check was
  verified on Codex 0.172.0 and to update Codex, without guessing the
  installed version. No
  `turn/start` is sent before the check passes. The call MUST carry the thread
  id: without it Codex reloads its configuration without the project layers.
- An `item/mcpToolCall/*` event, or an `item/started|completed` item of the MCP
  tool call type, MUST fail the turn closed and stop the app-server process:
  Codex is not supposed to have an MCP tool, so such a call reached no Ravi
  decision. The error names the server, never the arguments.
- The launch overrides are part of the app-server respawn decision: a change
  in the configured keys MUST respawn a reused app-server before the next
  turn.
- The global Bash hook and its `^(Bash|shell)$` matcher are unchanged by MCP
  isolation.
- Codex isolation uses the operator's Codex home, not a private
  `CODEX_HOME` per agent, so Codex login refresh and native thread resume keep
  working.
- A thread forked by the native `thread.fork` runtime control is not checked;
  no turn of this session runs on it until a later start or resume, which is.

## Validation

- `bun test src/runtime/codex-mcp-isolation.test.ts`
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
- Synthetic and native dynamic tool item events can both appear from app-server requests; the adapter MUST dedupe canonical tool lifecycle by tool call id. A call to a tool outside the turn's list stays non-operational.
- The app-server transport rejects overlapping turns; dispatcher must queue/interrupt instead of yielding concurrent prompts.
- Synthetic tool starts are needed when a completed item arrives without a previous start.
- Cwd mismatch on stored session state must disable resume to avoid attaching to the wrong native thread.
- Model provider/model metadata may be absent and must not break terminal persistence.
- If a shell command cannot see `RAVI_CONTEXT_KEY`, treat it as a runtime/tool-boundary bug. Do not compensate by advertising more of the CLI as native tools.
- Runtime control/capability metadata regressions can break dispatcher decisions; `RuntimeCapabilities` coverage must stay aligned with provider behavior.
- A server enabled in Codex configuration after the thread started, or brought
  by a Codex plugin the overrides do not name, is caught only by the next
  start's status check or by the MCP tool call rule.
- Skill sync can be mistaken for loaded state. The adapter MUST not populate `loadedSkills` from `syncCodexSkills` or prompt catalog text alone.

## Restricted app exception

- A held turn never reuses the session's Codex thread: it opens a fresh, confined thread, so the provider declares `resumesHeldTurns: false` and the host sends that turn the session's durable text history (the builder reads up to the last 48 rows after any history reset and leaves out the turn's own inputs: by platform message id wherever the row sits, folded parts included (the source message id, then the context message id), and by text only for trailing rows saved without an id, at most one row per input no id matched, so an older row with its own id stays; the recovery prompt then keeps at most the last 36 of the rows that remain, about 12,000 characters in all and 1,200 per text block before quoting, while the current request after it is not bounded). That history keeps only the rows saved with the turn's own chat id and, of the agent's rows, only the final replies (`utterance_class` `final`, or a legacy row with none), never commentary; a turn with no chat, or a row with no chat id, contributes nothing. The held mark of the turn being delivered decides, not the launch input's: every held turn, the first one included, builds this history from its own chat and the inputs delivered in it, and the launch's usual cold-start recovery only goes to a turn that is not held. It never reads another session. This is stricter than a held turn on Claude, which resumes the whole session (every attached chat), on purpose: on Codex the host chooses what the contact sees, so a contact in one chat of a session with several attached chats never sees what was said in another.
- A held turn with its own `RAVI_CONTEXT_KEY` uses `approvalPolicy: on-request`; any other turn uses `never`.
- A held turn that has the shell may take one literal call to the host's exact Ravi CLI outside the read-only sandbox (a turn without shell does not see `shell_tool` or `unified_exec` at all: `RAVI_TURN_NO_SHELL_ENV`, spec `runtime/native-tools`), for any command group except `apps` and an installed app's alias, which the CLI rewrites to `apps run` (apps keep their own trust gate). The call names the CLI by its absolute path or as exactly `ravi`. Codex runs an approved command through the shell its envelope names, often a login shell whose profile may rebuild `PATH`, so a bare `ravi` qualifies only when both the turn's `PATH` and that shell (`<shell> -lc|-c 'command -v ravi'`, the turn's `$SHELL` as a login shell when the envelope names none) resolve it to the host's CLI. Relative paths never qualify. Assignment prefixes, operators, redirects, expansions, subshells and alternate executables MUST NOT qualify. With a context key the CLI is a thin client of the daemon gateway and never runs a command locally, and the daemon authorizes the command as the held person; leaving the sandbox only lets the client reach the gateway socket, which the Codex read-only sandbox blocks on Linux (28/11, Convit: every `ravi` command of a held turn returned `GATEWAY_REQUIRED`). Native file changes and generic permission requests stay denied.
- When the gateway socket exists and connect is refused outright inside a Codex network-less sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1`: probe `refused`, or `error` with `ECONNREFUSED`/`EACCES`/`EPERM`), `GATEWAY_REQUIRED` is `transient: false` / `retryable: false` and tells the agent to ask once to run the same command with escalated permissions (naming the CLI's absolute path as the fallback), and to report the block without repeating it if that escalation is refused. A timeout or any other failure keeps the transient retry path: a busy daemon is not a sandbox. Every turn writes its policy explicitly so an earlier exception cannot persist. Read-only sandbox and disabled native network/image tools stay unchanged.
- The daemon resolves that held turn's context key again for each native command approval and applies the shared restricted-app matcher. A held turn without the shell permission (`confinedShellDenial`), or whose context cannot be read, is refused before the matcher (`heldCodexEscalationShellDenial`). It responds `accept` for that invocation only, never `acceptForSession`. Every file, permission or other request is denied on this path.
- Native shell argv MUST be decoded only as an exact system-shell `-c`/`-lc` envelope; flattening arbitrary argv into a shell string is forbidden. Ordinary turns retain their existing approval handler.
- Nothing that runs outside the sandbox for a held turn may take code or configuration from the turn's cwd. `bin/ravi` and Codex hook commands run Bun with `--no-env-file --config=/dev/null`, so a `bunfig.toml` (with `preload`) or `.env` planted in the cwd is never loaded (security review of #1089, B1). This does not change the held turn's sandbox or its escalation: a held turn stays read-only and only a literal Ravi CLI call leaves the sandbox.
- Every place Ravi starts Bun in a cwd a held turn can write passes `--no-env-file --config=/dev/null` (`src/runtime/bun-cwd-guard.ts`): `bin/ravi`, the Codex hook commands, the bridge hook's CLI spawn, the detached job script, the `image` and `meetings` workers and the app script sandbox. A scan test (`src/runtime/bun-cwd-guard.test.ts`) fails on a new unguarded spawn of Bun. The ones left without the flags run outside a turn's cwd, and the test records why: `cli/commands/daemon.ts` (detached restart, cwd is the install directory), `cli/commands/service.ts` and `cli/tui-launcher.ts` (the operator's own terminal), `cli/commands/update.ts` (the operator's own update), `apps/command.ts` (an app command runs in the app's folder, and an app inside the agent's workspace never runs from a held turn) and `prox/calls/notify.ts` (launches the guarded `bin/ravi`).
