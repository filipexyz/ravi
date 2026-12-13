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
3. Ordinary `context info`, `context lineage` and `context revoke` on an unknown id MUST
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
    key as `Authorization: Bearer`, and the CLI process of a runtime
    (`RAVI_CONTEXT_KEY` and `RAVI_GATEWAY_URL` set), which asks those routes.
    What the contract is, is stated ONCE, under "Asking without the CLI
    process": each statement there gives the condition of the fixture of the
    test case named beside it and nothing wider, and "Not part of this
    contract" lists what no case proves and this spec therefore does not
    promise. This invariant adds nothing to those statements; they are
    binding, and an implementation MUST keep each of them true.

## Asking without the CLI process

A caller that asks these two questions often (an integration that checks
before every operation it runs) pays one process start per CLI call. The
routes answer the same questions without one.

```
POST /api/v1/context/whoami     Authorization: Bearer <context key>     {}
POST /api/v1/context/check      Authorization: Bearer <context key>
                                {"permission": "...", "objectType": "...", "objectId": "..."}
```

Every statement from here to "Not part of this contract" gives the condition
of one test fixture and names the case that proves it. A case named without a
file is a case of `src/sdk/gateway/context-reads-transport.test.ts`. A reading
wider than the fixture is not stated. In these statements a "live" key is a
key as the fixtures make it (stored, not revoked, not past its expiry, with
no bridge turn and no projected actor), and an "unrelated capability" is one
that is neither read and opens neither.

### Who may ask

Every 200 stated from here to "Not part of this contract" is for the default
configuration of the fixtures, with no permission provider chain configured.
With a configured chain that cannot answer, the same live key that holds
both reads by name gets 403 from both routes (row 11).

- A live key that holds `read:context:whoami` and `read:context:check` by
  name gets 200 from both routes ("gives the gateway caller the identity the
  handler gives, for a context and for its child" for `whoami`, "gives the
  gateway caller the decision the handler gives, allowed or not" for
  `check`).
