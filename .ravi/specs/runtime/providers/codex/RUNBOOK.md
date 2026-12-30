# Codex Provider Runbook

## Debug A Stuck Codex Turn

1. Inspect `adapter.request` for provider, model, cwd, prompt hash, and previous provider session id.
2. Inspect `provider.raw` events for `thread/started`, `turn/started`, and `turn/completed`.
3. If a tool started, verify there is a matching `tool.completed`.
4. If an app-server dynamic tool request appears, check its name against the turn's native list (`media_send`, `pages_ship`, `apps_run`, spec `runtime/native-tools`). A listed tool runs and must end in `tool.completed`. A tool outside the list is unexpected: verify Ravi answered it protocol-safe (`success: true` plus `contentItems` carrying the refusal, with a failed semantic tool event) and did not execute it.
5. If a reaction or silent turn happened, verify `turn.complete` was emitted even without assistant text.
6. If the native child exited, verify the provider emitted `turn.failed` or `turn.interrupted`.
7. If there is no `turn/completed`, inspect the app-server response schema and adapter event normalization before touching host runtime.

## Runtime Control

```bash
ravi sessions runtime list <session> --json
ravi sessions runtime read <session> --json
ravi sessions runtime interrupt <session> --json
ravi sessions runtime rollback <session> 1 --json
ravi sessions runtime fork <session> --json
```

`sessions runtime steer` and `follow-up` are refused on the host with `RUNTIME_CONTROL_DISABLED` (nothing reaches Codex). To add input to a running session, use `ravi sessions send <session> "..." --steer` or `--immediate`; on Codex that goes through the Ravi queue or an interrupt, not native `turn/steer`.

## CLI Context Debug

- Confirm `adapter.request` includes runtime env metadata and the request went through the Codex provider path.
- Confirm `runtime-request-context.ts` issued or resolved a live context for the session.
- Confirm `runtime-request-builder.ts` passed the env into `RuntimeStartRequest`.
- Confirm the Codex app-server process receives `RAVI_CONTEXT_KEY`.
- If the session reuses an existing app-server process, confirm the provider respawned it when the `RAVI_*` env signature changed.
- Confirm the Codex app-server was launched with `shell_environment_policy.inherit=all`, `shell_environment_policy.ignore_default_excludes=true`, and an `include_only` glob allowlist containing `RAVI_*`.
- Confirm `~/.codex/hooks.json` points the `^(Bash|shell)$` hook at `ravi context codex-bash-hook` or repo `bin/ravi context codex-bash-hook`, not a test file and not `codex-tool-hook`.
- If doctor reports a stale `codex-tool-hook` command or an invalid matcher, it rewrites the Ravi group. The live Codex app-server still has to respawn to reload the file. `ravi context codex-tool-hook` remains a deprecated alias so a stale worker does not hard-block Bash, including Pages `list` / `published` / `publish`.
- Confirm the Bash hook returns `{}` for allowed Bash calls. It is a permission/skill-gate hook, not an env injector.
- Confirm the shell command env contains `RAVI_CONTEXT_KEY`; if it does not, debug `shell_environment_policy`, not the hook output.
- Ravi actions reach Codex two ways: the shell (`ravi tasks list`) for a turn that has it, and the native set (`media_send`, `pages_ship`, `apps_run`, spec `runtime/native-tools`) as `dynamicTools`. No other catalog command is a dynamic tool.
- If provider raw method `item/tool/call` names a tool outside the turn's native list, confirm it produces a failed semantic tool event and no `hostServices.executeDynamicTool` call.

## Rolling Back Past The Minimal Hook Entry

From #1382 the installed hook runs `dist/bundle/codex-hook.js` and carries `onFailure: "block"`. A release older than #1382 has no such file. Codex 0.174 blocks a Bash call when the PreToolUse hook answers deny or exits 2, and, because of `onFailure: "block"`, also when the hook fails (a missing file gives `Module not found`, exit 1). So a Codex app-server that still holds a `hooks.json` naming `codex-hook.js` after a rollback refuses every Bash call with "PreToolUse hook failed. This hook is configured to block continuation on failure." It fails closed; it does not skip Ravi. After `ravi update --rollback` or `--version` to a release before #1382:

1. The rollback restarts the daemon; the next Codex runtime start rewrites `hooks.json` (`ensureCodexBashHookConfig`) to the older release's command, and the hook guard checks `hooks/list` before each `thread/start`.
2. If Bash calls in a Codex session are refused with the message above, a Codex app-server from before the rollback is still alive: `pgrep -fl 'codex app-server'`, stop it (`kill <pid>`) and let the session start again.
3. Never delete `dist/bundle/codex-hook.js` from an installed release by hand.
