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
bun run test:whatsapp-native-loop   # app-prompt-hook.test.ts and app-tool-after.test.ts: the hooks on a real turn
```

- `runner.test.ts`: request on stdin, timeout kills the hook (mutant without the timer fails), exit ≠ 0 with the stderr
  tail, stdout that is not the response, stdout over 64 KiB, a command that cannot start, and the environment: a hook
  that dumps `env` from a daemon full of fake secrets sees only the allowlist and `HOME` in its own folder (mutant
  that lets non-`RAVI_*` variables through fails); the child carries `RAVI_APP_HOOK=1`; a grandchild in its own
  session holding stdout does not hold the run past the timeout plus the grace (mutant without the grace fails); a
  secret printed to stderr is redacted in the cause (mutant without the redactor fails).
- `src/cli/app-hook-guard.test.ts`: the real CLI entry with the hook's environment exits 3 with
  `APP_HOOK_NO_RAVI_ACCESS` before any command (mutant without the guard prints the version); outside a hook it runs.
- `prompt-preamble.test.ts`: the nonce is 8 random bytes, new on every turn, and a block that forges a delimiter with a
  guessed nonce stays inside its real block (mutant with a constant nonce fails); position after the surface and
  Knowledge lines with the nonce, order, the unavailable line,
  an untouched turn with no hook on, no second run, the 96 KiB per-turn limit (mutant without it fails), a missing app.
- `hook-cache.test.ts`: each scope serves the cached answer until the time runs out and never to another chat, person or
  session, and never one agent's answer to another agent in any scope (mutant without the agent in the key fails);
  `turn`, no `cache` and a scope the turn cannot name are never cached; an app update and `hooks on/off` drop the cache,
  also when they ran in another process (a new switch-on time in the binding; mutants without it in the key and in the
  ledger fail); the live runtime is read after the apps answered (mutant reading it before fails); the `cache` field is refused when it is unreadable; a block goes as one line only in the same live runtime with no
  compaction (mutants without the compaction check, the runtime check, the scope in the key, the invalidation, the manifest
  fingerprint, the expiry and the content comparison each fail a test); ten identical turns spend a small fraction of the
  bytes of ten whole ones.
- `prompt-preamble.test.ts`, forgery: a person's text with a header, a block and a closing fence in the exact format
  never passes for an app when the app sent nothing, timed out or sent a block: the real header is always there and
  the person's fences are neutralized (mutants without the header on an empty turn and without the neutralization
  fail).
- `prompt-preamble.test.ts`: fence look-alikes (full-width bracket, spaces, zero-width characters, `[app-x`) are
  neutralized and ordinary text is not; a restored turn goes under the empty-turn header below the host lines.
- `session-dispatcher.test.ts`: a contact's forged header and block saved before a daemon restart come back under a
  fresh header with the fences neutralized when a hook is on, and as saved when none is (mutant without the fencing
  fails).
- `bindings.test.ts`: on per agent, off at once (mutant without the agent filter fails), pinned to the manifest sha
  and the command (on for another manifest is not "held"; a new approval re-pins), manifest validation.
- `prompt-preamble.test.ts` and `app-prompt-hook.test.ts`: a hook whose manifest or command changed after it was
  switched on does not run and the turn reads `APP_HOOK_MANIFEST_CHANGED`; switched on again, it runs (mutant without
  the comparison fails in both).
- `store-hooks.test.ts`: a script hook in the real sandbox (blocks, timeout, error, invalid and too-large answer, no
  `require`/`process`/`fetch`, missing file); manifest validation of script hooks; `compose` with a script hook and
  `code` with a command hook; the hook runs only on the agents a store app is allowed to (a switch alone never runs it);
  switch-off keeps the exposure and `on` lifts it; an update that changes a hook, or only the content of its script (same
  path, same manifest), clears the exposure and the hook stops, and one that only moves the version keeps it; a store app's tool-after switch runs only while the app is exposed to the agent, and removing the exposure, an update that clears it or an uninstall drops the switch (a new allow does not revive it); the whole turn through `withAppPromptHooks` with the exposed store app and `via` in the
  trace; the `app-allow` card lists the hooks (en and pt) and the card of a plan without hooks does not.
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
  more, and no key is issued (the hook waits, `APP_HOOK_MANIFEST_CHANGED`) until a new approval, which is not "already
  held" (mutant: card line removed fails).
- `prompt-preamble.test.ts` / `context-key.test.ts` (review N3, N4): the loop guard skips with `APP_HOOK_SKIPPED` and
  fails closed on an unreadable or missing lineage (mutants: preamble fail-open, lineage `return false`); a
  `context.allow` entry that is a wildcard, malformed or not a string gives no key and no borrowed authority (mutant
  keeping the rest fails).
- `context-registry.test.ts` (review B1): every child kind (`app-hook`, `app-runtime`, `cli-runtime`) and its children
  are held exactly like the parent turn; caller metadata cannot drop or forge the marks (mutant letting it fails).
- `app-hook-context-key.test.ts` (PR 6, full loop): on a real turn the hook, in its own process, resolves a live
  `app-hook` key holding exactly the turn ∩ `context.allow`, never admin unless the turn holds it; the key is dead
  after the hook.

- `tool-after.test.ts`: `hooks.toolAfter` validation (no `order`, timeout over 10000, bad `match`, `toolBefore` still
  refused), name and prefix matching, the 64 KiB output cut on a character boundary, the input marker, the request's
  canonical name and no operator flag, the runner (stdin, a 500 KB stdout is no failure, exit ≠ 0 with the stderr size and hash but never its text,
  timeout kills the child (mutant without the timer fails), no context key in the child), only bound and matching apps
  run, a failing app does not stop the others, apps run in parallel, `fireAppToolAfterHooks` returns at once for a hook
  that sleeps 10 s and the timeout shows up in the trace afterwards; the manifest pin (a run after the file was edited, a
  binding without a pin, and a tool the app did not name all trace `APP_HOOK_MANIFEST_CHANGED` and run nothing; mutant
  without the comparison fails); the limit of 4 runs at once (5 calls: 2 handed over and 3 `APP_HOOK_DROPPED` with a
  limit of 2; a freed slot is reused).
- `tool-after-owner-command.test.ts`: the card for `toolAfter` (tools, OUTPUT risk, manifest sha256, "every tool (*)"
  in words), approval pins the sha256 to the binding, switching on again re-pins. Needs a clean env (no `RAVI_*`).
- `app-tool-after.test.ts` (also: a manifest edited after approval runs nothing and traces `APP_HOOK_MANIFEST_CHANGED`): real dispatcher and host loop, real CLI child, deterministic provider that makes Bash and
  Read calls: the app is told the Bash call and `apps.tool_after` is traced; a tool the app did not name does not call
  it; a slow hook does not hold the turn (the owner reads the answer) and is killed with `APP_HOOK_TIMEOUT`; no call
  after `hooks off`.

## After release

- Switch a test app's hook on for a test agent from the terminal (`ravi apps hooks on <app> --agent <id> --execute`),
  send one real message and read `ravi sessions trace <session> --only apps`: the block and its text are there.
- Same for `--hook tool-before` with an app that blocks `rm -rf`: ask the agent to run it and read `apps.tool_hook`.
- Same for `--hook tool-after` with an app that declares `hooks.toolAfter`: make the agent run a Bash command and read the
  `apps.tool_after` event for it.
