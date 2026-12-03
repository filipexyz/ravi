---
id: apps/hooks
title: "App Hooks on the Turn"
kind: capability
domain: apps
capabilities:
  - hooks
  - prompt-hook
  - manifest
  - runtime
tags:
  - apps
  - hooks
  - runtime
applies_to:
  - .ravi/specs/apps
  - src/apps/hooks
  - src/runtime/session-dispatcher.ts
  - src/cli/commands/apps-hooks.ts
owners:
  - ravi-dev
status: active
normative: true
---

# App Hooks on the Turn

An app may declare hooks in `ravi.app.json` that the runtime calls on every turn of an agent the hook is on for. This
version runs the prompt hook only: the app returns named blocks that go into the turn's preamble. Tool hooks
(`toolBefore`, `toolAfter`) are designed in `research/2026-12-02-apps-prompt-hook.md` and are refused by `apps check`
until they ship.

The app is trusted (operator decision, 02/12/2026): the core neither reads nor filters what a hook returns, and a hook
runs on every turn of the agent, external contacts included. The rules live in the app. The limits below exist only so a
hook never takes the turn down. The core never knows the channel: `chat.channel` is repeated opaque.

## Rules

- `hooks.prompt.operation` MUST name an operation of the same manifest with `interface: "cli"` and a `command`, and MUST
  NOT be mutating. `timeoutMs` (default 1500) MUST be at most 5000; `order` (default 100) is an integer from 0 to
  1000000. Unknown hooks and unknown keys MUST be refused by `apps check`.
- A hook operation MUST be reserved for the runtime: `ravi <app> <op>` and `ravi apps run` refuse it with
  `APP_OPERATION_RESERVED`, and help does not list it.
- A prompt hook MUST run only for an agent it was switched on for (`app_hook_bindings`). A wildcard grant
  (`use app:*`, full-access) MUST NOT switch a hook on.
- `ravi apps hooks on <app> --agent <id>` MUST apply only from the operator's terminal (with `--execute`); from a turn it
  MUST NOT write the binding nor send anyone to a terminal: it asks the installation owner through the grant-request
  core (`owner-command` `apps.hooks.on`). The card MUST show the app, the agent, the command that will run on every turn,
  whether the hook gets its own key to call Ravi live and, when it does, the `context.allow` it asks for and that each
  turn bounds it (the key holds that list ∩ what the turn may do), and the manifest's sha256; the approval MUST switch
  nothing on if the manifest, the operation, the command or the key request moved.
