# Claude Code Provider Checks

## Required Tests

- B9 in `claude-provider.test.ts` uses in-memory MCP clients and an SDK double. Keep a Monitor pending across two queries. Verify that the old server lists nothing and rejects calls without host access, that the new server works with changed and identical lists, and that interruption, abort, session close and context rotation revoke it. Close with both queries open and the parent signal live. Confirm that both queries close and neither listing nor calling reaches the host. Remove the foreground cancellation mark alone for interrupt (`b9-native-interrupt`). For close, remove the two overlapping checks for cancellation and session closure together (`b9-native-close`). Verify one spec transport per query with native tools. In CI remove the query guard (`b9-native-owner`), terminal check (`b9-native-terminal`) and context check (`b9-native-context`) separately, then duplicate the spec getter read (`b9-spec-transport`). Each mutation must fail at its designated assertion and pass after restoration.
- Hold a successful result with a registered agent and a Monitor in both completion orders. Exercise a necessary Read through the original policies. Keep parent and unrelated callbacks blocked. Check the Monitor deadline once per target, ignore a stale run and extra answer, then resume exactly once on the original session. A held permission decision must be denied after termination.
- Check interrupt, abort, close, unexpected EOF, read failure, failed and stopped notifications, and a terminal patch without a richer notification. Distinguish the parent response from the task status. Close the provider before its watcher and require one confirmed wake. These cases use doubles. The real mapping between hook agent identifiers and task IDs requires native confirmation.
- In the provider double, withhold task progress and stream events for more than two idle windows. Send a linked agent tool call, its result and text. Require only activity signals at those times, no tool or child content, and one parent completion. Include missing, foreign and finished launch IDs while a second agent keeps the turn open.
- In the adapter double, resume the same task during a held result with the original parent missing or finished, with and without a late terminal from the old run. Ignore stale, duplicate and unrelated starts. Hold a hook and a permission callback across replacement. Require both old decisions to be denied, fresh checks on the new registration and a single parent completion after its terminal. Verify actual event ordering separately on the pinned CLI.
- Start a hook decision and a permission decision separately before the parent result. Replace the run during the hold. Reject the old decision, prevent a foreign call from reaching policy and require a fresh policy check for the successor. Independently remove each entry and return guard in CI (`agent-entry-hook`, `agent-return-hook`, `agent-entry-permission`, `agent-return-permission`).
- In disposable CI, remove the ordered resume branch (`agent-resume`), remove the registration identity check (`agent-decision`) and accept output linked to a foreign launch (`agent-activity`) independently. Require the respective assertions on the new run, the old decision and the pulse times to fail, then pass after restoration.
- In isolated native verification, record the actual Monitor task type and compare the agent task ID with both permission callback identifiers. Compare the launch `tool_use_id` with `parent_tool_use_id` on child tool calls, results and messages over a full idle window. On resume, capture the order of starts, terminal events and pending decisions, whether the task ID persists, the ordering of both run IDs and whether the parent is still active. Keep these observations separate from the two required retirement and concurrent resume checks.

- In `claude-provider.test.ts`, replay a start without run or tool-use ids and a false terminal through five subsequent queries. Expect one registration, no premature loss and only the original reader's result. This is a simulated sequence, not evidence of its frequency in the native CLI.
- `B4 keeps the owning reader across six queries` exercises five resumes with an equal run, an older run or just a tool id. Each replay series must preserve one registration, no eviction and one outcome. A newer run can register and finish. With a tool-only original, five later starts with a run id also keep the first reader. "N6 ignores an anonymous replay after a tool-only task ended in the same query" checks that a completed registration cannot be recreated without identity. The `b4-replayed-reader`, `n6-prior-run` and `n6-anonymous-replay` mutants remove each distinct replay check.
- `B6 rejects a nonconsecutive tool replay before assigning a tail` sends A, B, A through the adapter and native watch for one Monitor without run ids. Only the first two registrations and terminals may reach the watch. Require one parent completion, no detached reader and no wake for the late copy. `b6-tool-replay` removes the tool history check.
- A foreground terminal patch replaced before enrichment MUST keep its foreground status through the provider adapter. Verify both runs in order and keep the separate post-yield test.

