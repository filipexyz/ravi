---
id: cli/context
title: "Context agent-first CLI contract"
kind: capability
domain: cli
capabilities:
  - context
tags:
  - cli
  - context
  - agent-first
  - error-envelope
  - exit-taxonomy
  - write-brake
  - secret-hygiene
applies_to:
  - src/cli/commands/context.ts
  - src/cli/agent-contract.ts
  - src/plugins/internal/ravi-dev/skills/context-cli/SKILL.md
owners:
  - ravi-dev
status: active
normative: true
---
# Context agent-first CLI contract

## Intent

Make `ravi context` and `ravi context credentials` reliable for agent consumers
under the agent-first contract defined by `cli`: typed error envelopes, the
0/1/2/3 exit taxonomy, proportional confirmation, and compact
discovery. This domain is auth substrate: `revoke` kills live runtime auth
(cascading to child contexts by default) and therefore runs immediately as
containment; `credentials remove` drops a working local credential and remains
braked. The domain also carries a security
invariant stronger than most: context keys (`rctx_*`) ARE credentials.

## Invariants

1. With `--json`, every failure on a migrated op MUST return the envelope
   `{success:false, op, error:{code, message, retryable, suggestedAction, suggestions?}}`.
2. Exit codes MUST follow the taxonomy: `0` success · `1` error (not-found) ·
   `2` usage error · `3` blocked by policy (write brake).
3. `context info`, `context lineage` and `context revoke` on an unknown id MUST
   exit 1 with `CONTEXT_NOT_FOUND` and up to 3 `suggestions` built from context
   IDs only.
4. `context credentials remove` and `context credentials set-default` on an
   unknown entry MUST exit 1 with `CREDENTIAL_NOT_FOUND`; suggestions carry
   context IDs and labels only.
5. `context revoke` MUST execute immediately because it reduces authority.
   `context credentials remove` MUST default to dry-run and require
   `--execute`; the dry-run MUST report `dryRun: true` and the `plan`, and MUST
   NOT delete anything. Credential removal uses
   `{credentialsPathPresent,contextKeyPresent,contextId,agentId,labelPresent,kind,wasDefault}`.
   The plan carries no path, key, or label text.
6. Secret hygiene: a full `rctx_*` context key MUST NEVER appear in an error
   envelope, dry-run plan, or suggestion list. A credential-removal plan uses
   only `contextKeyPresent`; not-found envelopes may echo the user's queried
   key only as a masked prefix (first 8 characters + `...`).
7. `context list` and `context credentials list` MUST accept `--fields a,b,c`
   for compact JSON output; human output stays complete.
8. `context prune` keeps its pre-existing, STRONGER equivalent brake
   (`--apply` + `--confirm prune-contexts`); the flags MUST NOT be renamed to
   `--execute`.
9. `context cleanup-agent-runtime` keeps its pre-existing local equivalent
   (dry-run by default, opt-in `--revoke`); the flag MUST NOT be renamed.
10. Without `--json`, error output keeps the legacy text path (exit 1).
11. `codex-bash-hook` and its `codex-tool-hook` alias preserve the Codex
    PreToolUse JSON contract. The process CLI reads stdin and forwards it as
    the `payload` string when using the host or explicit remote gateway.
    The gateway MUST evaluate that payload with the authenticated runtime
    context and MUST NOT read daemon stdin. The transported field MUST be
    redacted from command audit.
12. Missing/malformed hook input, denied or invalid credentials, unavailable
    gateways, and invalid gateway replies MUST produce a PreToolUse `deny`.
    Valid inputs still pass through Bash permission checks and skill gates.
13. Hook denials MUST retain the source reason, operation, HTTP status and
    capability when available. Transport exceptions MUST preserve their cause.
    Redact only secret values with `[redacted]`; do not replace a known denial
    with a list of hypothetical causes. The hook remains fail closed.
