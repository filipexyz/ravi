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
  tail, stdout that is not the response, stdout over 64 KiB, no `RAVI_CONTEXT_KEY` / turn identity / secret-looking
  variable in the child, a command that cannot start.
- `prompt-preamble.test.ts`: position after the surface and Knowledge lines with the nonce, order, the unavailable line,
  an untouched turn with no hook on, no second run, the 96 KiB per-turn limit (mutant without it fails), a missing app.
- `bindings.test.ts`: on per agent, off at once (mutant without the agent filter fails), manifest validation.
- `app-prompt-hook.test.ts`: real dispatcher, real CLI child, deterministic provider: the block in the agent's prompt
  and `apps.prompt_hook` in the trace; `APP_HOOK_TIMEOUT` and the unavailable line; no call after `hooks off`.
- `context-key.test.ts` (PR 6, real registry): the hook authority equals the turn's for the same contact prompt (same
  capabilities, same admin/executable answer); `context.allow` entries the turn cannot grant are dropped (forgery:
  `admin:system:*` asked by the app on a turn without it); a turn with admin gives the hook only the manifest's list
  (mutant `inheritCapabilities: true` fails); no key when the turn grants none, with the authority revoked; `revoke()`
  kills the key; no `context.allow`, no key; a Console bridge turn lends nothing; loop guard on a relay from the key,
  after revocation too, and through grandchildren.
- `prompt-preamble.test.ts` (PR 6): the key is handed only to a hook that asked, revoked after the run and after a
  throw (mutant without the `finally` fails), the trace keeps what was issued or why not; a loop turn runs no hook
  (mutant without the guard fails); the key's value is in neither
  the trace nor the prompt.
- `context-key-forgery.test.ts` (PR 6, review B1, real stores): with the hook's key and with the turn, a cron job, a
  trigger, a followup, a hook, a signal, a task automation, an observer rule, a new agent workspace and a break-glass
  grant end the same way, for a person held below a full-access agent (real turn derivation), a contact narrowed to its
  chat grants and a held relay; the operator's relay stays unheld. Mutant without the inherited marks fails.
- `owner-command.test.ts` (review N1, N2): the card shows, in pt and en, that the hook gets its own key, the
  `context.allow` it asks for and that the turn bounds it, or that it gets no key; approve, edit the manifest to ask for
  more, and the hook runs without a key (trace reason) until a new approval, which is not "already held" (mutants:
  card line removed, sha check off, `held` ignoring the sha: each fails).
- `prompt-preamble.test.ts` / `context-key.test.ts` (review N3, N4): the loop guard skips with `APP_HOOK_SKIPPED` and
  fails closed on an unreadable or missing lineage (mutants: preamble fail-open, lineage `return false`); a
  `context.allow` entry that is a wildcard, malformed or not a string gives no key and no borrowed authority (mutant
  keeping the rest fails).
- `context-registry.test.ts` (review B1): every child kind (`app-hook`, `app-runtime`, `cli-runtime`) and its children
  are held exactly like the parent turn; caller metadata cannot drop or forge the marks (mutant letting it fails).
- `app-hook-context-key.test.ts` (PR 6, full loop): on a real turn the hook, in its own process, resolves a live
  `app-hook` key holding exactly the turn ∩ `context.allow`, never admin unless the turn holds it; the key is dead
  after the hook.

## After release

- Switch a test app's hook on for a test agent from the terminal (`ravi apps hooks on <app> --agent <id> --execute`),
  send one real message and read `ravi sessions trace <session> --only apps`: the block and its text are there.