- In `claude-provider.test.ts`, hold a Monitor stream open across the next prompt. The prompt resumes the same session before the hold releases. Exactly one detached terminal signal crosses the boundary, and neither the autonomous answer nor an extra result reaches the host. Keep the leading-notification and spontaneous-turn tests green. These are SDK doubles, not an external process probe.
- With a held task and a live successor in `claude-provider.test.ts`, session abort reaches both controllers. A local abort leaves the successor active. After both readers exit, session abort reaches neither. Abort during query creation must reach the new controller. After abort and before any terminal, assert explicit denial on the default hook, the wrapped policy and the permission callback. The same host hook and permission callback work before the first result and on the successor. Check callback counts and return values before and after termination. These are expected regression signals. Record executed mutations separately. The SDK is simulated. Concurrent transcript writes, billing and hook enforcement inside a real provider process require a separate isolated run.
- In `claude-provider.test.ts`, pause the host at the turn result and observe a detached finish. Read the autonomous answer and result before releasing the notification. Check foreground EOF and read failure with a confirmed patch and an unfinished task. Breaking out early must close the query exactly once.
- Hold both a pre-tool decision and an SDK permission callback across a terminal. Their late allows must become denials. Replacing the explicit pre-tool denial with a stop flag alone fails the expected decision on the default guard and on wrapped hooks. `host-hooks.test.ts` compares the two spec server instances.
- In `native-task-watch.test.ts`, check Monitor and background Bash caps separately. A foreground Bash timeout schedules no background timer. An ambient start without a deadline registers neither pending work nor a timer.
- In `claude-provider.test.ts`, hold five streams across six prompts. Expect only the oldest to close early and the remaining four to deliver once. In `native-task-watch.test.ts`, check that capacity preserves confirmed patches, cancels timers and ignores replaced registrations.
- SSH and NATS spawn factories strip both SDK encodings of local plugin paths
  and setting sources, preserving following model/effort/output arguments;
  verify with `bun test src/remote-spawn.test.ts src/remote-spawn-nats.test.ts`.
- The PreToolUse chain is the tool gate under `bypassPermissions`: every tool
  name is checked, `mcp__*` tools of configured servers included, and only the
  in-process servers the session registers are exempt. The regressions are
  listed in `permissions/provider-runtime` CHECKS (Runtime tool call
  regressions); verify with
  `bun test src/bash/hook.test.ts src/runtime/host-hooks.test.ts`.
