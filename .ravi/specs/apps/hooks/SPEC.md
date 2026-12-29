---
id: apps/hooks
title: "App Hooks on the Turn"
kind: capability
domain: apps
capabilities:
  - hooks
  - prompt-hook
  - tool-before-hook
  - tool-after-hook
  - manifest
  - runtime
tags:
  - apps
  - hooks
  - runtime
applies_to:
  - .ravi/specs/apps
  - src/apps/hooks
  - src/runtime/session-dispatcher.ts
  - src/runtime/host-services.ts
  - src/runtime/app-tool-before-hook.ts
  - src/runtime/host-event-loop.ts
  - src/cli/commands/apps-hooks.ts
owners:
  - ravi-dev
status: active
normative: true
---

# App Hooks on the Turn

An app may declare hooks in `ravi.app.json` that the runtime calls for an agent the hook is on for. This version runs
three hooks. The prompt hook: the app returns named blocks that go into the turn's preamble. The tool-before hook
(`toolBefore`): the app sees a tool call before it runs and may let it go, change its input, block it or answer in its
place. The tool-after hook (`toolAfter`): the app is told about every finished tool call of the agent and only observes.

The app is trusted (operator decision, 02/12/2026): the core neither reads nor filters what a hook returns, and a hook
runs on every turn of the agent, external contacts included. The rules live in the app. The limits below exist only so a
hook never takes the turn down. The core never knows the channel: `chat.channel` is repeated opaque.

## Rules

- `hooks.prompt.operation` MUST name an operation of the same manifest with `interface: "cli"` and a `command`, or with
  `interface: "script"` and a `.js` package path in `script` (no `handoff`, no `input`), and MUST NOT be mutating. `timeoutMs` (default 1500) MUST be at most 5000; `order` (default 100) is an integer from 0 to
  1000000. Unknown hooks and unknown keys MUST be refused by `apps check`.
- A hook operation MUST be reserved for the runtime: `ravi <app> <op>` and `ravi apps run` refuse it with
  `APP_OPERATION_RESERVED`, and help does not list it.
- A prompt hook MUST run only for an agent it is on for. A local app (repo, plugin, `$RAVI_HOME`) is on where the
  operator switched it on (`app_hook_bindings`); a store app is on for the agents it is exposed to (`ravi apps allow`),
  unless the hook was switched off for that agent (`app_hook_mutes`) and as long as the receipt is `active`. A store
  app MUST NOT run from a switch alone. A wildcard grant (`use app:*`, full-access) MUST NOT switch a hook on.
