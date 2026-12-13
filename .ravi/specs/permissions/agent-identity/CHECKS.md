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
- A denial carrying `actorBreakGlassWithheld` MUST resolve to a chat-scoped
  contact grant (`permissions.test.ts`, "withheld break-glass denial").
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
- A limited person's file write outside the session workspace and temp
  (`~/.ravi/.env`, installed bundle, `~/.zshrc`, LaunchAgents, a symlink
  escaping the workspace) MUST be refused (`provider-config-writes.test.ts`).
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
  workspace (`expandHome(session.agentCwd)` from the context's `sessionKey`),
  never the cwd the caller declares; a context with no session keeps only temp
  writable (`caller-cwd.test.ts`). A leading `~` in a CLI path MUST be read as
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