- Approval hooks fail closed (`src/runtime/host-hooks.test.ts`, "approval
  hooks fail closed"): a throwing `requestCascadingApproval` denies
  `mcp__spec__exit_spec_mode` and `ExitPlanMode`, a throwing
  `requestPollAnswer` or approval event denies `AskUserQuestion`, a failing
  crash recovery marker denies instead of throwing, the reason names no error
  text, and a declined plan or a timed-out poll keep their old answers.
- The spec server is registered under `SPEC_MCP_SERVER_NAME`, the same key the
  tool gate exempts; `src/runtime/host-hooks.test.ts` builds a session and
  compares the two.
- Registered-only loading (`src/runtime/claude-provider.test.ts`): every query
  carries `strictMcpConfig: true`, `skipMcpDiscovery: true` on each plugin and
  `settings.disableClaudeAiConnectors: true`, and caller permission options
  cannot turn them off; an init message listing a server outside the declared
  names, or a declared name from a source other than `sdk`, fails the turn
  (not recoverable) with the server and source named, and closes the query; a
  result after it does not complete the turn; a missing declared server and an
  init without a server list do not fail. A name shared by the host and
  gateway lists throws when the hook is built (`src/bash/hook.test.ts`).
- `bun test src/remote-spawn.test.ts src/remote-spawn-nats.test.ts`: both
  argument filters keep `--strict-mcp-config` and the `--settings` value that
  carries `disableClaudeAiConnectors`, in the form Agent SDK 0.3.323 builds.
- Facades (`src/mcp/claude-facade.test.ts`): tool names are exactly
  `mcp__<server>__<tool>`; facade names reach the hook only as
  `gatewayMcpServers`; a declared `timeout` argument does not extend the
  watchdog for a facade tool; the trace row lists host and gateway servers.
- Live check before relying on it (`mcp` RUNBOOK): the strict flags leave
  `system/init.mcp_servers` equal to the declared set, and a facade tool call
  reports `source: "sdk"` locally and on remote spawn. The first half was run
  on Claude Code 2.1.323 on 2026-11-25 (RUNBOOK, recorded result).
- Every Claude Code process starts with `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`,
  over a caller value of `0`: session turns on every path of
  `buildClaudeCodeEnvironment`, the memory agent (the value the spawned
  process received, not only the name), and SSH and NATS remote spawns. The
  regressions are listed in `permissions/provider-runtime` CHECKS (Prompt text
  regressions); verify with
  `bun test src/runtime/claude-provider.test.ts src/remote-spawn.test.ts src/remote-spawn-nats.test.ts`
  and `bun test src/hooks/pre-compact-spawn-env.test.ts`.
- Stream delta maps to `text.delta`.
- Assistant text maps to `assistant.message`.
- Assistant tool-use maps to `tool.started`.
- User tool-result maps to `tool.completed`.
- Success result maps to `turn.complete` with session state and usage.
- Non-success result maps to recoverable `turn.failed`.
- A query exception before the result maps to recoverable `turn.failed`. With a held result require one non-recoverable failure and preserve the diagnostic cause.
- `setModel` updates active query when possible and always affects next query.
- A live provider session snapshots the current Ravi env for every query: a
  rotated `RAVI_CONTEXT_KEY` appears on the next turn, removed managed values do
  not survive, and the Claude session id is still resumed.
- Resume session id is read from `RuntimeSessionState.params`.
- Fork is passed only when requested by session continuity.
- A real POSIX shell preserves a single auth token and multiple forwarded auth,
  context and gateway values read from stdin, including shell metacharacters,
  backslashes and literal `\\n` sequences; a value with a real newline is
  refused, and no forwarded value appears in the ssh argv or the ssh child env.
- A loopback SSH agent receives the enabled daemon HTTP gateway URL; an
  unrelated remote host does not receive an inferred loopback URL.
- An explicit gateway URL takes precedence, invalid HTTP ports do not create a
  URL, and unrelated secrets never enter the forwarded environment.
- Gateway derivation follows the listener's configuration precedence: an
  explicitly empty HTTP port disables fallback to the webhook port, and HTTP
  and webhook host values are trimmed before selecting the IPv6 loopback URL.

## Model Compatibility Acceptance

- `bun test src/runtime/claude-provider.test.ts src/runtime/model-catalog.test.ts`
  covers unchanged selectors for `fable`, `claude-mythos-5`, and
  `claude-fable-5-2`, as well as unknown ids, future versions and names that
  contain `sonnet`, `opus` or `haiku`. Surrounding whitespace is trimmed.
- Missing and blank names select the provider default; unknown ids pass through
  even when a local display catalog exists. Incompatible-runtime cases retain
  their existing fallback and validation behavior.
- `bun test src/tui/components/ModelPicker.test.ts` renders the actual picker
  with configured ids outside its display catalog, verifies the selected id
  and next-runtime preview, then confirms unchanged or selects a different
  catalog row. Missing/blank models retain the default behavior.
- The same tests cover the `off`/`normal`/`verbose` adaptive thinking contract
  for Fable 5, 5-1, 5-2, future versions, the short `fable` alias, and Mythos.
  Sonnet and lookalikes such as `claude-fableish-5` and `my-fable-model` still
  receive disabled thinking for `off`.
- With the updated installed SDK, create a Ravi session using
  `--provider claude --model claude-fable-5-2`, send a unique response marker,
  and verify the returned text plus the session's successful terminal turn.
  Record the SDK version and tested commit in the PR; unit tests are not this
  real-session acceptance proof.

## Regression Cases

- Native interruption throws an abort-like error after Ravi requested interrupt.
- Provider emits partial text but no assistant message.
- Provider emits assistant message before a tool result.
- Provider emits result with missing usage.
- Hooks are missing for an agent that requires restricted tool access.
- Plugin attachment exists but provider capabilities are false.
- Spec server attachment exists for non-spec agents.
- Workspace instructions sent twice to Claude (Ravi's section and Claude Code's own `CLAUDE.md` load of the same file): `agent-instructions.test.ts` "claudeCodeLoadsWorkspaceInstructions", `runtime-system-prompt.test.ts` "leaves its copy out", `session-trace.test.ts` "reads project instructions", `claude-provider.test.ts` "reads the project's instruction file", "CLAUDE* variable" and "prepareSession's env". Mutants that must fail: another canonical file accepted, size limit dropped, bridge not a plain file, bridge content not checked, project excludes ignored, unreadable settings trusted, symlink accepted, the prompt ignoring the runtime flag, the capability dropped, the builder ignoring setting source `project`, the builder ignoring remote spawn, `user` + `project` treated as `project`, managed settings files ignored, managed drop-in directory ignored, edited bridge accepted, HTML comment in AGENTS.md accepted, symlinked or oversized settings read, executable override trusted, an unproved `CLAUDE*` variable trusted, the builder asking with the daemon's environment instead of the request's, the `CLAUDE` prefix narrowed to `CLAUDE_` (lets `CLAUDECODE` through), `CLAUDECODE` accepted with any value or dropped from the set, settings `env` ignored. On every Claude Agent SDK upgrade, repeat the effective-prompt capture (main call and subagent, bridge, AGENTS.md alone, remote, user+project with an exclude, comment, each name of `CLAUDE_ENV_PROVED_TO_KEEP_PROJECT_INSTRUCTIONS` set with its proved values, the env `prepareSession` returns, `CLAUDE_CODE_SIMPLE`) before adding the version to the proved set; add a `CLAUDE*` name to that set only after the same capture with it set.
