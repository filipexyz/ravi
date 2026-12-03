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
bun run test:whatsapp-native-loop   # app-prompt-hook.test.ts and app-tool-after.test.ts: the hooks on a real turn
```

- `runner.test.ts`: request on stdin, timeout kills the hook (mutant without the timer fails), exit ≠ 0 with the stderr
  tail, stdout that is not the response, stdout over 64 KiB, no `RAVI_CONTEXT_KEY` / turn identity / secret-looking
  variable in the child, a command that cannot start.
- `prompt-preamble.test.ts`: position after the surface and Knowledge lines with the nonce, order, the unavailable line,
  an untouched turn with no hook on, no second run, the 96 KiB per-turn limit (mutant without it fails), a missing app.
- `bindings.test.ts`: on per agent, off at once (mutant without the agent filter fails), manifest validation.
- `app-prompt-hook.test.ts`: real dispatcher, real CLI child, deterministic provider: the block in the agent's prompt
  and `apps.prompt_hook` in the trace; `APP_HOOK_TIMEOUT` and the unavailable line; no call after `hooks off`.

- `tool-after.test.ts`: `hooks.toolAfter` validation (no `order`, timeout over 10000, bad `match`, `toolBefore` still
  refused), name and prefix matching, the 64 KiB output cut on a character boundary, the input marker, the request's
  canonical name and no operator flag, the runner (stdin, a 500 KB stdout is no failure, exit ≠ 0 with the stderr tail,
  timeout kills the child (mutant without the timer fails), no context key in the child), only bound and matching apps
  run, a failing app does not stop the others, apps run in parallel, `fireAppToolAfterHooks` returns at once for a hook
  that sleeps 10 s and the timeout shows up in the trace afterwards.
- `app-tool-after.test.ts`: real dispatcher and host loop, real CLI child, deterministic provider that makes Bash and
  Read calls: the app is told the Bash call and `apps.tool_after` is traced; a tool the app did not name does not call
  it; a slow hook does not hold the turn (the owner reads the answer) and is killed with `APP_HOOK_TIMEOUT`; no call
  after `hooks off`.

## After release

- Switch a test app's hook on for a test agent from the terminal (`ravi apps hooks on <app> --agent <id> --execute`),
  send one real message and read `ravi sessions trace <session> --only apps`: the block and its text are there.
- Same for `--hook tool-after` with an app that declares `hooks.toolAfter`: make the agent run a Bash command and read the
  `apps.tool_after` event for it.