- A binding MUST be pinned to what was approved: the manifest file's sha256 and the hook's command (the command
  string, not the contents of the script it runs: an edit of that script is the app's, which is trusted). On every turn the
  runtime MUST compare both with the app on disk; if either changed, the hook MUST NOT run (`APP_HOOK_MANIFEST_CHANGED`,
  with the unavailable line and the trace) until it is switched on again. A new approval re-pins the binding. The key
  comes with the hook, so an edited manifest (a wider `context.allow` included) never gets a key without an approval.
- `ravi apps hooks off` only takes power away: it MUST apply at once, from anywhere, without approval.
- The runtime MUST run the prompt hook once per prompt in the session dispatcher, right after the Knowledge preamble,
  with every app on for the agent in parallel. A restart replay (`_daemonRestartResume`) and a stash drain
  (`_resumeStashedMessages`) MUST NOT run the hooks again; `_appHookPreamble` marks a prompt whose hooks already ran.
- The child process MUST run without a shell, in its own process group, in the manifest's folder, with the request on
  stdin. Its environment MUST be an allowlist, never a denylist: `PATH`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`,
  `TERM` from the daemon, and `HOME` set to the app's folder. Nothing else passes: no `RAVI_*` variable inherited (the
  turn's context key and identity included; the hook's own key below is the one exception, added by the runner with
  the installation's `RAVI_STATE_DIR` so that key resolves while HOME is the app's folder), no credential (`SSH_*`, `AWS_*`, `DATABASE_URL`, `*_TOKEN`, `*_KEY`,
  `*_SECRET`...), no `NODE_OPTIONS`. The child MUST carry `RAVI_APP_HOOK=1`, and a `ravi` command started with it and
  no context key of its own MUST fail closed before any command runs (`APP_HOOK_NO_RAVI_ACCESS`): a hook never falls
  back to the operator's default credential nor to the operator's terminal path. A hook calling Ravi needs its own
  context key (PR 6), with which the command runs as that key.
- At the timeout (or over the size limit) the runtime kills the hook's process group and MUST settle the run after a
  short grace even if a process the hook started in a session of its own still holds the pipes.
- The stderr tail that goes into a failure's cause and the trace MUST be redacted like every Ravi diagnostic.
- Context key (PR 6, opt-in): a hook that declares `"context": true` (allowed only when the manifest's `context.allow`
  is a non-empty list) MUST get its own `RAVI_CONTEXT_KEY` to call Ravi live, never the turn's key. The key MUST be a
  child (kind `app-hook`, no inherited capabilities) of the authority this turn runs with, derived by the same function
  as the turn's own context (`issueTurnAuthorityForAppHook`: agent snapshot, task self, contact overlay, relay caller,
  cron and trigger authority), holding only the `context.allow` entries that authority grants; an entry the turn
  cannot grant MUST be dropped, never widened. An entry that is not an explicit capability (a wildcard, a malformed
  string, a non-string) MUST mean no key at all, never a key cut to the rest (`ravi apps check` already refuses it).
  When the turn grants none, the hook MUST run without a key. The key and
  the borrowed authority MUST be revoked, with their children, when the hook ends (success, failure, timeout or
  throw); both also expire on their own short TTL. A Console bridge turn MUST NOT lend its authority. The trace MUST
  record, per app, `context: { issued, contextId, capabilities, dropped }` or `{ issued: false, reason }`; the key's
  value MUST NOT reach the trace or the prompt.
- The key MUST be held exactly like the turn it serves (review of #1260, B1): it carries the turn's `deny_*`
  capabilities and its limit marks (`actorBreakGlassWithheld`, `relayNarrowing`, `relayCallerUnrestricted`, a
  `user-overlay` authorization mode and its chat), so the automation, cron, workspace and break-glass guards, which read
  the caller's own context, refuse with the key what they refuse in the turn. This is a core rule for every child
  context (`issueRuntimeContext`, `inheritedTurnLimits`), not a hook rule: caller metadata cannot drop or forge the
  marks.
- Loop guard (PR 6): a turn whose origin caller context descends from an app hook's key (a relay, execute or ask the
  hook sent; any depth of children) MUST NOT run app hooks; the guard reads the turn's origin, never text. In this
  version it skips every app's hook on that turn, not only the app whose key started it. It MUST fail closed: an origin
  whose lineage cannot be read (a read error, a context that no longer exists) runs no hook either. Each skip is
  recorded per app as `APP_HOOK_SKIPPED` with the cause; the model is not told.
- The request (`ravi.app.hook.prompt.request/v1`) carries the app, the turn kind (from the prompt's own marks), the
  turn text as the model reads it below the host lines (the channel's envelope, sender and `mid`, comes with it), the
  agent, the session, the chat (id, canonical id, dm/group, opaque channel, thread) and the actor (type, contact or agent
  id, display name, whether it is the operator).
- The response (`ravi.app.hook.prompt.response/v1`) MUST be one JSON object with `blocks: [{ name, text }]`; `[]` means
  nothing this turn. A name MUST match `^[a-z0-9][a-z0-9._-]{0,63}$` and not repeat; at most 16 blocks.
- Limits: 16 KiB per block, 64 KiB of stdout per app, 96 KiB of blocks per turn. Output above a limit MUST drop that
  app's whole answer, never cut it. Above the per-turn limit the app with the highest `order` (then id) MUST be dropped
  first.
- The blocks MUST go after the `[session surface]` and `[knowledge]` lines and before the turn text, in `order` then id
  order, under one `[apps <nonce>]` line, each block fenced by `[app <app>/<block> <nonce>]` … `[/app <nonce>]`. The nonce
  MUST change every turn (8 random bytes). The `[apps <nonce>]` line MUST go on every turn of an agent with a prompt
  hook on, even when no app sent a block or every app failed (then it says the turn has no app block), so a turn
  never lacks the current nonce. In the turn text below it, every app fence the person typed (`[apps`, `[app`,
  `[/app`, and their look-alikes: full-width bracket, spaces or zero-width characters inside, `[app-x`) MUST be
  neutralized (`[texto: …`); only Ravi writes a real fence. A turn restored after a daemon restart MUST follow the same
  rule: it does not run the apps again, but every restored text goes under the header with a fresh nonce and with its
  fences neutralized, whether it was saved before the hooks ran (debounce, pending start) or after.
- The block text is the app's and goes in as it came: an app MUST NOT echo the person's text (or any third party's)
  in a block without marking where it came from, because the block has the weight of an operator instruction. `prompt.prompt` (what chat.db stores) MUST NOT change.
- A hook failure MUST NOT fail the turn: the turn goes on without that app's blocks and the model reads one line
  `[app <app> indisponível neste turno: <reason>]`. The codes are `APP_HOOK_TIMEOUT` (with the ms), `APP_HOOK_FAILED`
  (exit or signal and the end of stderr), `APP_HOOK_OUTPUT_INVALID` (field and reason), `APP_HOOK_OUTPUT_TOO_LARGE`
  (size and limit), `APP_HOOK_SPAWN_FAILED` (the system's cause, a missing app or manifest) and
  `APP_HOOK_MANIFEST_CHANGED` (the manifest or the command is not the approved one).
- Cache: the app MAY add `cache: { scope, ttlSec }` to its response. `scope` is `turn` (the default: no cache), `session`,
  `chat`, `actor` or `agent`; `ttlSec` is an integer from 1 to 3600 and is required for every scope but `turn`. Anything
  else (another field, another scope, a time out of range) MUST make the response `APP_HOOK_OUTPUT_INVALID`. The core
  MUST keep the answer in memory only, under a key made of the app, the agent, when the hook was switched on (the
  binding row's `enabledAt`), a fingerprint of its manifest and version, the scope's value (the session name, the chat's
  canonical id, the actor's contact or agent id, or the agent id) and whether the actor is the operator, and MUST serve
  it without calling the app until the time runs out. The agent is in the key for every scope: the request carries the
  agent, so an app may answer each one differently, and an answer built for one agent MUST NOT serve another. When the
  turn cannot name the scope's value (no chat, no actor) the core MUST NOT cache. An app update, `hooks on` and
  `hooks off` MUST drop every cached answer of that app, from whichever process they run: a terminal runs them outside
  the daemon that holds the cache, so the switch-on time read from the database is what makes the daemon stop serving
  the old answers, not the memory of the process that changed the binding. A daemon restart drops them all. The last
  `cache` an app declared to an agent is what that agent's next lookup uses; an answer without one removes it. The core separates its own cache by scope; the app's own memory
  is the app's to separate.
- An answer the hook built while holding its own context key (PR 6) MUST NOT be cached, whatever `cache` it declares: the
  key carries that turn's authority, and a cached answer would reach later turns that may not read what it read. A cache
  hit never issues a key (the app is not called).
- Same block as last turn: a block whose sha256 equals the one delivered on the previous turn of the same session, in
  the same live runtime (`traceRunId`) and with no compaction since (`compactionEpoch`), MUST go as one line
  `[app <app>/<block> <nonce>] (igual ao turno anterior)`. With no live runtime on the turn (it starts, resumes cold or
  was replaced) nothing collapses and nothing is remembered, so the first turn that reaches a live runtime sends the
  block whole and only the next one may collapse. A new runtime, a compaction, an app update and `hooks on/off` MUST make
  the block go whole again, a `hooks off` and `hooks on` from another process included (the ledger keeps the same
  switch-on time). The live runtime is read after the apps answered, not before, so a runtime replaced while they ran is
  not taken for the one that read the block. If the delivery ledger fails, every block MUST go whole. Known limit: the ledger records what
  a turn was built with; a built turn that never reaches the model (interrupted before delivery) can leave the next turn
  with the one-line form for a block the model did not read.
- Every app run on a turn MUST be recorded in the session trace as `apps.prompt_hook` (group `apps`, `--only apps`):
  app, version, ms, result, the code and cause on failure, `cache` (`hit`, `miss` or `none`), the blocks that went as one
  line (`collapsed`), and each delivered block with name, size, sha256 and full text.

## Not in this version

- `interface: "script"` hooks (store apps), the `apps allow` preview of hooks and clearing exposure on a hooks change
  (PR 2); tool hooks (PR 4 and 5). Tool hooks do not get a context key in this version (PR 6 covers the prompt hook).
- Per-app loop guard (skip only the hooks of the app whose key started the turn): follow-up of #1260 (N1 of the
  security reading).
- When several messages join one turn, each keeps the app blocks it was given; one `[apps]` line per joined turn is not done.
