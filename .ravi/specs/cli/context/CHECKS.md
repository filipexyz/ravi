# Context agent-first CLI contract / CHECKS

## Checks

- `context info <unknown-id> --json` MUST exit 1 with the `CONTEXT_NOT_FOUND`
  envelope and up to three `suggestions` built from real context IDs.
- `context lineage <unknown-id> --json` MUST exit 1 with `CONTEXT_NOT_FOUND`.
- `context revoke <id>` MUST revoke immediately because it reduces authority,
  cascading unless `--no-cascade` was passed, and MUST expose no context key.
- `context credentials remove <key>` without `--execute` MUST exit 3 and MUST
  NOT write the store; the plan MUST identify the entry by allowed IDs plus
  path/key/label presence flags, never path, label, full key, or masked key.
- Any error envelope, dry-run plan or suggestion list in this domain MUST NOT
  contain a full `rctx_*` context key — this is the domain's security
  invariant and outranks every convenience concern.
- `context credentials set-default <unknown-key> --json` MUST exit 1 with
  `CREDENTIAL_NOT_FOUND` and id/label suggestions.
- `context prune` MUST keep its `--apply` + `--confirm prune-contexts` brake
  unchanged (no rename to `--execute`), and without `--apply` MUST only plan.
- `context cleanup-agent-runtime` MUST keep dry-run as the default and
  `--revoke` as the explicit execute switch.
- `context list --fields a,b,c --json` and `context credentials list --fields
  a,b,c --json` MUST return items containing only the requested fields.
- The test suite `bun test src/cli/commands/context.test.ts` SHOULD pass after
  any change to this contract surface.
- `bun test src/cli/commands/context-hook-gateway.test.ts` MUST preserve the
  stdin payload through the real CLI registry and host gateway, including the
  deprecated alias. Missing payloads MUST deny without reading daemon stdin;
  invalid credentials, transport failures and malformed gateway output MUST
  produce Codex deny JSON with exit `0`. Audit MUST redact `payload`.

- `bun test src/cli/commands/context-hook-gateway.test.ts` checks original
  permission provider reason, principal and operation survive the hook response
  while credentials remain redacted and denied tools never run.

