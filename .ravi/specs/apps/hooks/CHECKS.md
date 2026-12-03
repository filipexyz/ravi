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
bun run test:whatsapp-native-loop   # app-prompt-hook.test.ts: the hook on a real turn, its timeout and `hooks off`
```

- `runner.test.ts`: request on stdin, timeout kills the hook (mutant without the timer fails), exit ≠ 0 with the stderr
  tail, stdout that is not the response, stdout over 64 KiB, a command that cannot start, and the environment: a hook
  that dumps `env` from a daemon full of fake secrets sees only the allowlist and `HOME` in its own folder (mutant
  that lets non-`RAVI_*` variables through fails).
- `prompt-preamble.test.ts`: position after the surface and Knowledge lines with the nonce, order, the unavailable line,
  an untouched turn with no hook on, no second run, the 96 KiB per-turn limit (mutant without it fails), a missing app.
- `hook-cache.test.ts`: each scope serves the cached answer until the time runs out and never to another chat, person or
  session; `turn`, no `cache` and a scope the turn cannot name are never cached; an app update and `hooks on/off` drop the
  cache; the `cache` field is refused when it is unreadable; a block goes as one line only in the same live runtime with no
  compaction (mutants without the compaction check, the runtime check, the scope in the key, the invalidation, the manifest
  fingerprint, the expiry and the content comparison each fail a test); ten identical turns spend a small fraction of the
  bytes of ten whole ones.
- `bindings.test.ts`: on per agent, off at once (mutant without the agent filter fails), pinned to the manifest sha
  and the command (on for another manifest is not "held"; a new approval re-pins), manifest validation.
- `prompt-preamble.test.ts` and `app-prompt-hook.test.ts`: a hook whose manifest or command changed after it was
  switched on does not run and the turn reads `APP_HOOK_MANIFEST_CHANGED`; switched on again, it runs (mutant without
  the comparison fails in both).
- `app-prompt-hook.test.ts`: real dispatcher, real CLI child, deterministic provider: the block in the agent's prompt
  and `apps.prompt_hook` in the trace; `APP_HOOK_TIMEOUT` and the unavailable line; no call after `hooks off`.

## After release

- Switch a test app's hook on for a test agent from the terminal (`ravi apps hooks on <app> --agent <id> --execute`),
  send one real message and read `ravi sessions trace <session> --only apps`: the block and its text are there.