14. For a verified installed operator using canonical state, `context
    credentials list/add/set-default/remove` MUST keep persistence in the
    client's selected credentials file. `list`, `set-default`, and `remove`
    MUST work without a reachable gateway or a default credential and MUST
    NOT resolve that default through local SQLite. A missing store lists empty.
    `add` MUST validate the candidate key before it writes the client file:
    through authenticated gateway `context whoami`, using that candidate as
    the bearer, when the gateway is reachable; against the state on this
    machine, read-only, when it is not (a stopped daemon must not keep the
    operator from storing a credential). A reachable gateway's
    validation/auth/transport/response failure MUST NOT fall back to local
    state, and no failure may write either credentials file. Existing
    runtime and explicit remote invocations MUST NOT gain a local operator
    fallback. No arbitrary environment or client file path is forwarded.
15. `context whoami` and `context check` are ONE contract over three ways in:
    the handler with the state on this machine, `POST
    /api/v1/context/whoami` and `POST /api/v1/context/check` with the context
    key as `Authorization: Bearer`, and the CLI process of a runtime, which
    forwards to those routes. For the same context, every way in that
    answers MUST return the same payload, for a context and for a child of
    it; `lastUsedAt` is the only field two reads may differ in. The ways in
    do NOT all refuse the same questions, and these differences are part of
    this contract: (a) the read (`read:context:whoami`, `read:context:check`)
    is asked by the gate in front of the routes, not by the handler, so a
    live key without the read is answered by the handler and refused by the
    routes with 403 `PERMISSION_DENIED`; (b) when the configured provider
    chain cannot answer, the handler answers `check` with `allowed: false`
    and the routes refuse both reads with 403 `PERMISSION_DENIED`; (c) a
    turn context held for a detached job is refused by the routes with 403
    `PERMISSION_DENIED` and fails in the handler as a revoked key does (see
    "Asking without the CLI process"). A caller that moves from one way in
    to another MUST expect them. A capability the context does not hold is
    an ANSWER: HTTP 200 and exit 0 with `allowed: false`. A question that is
    not answered is a REFUSAL (see "Asking without the CLI process") and MUST
    NOT carry `allowed` or `contextId`, so a caller can never read a refusal
    as a NO or as a YES. No way in may answer from an earlier answer: a key
    revoked between two reads is refused on the second. Whether a key is live
    is decided when that key is presented, never inferred from the state of
    its issuing parent. `context revoke` revokes the descendants too, unless
    `--no-cascade`, so they are refused on their next read. A revoke that
    does not cascade does not, by itself, revoke the ordinary children in the
    issuer's lineage, and this contract promises nothing more about them:
    "A child can outlive its parent" says what still ends a child. When the
    configured provider chain cannot answer, no way in returns `allowed:
    true`. Every gateway read that reaches the command, answered or refused
    by the command gate, is audited under the context that asked and its
    parent. A key refused at authentication (malformed, unknown, revoked or
    expired) never reaches the command, so that audit does not cover it. No
    answer, refusal or audit event carries the `rctx_*` key.

## Asking without the CLI process

A caller that asks these two questions often (an integration that checks
before every operation it runs) pays one process start per CLI call. The
routes answer the same questions without one, and invariant 15 is what lets a
caller move between the two.

```
POST /api/v1/context/whoami     Authorization: Bearer <context key>     {}
POST /api/v1/context/check      Authorization: Bearer <context key>
                                {"permission": "...", "objectType": "...", "objectId": "..."}
```

The context MUST hold the read it asks for, through at least one of:
`read:context:whoami` and `read:context:check` by name, `read:context:*`,
`execute:group:context`, or `admin:system:*`. Grant the reads by name to a
caller that needs nothing else. The group does not let it issue a child with
a read by name: a child gets a read the parent holds by that same name.

| what the caller sent | HTTP | `error.code` |
|---|---|---|
| a capability the context does not hold (`check`) | 200 | none: `allowed: false` |
| no `Authorization` header | 403 | `PERMISSION_DENIED` |
| a header that is not `Bearer rctx_*`, an unknown key, a revoked key (by its own revoke, by a cascading revoke of an ancestor, or as an actor projection of a turn context that was revoked or held for a detached job), a bridge key still inside its own expiry whose authorization is no longer in force | 401 | `AUTH_REQUIRED` |
| an ordinary child key, itself neither revoked nor expired and holding the read, whose issuing parent was revoked without cascade | 200 | none: that revoke alone does not refuse the child |
| an expired key that was not itself revoked, also a bridge key past its own expiry whose authorization is no longer in force | 401 | `CONTEXT_EXPIRED` |
| a live key without the read it asks for | 403 | `PERMISSION_DENIED`, `error.capability` names the read |
| a provider chain that cannot answer | 403 | `PERMISSION_DENIED` |
| the turn context a finished turn left held for a detached job that still runs (job continuation), also when it holds the read | 403 | `PERMISSION_DENIED`, `error.capability` names the read; the message carries `job_continuation_read_only` |