- `bun test src/sdk/gateway/context-reads-transport.test.ts` MUST hold
  `context whoami` and `context check` to invariant 15 over the handler, the
  gateway route and the CLI process of a runtime. The SPEC names one case
  beside every statement it makes and states the condition of that case's
  fixture, nothing wider; a case that is renamed or removed MUST take its
  statement in the SPEC with it. It MUST fail when `check` answers `allowed`
  for a capability not held, when the gateway stops asking the caller for
  the read (`read:context:whoami`, `read:context:check`), and when a revoked
  or an expired key is accepted (both the registry and the gateway refuse
  it, so the break has to be in both to show). Each case MUST keep proving,
  for its fixture:
  - "gives the gateway caller the identity the handler gives, for a context
    and for its child": the same `whoami` payload from the handler and the
    route, `lastUsedAt` apart, for a context that holds both reads by name
    and for a child issued under it with fewer capabilities.
  - "gives the gateway caller the decision the handler gives, allowed or
    not": for those two keys and five questions, the route answers 200 with
    the handler's payload, `allowed: false` included.
  - "never answers allowed when the configured provider chain cannot
    answer": with the chain set to `no-such-provider` or to
    `external-authority`, the handler answers `check` with `allowed: false`
    and the routes refuse `whoami` and `check` with 403 `PERMISSION_DENIED`
    and no `allowed`; with the configured chain removed, the route answers
    `allowed: true` again.
  - "refuses a missing, malformed, unknown, expired or revoked key before any
    answer": rows 1 to 5 and 7 of the SPEC table, each for `whoami` and for
    `check`: 403 `PERMISSION_DENIED` with no header; 401 `AUTH_REQUIRED` for
    `Basic <a live context key>`, for `Bearer not-a-context-key`, for an
    `rctx_` key that is not stored and for a stored key that was revoked;
    401 `CONTEXT_EXPIRED` for a stored key past its expiry that was not
    revoked; no `allowed` and no `contextId` in any of them.
  - "refuses a live key that was not granted the read, apart from the answer
    NO": a key with one unrelated capability and neither read gets 403
    `PERMISSION_DENIED` with `error.capability` and `error.stage:
    command_access` and no `allowed`, from both routes; a key with
    `read:context:whoami` by name and one unrelated capability, and without
    `read:context:check`, gets 200 from `whoami` and 403 from `check`;
    issuing a child with `read:context:check` by name and without
    inheritance, under a parent whose grants are `execute:group:context` and
    one unrelated capability, fails with "not granted by parent".
  - "opens both reads to a wildcard grant on the context resource and to the
    system admin grant": a key whose only grant is `read:context:*`, and one
    whose only grant is `admin:system:*`, get 200 from both routes.
  - "keeps answering an ordinary child whose parent was revoked without
    cascade, until the child itself is revoked": the parent is revoked
    through the registry with `cascade: false` and gets 401 `AUTH_REQUIRED`;
    the child keeps its 200 on both routes and its identity on the handler,
    and gets 401 `AUTH_REQUIRED` from `check` once it is revoked itself. The
    case does not run a turn and issues no actor projection and no bridge
    key.
  - "stops answering a key the moment it is revoked, and its children with a
    cascading revoke": a parent and its child answer `check`, the parent is
    revoked with the registry's default, and both get 401 `AUTH_REQUIRED`
    from both routes, without `allowed`.
  - "records each gateway read under the context that asked and its parent,
    without the key": the audit event of the dispatcher for an answered
    `check`. The case calls the dispatcher with the authentication the route
    resolved, not the route's own emitter.
  - "prints from the CLI process what the gateway answers, and fails with the
    gateway's code": for a child key, exit 0 with the route's payload for
    `whoami` (`lastUsedAt` apart) and for `check` (held and not held); for
    `check` with an expired key, a revoked key and a live key with one
    unrelated capability and neither read, non-zero exit with the route's
    `error.code` and no `allowed`.

  The cases inspect for the context key, and MUST keep finding none, in the
  outputs the SPEC lists under "What is refused".

  NOT exercised by this test and not promised by the SPEC ("Not part of this
  contract"): how long a child stays live, a child past its expiry, the life
  cycle of a turn, the turn context held for a detached job (owned by
  `.ravi/specs/cli/SPEC.md` and `src/jobs/continuation.test.ts`), what the
  handler answers to a live key without the read, the group grant as a way
  to ask, `check` by name without `whoami`, any other `Authorization` value
  (an empty one included), the Console listener, the end of a bridge
  authorization, a refused `whoami` through the CLI process, and the audit
  of a refused read and of `whoami`. What the SPEC states about a key that
  is revoked and also expired, a key with an invalid bridge authority, actor
  projections, the cap of a child's expiry and the cascade that `ravi
  context revoke` asks for by default is proven by the cases it names in
  `src/sdk/gateway/auth-expiration.test.ts`,
  `src/runtime/context-registry.test.ts` and
  `src/cli/commands/context.test.ts`.

- `bun test src/cli/commands/context.test.ts` ("revokes a context and prints
  the updated state in --json mode") captures every argument of every
  `console.error` call that its one `context revoke --no-cascade` makes and
  compares them with one call of one argument, the warning the SPEC quotes.
  It MUST fail on any change to what that call prints through
  `console.error`: a sentence added, removed or reworded in the text, a
  further argument, or a further call.
  The SPEC names the case behind each sentence of the warning; a sentence
  with no case MUST NOT be added to it.

- `bun test --preload ./src/test/isolated-runtime-preload.ts
  src/cli/registry-operator-credentials.test.ts` MUST exercise an installed
  package fixture with distinct client and daemon stores: missing/empty/list,
  default selection and braked/executed removal remain client-local, without
  opening SQLite. Adding a candidate MUST call authenticated `context whoami`
  and write only the client store, including its first credential. Gateway
  401/403, malformed/inactive replies and unavailability MUST leave stores
  unchanged. Runtime authority, explicit remote configuration and forged
  transport metadata MUST never activate the local operator path.

- `bun test src/cli/command-access.test.ts` MUST deny the local operator to a
  `cli` call carrying `RAVI_AUTOMATION_PRINCIPAL=automation:job:*` or a
  malformed marker, and MUST keep it for `automation:cron:*` and
  `automation:trigger:*`. Removing the job check, dropping trigger from the
  operator-owned set, or treating a malformed marker as operator-owned MUST
  each fail a test.

- `bun test src/omni/workspace-inspection.test.ts` MUST show that the edit
  notice never runs git in the agent workspace: a planted `core.fsmonitor`
  script never runs.

- `bun test src/runtime/agent-instructions.test.ts` MUST show that a symlinked
  `AGENTS.md` or `CLAUDE.md` is never written through, and that a symlinked
  legacy `AGENTS.md` bridge leaves a regular `CLAUDE.md` with its instructions.

- `bun test src/runtime/ravi-rules.test.ts` MUST show that a `.ravi/rules` link
  out of the workspace loads nothing and that an import through a symlinked
  directory is refused before any directory is created outside.

- `bun test src/cli/caller-cwd.test.ts` MUST deny a read outside the session
  workspace and temp to a person held below break-glass.

- `bun test src/cli/daemon-file-read-access.test.ts` MUST refuse `media send`,
  `transcribe file` and `stickers add` of a file outside the session workspace
  to a held turn (no `use:tool:Read`, or Read with an absolute, `..`, `~` or
  symlinked path out), MUST refuse before the existence probe, and MUST let the
  held reader and the operator reach the write brake; replacing the
  `resolveCallerPath` call in `media send` with a plain `resolve` MUST fail it.

- `bun test src/cli/daemon-file-read-access.test.ts` MUST refuse a held relay
  (`relayNarrowing` without `relayCallerUnrestricted`, with `use:tool:Read`) a
  read outside the session workspace and let an unrestricted relay read it;
  computing "held" from break-glass limits alone MUST fail it.

- `bun test src/cli/caller-file-read-ratchet.test.ts` MUST fail when a function reads a
  caller-derived path (fs call, `Bun.file`, `require("fs")`, a reader spawn, `import("node:fs")`)
  and the SAME value did not pass through `resolveCallerPath`/`assertCallerFileAccess` before the
  read, and the read is not in `caller-file-read-baseline.json`; when the baseline holds slack
  (a count above today's) or an entry without a reason; and removing the check from
  `slack canvas-create --markdown-file`, `sandbox --task-file`, `artifacts publish` or
  `sdk openapi check` MUST fail it. It MUST fail for "check p, read q", a check after the read, a
  local function named like the check, a check of `opts.a` with a read of `opts.b`, a conditional, comma or array that only contains the check, a reassignment after the check, a check in a branch that does not dominate the read, a namespace destructuring or member alias of fs, `fs[...]`, `.call`/`.apply`, `Bun.$`, a shell `-c` string, a `require`/`import` of a module named by a value, `openAsBlob`, `require("node:fs")`, `Bun` aliased and `import { file }
  from "bun"`, and `spawn("cat", [p])`; a check that only appears in a comment or a string MUST
  NOT count; an aliased check and an aliased read MUST be seen. Making the covered test ignore
  the flow (any check in the function covers) MUST fail the self-tests.

- `bun test src/cli/daemon-file-read-access.test.ts` MUST refuse the turn
  branch of `audio generate --text-file`, `apps install --from`, `apps index
  sign` (file and key) and `bridge enroll` to a turn without Read, and a held
  turn whose session workspace is unknown MUST reach only temp; replacing any
  of those `resolveCallerPath` calls, or the unknown-workspace fallback with
  the caller's cwd, MUST fail it.

- `bun test src/automation/shell-workspace-exposure.test.ts
  src/cli/commands/doctor.test.ts` MUST flag a shell cron or trigger whose
  command runs a file under an agent `cwd`, and `ravi doctor` MUST warn with
  `permissions.shell_automation_in_agent_workspace`.

- `bun test src/runtime/codex-provider.test.ts -t "held|sandbox"` MUST show a
  held turn sending `sandboxPolicy: {type: "readOnly"}` on `turn/start`, an
  operator turn after it sending `dangerFullAccess` again, and a thread opened
  (or resumed) by a held turn in `read-only`.

- `bun test src/runtime/runtime-request-context.test.ts -t "marks the runtime env"`
  MUST show `RAVI_TURN_HELD_BELOW_AGENT=1` on a held person's turn, the key
  cleared when the next turn is the owner's, and the key set again for a
  contact narrowed to a governed chat's grants (no break-glass deny there).

- `bun test src/runtime/codex-provider.test.ts -t "held|sandbox"` MUST show the
  thread a held turn opens (or resumes) with `web_search: "disabled"` and
  `tools.view_image: false`, and the next operator thread without them.

- `bun test src/runtime/runtime-request-context.test.ts -t "every executable"`
  MUST show a governed-chat grant for named executables (`ravi`, `ra*`) held
  and only `execute:executable:*` keeping the agent's sandbox.

- `bun test src/cli/daemon-file-read-access.test.ts` MUST refuse `slack canvas-create
  --markdown-file`, `sdk openapi check --against` and `credentials destinations discover --config`
  (also with no `--config`, the default `~/.ssh/config`) of an operator file to a turn without
  Read, with the permission in the message.

- `bun test src/cli/daemon-file-read-access.test.ts` MUST refuse a held turn a read in the SHARED
  temp directory, in another session's temp directory and through a symlink out of its own, and let
  it read its own `sessionTempRoot`; letting the shared temp back into the read allowlist MUST fail
  it. `bun test src/permissions/source/artifact-publish.test.ts` MUST refuse a held turn another
  session's artifact (and one with no session) and not narrow the operator.
- `readCallerFileOnce` reads from the descriptor it opened and refuses a path swapped, or a file that gains a hard link, between the open and the read (`daemon-file-read-behavior.test.ts`; both tests die with the post-open guards removed).
- A turn held below the agent lists, reads and changes only its own session's artifacts (`list`, `show`, `versions`, `version`, `events`, `blob`, `publish`, `release activate`, `update`, `restore`, `snapshot`, `attach`, `archive`, `event`); another session's artifact answers as not found; each guard dies on its own mutant (`daemon-file-read-behavior.test.ts`).

- The forms the file read ratchet does not see yet (`.bind`, `promisify`, `$` imported from bun, `sh -c` with a positional path, `-ec`/`-xc`) are pinned in `caller-file-read-ratchet.test.ts`; the SPEC lists them as a known gap.

- `bun test src/fs/safe-realpath.test.ts` MUST fail when `safeRealpathSync`/`safeRealpath` disagree with `fs.realpathSync.native` on any path that is not a pipe (the differential corpus: case, `ſ`, Kelvin, `ß`, `İ`, NFC/NFD, `//`, `/./`, links inside directory-symlinks, `..`, missing parts), when the guard hands a FIFO to the native call, when `resolveCallerPath` stops refusing a pipe or a symlink to one, when the permission canonicalizer (`canonicalCase`) parks on a pipe, and when `readRegularFileSync` skips the `stat` pre-check (a socket then fails with the open error, not `NOT_A_REGULAR_FILE`) or `openRegularFileSync` skips the `fstat` of the open descriptor (a FIFO is then returned as an open descriptor); a relative link target read from the lexical directory is caught by `src/security/sensitive-upload-path.test.ts` (credential-escape case) and a different spelling of a protected name by the case tests there and in `src/bash/launcher-realpath-policy.test.ts`. Each probe runs in a child process with a hard timeout so a regression fails in seconds instead of parking the runner. `bun test src/fs/realpath-ratchet.test.ts` MUST fail on a new native `realpath` call outside `src/fs/safe-realpath.ts` (counted on the AST, also through `require("node:fs").realpathSync`), on baseline slack and on an entry without a reason.
