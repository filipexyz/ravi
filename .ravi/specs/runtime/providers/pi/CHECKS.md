# Pi Provider Checks

## Contract Tests

- Provider id is `pi`.
- Capability matrix includes generic extended fields before provider is enabled broadly.
- Restricted agents are accepted because `tools.permissionMode` is `ravi-host` and `supportsToolHooks` is true.
- Simulated extension load failure (missing `ravi.permission.hooks.ready` handshake) MUST fail the turn with `failureKind=transport`, MUST NOT send `prompt`, and MUST NOT emit `tool.started`. Capability advertisement staying `ravi-host` while tools run ungoverned is forbidden.
- A pre-handshake `tool_execution_start` or a transport restart that comes back without the handshake MUST fail closed the same way.
- A restricted `canUseTool` deny on the Pi path answers `extension_ui_response` with a decision value that carries the host sub-reason (capability / bash policy / skill / bridge / fence) and blocks the tool. The materialized extension MUST put that reason on `{ block: true, reason }`. A boolean-only `confirm` response that collapses every deny to a fixed string is forbidden.
- Parallel permission UI requests MUST stay correlated by `id`. The extension MUST serialize overlapping `tool_call` dialogs so a single-outstanding-dialog UI cannot cancel a sibling as an unexplained deny.
- The same path allows a granted Read/tool call.
- Bash requires both `canUseTool("Bash")` and `authorizeCommandExecution`. Missing handlers, thrown authorization, and unconditional/observation denials fail closed.
- Unauthorized skill use (Read/`Skill`/`ravi skills show` of a skill outside `allowedSkills`) MUST be denied on the extension authorize path with `SKILL_NOT_AUTHORIZED`, even when `canUseTool` would otherwise allow the tool.
- Authorized skill use and ordinary non-skill file reads MUST still be allowed when the tool itself is granted.
- The advertised Pi skill catalog MUST remain filtered by the same allowlist. Catalog text is not a substitute for the tool-time gate.
- When `allowedSkills` is non-empty, the Pi RPC spawn MUST carry `--no-skills` (`disableNativeSkillDiscovery`), so Pi's own `available_skills` never lists disk-discovered skills (`~/.agents/skills`, `~/.pi/agent/skills`, project `.agents/skills`) that the gate would deny. With no allowlist (grandfathered agent) the flag MUST be absent. Live control (Pi 0.73.1, RPC `get_commands`, temp HOME holding `~/.agents/skills/find-skills`): without the flag the skill commands are `["skill:find-skills"]`; with it they are `[]`, and the `ravi.permission.hooks.ready` handshake still arrives.
- A shell line is gated on every skill it references (each `;`/`&`/`&&`/`||`/`|`/newline segment and each `SKILL.md` token), so `head <denied>/SKILL.md; cat <granted>/SKILL.md` MUST be denied naming the denied skill. `ravi skills install|list --source <path>` segments without expansion/redirection (`` ` ``, `$`, `<`, `>`, except `N>&M`) are source arguments, not skill loads, and MUST NOT trigger the gate. A line cannot be partially executed, so the denial stays line-scoped.
- `SKILL_NOT_AUTHORIZED` reasons MUST name the skill and the agent as `Skill '<skill>' is not authorized for agent '<agent>'.` (or `for this agent.` when the agent id is unknown) and point to the remediation for the skill's origin: `ravi skills grant <agent> <skill>` (or `use:skill:<skill>`) for a catalog or installed skill, with no `install`; `ravi skills install --source <skill-dir>` plus `ravi skills grant <agent> <skill>` only for a skill outside Ravi. The legacy `Skill not authorized for agent: <skill>` wording, which put the skill where the agent belongs, is forbidden.
- Rotating `RAVI_CONTEXT_KEY` (or another managed `RAVI_*` spawn key) between yielded prompts MUST respawn Pi with the new env without an external process kill. A failed respawn MUST NOT commit the new signature; the next prompt retries. Unchanged managed env reuses the live process.
- Every spawn/respawn MUST rewrite the Ravi permission extension under the Ravi state dir (`$RAVI_STATE_DIR/pi-hooks`, not `/tmp/ravi-pi-hooks`). A deleted previous hook file MUST NOT prevent the next respawn.
- Native `after_tool` steer MUST be refused when the session's published `RAVI_CONTEXT_KEY` is revoked or expired, so the host can yield a new turn that rotates/respawns instead of keeping a long-lived Pi process on a dead key.
- RPC steer, interrupt, busy-retry, and dead-transport restart still work with the permission bridge loaded.
- `startSession` starts a fake RPC client and returns a valid runtime handle.
- `interrupt()` sends `abort` and emits `turn.interrupted`.
- `setModel()` before RPC start updates the spawn model and does not send `set_model` until the transport is live.
- `setModel()` after start sends `set_model` and subsequent prompt metadata uses the new model without a session reset.
- Resume/cold start reapplies the requested model with `set_model` when `get_state` still reports the previous session-file model.
- A failed `set_model` RPC throws and is not treated as applied.
- Every canonical effort maps deterministically at spawn and live controls (`none` -> `off`, `max`/`ultra` -> `xhigh`); explicit thinking off wins. Native capability clamps remain visible in persisted session metadata.
- A pre-start thinking control is queued for spawn. Resume reapplies the requested thinking level after switching session, and per-turn effort restores it after an intervening live control.
- A model control queued during startup from a non-reasoning model to a reasoning-capable model reapplies the requested thinking preference before the first prompt, even when the original spawn clamped it to off.
- A rejected thinking switch sends no prompt for that turn and is retried on the next matching turn.
- A rejected initial resumed thinking switch emits a recoverable failure, closes its transport, and lets the next turn succeed through a fresh factory transport. The failed prompt reaches neither transport.
- A live disconnected thinking switch emits a transport-classified failure, invalidates readiness, and resumes the next turn on a fresh transport. Ordinary live RPC rejection keeps the original transport. Strict fake transports reject sends and starts after close; closed queues are not reused.
- Resume validates cwd and session file before using Pi state.
- Startup sends `set_steering_mode all` unless `get_state` already reports `steeringMode=all`.
- A `turn.steer` accepted before provider startup is buffered and flushed to Pi before the first `prompt`.
- Active-turn `turn.steer` sends Pi RPC `steer` and does not become Ravi host prompt concatenation.
- A `prompt` response rejected with "already processing" is retried as a plain `prompt` on the bounded busy backoff and resolves once Pi reports idle. No retry adds `streamingBehavior`.
- Persistent "already processing" responses exhaust the busy backoff, then restart the Pi RPC transport when a factory is available and retry the same plain `prompt` once more. If it is still busy, they surface a single `turn.failed` with `failureKind=transport` so the host respawns instead of reusing the stuck process.
- After `turn.interrupted` / `turn.failed` / abort, leftover queued Pi events are drained and `abort` is sent again. If `get_state` still reports `isStreaming` / `isProcessing` / `isCompacting`, the adapter restarts the transport before the next prompt.
- Leftover `agent_end` / `turn_end` from the interrupted run MUST NOT complete the next Ravi prompt. The next prompt waits for a fresh `agent_start` / `turn_start` (or a respawned transport) before accepting a terminal.
- A `turn_end` with `stopReason=error` whose message matches the closed transport list (`Connection error.`, `ECONNRESET`, `ECONNREFUSED`, `socket hang up`, `ETIMEDOUT`, `fetch failed`, `operation was terminated`, `network error`) MUST surface `turn.failed` with `failureKind=transport`; a non-transport message MUST NOT.
- Recoverable provider transport restarts MUST back off (1s, then 5s, then 15s if a future budget allows more) while keeping the restart budget at two.
- Interrupt then a subsequent prompt MUST emit `turn.interrupted` for the first turn and a real terminal for the second, never a ~instant fake `turn.complete`.

## Event Mapping Tests

- `turn_start` maps to `turn.started`.
- `message_update:text_delta` maps to `text.delta`.
- `message_update:thinking_delta` does not leak hidden reasoning as assistant output.
- `message_end` for assistant text maps to `assistant.message`.
- `tool_execution_start` maps to `tool.started`.
- `tool_execution_end` maps to `tool.completed`.
- `compaction_start` maps to `status: compacting`.
- `turn_end` with aborted stop reason maps to `turn.interrupted`.
- `turn_end` with error stop reason maps to `turn.failed`.
- `agent_end` maps to `turn.complete` exactly once when no earlier terminal event exists.

## MCP Tests

- `bun test src/runtime/pi-tool-permissions.test.ts`
- `mcp__a__webfetch_x` and `mcp__a__run_terminal` map to themselves, and the
  gate denies them under `use:tool:*`.
- The existing mappings (`bash`, `read`, `write`, `edit`, `grep`, `glob`,
  `webfetch`, `websearch`, skill names) are unchanged.
- The dynamic tool catalog holds `mcp_tools` and `mcp_call` only when the turn
  is granted them (`src/cli/commands/mcp-call.test.ts`).
- Live check before relying on it (`mcp` RUNBOOK): the installed Pi has no
  native MCP loader.

## Negative Tests

- RPC process exits before terminal event.
- RPC stdout emits malformed JSON.
- RPC response for `prompt` fails before acceptance.
- Prompt is sent while Pi is streaming without explicit steer/follow-up.
- Interactive `after_tool` prompt reaches Ravi `pendingMessages` after a live Pi handle exists when native steer should have been used.
- Pi emits parallel tool starts before prior tool ends.
- Pi emits tool update forever without terminal event.
- Pi emits assistant message after interrupt.
- Session file exists but cwd does not match.
- Usage is missing on successful agent end.
- A `ravi_dynamic_tool` input request carries its payload in `placeholder`: the host runs the tool and answers with its result (pi-provider.test).
- A `ravi_dynamic_tool` request with an unreadable payload gets `{success:false, reason}`, not `cancelled`.

## E2E Smoke

- Text-only prompt completes and saves provider session state.
- Cold-start burst: send two or more messages quickly; trace should show first `dispatch.cold_start`, then `dispatch.native_steer` for subsequent interactive messages once the Pi handle exists, without Ravi generator concatenating them into one pending prompt.
- Active-turn burst: send multiple messages while Pi is responding; trace should show repeated `dispatch.native_steer`, and Pi should process them through native steering rather than one Ravi-concatenated prompt.
- Tool-using prompt emits tool start/end and then completes.
- A task observer on Pi calls `tasks_show`; the daemon log shows "Answered Pi dynamic tool request" and no "bridge did not answer".
- A Pi host tool that fails (for example `sessions_inform` to a missing session) shows the cause to the model, with "may have run" and "temporary failure" kept for a command failure, and the daemon log has a "Pi dynamic tool request failed" line with the same reason on one line (`pi-tool-permissions.test.ts`, "failed host tool calls reach the model with their cause").
- Interrupt during text streaming ends as interrupted, not failed.
- Model switch changes subsequent execution metadata.
- Restart/resume uses Pi session state only when cwd matches.