A key the registry refuses is classified by its own row, in this order:
revoked (`AUTH_REQUIRED`), then expired (`CONTEXT_EXPIRED`), otherwise
`AUTH_REQUIRED`. A key that is both revoked and expired is therefore
`AUTH_REQUIRED`, and a bridge key refused because its authorization ended is
`CONTEXT_EXPIRED` once it is also past its own expiry. The read is refused in
every one of these cases; only the code differs.

A turn context held for a detached job is live only for the job's own
follow-up commands and a short list of reads; `context whoami` and `context
check` are not on that list, so the routes refuse them at the command gate.
The handler with the state on this machine does not resolve a held context at
all and fails as it does for a revoked one. A detached job therefore cannot
use these two reads once its turn has ended.

The Console listener is not a way in of this contract. A request there is
authenticated by the signed Console invocation and authorized by its signed
grant alone: the `Authorization` header is not read, no `rctx_*` key is
resolved, and no row of the table above describes its answers.

The CLI process of a runtime exits non-zero on every refusal, with the same
`error.code` in its JSON envelope. Revocation, expiry and the authority a key
depends on are read on every request: a caller MUST NOT keep an answer past
the operation it asked for.

### A child can outlive its parent

Revocation is recorded per key, and a read looks at the key it was given.
These are the revokes that do not cascade through the lineage of the revoked
context:

- the normal end of a turn, the most frequent of them: when an agent's turn
  completes, its turn context is revoked without cascade
  (`turn_context_completed`);
- the turn context of an agent is replaced when the turn rotates, and the
  previous one is revoked without cascade;
- a new runtime launch reclaims a turn context left live by a runtime that is
  gone, without cascade;
- `ravi context revoke <id> --no-cascade`.

A turn that does not end normally is not in this list: a turn that is aborted
or superseded, and a turn whose context, actor or authority stopped being
valid while it ran, revoke the turn context WITH cascade, and its children
are refused on their next read.

A turn that ends while a detached job it started still runs is not revoked at
that moment: its turn context is held for the job (job continuation, in the
table above). Its actor projections are revoked then; its ordinary children
are revoked then only if the turn was aborted or superseded, and otherwise
when the hold is released after the last job finishes, because that release
is a cascading revoke.

None of the revokes in the list, by itself, revokes an ordinary child: a key
issued under the revoked context that is neither an actor projection nor a
bridge key. While such a child is itself neither revoked nor expired and
holds the read it asks for, it still gets 200 from both routes, and `whoami`
still names the revoked parent in `lineage.parentContextId`.

This is NOT a promise that every key issued under the parent stays live. Two
kinds of key depend on something other than their own revocation and expiry:

- an actor projection (a child that acts with the actor of a session's turn)
  is revoked together with the turn context that supplies the actor, with or
  without cascade, also when that turn is not its issuing parent, and also
  when that turn context is held for a detached job instead of revoked;
- a key issued under a bridge turn carries that turn's authorization and is
  refused as soon as the authorization is no longer in force, which can be
  before the key's own expiry.

What bounds an ordinary child is its own expiry, capped at issue by the expiry
its parent had then, when the parent had one. A caller that hands a child key
to another process MUST NOT take the parent's revocation as the end of the
child, and MUST NOT count on the child staying live after it either: to end
it, revoke the child, or revoke an ancestor with cascade (the default of `ravi
context revoke`), and issue the child with the shortest TTL the work needs.

The same bounds are what an operator reads: the description of `--no-cascade`
(which feeds OpenAPI and the generated SDKs), the warning `context revoke
--no-cascade` prints and the security guide MUST say that the option turns
the cascade off, that an ordinary child MAY stay authenticated, and that
actor projections and bridge keys do not follow that rule. None of them may
say that every child stays live.

## Local operator is not a boundary

- A local `cli` invocation without `RAVI_CONTEXT_KEY` and without an explicit
  remote gateway (`RAVI_GATEWAY_URL`) resolves to the local operator. Every agent process runs as the same OS user as the daemon, so any
  agent that can execute code (a script, `bun <file>`, a git hook) can start a
  child without the key and act as the operator. Profiles, the Bash guard and
  approvals decide what is offered to the agent; they are not a boundary
  against code it already runs. Only OS isolation of the agent runtime closes
  this, and until it exists an agent reachable by third parties SHOULD stay
  `chat-only`.
- A process the daemon spawned for `ravi jobs run` (`RAVI_AUTOMATION_PRINCIPAL`
  = `automation:job:*`) MUST NOT resolve to the local operator: jobs are open to
  agents. A present marker (including a blank one) that is not a well-formed
  cron or trigger principal MUST also be denied. Shell cron and shell triggers keep the local operator
  because they run only when their owner acts as the operator
  (`CRON_SHELL_NOT_OPERATOR`, `TRIGGER_SHELL_NOT_OPERATOR`). This check closes
  the easy path only; a process can drop the marker.

## The daemon does not trust the agent's workspace

- The daemon MUST NOT run, in an agent's workspace, a command that reads the
  index or the work tree or runs repository hooks or filters (`git status`,
  `git diff`, `git add`, checkout). Those honour repository config the agent
  writes (`core.fsmonitor`, clean filters, submodules); the message-edit notice
  tells the agent to check its workspace itself. Resolving the repository from
  its remote (`gh repo view` in `gh-watch`, `gh pr view` in `gh-follow-sweep`)
  reads only `.git/config` and `HEAD` and stays allowed. `ravi doctor` runs git
  in the operator's terminal directory, not in an agent's.
- Writes the daemon makes in a workspace (`AGENTS.md`, `CLAUDE.md`, imported
  rules) MUST NOT follow a symlink at the target, and an imported rule MUST NOT
  land (or create directories) outside the workspace through a symlinked
  directory. `.ravi/rules` is read only when its real path stays inside the
  workspace; the daemon then reads and writes through the resolved directory,
  not the name, and re-checks after creating directories. Node has no
  per-component no-follow open, so a race on an intermediate directory stays
  possible until the OS sandbox; the agent can already read those files itself.
- CLAUDE.md becomes a pointer to AGENTS.md only when AGENTS.md holds real
  instructions; a skipped (symlinked) legacy bridge leaves CLAUDE.md intact.
- File arguments the daemon reads for a person confined to the session
  workspace (held below break-glass, a held relay, narrowed to chat grants)
  stay in the session workspace and the session's own temp directory, never
  the temp directory shared by every session; the files the CLI writes for
  that person go only to the session's scratch directory (spec
  permissions/agent-identity).
- Every command whose handler reads a caller-named file in the daemon MUST pass
  the path through `resolveCallerPath(path, "read")` before any existence probe
  or read: `media send`, `transcribe file`, `stickers add`, `tag-rules
  --file`, `workflows --file`, `devin --prompt-file`, `bug --dossier-file` and
  `--evidence-file`, `prox calls` prompt, schema and tool-input files, plus the
  commands that already did (`pages ship`, `artifacts`, `slack` uploads,
  `image`, `audio`, `voice`, `bases`, `widgets`). A Codex turn held below the
  agent can take a literal `ravi <group> ...` call out of its sandbox
  (`restrictedRaviCliArgv`); the daemon then runs the handler as that person,
  so this check, not the provider sandbox, is what keeps a person without
  `use:tool:Read` from sending an operator file (`ravi media send
  /Users/<operator>/... --to <group>`). The refusal is `PERMISSION_DENIED` and
  comes before the existence probe, so a refused path never reveals whether it
  exists. Turns with Read keep sending files of their own workspace.
