---
id: permissions/agent-identity
title: "Agent Identity Authority"
kind: capability
domain: permissions
capability: agent-identity
capabilities:
  - provider-runtime
  - runtime-context
  - agent-default-capabilities
  - audit
  - compartments
tags:
  - permissions
  - agent-identity
  - provider-runtime
  - runtime
applies_to:
  - src/permissions/agent-identity-permissions-provider.ts
  - src/permissions/contact-policy-permissions-provider.ts
  - src/permissions/provider-registry.ts
  - src/runtime/runtime-request-context.ts
  - src/cli/commands/permissions.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Agent Identity Authority

## Intent

Ravi's active multiplayer authorization model is agent identity.

For external shared-surface turns, the primary question is:

```text
what can this agent identity do in this compartment?
```

It is not:

```text
what can this contact/user personally do?
```

This follows the team-agent model where the agent acts as itself under an
admin-managed identity, with authority scoped to a compartment such as a chat,
DM, automation, or workspace baseline.

## Active Runtime Contract

- Turn runtime MUST materialize `agent_identity:<agent-id>:<compartment-type>:<compartment-id>`.
- `agent-identity-permissions` MUST derive that identity from the executor
  agent's provider-owned runtime capabilities.
- Contact/user identity is invocation provenance and audit context by default.
  It MUST NOT be a required tool authority branch for shared-surface execution.
- Chat/surface identity selects the compartment by default. A chat with no
  policy MUST NOT zero the agent's authority.
- Unknown or unresolved actors MUST fail closed before agent identity
  capabilities are materialized for an external user-initiated turn.
- Runtime approval MUST NOT reopen that gate: a capability missing in a turn
  whose actor is unresolved (`actorResolution=missing_contact`) is denied
  without sending an approval request, because the request would go back to
  the unidentified actor's own surface.
- Turn approval/observer grants remain an upper bound when present.
- `contact-policy-permissions` is not the default runtime authority path. It
  participates only as the chat-scoped user overlay in governed chats
  (`permissions/user-overlay`), always intersected with the agent identity.

Current effective capability shape:

```text
effective_capabilities =
  agent_identity_capabilities
  INTERSECT contact_chat_capabilities_when_chat_is_governed
  INTERSECT turn_capabilities_when_present
```

A chat is governed when at least one chat or chat-tag contact grant covers it.
Ungoverned chats keep `agent_identity ∩ turn_caps`, with one exception:

- Break-glass never reaches a person through the agent ("full-access minus
  break-glass" for the actor). When the actor of a turn is a contact and the
  chat is ungoverned, the turn keeps everything of the agent identity, including
  what the `admin:system:*` shortcut grants (images, web, tools), but carries a
  `deny_<permission>` entry for each break-glass power the agent holds and the
  contact does not: `admin:system:*` and `execute:executable:*`. The snapshot
  matcher honors `deny_*` before the admin shortcut and wildcards (an explicit,
  non-wildcard capability for the exact object still allows it, so a named
  executable written on the agent's ceiling runs in that turn), and the Bash
  PreToolUse hook honors it before the live executor ceiling, so the person gets
  neither system admin nor arbitrary commands. The contact's own capabilities
  count in full; turns with no contact actor (cron, trigger, agent-to-agent)
  are unchanged. The withheld list is recorded as `actorBreakGlassWithheld`.
- A denial born from that rule resolves to a chat-scoped grant for the contact
  (`permissions resolve`), not to the executor agent.
- The limit follows derived turns. A turn relayed from that person's turn
  (inform, ask, execute, thread bootstrap) gets the caller's positive
  capabilities and re-applies the same `deny_*`; a deny is never passed as a
  positive narrowing (a deny of the admin shortcut would erase everything).
- Automation cannot outlive the limit: a turn carrying
  `actorBreakGlassWithheld` (or a relay of one) cannot write cron jobs,
  triggers, session followups, hooks, signals or tasks; the write is refused
  with `PERMISSION_DENIED` and the operator sets it up. The rule lives in the
  stores, not only in commands: `assertAutomationStoreWrite`
  (`permissions/user-overlay-automation.ts`) runs in `dbCreateTrigger`,
  `dbUpdateTrigger`, `dbCreateCronJob`, `dbUpdateCronJob`, `dbCreateHook`,
  `dbUpdateHook`, `createSessionFollowupCadence`,
  `updateSessionFollowupCadence`, `dbInsertSignal` and
  `dbCreateTaskAutomation`, so any writer (`watch trigger`, page comment
  follow, bug follow, or a new one) is refused from such a turn. Disabling is
  always allowed; code outside a turn is unaffected; an overlay turn may still
  write a cron job bound to its chat (`creatorChat`). Command guards remain
  for a good error. Binding the job to the creator's ceiling is deferred.
  A background MCP call is the same kind of work: its outcome is delivered as
  a turn of `automation:mcp-call:<id>` with the agent's own capabilities. A
  held turn (`automationHoldCause` not null, overlay turns included) leaves
  none: the MCP gateway does not detach its calls (`canDetach`,
  `src/mcp/gateway.ts`; spec `mcp`, Background Calls And Tasks), so the call
  ends in its turn.
- A contact whose own power holds full access, in a governed chat (the
  operator with an admin tag), is not an overlay turn: the overlay is lifted
  (`permissions/user-overlay`, "Lifted Overlay"), so its automation is not
  held, a cron job it writes is bound to the chat so each run re-evaluates
  the owner's full access, a relay built from it re-validates the lift, and
  the threads it opens are stamped by the rule below. The lift reads the
  contact's global permission tags, never a chat grant: full access granted
  in a chat keeps the turn an overlay turn and its automation refused, and a
  global tag short of full access keeps it too, even when it covers the
  agent's effective set (it would not cover the live ceiling or a stronger
  agent a relay or job reaches). Before this (25/11), the operator speaking in
  a chat where someone else held a grant could not write automation, and every
  thread it opened was held.
- A relay the operator asked for (a thread the main session opens for a verified
  human request, a session relay of the operator's turn) is not a held turn.
  `relayNarrowing` only says the turn carries its caller's capabilities as a
  ceiling, for the lineage a revocation follows; it is set for every verified
  human work handoff, the operator's included. `resolveRelayCaller` stamps the
  relay `relayCallerUnrestricted` when its caller was none of: narrowed to a
  contact's chat grants, held below break-glass (`deny_*`), revoked, or itself a
  held relay, and its ceiling covers the target agent's own authority, by the core matcher and never by count (a plain
  contact relaying to a full-access agent is held: the relay would otherwise let
  automation run later as the worker's full authority). The automation guards (command and store) read
  `isRelayHeldBelowAgent` (`permissions/actor-limit.ts`), not the bare flag, so
  only a held relay is refused. A relay without the stamp (an older context, a
  chain through a held turn) stays held: the rule fails closed. Before this,
  every thread of the operator lost the CI follow of `ravi pr publish` (24/11,
  3.261124.15) and `triggers add`/`cron add`/follow-ups from it were refused.
- The refusal names its cause, because the remedy differs
  (`automationHoldCause`, `permissions/user-overlay-automation.ts`; causes and
  advice in `permissions/automation-hold.ts`): a relayed turn whose caller does
  not carry the agent's whole authority (named first, also when the turn is
  narrowed to a contact's grants too, as a thread opened from a governed chat), a
  turn narrowed to a contact's chat grants, or a person with no grant in the
  chat. No advice points at a grant: a held relay says requesting access for a
  contact does not lift it; an overlay turn says more chat permissions do not;
  approving full access for a person without a grant only makes their next turn
  an overlay turn, still refused. The cause travels as the `automationHold`
  control field (command, store and the `pr publish` follow refusal), and the
  remote CLI maps it to the same fixed advice instead of the generic "request
  the permission", never forwarding server text. On 24/11 a relay refused with
  "limited to a contact's chat permissions" and the generic remote advice led the
  main session to request full access for the operator, who already held it.
- What "everything except break-glass" still includes (declared): the admin
  shortcut still grants every other `(permission, objectType)`, e.g.
  `execute:group:*` CLI groups, `write_contacts:system:*` and `admin` on types
  other than `system`. Only `admin:system:*` and `execute:executable:*` are
  withheld.
- Executables the core spawns from a name that came from a command or a
  manifest (app commands: `apps import-cli`, `apps run`, app permission
  providers) go through `assertTurnMayExecute`
  (`permissions/turn-executable.ts`): a turn that withholds
  `execute:executable:*` cannot spawn anything but Ravi itself. Observer rules
  and task automation updates are guarded at the store too; pausing a session
  followup stays allowed, re-enabling it is guarded.
- File writes for that person are an allowlist: the session workspace and
  the temp directory, symlinks resolved; the workspace never counts when it is
  the filesystem root or the home directory. Operator config the daemon turns
  into code at boot (`~/.ravi/.env`, the installed bundle, shell rc, launch
  agents) is refused without `execute:executable:*` or `admin:system:*`
  (`providerConfigWriteDenial` with `restrictToWorkspace`).
- The workspace is configuration an agent can change, so it is not the only
  boundary: the Ravi state dir, `~/.bun`, launch agents, systemd and fish
  config and shell startup files are always refused for the limited person,
  and moving an agent's `cwd` or creating an agent is refused in a limited
  turn (`dbUpdateAgent`, `dbCreateAgent`).
- The limit is read from the capabilities as well as the metadata
  (`isActorBreakGlassLimitedContext`), so derived contexts that inherit the
  `deny_*` keep every guard.
- Known residual risk: inside the workspace, file tools stay open, so a
  person without grants can edit files in the agent's workspace (AGENTS.md, MEMORY.md, skills) that later autonomous turns
  read as instructions. Follow-up of design, not closed here.
- Consequence: revoking the last grant of a chat can never widen a participant
  to the agent's break-glass.

## Compartments

Current compartment ids:

- `chat:<canonical-chat-id>` for group/shared chat turns.
- `dm:<canonical-chat-id>` for direct-message turns when modeled as Ravi
  runtime compartments.
- `automation:<automation-id>` for cron/trigger/followup turns without a chat.
- `workspace:default` only when no narrower compartment exists.

The context metadata MUST include:

- `authorityMode=agent-identity`
- `authorityResolver=agent-identity-v1`
- `executorAgentId`
- `actorPrincipal` and `actorResolution`
- `surfacePrincipal` when available
- `agentIdentityPrincipal`
- `agentIdentityCompartment`
- `agentIdentityCapabilityCount`
- `effectiveCapabilityCount`
- `actorAuthorizationMode` (`invoke-only`, `not-applicable`, or
  `user-overlay`)
- `userOverlay`, `userOverlayChat`, `userOverlayThreadChat`, and
  `userOverlayGrants` when the actor is a contact on a chat surface

## Operator UX

Recurring access SHOULD be granted to the agent identity by updating the
executor agent's provider-owned runtime profile:

```bash
ravi permissions resolve <denial-id>
ravi permissions allow <profile> --to agent:<agent-id> --capabilities <permission>:<objectType>:<objectId>
```

For denials recorded with `authorityMode=agent-identity`, `resolve` MUST infer
`agent:<executorAgentId>` as the recurring target. When the denial also has
`actorAuthorizationMode=user-overlay`, `resolve` MUST plan a chat-scoped grant
for `contact:<actorId>` in the denied chat plus the executor agent ceiling.

When the agent already reaches the asked capability only through a
break-glass wildcard it holds (`admin:system:*`, `execute:executable:*`,
explicitly or through its `full-access` profile), every
path that ensures the agent ceiling follows one rule. Those paths all go
through `ensureAgentCeilingCapability`: `allow --to agent:<id>`, the executor
ceiling of `allow --to contact:<id> --agent`, `resolve`, and
`applyPermissionGrant`. In the product today `applyPermissionGrant` is reached by
the owner-approved `permissions request full-access` card, which grants
`admin:system:*` (and raises the executor ceiling only when the approved plan
says so); its `exact` intent is the helper's contract, exercised by tests.
`allow` and `resolve` refuse any break-glass capability, a named admin entry
included, with `FULL_ACCESS_APPROVAL_REQUIRED` before the ceiling is touched;
their preview shows the message below.

- An ordinary capability (`mutate:apps:run`, `use:app:<id>`) MUST be written as
  an explicit entry: it outlives the break-glass and the inventory names its
  source. While the break-glass is held, a turn reaches nothing new: the admin
  shortcut already reached it. The one exception predates this rule: where the
  agent's own `deny_*` withheld the capability, an explicit entry for the exact
  object overrides that deny, as any explicit grant did before.
- A named entry under a break-glass wildcard (`execute:executable:ssh`,
  `admin:system:users`) MUST NOT be written. A person's turn holds the wildcard
  back (`deny_*`) but lets an explicit, named entry through (see "Break-glass
  never reaches a person"), so writing it would open that power to every person
  with no chat grant who talks to the agent, whoever asked. The ceiling stays
  unchanged and the operator is told why, in Portuguese, with the way to give
  it to one person (the per-chat contact grant for a named executable; the
  owner-approved `permissions request full-access` for a named admin entry);
  the preview says the same.
- A break-glass entry covers only itself when deciding "already includes"; the
  identical explicit entry still counts, so it is never written twice.
- The preview reports what the apply will do, item by item: it answers each
  capability against the ceiling the apply will see at that item, counting what
  earlier items of the same plan write, per agent, targets and executors alike.
  A capability an earlier item covers is `unchanged` in the preview, as in the
  apply, never promised as a write. When the batch carries break-glass,
  `--apply` refuses it whole (`FULL_ACCESS_APPROVAL_REQUIRED`) and writes
  nothing. Its preview answers each item against the ceiling as it is (no
  planned write counts), marks `blocked` what the apply would otherwise write,
  with a message that starts from that decision, and offers no apply command.
  The owner-approved `permissions request full-access` is a separate request,
  not the approval of this batch: it grants full access (`admin:system:*`) to a
  person in a chat, and raises the executor ceiling only when its plan says so,
  with the same `admin:system:*`. A `blocked` message says this batch does not
  write the item and states what that separate request does to it, by the key
  it would store: the same grant only for an `admin` contact grant in a chat;
  an equivalent but separate entry for another admin spelling (`OWNER`,
  `Admin.`) in a chat; never a chat-tag grant; an agent's `admin:system:*`
  ceiling (target or executor) only when its approved plan names that agent as
  the executor and says so; and never any other item. Every scope hint of such a preview (chat, thread,
  chat tag, `--force`) says the batch stores nothing. A built-in admin profile (`allow admin`, and every spelling the CLI
  reads as one: `Admin.`, `admin_`, `OWNER`) has no definition:
  its profile operation is `unchanged` in the preview, as the upsert answers on
  the approved path. Every agent of the plan, targets and `--agent` executors
  (and the agent a `resolve` infers), must exist: a missing one stops the plan
  (`AGENT_NOT_FOUND`) before any preview or write.
- Every decision reads the capability in one spelling, the canonical one
  (permission and type in lower case, as the break-glass classifier reads
  them): a spelling variant is covered, denied or held back exactly as the
  canonical entry, and only a real break-glass source explains a hold. What is
  written, when something is, stays as asked. For "already includes" only,
  presence counts before coverage: an entry stored exactly as asked is there,
  even when the agent's own `deny_*` withholds it (a deny on an object `*`
  holds against the explicit entry too); the repeat is `unchanged`, says the
  deny still withholds it, writes nothing and keeps the deny. The request is
  also read as asked: an entry stored in the same spelling (a variant pattern
  before a variant name) covers it. Repeating a request is therefore
  `unchanged` in the preview and the apply, with no new entry; the profile
  definition named again with the same explicit capabilities, label and
  description is not rewritten either, so the repeat writes nothing at all. A stored variant is never read in another spelling, so it never hides
  a canonical request, which is still written.
- Only explicit entries decide "already includes". The `full-access` profile
  (which expands to the break-glass wildcards and to `use:skill:*`,
  `use:tool:*`, `use:toolgroup:*`) only tells that break-glass reaches the
  capability: an ordinary capability asked on a `full-access` agent is written
  explicitly, so it survives the operator taking the profile away
  (`ravi agents permissions <agent> bootstrap`). The message names where the
  coverage came from: the profile, an explicit break-glass wildcard, or both.

`ravi agents permissions <agent>` still sets a ceiling directly, including named
executables; that path is outside this rule.

Contact grants are chat-scoped (`--chat`, `--chat-tag`) or explicitly global
(`--force`). They only narrow what the agent does for that contact; they are
not a way to raise the agent ceiling.

## Retired Delegated Model

The previous `agent ∩ actor ∩ surface ∩ turn` delegated model MUST NOT be
reachable through runtime context creation.

Specs and skills MUST NOT present the delegated intersection as the production
default. The only actor branch in the active runtime path is the chat-scoped
user overlay (`permissions/user-overlay`); any other reintroduction of
actor/surface branches MUST be deliberate, tested, and documented.

## Acceptance Criteria

- In an ungoverned chat, a resolved contact can invoke capabilities held by the
  agent identity even when the contact has zero materialized capabilities.
- In a governed chat, a contact receives `agent_identity ∩ contact_chat_caps`,
  and a contact without a covering grant receives zero tool capabilities.
- A chat with zero materialized capabilities does not zero the agent identity.
- An unresolved external actor receives zero effective capabilities.
- An unresolved external actor's missing capability is denied without an
  approval request, even when someone on that surface could grant it.
- A denial from an agent-identity turn resolves to `--to agent:<executor>`.
- `agent-identity-permissions` appears in the default materializer chain.
