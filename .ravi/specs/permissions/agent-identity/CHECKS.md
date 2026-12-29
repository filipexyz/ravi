# Agent Identity Authority / CHECKS

## Checks

- In an ungoverned chat, a resolved contact SHOULD be able to invoke
  capabilities held by the agent identity even when the contact has zero
  materialized capabilities.
- In a governed chat, effective capabilities MUST be
  `agent_identity ∩ contact_chat_caps`, and contact capabilities outside the
  agent identity MUST NOT materialize.
- A chat with zero materialized capabilities MUST NOT zero the agent identity.
- An unresolved external actor MUST receive zero effective capabilities.
- Runtime approval MUST deny an unresolved external actor's missing capability
  without sending an approval request (`src/approval/service.test.ts`).
- Agent-identity denials MUST resolve recommended grants to
  `agent:<executor>`; user-overlay denials MUST also recommend a chat-scoped
  contact grant.
- The default materializer chain MUST include `agent-identity-permissions`.
- `bun test src/permissions/provider-runtime.test.ts src/runtime/runtime-request-context.test.ts`
  SHOULD pass after changing agent identity materialization.
- A contact turn in an ungoverned chat with a full-access agent MUST keep
  ordinary capabilities (image, tools) and MUST NOT get `admin:system:*` nor
  run arbitrary commands through the Bash hook; the owner keeps both
  (`delegated-turn-enforcement.test.ts`, "full-access minus break-glass",
  "keeps the owner's break-glass"; `runtime-request-context.test.ts`,
  "never lets a person's turn in an ungoverned chat inherit the agent's
  break-glass").
- A contact turn in an ungoverned chat MUST NOT hold the shell tool unless the
  contact holds the shell permission (`use:tool:Bash`) or break-glass, even when the
  agent has no break-glass, and the shell permission MUST NOT add the tool to an
  agent ceiling that lacks it (`held-turn-read-confinement.test.ts`, "the shell
  permission keeps the shell"); a contact who holds the shell permission without
  break-glass MUST keep the shell and MUST stay held (the held mark), and each of
  their commands MUST still need its executable. A person held below the agent or
  narrowed to chat grants without the shell permission MUST have every shell
  command refused, every command of the earlier rounds of this rule included, with
  the Portuguese reason; the shell permission or break-glass lifts it and the
  agent's own turn keeps its shell (`held-turn-read-confinement.test.ts`). A person without shell MUST
  have no shell exception, a trusted app call and a literal host Ravi CLI call
  included (`restricted-turn.test.ts`), MUST NOT be shown the shell by Claude or
  Codex (`native-tools.test.ts`), and the owner MUST keep the shell in
  the same chat (`runtime-request-context.test.ts`).
- Without the owner, a write to a contact's authority MUST be refused: a
  chat grant (with or without the shell), a contact permission tag added or
  removed, a revoked grant (even one that only denies), a change to a profile
  any contact holds in any spelling (`permission.extra`, `permission_extra`,
  `PERMISSION-EXTRA`, `permission:extra`, a grant in another case) MUST be
  refused from an agent turn and written from the owner's turn or the
  terminal; a profile no contact holds and a label-only write MUST NOT be
  refused; a new profile a contact already holds, the removal of a contact that
  holds permissions, the unlink of one of its identities and a change to the
  agents allowed to serve it MUST be refused from an agent turn; a held turn MUST NOT grant any permission
  (`contact-authority-writers.test.ts`, "refuses every write to a contact's
  authority", "finds a profile's holders in every spelling", "refuses creating
  a profile a contact already holds, removing a contact", "refuses unlinking an
  identity of a contact with permissions", "refuses changing the agents allowed
  to serve a contact with permissions";
  `src/cli/commands/permissions.test.ts`, "refuses use:tool:Bash to a contact from an agent
  turn, before any write", "refuses any grant written from a person's turn
  held below the agent", "refuses a second profile with an executable";
  `tags.test.ts`); a chat tag that scopes a chat grant MUST NOT be bound from
  an agent turn, and a tag rule MUST NOT add or remove it
  (`contact-authority-writers.test.ts`, "scopes a chat grant"; `engine.test.ts`,
  "never adds to a chat a tag that scopes a shell chat grant", "never removes
  from a chat a tag that scopes a contact's chat grant").
- An agent's runtime ceiling written through `permissions allow --to agent`,
  `resolve`, the executor ceiling of a grant or a grant's apply
  (`ensureAgentCeilingCapability`) MUST be refused from an agent turn without
  the owner, before any write and whether or not the write changes anything
  (`contact-authority-writers.test.ts`, "writing an agent's ceiling, without the
  owner"; `src/cli/commands/permissions.test.ts`, "refuses adding an executable to a profile that
  already reaches the shell, from an agent turn"). `ravi agents permissions`
  and the Library MUST keep their own break-glass guard only: an admin agent
  without the owner still narrows another agent's profile
  (`break-glass-identity.test.ts`, "lets the operator terminal raise an agent
  and an agent narrow another"). The ratchet covers the contact authority
  writers, not `agents.defaults`. The held mark MUST travel
  through a relay and MUST NOT revoke a turn on renewal, also when the person
  gains the shell mid-turn, and a turn that becomes held mid-turn MUST be
  revoked (`relay-caller.test.ts`, `runtime-request-context-lifetime.test.ts`).
- Every provider's file tools, under each name the provider uses, MUST read
  only the session workspace and the session's own temp directory for such a
  person; a tool whose effect on files is not known MUST be refused for them;
  a path under any field shape (plural, nested, path-like text) MUST be
  checked, for reads and writes; Grok asking under several names MUST NOT get
  an outside read approved (`confined-tool.test.ts`). The CLI's own file reads
  MUST use the same predicate (`caller-cwd.test.ts`).
- A confined person MUST have only tools proven confined: tools that run
  commands outside the shell tool, start subagents or reach background work
  (`Agent`, `Task`, `TaskOutput`, `TaskStop`, background shells), or hand work
  to another session or a later moment (`SendMessage`, `ListAgents`,
  `CronCreate`, `ScheduleWakeup`, `RemoteTrigger`, `TeamCreate`, `Workflow`)
  MUST be refused, through Claude's tool hook and the runtime host services
  (`confined-tool.test.ts`, `held-turn-read-confinement.test.ts`,
  `host-services.confined-files.test.ts`).
- A confined person's writes MUST go only to the session's scratch directory
  (created for the turn, private to the user): never the workspace, by any
  name (`AGENTS.md`, `HEARTBEAT.md`, `.ravi/commands`, any other), never the
  shared temp directory, in each caller and with each runtime's write tool,
  and Codex's `apply_patch` MUST be refused outright for that person, since its
  approval names no path (`codex-provider.test.ts`, `provider-config-writes.test.ts`,
  `held-turn-read-confinement.test.ts`, `host-services.confined-files.test.ts`,
  `caller-cwd.test.ts`, `runtime-request-context.test.ts`).
- A glob that climbs with `..` after a wildcard MUST read as the root, and
  written or searched text (`content`, `newText`, `data`, `body`...) MUST
  NOT be read as a path (`confined-tool.test.ts`); a patch header quoted in a
  plain writer's `content` MUST NOT name a second file, while a patch tool's
  headers MUST (`provider-config-writes.test.ts`,
  `held-turn-read-confinement.test.ts`).
- Claude's checklist tools (`TodoWrite`, `TaskCreate`, `TaskUpdate`,
  `TaskList`, `TaskGet`) MUST be refused for a confined person
  (`confined-tool.test.ts`).
- The 15 additions in the Codex 0.177.4 inventory MUST be classified.
  Both refusal paths MUST avoid version and restart advice
  (`codex-confined-features.test.ts`, `codex-provider.test.ts`).
- In Codex, a confined person's turn MUST have `view_image` and every feature
  of `CONFINED_CODEX_FEATURES_OFF` off (goals included), MUST be refused when
  the running Codex has a feature outside the review or its list cannot be
  read in full (an item without a name, a page without its list, a cursor
  that is not text or is empty, pages left after the last read), MUST start a fresh thread (never `thread/resume`), and its thread MUST
  NOT become the session's thread to resume nor be reopened by a turn of other
  power; it MUST NOT fork, and in a forked session its terminal, completed or
  failed, MUST NOT report the parent's thread (or any) as the session's.
  The session's thread MUST be the last one Codex named for a turn of other
  power, recorded even if that turn is interrupted and including a replay's
  or a sub-agent recovery's thread; every later completed or failed terminal
  MUST report it and a turn of other power after a confined one MUST resume
  it; a failure MUST name only the thread its own attempt opened (none when
  `initialize`, a fork, resume or recovery fails first) and such a failure
  MUST NOT end a pending fork; a failure the provider builds (exit or
  transport drop) MUST report the session's thread; a forked session's fork MUST stay
  pending until a turn of other power names it, and no turn MUST resume the
  parent's thread (`codex-provider.test.ts`, `codex-confined-features.test.ts`), and,
  in the agent's own sandbox,
  `approvalPolicy: untrusted`, whatever sandbox the agent picks
  (`codex-provider.test.ts`).
- A denial carrying `actorBreakGlassWithheld` MUST resolve to a chat-scoped
  contact grant (`src/cli/commands/permissions.test.ts`, "withheld break-glass denial").
- A turn relayed from a person's ungoverned-chat turn MUST keep ordinary
  capabilities and stay without admin and executables
  (`runtime-request-context.test.ts`, break-glass case, relay block).
- Automation writes (cron, triggers, followups, hooks, signals, tasks) MUST be
  refused in a turn with `actorBreakGlassWithheld`
  (`user-overlay-automation.test.ts`, `cron-commands.test.ts`).
- A writer that reaches the automation stores directly from a turn with
  `actorBreakGlassWithheld` MUST be refused (`automation-store-guard.test.ts`);
  `watch trigger` MUST refuse even as a dry-run (`watch.test.ts`).
- The operator's own relay (a thread they asked for) MUST write a trigger, a cron
  job and the CI follow of `pr publish`; a relay of an overlay turn, of a turn
  holding `deny_*`, of a held relay, a relay to an agent with more authority than the caller's ceiling (also with N>=3 specific grants inside the target's wildcards), or one without the `relayCallerUnrestricted`
  stamp MUST still be refused (`runtime-request-context.test.ts`,
  `user-overlay-automation.test.ts`, `automation-store-guard.test.ts`,
  `gh-watch.test.ts`, `cron-commands.test.ts`).
- The return of the operator's thread to the agent that opened it
  (`session.return`) MUST be stamped and pass the automation guards; the return of
  a thread opened from a person with no grant MUST stay held
  (`runtime-request-context.test.ts`).
- In a chat governed by contact grants, the operator (admin tag, full access over the
  agent) MUST pass the automation guards, write a cron job bound to the chat, and open
  stamped threads whose return is stamped; a contact whose power there comes
  from a chat grant (full access included), a partial grant, no grant, a
  partial global tag, or an admin narrowed by a `deny_*` (a grant in that
  chat or one of their own tags, also when the agent holds a `deny_*` of its
  own) MUST stay held, and so must its threads (`runtime-request-context.test.ts`,
  "a contact speaking in a chat governed by contact grants";
  `cron-commands.test.ts`, "binds a job from an overlay turn or a lifted
  overlay to its chat").
- The automation refusal MUST name its cause, in the command and the store
  guard: a held relay (also one narrowed to a governed chat's grants, and a
  stamped relay that still carries withheld break-glass) says it is a relay and
  that a grant does not lift it, and never speaks of a contact's chat
  permissions; a person with no grant and an overlay turn say theirs; no advice
  points at a grant (`user-overlay-automation.test.ts`,
  `runtime-request-context.test.ts`). The `automationHold` field MUST reach the
  envelope (allowlisted; other details dropped, diagnostic and advice not
  replaceable) and the `pr publish` follow refusal (`agent-contract.test.ts`,
  `pr/service.test.ts`); the remote CLI MUST map each known cause to its fixed
  advice and keep the generic denial advice for an unknown cause or none, and a
  body carrying a cause MUST NOT get the cause's advice unless it is both
  `denied` and `PERMISSION_DENIED`: a `failed` body keeps its own advice, a
  `blocked` one the generic advice of its outcome, and a body that pairs only
  one half (`PERMISSION_DENIED` without `denied`, or the reverse) is rejected as
  malformed before the gate (`remote-gateway.test.ts`).
- An app command resolving to anything but Ravi MUST be refused in a turn
  that withholds `execute:executable:*` (`turn-executable.test.ts`); observer
  rules written from such a turn MUST be refused (`automation-store-guard.test.ts`).
- A limited person's file write anywhere but the session's scratch directory
  (the workspace, `~/.ravi/.env`, installed bundle, `~/.zshrc`, LaunchAgents,
  a link or hardlink in the scratch directory that points elsewhere, a scratch
  directory that is not private) MUST be refused (`provider-config-writes.test.ts`).
- With the session workspace set to the Ravi state dir or `~/.ravi`, a limited
  person's write to `.env` MUST still be refused (`provider-config-writes.test.ts`);
  moving an agent's `cwd` or creating an agent in a limited turn MUST be refused,
  and a derived context with only inherited `deny_*` MUST be held
  (`automation-store-guard.test.ts`).
- A relative `--out` / `--output` / `--download` / `rules import --cwd` MUST be
  resolved against the caller's cwd, and the worker or writer MUST receive that
  resolved path, never the raw value (`meetings.test.ts`, `cloud-agents.test.ts`,
  `caller-cwd.test.ts`); a limited person downloading cloud outputs or importing
  rules outside the workspace MUST be refused before the cloud is contacted or
  any file is written.
- Disabling an existing observer rule from a limited turn MUST be judged on the
  stored columns, both sides normalized the same way: repeating what is stored
  (also a rule whose stored JSON predates normalization) still disables, any
  other stored change is refused (`automation-store-guard.test.ts`,
  `observation-plane.test.ts`).
- A limited person's CLI write boundary MUST be the authenticated session's
  workspace for reads (`expandHome(session.agentCwd)` from the context's
  `sessionKey`) and the session's scratch directory for writes, never the cwd
  the caller declares; a context with no session has nowhere writable
  (`caller-cwd.test.ts`). A leading `~` in a CLI path MUST be read as
  the home directory before the check, so the path handed to a worker is the
  one checked.
- With a break-glass wildcard on the agent that reaches the capability (the
  agent's own `deny_*` aside, see `permissions/break-glass`),
  `ensureAgentCeilingCapability` MUST write an ordinary capability explicitly, keeping the break-glass entry,
  and MUST leave a named entry under the wildcard (`execute:executable:<x>`,
  `admin:system:<x>`) unwritten with the message. Each caller is checked on what
  it reaches: `allow --to agent` (preview and apply carry the message),
  `allow --to contact --agent` and `resolve` of a held denial relayed from a
  person's turn leave a named executable unwritten, and a person with no grant
  in another chat stays held from it; `applyPermissionGrant` with intent
  `exact` (the helper contract, not a card the product sends today) does the
  same and carries the message in its `agent-ceiling` operation. A named admin
  entry is refused by `allow`/`resolve` before the ceiling
  (`FULL_ACCESS_APPROVAL_REQUIRED`); only its preview and the direct call show
  the message (`agent-ceiling-explicit.test.ts`).
- The `allow` preview of an applicable batch MUST report, per ceiling item, the
  status the apply gives (`planned` where it writes, `unchanged` where it does
  not) and write nothing; with overlapping capabilities in either order, and in
  one command over several targets and executors (an agent both a target and an
  executor included), what it marks `planned` MUST be exactly what the apply
  stores, per agent. A batch that carries break-glass MUST have no `planned`
  item: what the apply would otherwise write is `blocked`, its message starts
  with "Not written", says this batch does not write it and states what the
  separate owner-approved full-access request does to that item by the key it
  stores (the same grant only for `admin` in a chat, an equivalent separate
  entry for other admin spellings, never a chat-tag grant, a conditional raise
  for a target's or executor's `admin:system:*`, never anything else), the confirmation says nothing would
  be written, every scope hint (chat, governed chat, thread, chat tag,
  `--force`) says the batch stores nothing, there is no apply command, and `--apply`
  fails with `FULL_ACCESS_APPROVAL_REQUIRED` writing nothing, in either order.
  `allow admin`, `Admin.`, `admin_` and `OWNER` for a contact in a
  chat MUST preview the built-in profile as `unchanged` with the upsert's
  message (as the upsert answers for the same slug), define nothing, and
  preview the contact grant as `blocked`. A missing agent MUST fail the preview and the
  apply with `AGENT_NOT_FOUND` before any write, whether it is a target, an
  `--agent` executor (with an agent or a contact target) or the agent a
  `resolve` infers. Each ensure reports its `effect` (`write`, `covered`,
  `kept-behind-break-glass`). A spelling variant MUST get the canonical
  entry's decision: covered by an ordinary exact or prefix entry with no
  break-glass (never "kept"), kept behind a real break-glass wildcard, and
  written like the canonical entry when the agent's own `deny_*` withholds it.
  Applying the same request twice MUST give `unchanged` the second time, in
  the preview and the apply, for every operation (the profile definition named
  with the same explicit capabilities included: `changedCount` 0 and its
  `updatedAt` kept), with one stored entry, also when the agent's own
  `deny_*` withholds it (`deny_read:*:*` with `read:Docs:*` or `read:docs:*`),
  where the message names the deny and the deny keeps withholding it; and a variant pattern
  before a variant name in one batch MUST leave the name `unchanged`, while a
  canonical request over a stored variant MUST still be written; a variant of a break-glass
  wildcard asked over the canonical wildcard MUST be `covered`
  (`agent-ceiling-explicit.test.ts`).
- On an agent `full-access` only through its profile, `allow --to agent
  --capabilities use:skill:<x> --apply` MUST write `use:skill:<x>`, and it MUST
  still be on the ceiling after `agents permissions <agent> bootstrap`; no
  break-glass entry is written (`agent-ceiling-explicit.test.ts`).