- "Held" for these reads is the same predicate that lets a Codex turn escape
  its sandbox (`isTurnHeldBelowAgent`): a person held below the agent's
  break-glass OR a held relay (`relayNarrowing` without
  `relayCallerUnrestricted`). A held relay carries no `deny_*` marks, so a
  check on break-glass limits alone let it read outside the session workspace.
  Both stay in the session workspace and temp. The ratchet counts per READ of a
  CALLER-DERIVED path and follows the VALUE, not the presence of a check:
  `src/cli/caller-file-read-scan.ts` is an AST scan of `src/cli/**`, `src/sdk/**`, `src/apps/**` and `src/artifacts/**`. A
  path is caller-derived when it comes from a function parameter or from a value built from
  one; a read of a literal or of a module constant is not counted. A value is known by its
  access path: `opts.a` and `opts.b` are different values, and a check of one does not cover
  the other. A read is covered only when every caller-derived access path in its path
  argument is CHECKED at the read: the value `resolveCallerPath` returned (inline, or
  assigned to a name), an alias of it, a pure path of it (`resolve(checked)`,
  `join(checked, "file.md")` with parts that carry nothing of the caller), a conditional or
  `||`/`??` whose every branch is checked, or the very value passed to
  `assertCallerFileAccess`. Only a statement that DOMINATES the read sets this state (a
  statement of a block that encloses the read, before the statement that holds it: not a
  branch of an `if`, not a `try` body, not after the read), and a reassignment forgets it.
  A bare `resolveCallerPath(p)` does NOT make a raw read of `p` covered (the check resolves
  against the caller's cwd, the read against the daemon's); a conditional with an unchecked
  branch, a comma or array that only contains the check, checking `p` and reading `q`,
  checking after the read, and a local function that only has the check's name (the check
  counts only when imported from `caller-cwd`) do not cover either. Reads seen:
  `node:fs` and `fs/promises` by import, `require`, dynamic import (a module named by a value
  counts as a read of that value), namespace or destructuring (also `const { readFileSync: r } = fs`
  and `const r = fs.readFileSync`), a computed member (`fs["readFile" + "Sync"](p)`), `.call` and
  `.apply`, `openAsBlob`, `Bun.file` (also `import { file } from "bun"` and `const B = Bun`),
  ``Bun.$`...` `` (the interpolated values), a shell `-c` string, and the
  spawn of a reader command (`cat`, `cp`, `head`, `tar`, ...; a spawn whose command is built
  from a value counts as a read of that value). Every uncovered read is frozen in
  `src/cli/caller-file-read-baseline.json`, per `<file>::<function>` (file relative to
  `src/`), with the reason no turn reaches it, in `src/cli/caller-file-read-ratchet.test.ts`;
  a new uncovered read, a higher count, a stale entry (zero slack) or an entry without a
  reason fails, and the baseline only goes down (`UPDATE_CALLER_READ_BASELINE=1` refuses to
  raise a number).
  `agenda --file` (also refused over the gateway), `audio --text-file` (confined to the
  caller's cwd, not the daemon's), `apps install --from`, `apps index sign` (file and
  `--key`), `bridge enroll`, `slack canvas-create --markdown-file`, `slack canvas-artifact-publish
  <file>`, `sandbox run --task-file`, `artifacts publish <path>` (the daemon uploads the
  bytes), `sdk ... check --against|--out` and `credentials destinations --config`
  (default `~/.ssh/config` included) go through the check too, ALSO in their turn branch:
  the plan that shows the owner what they approve reads the file in the daemon, so the
  asking person's file authority comes first, before the owner's card.
- The SHARED temp directory (`/tmp`, `$TMPDIR`) is not readable by a held turn: other
  sessions and the operator leave files there (review notes, instructions, generated
  artifacts), and the daemon reads with its own authority. A held turn reads only the session
  workspace and its OWN temp directory, `<tmpdir>/ravi-session-<hash of the authenticated
  session key>` (`sessionTempRoot`, derived from the session, never from anything the caller
  declares); another session's directory, a symlink out of it and a hardlinked file are refused.
  The refusal says where to put the file. Writes keep the shared temp (unchanged here).
  `slack canvas-artifact-publish <artifact id>` of a held turn publishes only artifacts made
  by its own session (`assertHeldTurnMayPublishArtifact`): the ledger entry points at a file or
  blob the daemon reads, so another session's artifact is another person's file.
