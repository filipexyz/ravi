# App Hooks on the Turn / CHECKS

## Spec Checks

```bash
ravi specs get apps/hooks --mode rules --json
ravi specs get apps/manifest --mode rules --json
ravi specs get apps/permission-providers --mode rules --json
```

## Tests

```bash
bun test src/apps/hooks/
bun test src/apps/hooks/tool-before-host.test.ts
bun run test:whatsapp-native-loop   # app-prompt-hook.test.ts: the hook on a real turn, its timeout and `hooks off`
```

- `runner.test.ts`: request on stdin, timeout kills the hook (mutant without the timer fails), exit ≠ 0 with the stderr
  tail, stdout that is not the response, stdout over 64 KiB, no `RAVI_CONTEXT_KEY` / turn identity / secret-looking
  variable in the child, a command that cannot start.
- `prompt-preamble.test.ts`: position after the surface and Knowledge lines with the nonce, order, the unavailable line,
  an untouched turn with no hook on, no second run, the 96 KiB per-turn limit (mutant without it fails), a missing app.
- `bindings.test.ts`: on per agent, off at once (mutant without the agent filter fails), manifest validation.
- `tool-before.test.ts`: manifest (`toolBefore` keys, timeout cap, match patterns), canonical names, response parsing,
  a real child that changes the input and one that times out, chain order, block ending the chain, a failing hook
  skipped, match by tool.
- `tool-before-host.test.ts`: a real app in the state dir and the real host services: continue, block, respond,
  a change the guards allow, a change the guards refuse (the original does not run), a change the provider cannot run,
  and Codex, Pi, Grok and Claude giving the same result. The provider parity lives in this file: a new provider
  MUST add its real entry point here. Grok: an app's block holds under every alias of the table (one case per pair,
  under the tool's name and the alias's). A host dynamic tool: `respond` is the result, marked with its origin. Mutants: no re-check on the tool path, no re-check on the
  command path, a non-runnable change not refused, the chain without the `runAppHooks` gate, the Claude hook without
  the re-check.
- `app-prompt-hook.test.ts`: real dispatcher, real CLI child, deterministic provider: the block in the agent's prompt
  and `apps.prompt_hook` in the trace; `APP_HOOK_TIMEOUT` and the unavailable line; no call after `hooks off`.

## After release

- Switch a test app's hook on for a test agent from the terminal (`ravi apps hooks on <app> --agent <id> --execute`),
  send one real message and read `ravi sessions trace <session> --only apps`: the block and its text are there.
- Same for `--hook tool-before` with an app that blocks `rm -rf`: ask the agent to run it and read `apps.tool_hook`.
