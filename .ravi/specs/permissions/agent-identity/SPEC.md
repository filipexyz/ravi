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
  contact does not: `admin:system:*` and `execute:executable:*`, and the shell
  tool (`use:tool:Bash`, `SHELL_TOOL_CAPABILITY`), whether or not the agent
  holds it: a shell there runs on the
  agent's operating-system user and reaches every file that user reaches, so
  no check of the command can keep it in the workspace. The named entry is
  dropped from the turn as well (`withholdFromTurn`), since the matcher lets
  an exact entry outrank its deny. A person keeps the shell when their own
  capabilities hold the shell permission (`use:tool:Bash`) or break-glass (rule
  of the operator, 28/12: "todo mundo precisa ter shell se tiver permissão de
  shell"); each command then still needs its executable
  (`execute:executable:<name>`). Where the executables come from: in an
  ungoverned chat the turn keeps the agent's explicit executables (only the
  `execute:executable:*` wildcard is withheld), so a person with only the shell
  permission runs every executable named on the agent; in a chat governed by
  contact grants, the turn holds the agent's ceiling intersected with the
  contact's chat capabilities (`resolveContactChatOverlay`: the chat grants, the
  grants on tags the chat carries, and the global permission tags of an allowed
  contact), so the person runs there the executables both sides name. The shell
  permission keeps the shell tool from being withheld; it never adds the tool to
  an agent ceiling that lacks it. Commands are checked by
  executable, not by path: an executable that reads files (`cat`, `git`) reads
  outside the session workspace too; the file tools stay confined. That reach
  is what the operator grants with the shell. Without the owner, a write to a
  contact's authority is refused: from a turn that is not the verified owner's
  own (or the operator terminal, or an owner-approved grant), every write that
  changes a contact's authority is refused with `FULL_ACCESS_APPROVAL_REQUIRED`
  and nothing is written, whatever it gives or takes (no content analysis).
  That code is the store guard's, proven by calling the writers directly
  (`src/permissions/contact-authority-writers.test.ts`, "refuses every write
  to a contact's authority from an agent turn; the owner's turn and the
  terminal write it (round 7)"). A command that judges first refuses earlier with its
  own code, also writing nothing: removing a permission tag without admin
  authority gives `PERMISSION_DENIED`
  (`src/permissions/privileged-contact-writes.test.ts`, "refuses removing the
  owner's permission tag without admin authority"); any grant from a turn held
  below the agent gives `PERMISSION_DENIED`
  (`src/cli/commands/permissions.test.ts`, "refuses any grant written from a
  person's turn held below the agent, even one with the admin shortcut");
  blocking an ordinary contact from a turn that is not the owner's gives
  `OWNER_REQUIRED_TO_BLOCK` (`src/permissions/source/block-policy.test.ts`,
  "a refused block through the command leaves nothing half done: the grants
  stay and the contact stays allowed"). The owner contact is protected
  separately: blocking it gives `OWNER_PROTECTED`, the owner's own turn
  included (same file, "refuses to block the installation owner, even for the
  owner", which drives it as the owner; the order for another caller is read in
  `src/permissions/source/block-policy.ts`). Every one of
  these refusals keeps the contact's previous status and grants.
  The writes: a contact's permission tag or policy tag added or removed, a
  chat grant created or revoked, a chat tag that scopes a chat grant bound to
  or removed from a chat, a change to what a permission profile confers while
  any contact holds it (a new profile included), and a contact's activation,
  merge, removal or identity change (an unlinked identity included), or a change
  to the agents allowed to serve it, while it holds any authority. Linking an
  identity and changing a contact's email are refused by the command guards
  (`contacts link`, `contacts set email`), not by the storage writers; today only
  those commands call them. An agent's runtime ceiling written through `permissions
  allow --to agent:<id>`, `permissions resolve`, the executor ceiling of a grant
  and the apply of a grant (`ensureAgentCeilingCapability`) follows the same
  rule, before any check of whether the write changes anything. `ravi agents
  permissions` (setting, clearing or resetting a profile or capabilities) and
  the Library keep their own guard, which refuses only raising an agent to
  break-glass: an admin agent without the owner still replaces another agent's
  profile with an explicit one. One rule for every write of a ceiling is a
  separate change. A profile's holders are found in every
  spelling the provider reads (`normalizePermissionTag` for tags, the tag
  store's slug normalizer for grants). One decision decides
  (`contactAuthorityWriteRefused`, permissions/break-glass); the storage
  writers (`src/tags/tag-db.ts`, `src/permissions/contact-chat-grants.ts`,
  `src/contacts.ts`) ask it, and the command guards ask it first for the good
  error. The owner's turn writes a contact's authority, the shell included;
  break-glass still needs the operator terminal or an approved request. Tag
  rules run outside any turn, so they never add or remove a chat tag that
  scopes a chat grant. A ratchet (`contact-authority-writers.test.ts`) fails
  when a file outside the known writers inserts, updates or deletes rows of the
  contact authority tables, or when a known writer has fewer guard calls than
  writers; it counts per file, so a new writer inside a listed file is
  caught only by review. It does not cover an agent's defaults
  (`agents.defaults`), `apply-grant` nor `platform_identities`. A held turn (or one narrowed to chat grants)
  grants no permission through `permissions allow` or `resolve` with
  `--apply` (refused with `PERMISSION_DENIED`), to itself or anyone; the other
  writers of permission tags and profiles need admin authority, which the
  break-glass deny of a held turn withholds. Because of the shell's deny, a person's turn in
  an agent without break-glass is held below the agent too; a person who keeps
  the shell without break-glass carries the held mark instead
  (`HELD_TURN_MARK`, `deny_use:turn:below-agent`, a deny of an object no check
  asks for), so their turn stays held: file tools in the session workspace, no
  automation. The snapshot
  matcher honors `deny_*` before the admin shortcut and wildcards (an explicit,
  non-wildcard capability for the exact object still allows it, so a named
  executable written on the agent's ceiling runs in that turn), and the Bash
  PreToolUse hook honors it before the live executor ceiling, so the person gets
  neither system admin nor arbitrary commands. The contact's own capabilities
  count in full; turns with no contact actor (cron, trigger, agent-to-agent)
  are unchanged. The withheld list is recorded as `actorBreakGlassWithheld`;
  for a person who kept the shell it lists the held mark
  (`use:turn:below-agent`), which is a marker, not withheld power.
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
- File writes for that person are an allowlist of one place: the session's
  scratch directory, symlinks and hardlinks resolved, never the workspace
  (detailed below). Operator config the daemon turns into code at boot
  (`~/.ravi/.env`, the installed bundle, shell rc, launch agents) is refused
  without `execute:executable:*` or `admin:system:*`
  (`providerConfigWriteDenial` with `confined`).
- The workspace is configuration an agent can change, so it is not the only
  boundary: the Ravi state dir, `~/.bun`, launch agents, systemd and fish
  config and shell startup files are always refused for the limited person,
  and moving an agent's `cwd` or creating an agent is refused in a limited
  turn (`dbUpdateAgent`, `dbCreateAgent`).
- A person held below the agent, a held relay of one, or a person narrowed to
  chat grants, runs the shell
  only when the turn holds the shell permission (`use:tool:Bash`) or
  break-glass (`confinedShellDenial`, `confinedToSessionWorkspace`); each
  command then still needs its executable. Without it, every shell command of
  every provider is refused with one sentence in Portuguese that gives the
  reason and says to use the file tools. A chat grant of executables alone does
  not bring the shell back; the shell permission or break-glass does. The exceptions are the escalations a
  held turn already had, which never grant shell authority
  (`isConfinedShellException`): one literal `ravi apps run|show` of an
  operator-trusted app (`authorizeRestrictedAppCommand`), and one literal call
  to the host's own Ravi CLI (`restrictedRaviCliArgv`), which the daemon
  authorizes as that person and whose file reads stay in the session
  workspace. In Claude's tool hook a held person (the shell withheld) gets
  only the trusted app call through, as before; a person narrowed to chat
  grants whose grants include the shell tool reaches the shell decision, where
  the literal Ravi CLI call passes too. The owner's own turns are not held and
  keep the shell, unless a chat narrows the owner to its grants. The refusal
  plans the shell permission in that chat as its fix (`deniedCapabilities`).
- Reads and writes for that person use one predicate
  (`confinedToSessionWorkspace`) in Claude's tool hook, the runtime host
  services of the other providers and the CLI. Reads stay in the session
  workspace and the session's own temp directory, never the shared temp
  directory, symlinks resolved, the always-refused roots above included
  (`providerFileReadDenial`). Writes are an allowlist of one place: the
  session's scratch directory (`sessionTempRoot`, created for a confined turn,
  private to the user), which no runtime loads as instructions, rules,
  memory, skills, commands or the heartbeat list. No file of the workspace is
  the person's to write: later turns of the agent, the operator's included,
  read files there (instructions, rules, `HEARTBEAT.md`, commands, anything
  the agent decides to read), so a list of "files that become instructions"
  would never be complete. This covers the file tools of every provider,
  recognized by what they do under every name a provider uses
  (`fileToolKind`: `Read`, `read_file`, `ReadFile`, `ListDir`,
  `list_directory`, `view_image`, `ls`, `find`, `grep`...). Paths come from
  the input by its shape: every string at any depth, under a path field
  (singular or plural: `path`, `paths`, `target_directories`,
  `locations[].path`) as a path, under a field of written or searched text not
  at all, and under any other field when it has a path form (absolute, `~`,
  `file://`, `..`); a Glob reads the fixed prefix of each brace alternative.
  Writes take their paths the same way; a patch tool's text also names the
  files it changes (`*** Update File: x`), while a plain writer's `content`
  (`Write`, `write_file`, `create_file`) is the file's text and names none. A tool whose effect on files is not
  known (a name no table lists), a tool that runs commands outside the shell
  tool, a tool that hands work to another session or a later moment
  (`SendMessage`, `CronCreate`, `ScheduleWakeup`...), and the subagent and
  background-work tools (`Agent`, `Task` and their output and stop tools),
  which can outlive the turn and report back into a turn with the agent's
  power, and Claude's checklist (`TodoWrite`, `TaskCreate`, `TaskUpdate`,
  `TaskList`, `TaskGet`), which belongs to the provider session the agent's
  turns share and survives compaction and resume, are refused for a
  confined person: only tools proven confined stay,
  and nothing that outlives the turn. In Codex, a confined turn in the
  agent's own sandbox runs with `approvalPolicy: untrusted`, so every
  `apply_patch` and every command Codex does not classify as safe asks the
  host first; Codex's Bash hook refuses the rest. Codex's file-change
  approval names no path (`FileChangeRequestApprovalParams`), so the
  provider refuses a confined person's `apply_patch` outright
  (`confinedCodexFileChangeDenial`): in Codex that person changes no file. `view_image` and every native Codex feature that outlives the turn or acts
  outside the host's checks are off for that person (`confinedCodexToolConfig`,
  `CONFINED_CODEX_FEATURES_OFF`: goals, memories, subagents and agent
  messages, plugins, apps, installed dependencies, local automations,
  artifacts, browser and computer use, image generation, the guardian
  reviewer, live settings, deferred environment details, local audio,
  refresh telemetry, model lookup, pets and Dot conversations), reviewed
  against the full feature list of Codex 0.177.4. Before a
  confined turn opens its thread, the provider reads the running Codex's
  features (`experimentalFeature/list`): a feature outside the review, or a
  list that cannot be read in full (a page without its list, an item without
  a name, a cursor that is not text or is empty, or pages left after the last one read), refuses the turn with a Portuguese sentence (fail
  closed), so an upgraded Codex never hands a confined person an unreviewed
  feature. The refusal MUST distinguish unknown names from an incomplete
  inventory. The review version is provenance only and MUST NOT be offered
  as a version to install or restore. The check is by feature name: a native tool Codex adds without a
  feature switch, or a changed behavior of a kept feature, is not caught by
  it (residual risk; the fresh thread and the confined config still apply). A
  person narrowed to chat grants that include break-glass
  (`execute:executable:*`) is not confined anywhere (break-glass lifts every
  check), so Codex leaves them unmarked too.
  Codex keeps the native tools of the config a thread was opened with,
  so a confined turn never reopens a thread: it always starts a fresh one
  with the confined config, its thread is never kept as the session's thread
  to resume, and a later turn of other power goes back to the last thread
  opened without the mark. The session's thread is one identity, the
  provider's: the last thread Codex named for a turn of other power
  (`thread.started`, `turn.started`, or a terminal naming the thread that
  turn ran on), recorded even when that turn is then interrupted, and
  including the thread a replay or a sub-agent recovery moved the turn to.
  Every later completed or failed terminal, a confined turn's included,
  reports that thread to the host, a failure the provider builds itself (an
  exit or a dropped transport without a terminal) included, and a turn of
  other power after a confined one resumes it. An interrupted terminal names
  the thread only in its metadata: the host stores no thread from it, so a
  stream that ends after interrupted turns alone leaves the host with the
  last thread a completed or failed terminal reported. A failure names only
  the thread its own attempt opened: an attempt that fails before Codex names
  one (`initialize`, a fork, a resume, a recovery) names none, never the
  thread the transport kept from an earlier turn, and it neither records a
  thread nor ends a pending fork. A confined turn never
  forks either: in a session forked from another (a thread of a chat), the
  fork's origin is kept apart from the session's own thread, the fork waits
  until a turn of other power has Codex name it (a fork that fails before any
  thread exists stays pending, and the next turn forks again), and until then
  no turn reports a thread as the session's and none resumes the parent's,
  so the host never stores the parent's thread for the child and a later
  stream never resumes it. The pending fork lasts for its stream: a new
  stream of a child that already has history but no thread of its own
  rebuilds the session from durable history and starts a fresh thread
  instead of forking (`runtime-session-continuity`). Cost: a confined person loses the Codex thread's
  memory across a daemon restart or a turn of other power, and their turns
  are not in the agent's thread. The refusal of an unknown name
  (`confinedToolDenial`) means a provider that retries under another name
  gets the same answer. Paths are checked as written, whether or not they
  exist. The CLI's own file reads and writes use the same predicate.
  Break-glass lifts it.
- A relay or thread opened from such a turn is held too (`relayNarrowing`),
  so it carries the same confinement and the same shell: withheld when the
  person's turn withheld it, kept (with the held mark) when the person kept it.
- Derived contexts inherit the hold through `inheritedTurnLimits`
  (`permissions/source/lineage.ts`): the `deny_*` capabilities and the
  `actorBreakGlassWithheld` and `actorAuthorizationMode` metadata.
- Known residual risk: this is a policy over the tools a person's turn may
  use, not an operating-system boundary. Turns with no person (cron, trigger,
  heartbeat) and the operator's own turns keep their shell and unconfined
  reads, so content those turns read can still steer them. Isolating the
  agent's process from the operator's files is the follow-up that closes it.
- The limit is read from the capabilities as well as the metadata
  (`isActorBreakGlassLimitedContext`), so derived contexts that inherit the
  `deny_*` keep every guard.
- Known residual risk: skills stay usable by a confined person (they are the
  operator's, and that person writes no skill); a skill whose text runs shell
  blocks when loaded would run them outside the Bash hook. No installed skill
  does; a skill that needs one belongs behind break-glass.
- Closed: a confined person no longer edits files of the agent's workspace
  (AGENTS.md, MEMORY.md, skills, HEARTBEAT.md, any other) that later turns
  read as instructions: their writes go only to the session's scratch
  directory, which no turn loads.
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