- The artifact ledger is per session for a held turn, on every command that takes an artifact id:
  `artifacts list` (also `--rich`) lists only the artifacts whose `session_key` is the turn's own
  (the `--session` flag cannot widen it; a held turn with no session lists none), and `show`,
  `versions`, `version`, `events`, `blob`, `publish art_<id>`, `release activate`, `update`,
  `restore`, `snapshot`, `attach`, `archive` and `event` answer another session's artifact exactly
  as an unknown id (`ARTIFACT_NOT_FOUND` / `404 not_found`, no suggestions, checked BEFORE any
  version or release message), so the turn learns neither the data, nor that the id exists, nor
  can it change the artifact. `artifacts create` always stamps the turn's own session key (a
  `--session` stays a label), so a held turn sees what it creates. The operator and a turn with
  break-glass are not narrowed. `artifacts show`, `events`, `versions` and `version` of the turn's OWN artifact replace, in the links, events,
  versions, lineage and metadata they return, every id of ANOTHER session's artifact with `art_[hidden]` (ids only: free text that
  quotes another artifact's CONTENT is not redacted). An id that does not exist answers the same
  `ARTIFACT_NOT_FOUND` as another session's, BEFORE any argument validation (a missing `--version`, an unreadable
  `--path`, bad `--metadata`), so the two cannot be told apart. Not covered yet:
  a test through the gateway dispatcher with the real capabilities of a contact grant (the tests call the
  commands directly; backlog `artefatos-show-links-alheios-e-teste-gateway`), and `list` items that carry a
  lineage naming another session's artifact; and `attach` of the turn's OWN artifact to a target of another
  person (backlog `artefatos-attach-alvo-arbitrario-turno-retido`).
- When the session workspace of a held turn is unknown (no session in the
  context, or a session without a cwd) nothing is a workspace: only the session temp
  directory is reachable (none without a session), and the refusal says the workspace is unknown. The
  caller's declared cwd never stands in for it (fail closed).
- Check then read is one pass for a held turn (`readCallerFileOnce`): the path is resolved
  through links, the REAL path is checked, the file is opened once with `O_NOFOLLOW`, and the
  bytes come from that open descriptor; a non-regular file, a file with more than one hard
  link and a path whose inode or real path changed while it was open are refused. A FIFO or device at the
  path is refused BEFORE the path is resolved (Bun's `realpathSync` opens what it resolves and would wait on a
  writer forever), and the open itself is `O_NONBLOCK` for one swapped in after the check. The
  residual window is a swap of a directory ABOVE the file between the resolution and the
  open; the check after the open narrows it, it does not close it. The Slack canvas
  publisher (`canvas-artifact-publish`) reads the hash and the markdown of the artifact's
  `filePath` this way, and a held turn does not refresh the artifact by path (a second read):
  when the file changed since the artifact was made and the refresh is on (the default), the publish is
  REFUSED (`PERMISSION_DENIED`: create a new artifact in this session, or `--skip-refresh` to publish the
  stored version), never the stale stored version presented as the file.
- Forms the ratchet does NOT see YET (a gap, not a choice; each is pinned by a test in
  `caller-file-read-ratchet.test.ts` and listed in the backlog `catraca-de-leitura-formas-que-ainda-nao-vemos`):
  `.bind` (the path bound or the function called later), `util.promisify(fs.readFile)`,
  `$` imported or destructured from `bun` (`import { $ } from "bun"`, `const { $: sh } = Bun`,
  `B.$`; only `Bun.$` is seen), `sh -c` with the caller path as a POSITIONAL argument
  (`sh -c 'cat "$1"' x <path>`; only a path concatenated into the script is seen) and the
  combined short flags `-ec` / `-xc` (only a bare `-c` is read as "a script follows").
  Until they are seen, a review of a new read must look for them by hand.
