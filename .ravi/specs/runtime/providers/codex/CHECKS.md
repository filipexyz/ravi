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
- `context-hook-gateway.test.ts` runs every hook case against the full CLI and against `src/cli/codex-hook-entry.ts` with the same expected decision, and the entry refuses unexpected arguments; `codex-hooks.test.ts` proves the installed bundle's hook points at `codex-hook.js` (guarded, passes inspection) and falls back to `index.js`. The same suite proves both entries reach a gateway named only in `<state dir>/.env`, keep an inherited gateway over the file's, and refuse an app hook child without its own key even when a valid default credential exists (the control without `RAVI_APP_HOOK` is allowed); the full-CLI fixture runs `src/cli/env.ts` and the app hook guard as `src/cli/index.ts` does. The four stricter-than-dev cases (unreadable `.env`; app hook without its own key with a default credential, without one, with a key of blanks) each have a test on the minimal entry that requires a deny and zero requests to a counting gateway that would allow everything, and a mutant (ignore the env file error; drop the guard; drop the trim of the key) fails it. `codex-hooks.test.ts` proves the governance hook is written with `onFailure: "block"`, the human bridge hook is not, and inspection refuses a governance hook without it, with `continue`, or with a wrongly cased value; mutants: generation without it (4 fail), inspection without the check (1 fail).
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

## MCP Isolation

- `bun test src/runtime/codex-mcp-isolation.test.ts src/runtime/codex-provider.test.ts`
- Launch arguments from a fixture home `config.toml` and a trusted project
  `.codex/config.toml` hold one `-c mcp_servers.<key>.enabled=false` per key
  (a quoted bare key included) plus `-c features.apps=false`; no
  `-c mcp_servers={}`. System and managed layers add their keys.
- An untrusted project's keys are left out; with a git root, every trusted
  folder from the root to the cwd adds its keys, a folder's own trust entry
  wins over the root's, and without a git root an ancestor's trust is not
  inherited.
- A key `-c` cannot address (`"my.server"`), an unreadable file and a
  malformed file each fail the start closed with "Ravi could not read", and
  the app-server is never spawned for a malformed file.
- The scan is tested through a parser that rejects every file (the reader
  and `resolveCodexMcpIsolation` take the parser as a parameter), so it runs
  on any Bun: which valid TOML Bun's own parser rejects changes between
  releases. Valid TOML with offset and local date-times, local dates and
  local times is read either way: a file without servers works, and servers in
  headers, dotted keys, quoted keys, an inline `mcp_servers = {...}` table,
  `[mcp_servers]` subtables and `[[...]]` headers are all turned off; a
  string over several lines that looks like a header is not a server; trust
  from a scanned file is kept. A BOM is dropped. A bare value followed by a
  tab (`x = 1<TAB># note`) is read, not refused. A line the scan cannot place
  fails closed (`src/runtime/codex-mcp-isolation.test.ts`).
