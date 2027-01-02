---
id: runtime/providers/claude-code
title: "Claude Code Runtime Provider"
kind: feature
domain: runtime
capabilities:
  - providers
  - claude-code
  - host-hooks
  - plugins
  - spec-mode
tags:
  - runtime
  - default-provider
  - hooks
  - mcp
applies_to:
  - src/runtime/*provider.ts
  - src/runtime/host-hooks.ts
  - src/runtime/runtime-host-attachments.ts
  - src/runtime/*provider.test.ts
  - src/runtime/model-catalog.ts
  - src/runtime/model-catalog.test.ts
  - src/tui/components/ModelPicker.tsx
  - src/tui/components/ModelPicker.test.ts
  - src/remote-spawn.ts
  - src/remote-spawn.test.ts
  - src/remote-spawn-nats.ts
  - src/mcp/claude-facade.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Claude Code Runtime Provider

## Intent

The Claude Code provider adapts the current default cloud execution bridge into Ravi's canonical runtime contract. It is the richest existing provider for host hooks, plugins, spec mode, remote spawn, session resume, and session fork.

## Current Shape

- Provider id: current default cloud runtime.
- Execution mode: provider query bridge.
- Session state: native session id in `RuntimeSessionState.params`.
- Resume: supported.
- Fork: supported only for provider-session-level native fork semantics. Arbitrary historical fork/rebase from a Ravi prompt atom requires the canonical `runtime/session-continuity/forks` planner and replay/materializer.
- Partial text: supported through stream delta events.
- Tool hooks: supported through provider-native hook integration.
- Host session hooks: supported.
- Plugins: supported.
- Spec server: supported through MCP attachment.
- Each query MUST get a distinct in-process spec server transport, even while the preceding query is still draining. Preserve the session's spec state and registered name.
- Registered MCP servers: native tools `mcp__<server>__<tool>` through
  in-process gateway facades (`mcp`, Claude Facade). Servers from `.mcp.json`,
  plugins, user or managed settings and claude.ai connectors do not load.
- Remote spawn: supported.
- Dynamic tools through Ravi host services: the native set only (`dynamicTools: { mode: "host", set: "native" }`), as the in-process MCP server `ravi` attached per query (spec `runtime/native-tools`).
- Runtime control operations: no provider-native `control()` handle today.
- Live model switch: supported through `setModel` on active query when available, with fallback to next turn.

## Event Mapping

- Stream text delta -> `text.delta`
- Status system event -> `status`
- Assistant text block -> `assistant.message`
- Assistant tool-use block -> `tool.started`
- User tool-result block -> `tool.completed`
- Successful result -> `turn.complete`, except the result of a turn Claude Code opens by itself for a queued task notification before the prompt: a successful result that arrives after a `system/task_notification` and before any content of the prompt, with every usage counter at zero, MUST NOT complete the prompt; the adapter keeps reading until the prompt's own result. (Incident of 25/11: on resume after an interrupt that stopped a subagent, completing on that result dropped the real reply.)
- Non-success result -> `turn.failed`
- With a host task subscription, retire the query at a successful parent result only when all unfinished tasks are known to be passive readers (`monitor`, `local_bash` or an untyped start linked by tool-use ID to Monitor or Bash). A confirmed terminal patch may finish enrichment on that reader. A deadline, an empty snapshot or an unknown task type cannot authorize handoff.
- Keep a successful parent result in the foreground while a registered `local_agent` or any other unclassified task still needs a terminal signal. Hold the next prompt and keep the original turn context. Only an unfinished registered agent identified by the hook’s `agent_id` or the permission callback’s `agentID` matching its task ID may reach the existing tool policies during this interval. Recheck after each asynchronous decision. No additional permission is granted. When the last such task settles, release the original result once and retire only the remaining passive work. Ignore extra replies and results. A task that finishes after the parent result needs its own after-response delivery, even during this wait.
- During that hold, project normalized tool starts, tool results and assistant messages as content-free activity when their `parent_tool_use_id` matches the launch tool of an unfinished registered agent. Ignore missing, unrelated and completed launch IDs for this signal. The link is only evidence of activity. It cannot authorize a tool or complete the turn.
- Interrupt, session abort and close cancel the held result. EOF or a read error with unconfirmed foreground work cannot report success or trigger an automatic retry. The parent result never proves an agent succeeded.
- The tail MUST NOT forward model output, tools or another turn result. Close the retired query on its last terminal signal or handle shutdown, independently of the active query.
- Retain at most four background readers per session in addition to the active query. On overflow, retire the oldest reader, flush its confirmed outcomes, report loss of observation for each remaining registration and close that query. Keep the foreground prompt moving.
- The session abort MUST reach every live query, including a retired reader. Each query owns its abort controller and unregisters on reader exit. Closing or aborting one query MUST leave the next query usable. After the terminal, block tool use before forwarding any existing hook or requesting host permission. Keep the successor’s hooks and permission callback active.
- The native `ravi` MCP server belongs to one query. From the terminal event onward (including while the host holds the event), on interrupt, abort, close, or loss of the original turn context, it MUST list no tools and refuse new calls before consulting the host. A passive reader cannot regain access when the next turn offers identical tools or reuses the context. Calls already admitted keep their original host snapshot (runtime/native-tools).
- After termination or cancellation the unconditional PreToolUse hook and all wrapped PreToolUse policies MUST explicitly return `permissionDecision: "deny"`, including for subagents. Already running tasks may report their outcomes. Any further tool use requires a live turn. Check both before and after waiting for a host decision. Reject a retired PermissionRequest and canUseTool callback as well. The pre-tool decision must stand on its own when canUseTool is skipped.
- Correlate Monitor `timeout_ms` and explicitly backgrounded Bash `timeout` by tool-use id. A foreground timeout does not declare a second deadline after automatic backgrounding. A matching `task_notification` carries status and optional output. A terminal `task_updated` patch stops the deadline immediately and settles after at most 250 ms of waiting for richer evidence or on stream end. Unregistered notifications on resume MUST NOT start a second wake. Apply the leading notification guard as before.
- A task start with neither run id nor tool-use id MUST NOT displace a previous registration of that task id on this handle, even across successive queries. Time of arrival is not evidence of a distinct run. A reused task id without either identifier cannot be distinguished from replay and is ignored. A new handle has its own registration history.
- Across queries on the same handle, a previously registered task id may acquire a new reader only with a strictly later run id than the previous identified run. Reject missing or unordered evidence before reserving a reader or holding the parent result.
- Within one query, a task without a run id MUST reject every previously registered tool use id for that task, even after another tool completed. Reject the replay before allocating a reader or holding a result.
- Within a query a later ordered run id replaces the earlier registration even if its terminal has not arrived. When a task has resumed, require the current run id on its terminal. Drain pending task signals before yielding the turn terminal to the host. Flush confirmed patches before reporting a foreground stream error or unexpected EOF. A consumer returning early MUST close the active query once, without closing a transferred reader.
- While holding a result, accept a new task only from a live registered parent. An existing task from this query may resume with a strictly later run ID even if its original parent is missing or finished. An outstanding hook or permission decision belongs to one registration. Discard it if that registration ends or is replaced before the decision returns. A new run must pass the original policies again.
- Cap a declared Monitor timeout at 1,800,000 ms and a declared background Bash timeout at 7,200,000 ms. Ignore `skip_transcript` starts. An `ambient` start only registers if its tool declared a deadline. Never infer one from a provider default.
- Query exception before a parent result -> recoverable `turn.failed`
- Stream end before a parent result -> recoverable `turn.failed`

## Skill Visibility

- Claude Code supports Ravi plugins during provider bootstrap, but plugin availability MUST NOT be interpreted as skill loaded state.
- Claude skill visibility MUST distinguish:
  - `available`/`advertised`: plugin or skill data was passed to the native query bridge.
  - `requested`: a Skill tool or equivalent provider mechanism was requested.
  - `loaded`: the adapter observed a provider-native Skill load/invocation signal or Ravi completed explicit skill injection.
- The adapter MAY derive `loaded` from a provider tool-use event only after the Skill event shape is verified and normalized. Until then, Claude sessions MUST keep `loadedSkills` conservative.
- Skill evidence SHOULD retain the raw provider event type, tool-use id, and canonical skill name so session visibility can explain why a skill appears as loaded.

## Invariants

- The provider MUST pass Ravi `systemPromptAppend` as additional system instructions.
- The workspace instructions MUST reach the model once per call, and MUST reach its subagents. Claude Code reads `CLAUDE.md` (and the `AGENTS.md` it imports, with their `@` imports) on its own with setting source `project`, re-reads them when its process starts or resumes (an edit inside one running process reaches neither copy, as in `dev`), applies the project's `claudeMdExcludes` and hands them to its subagents; Ravi's appended prompt reaches only the main call. So the provider declares `systemPrompt.readsProjectInstructions`, a predicate the request builder asks with the request's environment (the one Claude Code starts with, not the daemon's), and, when Claude Code loads the very file Ravi would carry (`claudeCodeLoadsWorkspaceInstructions`: AGENTS.md plus the CLAUDE.md bridge exactly as Ravi writes it, both regular files within Claude Code's 4 MiB limit, AGENTS.md without HTML comments or front matter (Claude Code drops comments, so the model would get less), no project or managed settings file naming `claudeMdExcludes` or `env` (settings `env` bypasses the request-environment check), settings files plain and under 1 MiB, no managed drop-in directory; in the provider: the bundled native Claude Code package is a version proved on the effective prompt (`CLAUDE_CODE_PACKAGES_PROVED_TO_READ_PROJECT_INSTRUCTIONS`), no executable override, and no `CLAUDE*` variable in the request's environment outside the set proved on the effective prompt (`CLAUDE_ENV_PROVED_TO_KEEP_PROJECT_INSTRUCTIONS`, name and proved values: the ones Ravi sets, `CLAUDECODE` only empty as `prepareSession` sends it, the ones the daemon carries and a credential brings, so a credential rotated between turns cannot switch the reading off; a daemon started from inside a Claude Code session inherits other `CLAUDE*` names and keeps both copies), because some switches turn the loading off (`CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_SAFE_MODE` gave zero copies on 2.1.323); and in the request builder: setting source `project` alone, no model broker, no remote spawn, because a remote Claude Code runs on another machine without `--setting-sources`). The rule: Ravi omits its copy only when it can prove that Claude Code reads the same file in this process, Ravi's `Workspace Instructions` section says where they come from instead of repeating them. In any other case Ravi keeps its copy: twice is allowed, zero is not. Ravi does not parse `@` imports nor set `claudeMdExcludes` for this. (05/12: the main agent carried its 68 KB `AGENTS.md` twice per call; carrying it in Ravi's prompt and excluding the native load lost it in subagents, project excludes and live edits, and needed a copy of Claude Code's import grammar.)
- The provider MUST pass Ravi-owned env into the native query environment.
- The provider MUST snapshot the current Ravi-owned env immediately before each
  native query. A live provider session MUST observe the newly rotated
  `RAVI_CONTEXT_KEY` and removal of stale managed `RAVI_*` values on the next
  turn without resetting conversation history.
- The provider MUST pass Ravi `canUseTool`. Claude Code consults it only when
  it asks for a permission, so it is not the tool gate.
- Sessions run with `bypassPermissions`, where Claude Code auto-allows tool
  calls without asking `canUseTool`: the PreToolUse hook chain is the tool
  gate. It MUST check every tool call by name, including `mcp__*` tools of
  servers Claude Code loaded from its own configuration or plugins
  (`permissions/provider-runtime`, Runtime Tool Calls).
- The PreToolUse hooks that ask a person (`mcp__spec__exit_spec_mode`,
  `ExitPlanMode`, `AskUserQuestion`) MUST fail closed: Claude Code runs a tool
  whose PreToolUse hook throws, so any error inside them (the approval or poll
  request, the approval event, a crash recovery marker) MUST become a deny with
  a fixed reason, and the error is logged, never put in the reason. A lost
  attempt keeps its ownership-change denial. An approved, declined or
  timed-out answer is handled as before.
- The provider MUST start Claude Code with `@path` mentions off
  (`permissions/provider-runtime`, Prompt Text).
- The provider MUST load registered MCP servers only (`mcp`):
  - `Options.strictMcpConfig: true`, `skipMcpDiscovery: true` on every plugin
    entry, and `settings.disableClaudeAiConnectors: true`, on every query;
  - `Options.mcpServers` holds exactly the host servers plus the gateway
    facades built for the turn, merged here and nowhere else; the two name
    sets MUST be disjoint;
  - only the host names go to the hook as `hostMcpServers`; only the facade
    names go to it as `gatewayMcpServers`;
  - the hook applies the provenance rule of `permissions/provider-runtime`
    (Runtime Tool Calls): a tool reported from any source other than `sdk`
    plus a declared name is denied, `use:tool:*` included;
  - the `system/init` message's `mcp_servers` list MUST be compared with the
    names of the query's final `Options.mcpServers` (host plus facade names).
    Every declared server is in-process, so an entry under a declared name
    from a source other than `sdk` is extra too; an entry without `source`
    (a Claude Code older than the field) is compared by name. An extra entry
    MUST fail the turn, not recoverable, with an error that names the server
    and the source as quoted untrusted text, and MUST close the query, so the
    turn does not run with that server attached. The turn failure is traced
    with the server list. A missing entry does not fail the turn and is
    logged; an init message without a server list is not compared (the hook
    rule still applies).
  - the three settings are set after the caller's permission options, so no
    option a caller passes can turn them off; a caller's inline `settings`
    object is kept, with `disableClaudeAiConnectors` forced to `true`.
- `--strict-mcp-config` MUST survive the SSH and NATS remote-spawn argument
  filters. A worker host that loads its own settings is still covered by the
  hook rule and the init check.
- Gateway facades are built per turn from the cached catalog with no network
  call. A facade tool call runs `authorizeMcpUse` again and forwards under an
  inline budget of 240 seconds, below the five-minute tool watchdog.
- The native-tools server (`ravi`, spec `runtime/native-tools`) MUST declare a per-call limit strictly above the largest host tool limit (`DYNAMIC_TOOL_MAX_TIMEOUT_MS`, 120 s for `apps_run`, plus a 30 s margin). The margin is nominal, counted from the start of the host's handler; the time a call spends before the handler is not inside it. A call the host timed out MUST answer the model that it may have run and must be checked before calling it again; any other error keeps the closed answer.
- The tool watchdog MUST ignore a declared `timeout` argument for `mcp__`
  names that are not host tools, so a remote tool cannot extend its own
  inactivity window.
- The runtime trace MUST list host and gateway servers with kind, transport,
  era, tool count and status, and the server list Claude Code reported.
- The provider MUST register the spec server under the name the tool gate
  declares as a host server (`SPEC_MCP_SERVER_NAME`).
- The provider MUST attach host hooks only when capabilities allow it.
- The provider MUST attach spec server only for spec-mode agents.
- The provider MUST attach remote spawn only for remote agents.
- SSH remote spawn MUST preserve the selected auth values, `RAVI_CONTEXT_KEY`
  and `RAVI_GATEWAY_URL` byte-for-byte, including quotes, backslashes, literal
  `\\n` sequences and other shell metacharacters.
- SSH remote spawn MUST NOT put any forwarded value in the ssh argv (visible in
  local `ps` and as the remote shell's command line). The remote command names
  only the keys (`IFS= read -r KEY && export KEY && ...`); the values are written
  to the ssh stdin, one per line, before any SDK input. A value containing a
  newline cannot be framed this way and MUST be refused, never truncated.
- SSH remote spawn MUST forward `RAVI_GATEWAY_URL` when configured. For loopback
  SSH agents only, it MAY derive that URL from the enabled daemon HTTP listener
  (`RAVI_HTTP_PORT`, or its webhook alias). It MUST NOT infer that a different
  host can reach the daemon through loopback or forward unrelated host secrets.
  Derivation MUST use the listener's port precedence (an explicitly empty HTTP
  port disables the listener) and trimmed HTTP/webhook host selection.
- A successful result MUST produce one `turn.complete` with session id and usage once the foreground task requirement above is met.
- A non-success result MUST produce `turn.failed`.
- A query exception MUST produce a single `turn.failed` with a sanitized cause. It is recoverable only before a successful parent result.
- An unexpected stream end MUST produce a single `turn.failed`. A held parent result makes this failure non-recoverable.
- `setModel` MUST update current and subsequent turns; if native live switch fails, the next query MUST still use the requested model.
- Claude native `forkSession` MUST NOT be treated as arbitrary prompt-history fork unless the SDK exposes a tested cursor that maps to Ravi prompt atoms.

## Model Compatibility

- SSH and NATS remote spawn MUST remove local-only `--plugin-dir`,
  `--plugin-dir-no-mcp`, and `--setting-sources` options in both `--flag value`
  and `--flag=value` encodings. Removing an equals-form option MUST NOT consume
  the following argument; model, effort, and output options MUST be preserved.
- The bundled SDK MUST support the model ids advertised by the runtime catalog.
  Fable support includes `claude-fable-5`, `claude-fable-5-1`, and
  `claude-fable-5-2`. Model normalization MUST preserve the requested name
  (apart from surrounding whitespace), including `fable`, `claude-mythos-5`,
  explicit versions, and unknown ids. Alias resolution and fallback belong to
  the provider; Ravi MUST NOT translate names by family substrings or pin an
  alias to a catalog version. Mythos is a distinct model, not a Fable alias.
- Preferred model resolution MUST NOT use the display catalog as an allowlist.
  A nonempty name MUST pass through; only an absent or blank name selects the
  provider default. Existing handling of incompatible runtimes remains.
- The model picker MUST retain a configured compatible id missing from its
  display catalog as a visible selected option. Confirming without choosing
  another model MUST preserve that id; choosing a listed alternative MUST
  apply the newly selected id. The current option MUST NOT alter the shared
  catalog or leak into another provider's choices.
- The Fable family (the `fable` alias and names beginning with `fable-` or
  `claude-fable-`, including future versions) and `claude-mythos-5` MUST NOT
  receive `thinking: { type:
  "disabled" }` when Ravi requests `thinking=off`. The provider MUST omit that
  override, preserve adaptive thinking with display `omitted` for `normal`, and
  preserve adaptive thinking with display `summarized` for `verbose`.
- Adding an advertised model or upgrading its SDK support MUST include a real
  Ravi session round-trip with the explicit provider and model. Compilation and
  mocked provider tests alone MUST NOT be recorded as live acceptance.

## Validation

- `bun test src/runtime/*provider.test.ts`
- `bun test src/runtime/provider-contract.test.ts`
- `bun test src/runtime/host-env.test.ts`
- `bun test src/runtime/runtime-host-attachments.test.ts`
- `bun test src/runtime/session-trace.test.ts`
- `bun test src/remote-spawn.test.ts`

## Known Failure Modes

- Provider-native tool result is missing or malformed, leaving Ravi with `tool.start` and no `tool.end`.
- Query throws after an interrupt and Ravi misclassifies it as a user-facing failure.
- Provider emits text/tool events but no terminal result, leaving the turn active until the adapter converts stream end into `turn.failed`.
- Host exit-plan logic still reads a provider-specific plan directory; future providers need an explicit plan artifact/control contract instead of host hardcoding.
- Provider-specific settings files are created during prepare but not captured as explicit runtime bootstrap state.
- Host hooks are available here but not in Codex, which can hide permission behavior differences.
- A Claude Code version, managed setting or connector that loads a server
  despite the strict flags makes every turn fail on the init check until the
  server is removed or registered.
- A host with an enterprise MCP configuration (`managed-mcp.json`) cannot run
  Ravi's Claude sessions: Claude Code 2.1.323 refuses to start with
  `--strict-mcp-config` while that file exists ("You cannot use
  --strict-mcp-config when an enterprise MCP config is present"), so every
  query fails before the model runs. This fails closed by design.
- A facade name placed in `hostMcpServers` exempts every remote tool from the
  name check.
- Regressing to a native query environment copied only at provider-session
  start freezes turn-scoped authority. Grants and revocations then remain stale
  until the provider session or daemon restarts.
- Runtime controls are unavailable even though the sessions CLI exposes a generic control surface.
- Raw events lack consistent thread/turn/item metadata compared with Codex, reducing trace correlation.
- The model catalog is alias-based and provider-specific instead of a generic provider model registry.
- Skill loading is not yet normalized as a first-class provider event; passing plugins to Claude only proves availability/advertisement.