- What the ratchet does NOT see, on purpose: the flow is inside ONE function. A value that
  crosses a function or a module is not followed, so a read in a helper that every caller
  guards (`readDestinationSshConfig`, `checkLocalPath`) is frozen in the baseline with that
  reason, which the scan does NOT prove (the behavior tests pin the callers instead); a
  module variable assigned in another function, a class field set by the constructor and
  `process.env` are not caller parameters and are not counted; WRITES of a caller path
  (`writeFileSync`, `rm`, `mkdir`, `rename`, `--out`) are not seen (the behavior tests pin
  `--out`); an fs namespace handed to another function (`helper(fs)`), `eval`, `new Function`,
  `process.binding("fs")` and a read hidden behind a getter are not seen; a path rebuilt from strings (`p + ".md"`, a template) counts as derived from `p`
  and is covered only if `p` was checked; a read through a library that opens files for you
  (a YAML or archive loader handed the path) is not a read of the scan; `src/pages`
  and the other directories outside `src/cli`, `src/sdk`, `src/apps` and
  `src/artifacts` are NOT scanned (their helpers receive a path the command layer resolved):
  that is an open gap, listed in the backlog; the entries of `src/apps` and `src/artifacts`
  in the baseline are helpers below the command layer, with the reason stated per entry. A call that only appears in a comment or a string does not
  count. The behavior tests in `daemon-file-read-access.test.ts` (media, audio, apps install and
  sign, bridge enroll, slack canvas, sdk check, credential destinations) are what pin each
  command. Reads by reference that only the operator's terminal reaches
  (`runtime credentials add --auth-profile`, `import --from-codex-home`,
  `cron|triggers --env-file`, `jobs --log/--cwd`, `sessions runtime fork
  --path/--cwd`) are operator-level: a turn is refused by the command access
  before they run.
- A Codex turn of a person held below the agent (no grant in an ungoverned
  chat, a held relay, or a contact narrowed to a governed chat's grants that do
  not run every executable) runs in Codex's `read-only` sandbox, sent on every
  `turn/start` and on the thread it opens, never in `danger-full-access`. The
  Bash hook gates `shell`, but `apply_patch` and the sandbox are Codex's own, so
  the sandbox is what stops that person from writing files or reaching the
  network from the shell. Codex's native `web_search` and `view_image` run
  outside that sandbox, so the thread a held turn opens also turns them off
  (the restricted switches); the next turn without the mark reopens the thread
  with the agent's own config (a restricted agent profile keeps them off). Only a grant of `execute:executable:*` (or break-glass) keeps the
  agent's sandbox: a grant for named executables is still held, failing closed.
  The daemon marks such a turn with `RAVI_TURN_HELD_BELOW_AGENT` in the runtime
  env it refreshes before the turn; the provider reads it in the daemon, and a
  change of the mark respawns the app-server, so each thread opens with its
  turn's config. A person granted full access in the chat is not held and
  keeps the agent's sandbox. Reads stay possible until the OS sandbox.
- Shell cron and shell triggers run as the operator. `ravi doctor` warns
  (`permissions.shell_automation_in_agent_workspace`) when one runs code from
  an agent's workspace, because that agent can change what the operator runs.
  It does not refuse them: existing workflows rely on it.

### A named pipe never parks the daemon

Under Bun `realpathSync` (and `.native`, and the async `realpath`) BLOCK the whole process when the final path component is a FIFO, and so does a plain `open`/`readFileSync` on one. A held turn can `mkfifo` inside its own workspace or session temp and hand that path to a command, so a caller-chosen path on any of those calls is a denial of service of the daemon.