- An installed plugin gets one `-c plugins.<plugin>@<marketplace>.enabled=false`
  for each form Codex 0.167.1 loads (`.mcp.json` with or without the
  `mcpServers` wrapper; `mcpServers` as a table, path or list in
  `.codex-plugin/plugin.json` or `.claude-plugin/plugin.json`); a root
  `plugin.json` and a plugin without servers get none; an unreadable manifest
  counts as declaring; a dotted plugin id fails closed; an unlistable plugin
  directory fails closed; installing such a plugin changes the plan's
  signature (`src/runtime/codex-mcp-isolation.test.ts`, "Codex plugins that
  ship MCP servers"). Only a status call that timed out
  (`CodexAppServerRequestTimeoutError`) is `transient`; a JSON-RPC refusal, a
  dropped connection and a programming error are not ("marks only a status
  call that timed out...").
- Real app-server processes (fake, over stdio): one that reports a plugin
  server as connected ends the session with one `turn.failed`
  (`recoverable: false`, code `RUNTIME_CODEX_MCP_ISOLATION`, a Portuguese
  sentence naming the server, no local path, `ravi mcp import` in the action),
  sends no `turn/start`, and was launched with the plugin's override; one that
  never answers the status call ends with `recoverable: false` and a sentence
  that asks the person to send the message again and promises no retry; at
  most three server names reach the sentence, without mention or control
  characters ("names at most three servers..."); an unreadable
  plugin directory ends with `recoverable: false` and a sentence without the
  path (`src/runtime/codex-provider.test.ts`). Mutants, each fails a test: no
  `.claude-plugin` manifest, `.mcp.json` read only with the wrapper, an
  unlistable directory read as empty, `transient` always false, the raw
  message (with paths) as the chat sentence, the plugin override dropped, the
  typed-failure branch disabled. Dropping the list check is equivalent (a
  list is not a table and still counts).
- Against the real Codex 0.167.1: a probe `$CODEX_HOME` with one plugin per
  form completes a turn with this provider; the #1351 provider on the same
  home is refused for exactly the two `.claude-plugin` forms.
- `mcpServerStatus/list` reporting a server that is not disabled aborts the
  session with an error that names it and `ravi mcp import`, and no
  `turn/start` is sent; an empty answer or all-disabled entries pass; an error
  from the call aborts, naming Codex 0.172.0 and the update; a later page is
  followed.
- A simulated `item/mcpToolCall/*` event and an `item/started` item of type
  `mcpToolCall` each fail the turn; the error carries no argument values.
- A configured key added between turns respawns the app-server with the new
  override.
- The generated Bash hook matcher stays `^(Bash|shell)$`.
- Live check (`mcp` RUNBOOK, done on Codex 0.172.0): the overrides and the
  apps switch leave every configured server `disabled` in the status list.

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
- Assert the thread a held turn opens or resumes has `sandbox: "read-only"` and the restricted native switches, and the operator's next thread has the agent's own config.

- `bun test src/apps/restricted-turn.test.ts`: fake native transport proves one-shot accept, retained read-only sandbox and denial of compound commands, other executables, file changes and generic permission requests.
- `bun test src/runtime/codex-provider.test.ts`: held/unheld turn transitions and unchanged ordinary approval routing.
- `bun test src/apps/restricted-turn.test.ts -t "Ravi CLI"`: a held turn's literal `<absolute ravi> <group> ...` call to the host executable is approved; the exact bare `ravi pages published --json` is approved only when the shell Codex will use resolves `ravi` to the host CLI, and refused when that shell resolves it elsewhere, to nothing or to a relative name; an installed app's alias (`ravi <app> <op>`, rewritten to `apps run`) is refused here; `apps`, compound commands, other executables, a turn without its own key, a non-held or bridge turn are refused; the fake Codex transport accepts the absolute and the bare `pages published` call and denies `ravi apps trust`.
- `bun test src/cli/remote-gateway.test.ts -t "sandbox"`: inside `CODEX_SANDBOX_NETWORK_DISABLED=1` a refused socket is `GATEWAY_REQUIRED` with `transient: false`; outside the sandbox it stays transient; a missing socket is never blamed on the sandbox; only `refused` and `error` with `ECONNREFUSED`/`EACCES`/`EPERM` are, so a `timeout` or `ETIMEDOUT` stays transient; the suggested action names the absolute path and says not to repeat after a refused escalation.
- [ ] A held turn opens in the agent's own sandbox unless the agent stores `runtimePermissions.contactSandbox: "restricted"`; nothing stored or `"agent"` never turns the contact sandbox on; a stored value nobody understands (not empty) turns it on (fail closed). A held turn with no agent id, a missing agent row or an unreadable one stays read-only (`resolveCodexHeldBelowAgent`, codex-provider.test.ts; mutant: absent meaning "restricted" fails it). An agent turn may set `restricted` for another agent; lifting it is refused as break-glass, also through the storage sink (break-glass-identity.test.ts, router-db.agent-write-audit.test.ts).
- [ ] `bun test src/cli/remote-gateway.test.ts -t "sandbox"`: a transport failure whose connect never opened (`FailedToOpenSocket`, `ECONNREFUSED`, `EPERM`, `EACCES`, `ConnectionRefused`) inside `CODEX_SANDBOX_NETWORK_DISABLED=1` or `CODEX_SANDBOX=seatbelt` is `GATEWAY_REQUIRED`, `retryable: false`, with the connect error and "nothing was run" in the message; outside a sandbox, or a reset/timeout after the connect, it stays the may-have-run `SERVER_UNAVAILABLE`. A refused probe under `CODEX_SANDBOX` is blamed on the sandbox too.
- `bun test src/cli/bin-ravi-wrapper.test.ts -t "cwd configuration"`: a `bunfig.toml` preload and a `.env` planted in the cwd are not loaded by `bin/ravi`, while a plain `bun <bundle>` from the same cwd loads both (mutant: drop the flags).
- `bun test src/runtime/codex-hooks.test.ts`: Codex hook commands start Bun with `--no-env-file --config=/dev/null`, and a hook command that does not is reported (mutant: drop the flags).
- `bun test src/apps/restricted-turn.test.ts -t "B2"` and `bun test src/apps/router.test.ts -t "workspace"`: an app inside the agent's workspace is never trusted for a held turn and the router refuses it, including for a child context of a held turn, with `APP_IN_HELD_WORKSPACE`; a folder that is only a string prefix of the app's path is not its parent (mutants: no trust check, no router guard, no lineage walk, prefix match without the separator).
- `bun test src/runtime/bun-cwd-guard.test.ts`, `src/bridge/codex-hook.test.ts` and `src/jobs/detach.test.ts`: no source file starts Bun without the guard unless listed with its reason; the bridge hook's CLI and the detached job script do not load a planted `bunfig.toml` or `.env` (mutants: drop the flags at each spawn, make the scanner ignore a bare `bun`).
- Run `bun test src/runtime/codex-mcp-isolation.test.ts`. Verify the same cursor is retried once on timeout, previous denials survive, timeouts from other methods are never retried and repeated timeouts fail closed.