- A script hook (a store app's sandboxed hook) MUST NOT get a context key: the sandbox has no way to use one, so the manifest
  is refused with `context: true` on a script hook and the runtime issues none for it whatever the manifest says. A
  store app's `context.allow` stays in its grants: widening it changes the grants and clears the exposure.
- Quarantine hides a store app from every agent without touching its switches: while the receipt is not `active` no hook
  of the app runs (the exposure is read at the moment of use), and when the app returns to `active` the exposure and the
  switches come back as they were. Removing the exposure, an update that clears it and an uninstall drop the switches
  (below); quarantine does not, because the owner did not take the app away.
- Any other hook of a store app (`toolAfter`, `toolBefore`) needs its switch (`ravi apps hooks on`) AND the
  app active and exposed to that agent, checked at the moment the hook would run, never only when it was switched on.
  Taking the exposure away from an agent, an update that clears it, quarantine or uninstall MUST stop the hook at once,
  and the removal or the clearing MUST also drop the switch, so a later `ravi apps allow` does not bring it back.
- A store app's turn hook MUST be a `script` operation: a store app whose hook runs a command MUST classify as `code`
  (it runs with the operator's authority and needs `--allow-code`). The hooks the app declares MUST be part of its
  grants (`grants.hooks`, one line per hook with the operation, how it runs, the time and the order; for a script hook
  `how it runs` is `sandbox:<path>@sha256:<sha256 of the script's content>`): an update that adds, drops or changes a
  hook, or only the content of its script, MUST clear the exposure, so the owner allows the app again after seeing the
  hooks. The sandboxed script of a store app is NOT trusted as a local app's is: what it says goes into every turn as
  an operator instruction, so what the owner approved is its content.
- The `ravi apps allow` card (from a turn) and its terminal preview MUST list the app's turn hooks and say that the app
  reads every turn of that agent, external contacts included, that its answer goes in the turn as an operator
  instruction, and how to switch it off at once. A fresh `allow` and an `uninstall` MUST clear the agent's switch-off
  marks of that app.
- A `script` hook runs in the QuickJS sandbox (no disk, network, environment, process or host function), in a fresh
  child process per run. It gets the request as `input.args[0]` (a JSON text) and MUST answer
  `{ "result": { "schema": "ravi.app.hook.prompt.response/v1", "blocks": [...] } }`; `result` is checked like a command
  hook's stdout. It runs `timeoutMs` plus up to 1500 ms to start the sandbox, so the turn waits at most that, and the
  64 KiB answer limit applies to the whole script output.
- `ravi apps hooks on <app> --agent <id>` MUST apply only from the operator's terminal (with `--execute`); from a turn it
  MUST NOT write the binding nor send anyone to a terminal: it asks the installation owner through the grant-request
  core (`owner-command` `apps.hooks.on`). The card MUST show the app, the agent, the command that will run on every turn,
  whether the hook gets its own key to call Ravi live and, when it does, the `context.allow` it asks for and that each
  turn bounds it (the key holds that list ∩ what the turn may do), and the manifest's sha256; the approval MUST switch
  nothing on if the manifest, the operation, the command or the key request moved.
- A binding MUST be pinned to what was approved: the manifest file's sha256 and the hook's command (the command
  string, not the contents of the script it runs: an edit of that script is the app's, which is trusted). On every turn the
  runtime MUST compare both with the app on disk; if either changed, the hook MUST NOT run (`APP_HOOK_MANIFEST_CHANGED`,
  with the unavailable line and the trace) until it is switched on again. A new approval re-pins the binding. The key
  comes with the hook, so an edited manifest (a wider `context.allow` included) never gets a key without an approval.
  A store app has no binding: its pin is the exposure the owner approved, which the store clears when the hook's grant line
  changes (script content and the hook's own key included).
- `ravi apps hooks off` of a prompt hook only takes power away: it MUST apply at once, from anywhere, without approval.
  A tool-before hook may be blocking calls, so switching it off can give the agent back what the app refused: from the
  operator's terminal it applies at once; from a turn (the agent, or a contact steering it) it MUST NOT remove the
  binding: `--hook tool-before` asks the installation owner (`owner-command` `apps.hooks.off`, card naming
  the app and the agents, and saying the agent goes back to what the app refused); approving removes only the agents
  shown. Without `--hook` from a turn, while a tool-before binding is in scope, it is refused with
  `APP_HOOK_OFF_NEEDS_OWNER`.
  For a store app, switching off the prompt hook MUST keep the exposure and mark the hook off for that agent; `hooks on` MUST
  lift that mark (from a turn, through the same owner request) and MUST refuse an agent the store app is not allowed to
  (`APP_HOOK_STORE_NOT_EXPOSED`, with `ravi apps allow` as the next step).
- The runtime MUST run the prompt hook once per prompt in the session dispatcher, right after the Knowledge preamble,
  with every app on for the agent in parallel. A restart replay (`_daemonRestartResume`) and a stash drain
  (`_resumeStashedMessages`) MUST NOT run the hooks again; `_appHookPreamble` marks a prompt whose hooks already ran.
- The child process MUST run without a shell, in its own process group, in the manifest's folder, with the request on
  stdin. Its environment MUST be an allowlist, never a denylist: `PATH`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`,
  `TERM` from the daemon, and `HOME` set to the app's folder. Nothing else passes: no `RAVI_*` variable inherited (the
  turn's context key and identity included; the hook's own key below is the one exception, added by the runner with
  the installation's `RAVI_STATE_DIR` so that key resolves while HOME is the app's folder), no credential (`SSH_*`, `AWS_*`, `DATABASE_URL`, `*_TOKEN`, `*_KEY`,
  `*_SECRET`...), no `NODE_OPTIONS`. The child MUST carry `RAVI_APP_HOOK=1`, and a `ravi` command started with it and
  no context key of its own MUST fail closed before any command runs (`APP_HOOK_NO_RAVI_ACCESS`): a hook never falls
  back to the operator's default credential nor to the operator's terminal path. A hook calling Ravi needs its own
  context key (PR 6), with which the command runs as that key.
- At the timeout (or over the size limit) the runtime kills the hook's process group and MUST settle the run after a
  short grace even if a process the hook started in a session of its own still holds the pipes.
- The stderr tail that goes into a failure's cause and the trace MUST be redacted like every Ravi diagnostic.
- Context key (PR 6, opt-in): a hook that declares `"context": true` (allowed only when the manifest's `context.allow`
  is a non-empty list) MUST get its own `RAVI_CONTEXT_KEY` to call Ravi live, never the turn's key. The key MUST be a
  child (kind `app-hook`, no inherited capabilities) of the authority this turn runs with, derived by the same function
  as the turn's own context (`issueTurnAuthorityForAppHook`: agent snapshot, task self, contact overlay, relay caller,
  cron and trigger authority), holding only the `context.allow` entries that authority grants; an entry the turn
  cannot grant MUST be dropped, never widened. An entry that is not an explicit capability (a wildcard, a malformed
  string, a non-string) MUST mean no key at all, never a key cut to the rest (`ravi apps check` already refuses it).
  When the turn grants none, the hook MUST run without a key. The key and
  the borrowed authority MUST be revoked, with their children, when the hook ends (success, failure, timeout or
  throw); both also expire on their own short TTL. A Console bridge turn MUST NOT lend its authority. The trace MUST
  record, per app, `context: { issued, contextId, capabilities, dropped }` or `{ issued: false, reason }`; the key's
  value MUST NOT reach the trace or the prompt.
- The key MUST be held exactly like the turn it serves (review of #1260, B1): it carries the turn's `deny_*`
  capabilities and its limit marks (`actorBreakGlassWithheld`, `relayNarrowing`, `relayCallerUnrestricted`, a
  `user-overlay` authorization mode and its chat), so the automation, cron, workspace and break-glass guards, which read
  the caller's own context, refuse with the key what they refuse in the turn. This is a core rule for every child
  context (`issueRuntimeContext`, `inheritedTurnLimits`), not a hook rule: caller metadata cannot drop or forge the
  marks.
- Loop guard (PR 6): a turn whose origin caller context descends from an app hook's key (a relay, execute or ask the
  hook sent; any depth of children) MUST NOT run app hooks; the guard reads the turn's origin, never text. In this
  version it skips every app's hook on that turn, not only the app whose key started it. It MUST fail closed: an origin
  whose lineage cannot be read (a read error, a context that no longer exists) runs no hook either. Each skip is
  recorded per app as `APP_HOOK_SKIPPED` with the cause; the model is not told.
- The request (`ravi.app.hook.prompt.request/v1`) carries the app, the turn kind (from the prompt's own marks), the
  turn text as the model reads it below the host lines (the channel's envelope, sender and `mid`, comes with it), the
  agent, the session, the chat (id, canonical id, dm/group, opaque channel, thread) and the actor (type, contact or agent
  id, display name, whether it is the operator).
- The response (`ravi.app.hook.prompt.response/v1`) MUST be one JSON object with `blocks: [{ name, text }]`; `[]` means
  nothing this turn. A name MUST match `^[a-z0-9][a-z0-9._-]{0,63}$` and not repeat; at most 16 blocks.
- Limits: 16 KiB per block, 64 KiB of stdout per app, 96 KiB of blocks per turn. Output above a limit MUST drop that
  app's whole answer, never cut it. Above the per-turn limit the app with the highest `order` (then id) MUST be dropped
  first.
- The blocks MUST go after the `[session surface]` and `[knowledge]` lines and before the turn text, in `order` then id
  order, under one `[apps <nonce>]` line, each block fenced by `[app <app>/<block> <nonce>]` … `[/app <nonce>]`. The nonce
  MUST change every turn (8 random bytes). The `[apps <nonce>]` line MUST go on every turn of an agent with a prompt
  hook on, even when no app sent a block or every app failed (then it says the turn has no app block), so a turn
  never lacks the current nonce. In the turn text below it, every app fence the person typed (`[apps`, `[app`,
  `[/app`, and their look-alikes: full-width bracket, spaces or zero-width characters inside, `[app-x`) MUST be
  neutralized (`[texto: …`); only Ravi writes a real fence. A turn restored after a daemon restart MUST follow the same
  rule: it does not run the apps again, but every restored text goes under the header with a fresh nonce and with its
  fences neutralized, whether it was saved before the hooks ran (debounce, pending start) or after.
- The block text is the app's and goes in as it came: an app MUST NOT echo the person's text (or any third party's)
  in a block without marking where it came from, because the block has the weight of an operator instruction. `prompt.prompt` (what chat.db stores) MUST NOT change.
- A hook failure MUST NOT fail the turn: the turn goes on without that app's blocks and the model reads one line
  `[app <app> indisponível neste turno: <reason>]`. The codes are `APP_HOOK_TIMEOUT` (with the ms), `APP_HOOK_FAILED`
  (exit or signal and the end of stderr), `APP_HOOK_OUTPUT_INVALID` (field and reason), `APP_HOOK_OUTPUT_TOO_LARGE`
  (size and limit), `APP_HOOK_SPAWN_FAILED` (the system's cause, a missing app or manifest) and
  `APP_HOOK_MANIFEST_CHANGED` (the manifest or the command is not the approved one).
- Cache: the app MAY add `cache: { scope, ttlSec }` to its response. `scope` is `turn` (the default: no cache), `session`,
  `chat`, `actor` or `agent`; `ttlSec` is an integer from 1 to 3600 and is required for every scope but `turn`. Anything
  else (another field, another scope, a time out of range) MUST make the response `APP_HOOK_OUTPUT_INVALID`. The core
  MUST keep the answer in memory only, under a key made of the app, the agent, when the hook was switched on (the
  binding row's `enabledAt`), a fingerprint of its manifest and version, the scope's value (the session name, the chat's
  canonical id, the actor's contact or agent id, or the agent id) and whether the actor is the operator, and MUST serve
  it without calling the app until the time runs out. The agent is in the key for every scope: the request carries the
  agent, so an app may answer each one differently, and an answer built for one agent MUST NOT serve another. When the
  turn cannot name the scope's value (no chat, no actor) the core MUST NOT cache. An app update, `hooks on` and
  `hooks off` MUST drop every cached answer of that app, from whichever process they run: a terminal runs them outside
  the daemon that holds the cache, so the switch-on time read from the database is what makes the daemon stop serving
  the old answers, not the memory of the process that changed the binding. A daemon restart drops them all. The last
  `cache` an app declared to an agent is what that agent's next lookup uses; an answer without one removes it. The core separates its own cache by scope; the app's own memory
  is the app's to separate.
- An answer the hook built while holding its own context key (PR 6) MUST NOT be cached, whatever `cache` it declares: the
  key carries that turn's authority, and a cached answer would reach later turns that may not read what it read. A cache
  hit never issues a key (the app is not called).
- Same block as last turn: a block whose sha256 equals the one delivered on the previous turn of the same session, in
  the same live runtime (`traceRunId`) and with no compaction since (`compactionEpoch`), MUST go as one line
  `[app <app>/<block> <nonce>] (igual ao turno anterior)`. With no live runtime on the turn (it starts, resumes cold or
  was replaced) nothing collapses and nothing is remembered, so the first turn that reaches a live runtime sends the
  block whole and only the next one may collapse. A new runtime, a compaction, an app update and `hooks on/off` MUST make
  the block go whole again, a `hooks off` and `hooks on` from another process included (the ledger keeps the same
  switch-on time). The live runtime is read after the apps answered, not before, so a runtime replaced while they ran is
  not taken for the one that read the block. If the delivery ledger fails, every block MUST go whole. Known limit: the ledger records what
  a turn was built with; a built turn that never reaches the model (interrupted before delivery) can leave the next turn
  with the one-line form for a block the model did not read.
- Every app run on a turn MUST be recorded in the session trace as `apps.prompt_hook` (group `apps`, `--only apps`):
  app, version, ms, result, the code and cause on failure, `cache` (`hit`, `miss` or `none`), the blocks that went as one
  line (`collapsed`), and each delivered block with name, size, sha256 and full text, and `via` (`hooks-on` or
  `exposure`) says why the hook ran for the agent.

## toolBefore

- `hooks.toolBefore` = `{ operation, match: { tools: [...] }, timeoutMs, order }`. The operation follows the same rules
  as the prompt hook's (same manifest, `interface: "cli"`, not mutating, reserved). `timeoutMs` defaults to 500 and MUST
  be at most 2000. `match.tools` is optional; each entry is an exact canonical name, `*`, or a prefix ending in `*`.
- A tool-before binding is pinned like a prompt one: to the manifest file's sha256 and the hook's command at approval.
  While either differs on disk, the app is skipped in the chain as `APP_HOOK_MANIFEST_CHANGED` (trace) until it is
  switched on again.
- Switching it on is the same operator decision as the prompt hook, per hook: `ravi apps hooks on <app> --agent <id>
  --hook tool-before`. The card and the plan MUST show the tools matched, and an approval MUST switch nothing on if the
  manifest, the operation, the command or the tools moved.
- Names are canonical and do not depend on the provider: every shell tool (`Bash`, `bash`, `exec_command`) is `Bash`;
  an MCP call is `mcp__<server>__<tool>`.
- The chain MUST run only on a real model call (`runAppHooks`), never on a provider's probe of what is allowed. Apps run
  one after the other by `order`, then id; each sees the input left by the one before. `block` and `respond` end the
  chain. A failing hook (timeout, exit, bad output) MUST be skipped: the call goes on with the input as it was. The
  whole chain has 4000 ms per call: an app gets at most what is left, and one that finds less than 50 ms left is
  skipped as `APP_HOOK_TIMEOUT`.
- An app's decision holds for the call under every name of the tool. A provider that asks for one tool under
  several names (Grok's aliases: `Edit`/`Write`, `Read`/`ReadFile`/`ListDir`, ...) MUST stop at an app's `block`,
  `respond` or refused change (`appHookDecision`) and MUST NOT try the next name.
- Request `ravi.app.hook.tool-before.request/v1`: app, agent, session, the tool (call id, name, canonical name, whole
  input) and the chain (position, apps that changed the input before). Response
  `ravi.app.hook.tool-before.response/v1`: `decision` = `continue` | `modify` (`input`, the whole new input) | `block`
  (`reason`) | `respond` (`result`). Text MUST be at most 64 KiB; stdout at most 1 MiB.
- An input changed by an app MUST go through every Ravi guard again (tool permission, command permission, Pages link
  guard). If a guard refuses the new input, the call is refused and the original input MUST NOT run. A provider that
  cannot run a changed input on that call MUST refuse it with a text saying so, never run the original.
- Per provider: Claude runs the chain in a PreToolUse hook after Ravi's own and returns `updatedInput` (a change to
  `AskUserQuestion` or `ExitPlanMode`, whose input Ravi rewrites itself, is refused); Pi rewrites a shell command and
  refuses a change to any other field of the call; Codex and Grok refuse a change; host dynamic tools (`mcp_call` of Codex, Pi and Grok) rewrite the arguments; the chain runs for them once, in the
  host's executor (Pi's permission check of a dynamic tool does not run it). Claude's native tools (the `ravi` server, spec
  `runtime/native-tools`) pass both: the PreToolUse chain as `mcp__ravi__<tool>`, and the host's executor as `<tool>`; an app
  whose `match.tools` covers both names sees the call twice. Grok asks under several names: the chain
  runs once, and an app whose `match.tools` names any alias of the tool sees the call.
- An app hook MUST NOT turn off any of Ravi's own checks or rewrites. On Claude the checks (Pages link guard, tool
  permission, shell guard) run in their own hooks over the model's input and again over an input the app changed.
  Hooks' `updatedInput` do not compose, so while an app wants a tool Ravi's rewrites of it run inside the app hook:
  the RTK rewrite before the app (the app sees its result) and the job promotion, with the turn-bound hold of
  `ravi pr publish`, after it, over the input the app left, so the hold and the job wrapper apply to what runs.
- `block` reaches the model as `[app <app>] bloqueou esta chamada: <reason>`. `respond` is a native result only for host
  dynamic tools; elsewhere it reaches the model as a refusal carrying the app's text, and the tool does not run. In
  both forms the text starts with `[app <app>] respondeu no lugar da ferramenta`, so the model never takes it for the
  tool's own output, and the decision is recorded as a policy event like a block.
- Every chain run MUST be recorded in the session trace as `apps.tool_hook` (group `apps`): per app the decision, ms,
  code and cause on failure, and the input before and after with its sha256.

## Tool-after hook

- `hooks.toolAfter` takes `operation` (same rules as the prompt hook's), `timeoutMs` (default 2000, at most 10000) and an
  optional `match.tools`: a non-empty list of at most 32 names of up to 128 characters, each a tool name or a prefix
  ending in `*` (`mcp__ravi__*`). It has no `order` and no answer: `order` and any other key MUST be refused by
  `apps check`. Without `match` the app sees every tool.
- A name in `match.tools` MUST match the name the provider reported or the name the core resolves for it
  (`normalizeRuntimeBuiltinToolName`: `Bash` covers the pi `bash` and the codex `exec_command`).
- The runtime MUST run the hook when the host loop records `tool.end` for a tool call, for every app whose `toolAfter` is
  on for the agent (`app_hook_bindings`, hook `toolAfter`) and whose `match` names the tool, in parallel. It MUST NOT
  wait for the hook: the call is scheduled after the current event-loop step, the tool result reaches the model first,
  and nothing a hook does (a failure, a hang, a slow disk) changes the turn.
- `ravi apps hooks on <app> --agent <id> --hook tool-after` follows the same rules as the prompt hook (terminal applies;
  a turn asks the owner). The card MUST say that the app is told the tool's input and OUTPUT of every matching call in
  anyone's turn, secrets that pass through included, and which tools it asked to see (in words, "every tool (*)", when it
  named none or only `*`); the approval MUST switch nothing on
  if the manifest, the operation, the command or the tool list moved. `hooks off` applies at once.
- The request (`ravi.app.hook.tool-after.request/v1`) carries the app, the turn kind (from the provenance the host loop
  classified), the agent, the session, the chat (opaque channel), the actor (type, contact or agent id; no operator flag:
  the host loop does not know the audience) and the tool: call id, name, canonical name, input, output, `isError`,
  duration and `interceptedBy` (empty in this version; filling it from the tool-before chain is a follow-up).
- The output MUST be the tool's text up to 64 KiB, cut on a character boundary, with `output.truncated` and the real
  `output.bytes`; a structured content MUST be written as JSON. An input above 64 KiB MUST be replaced by
  `{ "truncated": true, "bytes": N }`.
- The child runs as the prompt hook's (no shell, own process group, manifest folder, no `RAVI_CONTEXT_KEY`, no turn
  identity, no secret-looking variable). Its stdout MUST be drained and thrown away: a long answer is no failure. It is
  killed at `timeoutMs`; exit 0 is success.
- The hook MUST run only while the manifest file on disk is the one approved when it was switched on. Switching on
  (terminal or owner approval) pins the manifest's sha256 to the binding (`app_hook_bindings.manifest_sha256`); on every
  tool call, before `match` is read, the runtime compares the file's current sha256 with the pin and, if they differ or
  there is no pin (a binding made before pins), it MUST NOT run the app and MUST trace `APP_HOOK_MANIFEST_CHANGED` with
  the next step (`ravi apps hooks on <app> --agent <id> --hook tool-after`). Without this the card would describe a
  command and a tool list that a later edit of the file could replace without anyone being asked.
- At most 4 runs of one app's `toolAfter` hook may be going at once. A call that finds the limit reached MUST NOT be
  handed over and MUST be traced as `APP_HOOK_DROPPED` with how many runs were going; the slot is freed when a run ends.
- A failure never reaches the turn. The code and cause go only to the trace: `APP_HOOK_TIMEOUT`, `APP_HOOK_FAILED` (exit
  or signal, and how many bytes the hook wrote to stderr with a short hash of them, never the text: the hook was handed
  tool output and the trace has a wider audience), `APP_HOOK_SPAWN_FAILED` (no command, an app that is gone, or a
  manifest that no longer declares the hook), `APP_HOOK_MANIFEST_CHANGED` and `APP_HOOK_DROPPED` (above).
- Every app run MUST be recorded in the session trace as `apps.tool_after` (group `apps`): app, version, tool, call id,
  ms, result, and the code and cause on failure. The output itself is not kept in the trace.

## Not in this version

- `interface: "script"` hooks (store apps), the `apps allow` preview of hooks and clearing exposure on a hooks change
  (PR 2). The tool hooks (`toolBefore`, `toolAfter`) do not get a context key in this version (PR 6 covers the prompt
  hook only; `hooks.toolBefore.context` and `hooks.toolAfter.context` are unknown keys).
- Per-app loop guard (skip only the hooks of the app whose key started the turn): follow-up of #1260 (N1 of the
  security reading).
- `toolBefore` on the Claude bridge tool hook and on Pi's host approval of a file change; a `respond` that becomes the
  tool's native result outside host dynamic tools; `toolAfter`'s `interceptedBy` filled from the tool-before chain.
- A context key for the hook (PR 6).
- `toolBefore` on the Claude bridge tool hook and on Pi's host approval of a file change; a `respond` that becomes the
  tool's native result outside host dynamic tools; `toolAfter`'s `interceptedBy` filled from the tool-before chain.
- A script hook starts a fresh sandbox process on every turn (about as long as a script operation takes to start); the
  answer cache is what removes that cost for a block that did not change.
- When several messages join one turn, each keeps the app blocks it was given; one `[apps]` line per joined turn is not done.
