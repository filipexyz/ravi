# Codex Provider Checks

## Required Tests

- App-server thread start emits `thread.started`.
- App-server turn start emits `turn.started`.
- Agent message delta emits `text.delta`.
- Agent message completion emits `assistant.message`.
- Command execution item emits tool start/end.
- Dynamic tool call emits synthetic tool start/end and returns normalized content.
- Approval request emits requested/resolved events and returns provider-compatible decision.
- Completed turn emits `turn.complete` with session state `{ sessionId, cwd }`.
- Interrupted turn emits `turn.interrupted`.
- Native failure emits recoverable `turn.failed`.
- Native process exit without terminal event emits recoverable `turn.failed`.
- `turn/start` sends the stable delivery id as `clientUserMessageId` and captures the native turn from the JSON-RPC response.
- Resuming an ambiguous completed turn hydrates its existing items and terminal state without a second `turn/start`.
- Resuming an ambiguous in-progress turn reattaches and consumes notifications without a second `turn/start`.
- Resuming an ambiguous interrupted/failed turn forks and replays once only with host terminal replay authority; an unsafe recovery emits a terminal interruption without `thread/fork` or `turn/start`.

## Regression Cases

- Generated `hooks.json` command contains `codex-bash-hook` and does not contain `codex-tool-hook`.
- `ravi context codex-tool-hook` is a registered alias of `codex-bash-hook`.
- Doctor fails on a stale `codex-tool-hook` command and on a matcher other than `^(Bash|shell)$`.
- Rematerialize replaces a legacy wide-matcher `codex-tool-hook` group instead of leaving it in place.
- A Codex session whose `hooks/list` lacks the Ravi gate, or shows it changed, disabled, async or untrusted after the trust write, fails before `thread/start`; a confirmed gate is checked before `thread/start` and the turn runs.
- Dynamic tool handler throws.
- Dynamic tool handler returns no content.
- Dynamic tool handler returns image content.
- Tool completion arrives without item start.
- `turn/interrupt` is requested before the native turn id is known.
- Stored session cwd differs from current cwd.
- Model is omitted because default model should be native default.
- Native thread id exists but provider session params are missing.
- A resume response followed immediately by terminal notifications is buffered and reconciled without losing events.
- A process exit without a terminal event and with ANSI tracing output on stderr yields `failureKind=transport` with stable error text; the stderr tail appears only in `rawEvent.message`, without escapes.
- A dropped app-server connection (`CodexAppServerTransportError`) yields a recoverable transport `turn.failed`, not a thrown session error.
- A `turn/interrupt` that never answers, for a turn that already ended, does not signal the process running the next turn.
- `publicRuntimeFailureDetail` turns tracing lines, Rust `::` paths, thread-store errors and Codex exit/connection diagnostics into the generic message, strips control characters and redacts UUIDs in what stays visible.

## Automatic goals

- `bun test src/runtime/codex-provider.test.ts --test-name-pattern "Codex automatic goal continuation"`
- Assert delayed native successors still deliver messages and tools without a second `turn/start`.
- Assert late predecessor terminals and child thread events cannot close the goal delivery.
- Assert complete/pause/interruption/failure produce exactly one logical terminal; completed physical turn usage is accumulated.
- Assert resumed automatic events cannot override the explicit input turn binding.
- For live validation, compare native rollout physical turn ids with Ravi provider raw/item/tool events across a goal continuation. Do not publish production rollout contents or identifiers.

Protocol reference: https://learn.chatgpt.com/docs/app-server (thread goals and turn events). Validate generated bindings with the installed Codex version via `codex app-server generate-ts --experimental --out <temporary-directory>`.

## Held turns

- `bun test src/runtime/codex-provider.test.ts -t "held|sandbox"`
- Assert a held turn sends `sandboxPolicy: {type: "readOnly"}` and an operator turn after it `dangerFullAccess`.
- Assert the thread a held turn opens or resumes has `sandbox: "workspace-write"` (policy `workspaceWrite`, `writableRoots: []`, `networkAccess: false`) and the restricted native switches, a held turn of a `read-only` agent stays `read-only`, and the operator's next thread has the agent's own config.
- Assert a held turn's file change outside the workspace and a non-Ravi escalation are denied without calling the agent's approval handler (`bun test src/runtime/codex-provider.test.ts -t "held turn's write outside"`).

- `bun test src/apps/restricted-turn.test.ts`: fake native transport proves one-shot accept, retained held sandbox and denial of compound commands, other executables, file changes and generic permission requests.
- `bun test src/runtime/codex-provider.test.ts`: held/unheld turn transitions and unchanged ordinary approval routing.
- `bun test src/apps/restricted-turn.test.ts -t "Ravi CLI"`: a held turn's literal `<absolute ravi> <group> ...` call to the host executable is approved; the exact bare `ravi pages published --json` is approved only when the shell Codex will use resolves `ravi` to the host CLI, and refused when that shell resolves it elsewhere, to nothing or to a relative name; an installed app's alias (`ravi <app> <op>`, rewritten to `apps run`) is refused here; `apps`, compound commands, other executables, a turn without its own key, a non-held or bridge turn are refused; the fake Codex transport accepts the absolute and the bare `pages published` call and denies `ravi apps trust`.
- `bun test src/cli/remote-gateway.test.ts -t "sandbox"`: inside `CODEX_SANDBOX_NETWORK_DISABLED=1` a refused socket is `GATEWAY_REQUIRED` with `transient: false`; outside the sandbox it stays transient; a missing socket is never blamed on the sandbox; only `refused` and `error` with `ECONNREFUSED`/`EACCES`/`EPERM` are, so a `timeout` or `ETIMEDOUT` stays transient; the suggested action names the absolute path and says not to repeat after a refused escalation.
- `bun test src/cli/bin-ravi-wrapper.test.ts -t "cwd configuration"`: a `bunfig.toml` preload and a `.env` planted in the cwd are not loaded by `bin/ravi`, while a plain `bun <bundle>` from the same cwd loads both (mutant: drop the flags).
- `bun test src/apps/restricted-turn.test.ts -t "B2"`: an app inside the agent's workspace is never trusted for a held turn and the router refuses it with `APP_IN_HELD_WORKSPACE`; a folder that is only a string prefix of the app's path is not its parent (mutants: no trust check, no router guard, prefix match without the separator).