- `src/fs/safe-realpath.ts` is the one place that touches a path a caller can choose. `safeRealpathSync`/`safeRealpath` ARE the native `realpath` with one guard in front: a `stat` (it follows every link and never opens anything, so it cannot block) names the kind of the final target; a regular file, a directory, a missing path or any error goes to the native call, which answers exactly as before (on-disk spelling, link semantics, `ENOENT`/`ENOTDIR`/`ELOOP`, textual folding of the input `..`: no table of ours), and only a FIFO, socket or device is kept away from the native call (its directory is resolved, the special name kept; a symlink chain to it is followed by hand, a relative target from the REAL directory that holds the link). `assertRegularFile` refuses anything but a regular file, and `readRegularFileSync` refuses a special file with `stat`, opens `O_RDONLY|O_NONBLOCK`, `fstat`s the OPEN descriptor (a pipe swapped in after a check is still refused) and reads that descriptor. The error code is `NOT_A_REGULAR_FILE`. A hand-written resolver was tried and dropped: it lost the on-disk spelling on case-insensitive volumes, so text-comparing refusal lists (`.AWS`, `ſsh`) and the shell disguise guard were bypassable. Known limit: a regular file swapped for a pipe between the `stat` and the native call still parks that call. A second, smaller limit: for a link whose FINAL target is a special file, the hand-followed chain folds a `..` that sits after a directory-symlink inside the link target textually (the native call does the same for the input path), so the returned path can name a different directory than the kernel reached; the file is still refused as not regular by the kernel-resolved `stat`, so only a permission decision on that pipe's path is affected.
- `resolveCallerPath` refuses a special file (also behind a symlink) with `NOT_A_REGULAR_FILE` after the permission check, so every handler that already resolves its path that way is covered for the first open; the permission check itself (`canonicalCase`) uses the safe walk, so asking whether a pipe may be read cannot park either.
- `src/fs/realpath-ratchet.test.ts` fails on any native `realpath`/`realpathSync` call in `src/` outside `safe-realpath.ts` that is not in `src/fs/realpath-baseline.json` with the reason no caller path reaches it (a binary the process runs, its own state directory or database, an operator-only CLI flag). Zero slack; the baseline only goes down.
- NOT covered: a `realpath` reached through an alias or re-export; a plain `open`/`readFile`/`createReadStream`/`copyFile` on a pipe that does not go through `resolveCallerPath` or `readRegularFileSync` (the per-read file ratchet in `src/cli` sees those and the baseline lists what is left); `copyFileSync` after a check (a path swapped for a pipe between the check and the copy still parks the process); a file read by a library on its own.

## Write classification (brake decision per op)

| op | class | brake |
|---|---|---|
| revoke | emergency containment (kills live runtime auth, cascades) | immediate |
| credentials remove | destructive (drops a working local credential) | dry-run + `--execute` |
| prune | destructive (deletes inactive context rows) | pre-existing `--apply` + `--confirm prune-contexts` (stronger equivalent, documented) |
| cleanup-agent-runtime | destructive (revokes stale contexts) | pre-existing dry-run default + `--revoke` (equivalent, documented) |
| credentials add / set-default | reversible local-store writes | not braked (declared) |
| issue | mints a revocable child context (reverse path: revoke) | not braked (declared) |

## Official error cases

| case | code | exit |
|---|---|---|
| context not found (info / lineage / revoke) | `CONTEXT_NOT_FOUND` + id suggestions | 1 |
| credential entry not found (remove / set-default) | `CREDENTIAL_NOT_FOUND` + id/label suggestions | 1 |
| braked write without `--execute` | `WRITE_REQUIRES_EXECUTE` + plan | 3 |
| invalid flag/arg (once the domain is registered in the usage-contract list) | `USAGE_ERROR` + acceptedFlags | 2 |

## Internal consumers

- `src/plugins/internal/ravi-dev/skills/context-cli/SKILL.md` teaches this
  surface and documents immediate `context revoke` containment.
- `src/cli/commands/daemon.ts` prints an operator hint pointing at
  `ravi context revoke <id>`; the command executes in one call.
- `.ravi/specs/wa-overlay/auth/SPEC.md` references `ravi context revoke` as the
  immediate daemon-side key-kill path.

## Validation

- `bun test src/cli/commands/context.test.ts` green (contract blocks included),
  no new failures vs the `dev` baseline.
- `bun test src/sdk/gateway/context-reads-transport.test.ts` green: the real
  `ContextCommands` on the gateway handler, a real context registry and the
  CLI process against that gateway (invariant 15).
- Live checks (isolated `RAVI_STATE_DIR`): `context info ctx-nope --json` →
  `CONTEXT_NOT_FOUND`, exit 1; `context revoke <id> --json` → revoked; `context
  credentials remove <key> --json` → exit 3 and the entry still stored; the
  dry-run plan shows key/path/label presence only; `context list --json --fields
  contextId,kind` narrows items.

## Known Failure Modes

- Parser-level usage errors use the global exit-2 `USAGE_ERROR` envelope with
  `acceptedFlags`.
- `context.test.ts` mocks `../context.js`; the mock MUST export `hasContext`
  (returning true) or the contract helpers call `process.exit` in tests.
- The local credentials store lists full keys in its own `credentials list`
  output (the operator's own store); the secret-hygiene invariant applies to
  error envelopes, plans and suggestions — not to that explicit listing.