- A live key whose only grant is `read:context:*`, and a live key whose only
  grant is `admin:system:*`, get 200 from `whoami` and from `check` ("opens
  both reads to a wildcard grant on the context resource and to the system
  admin grant").
- A live key that holds one unrelated capability and neither read gets 403
  `PERMISSION_DENIED` from both routes: `error.capability` names the read it
  asked for (`read:context:whoami`, `read:context:check`), `error.stage` is
  `command_access` and the body carries no `allowed` ("refuses a live key
  that was not granted the read, apart from the answer NO").
- A live key that holds `read:context:whoami` by name and one unrelated
  capability, and not `read:context:check`, gets 200 from `whoami` and 403
  from `check` (same case). The inverse, `check` without `whoami`, is in no
  case.
- Issuing a child with `read:context:check` by name and without inheritance,
  under a parent whose grants are `execute:group:context` and one unrelated
  capability, fails with "not granted by parent" (same case). What a parent
  with any other grant can issue is not stated here.

### What is answered

Parity is stated only for the reads below, which both the handler and the
route answer. Where one answers and the other refuses, both are stated
(the provider chain, under "What is refused").

- `whoami`, for a context that holds both reads by name and for a child
  issued under it with fewer capabilities: the handler and the route return
  the same payload, `lastUsedAt` apart; the route's `contextId` is the
  context of the key it was given; the child's payload names its parent in
  `lineage.parentContextId` and lists the child's own capabilities ("gives
  the gateway caller the identity the handler gives, for a context and for
  its child").
- `check`, for those two keys and the five questions the case asks: the
  route answers 200 with the payload the handler returns, also when the
  answer is `allowed: false`. The questions are a capability the key holds
  (parent and child, `allowed: true`), a capability the parent holds and the
  child was not issued (parent `allowed: true`, child `allowed: false`) and
  `admin:system:*`, which the parent does not hold (`allowed: false`)
  ("gives the gateway caller the decision the handler gives, allowed or
  not").
- The CLI process of a runtime, given that child's key: `whoami` exits 0 and
  prints what the route answers, `lastUsedAt` apart; `check` exits 0 and
  prints the route's payload for a capability the child holds and for one it
  does not hold, which is `allowed: false` with exit 0. After every run of
  the case there is no `ravi.db` in the state directory the process was
  given ("prints from the CLI process what the gateway answers, and fails
  with the gateway's code").
- The audit event the gateway dispatcher emits for an answered `check` (one
  asked by the parent and answered `allowed: true`, one asked by the child
  and answered `allowed: false`) has group `context`, name `check`, outcome
  `succeeded`, `isError: false`, the context that asked, its parent (none
  for the parent key) and its agent ("records each gateway read under the
  context that asked and its parent, without the key"). The case calls the
  dispatcher with the authentication the route resolved.

### What is refused

The gateway classifies the header and then the key (`resolveAuth` in
`src/sdk/gateway/auth.ts`): no header; a header that does not parse as
`Bearer <token>`, or a token that does not start with `rctx_`; then, for a
key the registry does not accept, the stored row of that key: revoked first,
then past its expiry, then anything else. That is the order of the code,
written here once. What a case proves is each row below, for the fixture the
row describes, and one precedence between rows: revoked before expired
(row 6).

| # | what the case sends | HTTP | `error.code` | proven by |
|---|---|---|---|---|
| 1 | no `Authorization` header | 403 | `PERMISSION_DENIED` | "refuses a missing, malformed, unknown, expired or revoked key before any answer" |
| 2 | `Authorization: Basic <a live context key>` | 401 | `AUTH_REQUIRED` | same case |
| 3 | `Authorization: Bearer not-a-context-key`, a token that does not start with `rctx_` | 401 | `AUTH_REQUIRED` | same case |
| 4 | `Bearer` with an `rctx_` key that is not stored | 401 | `AUTH_REQUIRED` | same case |
| 5 | `Bearer` with a stored key that was revoked and is not past its expiry | 401 | `AUTH_REQUIRED` | same case |
| 6 | `Bearer` with a stored key that was revoked and is also past its expiry | 401 | `AUTH_REQUIRED` | `src/sdk/gateway/auth-expiration.test.ts`, "keeps revocation distinct and rejects it even on an open route" (that case asks another gateway route, not these two) |
| 7 | `Bearer` with a stored key past its expiry that was not revoked | 401 | `CONTEXT_EXPIRED` | "refuses a missing, malformed, unknown, expired or revoked key before any answer" |
| 8 | `Bearer` with a stored key whose bridge authority is not valid, not revoked and not past its expiry | 401 | `AUTH_REQUIRED` | `src/sdk/gateway/auth-expiration.test.ts`, "never authorizes a stored context whose bridge authority is invalid" (that case asks another gateway route, not these two) |
| 9 | a key that answered `check` and was then revoked, and a child that answered `check` and whose parent was then revoked with cascade | 401 | `AUTH_REQUIRED` | "stops answering a key the moment it is revoked, and its children with a cascading revoke" |
| 10 | a live key that holds one unrelated capability and neither read | 403 | `PERMISSION_DENIED`, with `error.capability` and `error.stage` as under "Who may ask" | "refuses a live key that was not granted the read, apart from the answer NO" |
| 11 | a live key that holds both reads by name and the capability it asks about, while the configured provider chain is `no-such-provider` or `external-authority` | 403 | `PERMISSION_DENIED` | "never answers allowed when the configured provider chain cannot answer" |

Rows 1 to 5, 7 and 9 to 11 are asserted for `whoami` and for `check`, and
none of those refusals carries `allowed`. Rows 1 to 5 and 7 carry no
`contextId` either.

- The provider chain (row 11): for the same key and the same question, the
  handler answers `check` with `allowed: false` and the routes refuse
  `whoami` and `check`. With the configured chain removed, the route answers
  that `check` with `allowed: true` ("never answers allowed when the
  configured provider chain cannot answer").
- The CLI process of a runtime, for `check` with a key of row 7 (expired),
  of row 5 (revoked) and of row 10 (live, neither read): it exits non-zero,
  with the route's `error.code` in the JSON it prints and without `allowed`
  ("prints from the CLI process what the gateway answers, and fails with the
  gateway's code"). A refused `whoami` through the CLI process is in no
  case.
- The context key is not in these outputs, which are the ones the cases
  inspect for it: the route's `whoami` and `check` answers of the two parity
  cases; the responses of rows 4, 5 and 7; of row 9; of row 10; of row 11;
  the audit event above; and the stdout and stderr of every CLI process run
  of the case. Row 2 sends a live key, and the case does not inspect that
  response for it.

A caller MUST NOT serve a later operation from an earlier answer: a key that
answered `check` with `allowed: true` is refused on its next read after its
revoke (row 9), and the key of row 11 is refused under those chains and
answered `allowed: true` once the configured chain is removed.

### A child can outlive its parent

Revocation is recorded per key. This is everything this spec states about a
key issued under a context that is then revoked, each statement one fixture:

- An ordinary child (not an actor projection, not a key of a bridge turn)
  that is live and holds both reads by name, after its issuing parent is
  revoked through the registry with `cascade: false`: the revoke reports no
  cascaded context; the parent gets 401 `AUTH_REQUIRED` from both routes;
  the child gets 200 from both routes, `whoami` with the payload the handler
  returns (`lastUsedAt` apart) and the revoked parent in
  `lineage.parentContextId`, `check` with `allowed: true` for a capability
  it holds and `allowed: false` for one it does not hold ("keeps answering
  an ordinary child whose parent was revoked without cascade, until the
  child itself is revoked"). The case runs no turn.
- That child, once it is revoked itself, gets 401 `AUTH_REQUIRED` from
  `check`, without `allowed` (same case).
- A parent and its child that both answered `check`, after the parent is
  revoked with the registry's default: the revoke reports the child as
  cascaded, and both keys get the refusal of row 9 from both routes ("stops
  answering a key the moment it is revoked, and its children with a
  cascading revoke"). `ravi context revoke` without `--no-cascade` asks the
  registry for `cascade: true` (`src/cli/commands/context.test.ts`, "revokes
  an active context immediately without --execute because it reduces
  authority").
- A child asked for 2 hours under a parent that expires in 30 minutes is
  issued with the parent's expiry (`src/runtime/context-registry.test.ts`,
  "issues a child context with explicit least-privilege capabilities").
- An actor projection (a child issued with the actor of a session's turn)
  stops resolving in the registry when the turn context that supplies its
  actor is revoked with `cascade: false`
  (`src/runtime/context-registry.test.ts`, "revokes the projected child even
  when the source turn is revoked without cascade"). The case asks the
  registry, not the routes.
- A stored key whose bridge authority is not valid, not revoked and not past
  its expiry, is row 8.
- `ravi context revoke <id> --no-cascade` asks the registry for `cascade:
  false` with reason `context_revoked`, and warns with exactly this text:
  "WARNING: --no-cascade does not cascade the revoke through this context's
  lineage. An ordinary child rctx_* key is not revoked by it: to end one,
  revoke it or revoke without --no-cascade. Actor projections whose source
  is this context are still revoked." (`src/cli/commands/context.test.ts`,
  "revokes a context and prints the updated state in --json mode", which
  captures every argument of every `console.error` call and compares them
  with one call of one argument, this text). Its second sentence is the
  first three statements of this list, and its third is the actor
  projection statement.

A caller that hands a child key to another process MUST NOT take the
revocation of the parent as the end of the child (first statement), and MUST
NOT count on the child answering after it either (the actor projection
statement). To end a child, revoke it (second statement) or revoke its
parent with cascade (third statement).

### Not part of this contract

No case named above exercises what follows, so this spec promises none of it.
Where another spec owns the subject, that spec and its tests are the
contract.

- How long a child stays live. The statements above say which revokes and
  which expiry refuse a key; nothing here promises that a key keeps
  answering for any length of time.
- A child past its expiry read through a route.
- The life cycle of a turn: which turn endings revoke the turn context with
  cascade and which without. Owned by `runtime/context-keys`.
- Job continuation, the turn context held for a detached job. Owned by
  `.ravi/specs/cli/SPEC.md` (the rule that starts "A turn that ends while a
  detached job it registered still runs") and `src/jobs/continuation.test.ts`.
  This spec promises no retention. What the owner states: the hold applies
  to the completion, abort or supersession of a turn whose context is still
  valid. Completion and supersession are the cases "holds the turn context
  for the job instead of revoking it" and "is dead to every consumer except
  the CLI command gate" of `src/jobs/continuation.test.ts`; abort is the case
  "an aborted turn with a running job keeps the job's hold but revokes what
  borrowed the turn" of
  `src/runtime/runtime-request-context-lifetime.test.ts`. An actor that loses
  eligibility is never held, also with a live job (`src/jobs/continuation.test.ts`,
  "never holds for an eligibility revocation, a turn with no job, or a dead
  job"): its turn context is revoked with cascade, and the next read with
  that key gets 401 `AUTH_REQUIRED` (row 5 of the table). No case asserts
  the children of an ineligible actor's turn: the cascade there is the
  `turn_actor_no_longer_eligible` stop in
  `src/runtime/runtime-request-context.ts`. What `context whoami` and
  `context check` answer to a held context is not stated here.
- What the handler answers to a live key without the read. The cases ask the
  routes only.
- Any grant other than the ones under "Who may ask": the group
  `execute:group:context` as a way to ask (no case reads a route with a live
  key that holds it and neither read), and `read:context:check` by name
  without `read:context:whoami`. Owned by the command gate.
- Any `Authorization` value other than the ones of rows 2 to 8, an empty one
  included.
- The Console listener. It is not a way in of this contract, and no row of
  the table describes its answers.
- When the authorization of a bridge turn ends, and the code a key with an
  invalid bridge authority gets when it is also revoked or past its expiry.
- What the CLI process prints or exits with for a refused `whoami`, and for
  any refused `check` other than the three under "What is refused".
- The audit of a refused read, the audit of `whoami` and the route's own
  audit emitter.
- Whether the response of row 2 carries the key it was sent.
- The wording of the `--no-cascade` option description and of the security
  guide. No test reads them; the generated OpenAPI and SDK schemas are held
  to the option description by the drift checks.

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

## Active human origin

`context info <turnContextId> --origin-message --json` MUST be a separate
projection for the trusted local CLI host. The ID names the active
`turn-runtime` context. The host MUST already pass both command checks
(`context info` and `sessions read`) and have access to the bound session.
Resolve the session by its internal key, verify the exact key, name and
agent, then check access by the canonical session name as in sessions read.
A key-only grant cannot substitute for the name of a named session. Reserved
bridge names and keys remain excluded.

The selector and its response are local only. The gateway rejects the field,
even when false. The HTTP contract and generated clients MUST retain the
ordinary context detail, including its typed status. A remote CLI MUST refuse
the selector before dispatch. The tool manifest and dynamic input schema
MUST omit the selector. The tool handler MUST reject an explicitly supplied
`originMessage` field before invoking the command, even when false. Without
the selector, tools retain the ordinary context detail.

An app, turn, gateway, job, tool, delegated credential or unresolved default
MUST NOT gain the projection, even with admin or a context read grant.

Use only a direct, resolved human turn with one fresh input. The latest
running adapter request MUST match the live context, executor, session,
source and verified person. Check the active subscription and canonical
message, including the thread, contact and platform identity. Bind the text
before provider transformations by its digest. A replay or batch has no
such binding. Older or incomplete records MUST fail closed.

Select user rows in the session journal by session name, agent, channel,
account, chat and provider message ID **before** limiting to two. Exactly
one matching row MUST exist, pass the reset boundary and agree with the
digest. Recheck authority and the binding after reading. Never use a recent
window, metadata, provider prompt or another chat as a substitute.

Return only `originMessage` with journal ID, text, role `user` and source
(`agentId`, `channel`, `accountId`, `chatId`, `sourceMessageId`). Refuse
unproven or sensitive origins with `ORIGIN_UNPROVEN` without suggestions
or a transcript. Command authorization may reject the call earlier.
The text is the persisted journal entry including any runtime envelope,
display name and channel header. Treat the entire string as untrusted data.
This proves that a resolved human contact initiated the turn. The projection
does not identify that person to the consumer. Never derive identity or
authorization from text. A later message steering an active turn is not
the initiating input. The projection cannot establish the speaker or intent
of that later message, even when the original binding remains live.

This read can be repeated while the turn is live. The consumer owns
idempotency and must revalidate before acting.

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
