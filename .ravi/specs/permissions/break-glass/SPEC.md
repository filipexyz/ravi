---
id: permissions/break-glass
title: Break-Glass Power
kind: capability
domain: permissions
capability: break-glass
capabilities:
  - guard
  - approval
tags:
  - break-glass
  - full-access
  - authority
  - channel-free
applies_to:
  - src/permissions/break-glass.ts
  - src/permissions/privileged-contact-writes.ts
  - src/cli/commands/permissions.ts
  - src/cli/commands/tags.ts
  - src/cli/commands/contacts.ts
  - src/cli/commands/agents.ts
  - src/cli/commands/instances.ts
  - src/library/agent-definitions.ts
  - src/tags/tag-db.ts
  - src/contacts.ts
  - src/permissions/contact-chat-grants.ts
  - src/permissions/apply-grant.ts
  - src/router/router-db.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Break-Glass Power

## Intent

Break-glass power is authority over the whole system. A write that would confer it
is judged by the power it confers, never by the name of the profile or tag that
carries it.

## Definition

- Break-glass capabilities are `admin:system:*` (any `admin` on `system`) and
  `execute:executable:*` (the full wildcard only). The runtime already treats
  `execute:executable:*` as equal to admin for shell jobs and provider settings.
- `permission-admin`, `permission-owner` and `permission-superadmin` confer
  `admin:system:*` by name, with no definition.
- `full-access` is the built-in profile that carries both.
- A narrow executable grant (`execute:executable:git*`, `execute:executable:curl`)
  is not break-glass.

A named executable (`execute:executable:ssh`) is not break-glass and can be
granted without the operator's approval; a named admin entry
(`admin:system:users`) is break-glass, like any `admin` on `system`. Either way,
a grant never writes such a named entry on an agent whose break-glass wildcard
above it actually reaches it (held explicitly or through `full-access`): in a
person's turn the explicit entry would pass the wildcard's hold, opening it to
every person with no chat grant (`permissions/agent-identity`). A spelling
variant of the named entry (`Execute:executable:ssh`) gets the canonical
entry's decision: held back by the same wildcard, covered by the same ordinary
entry, never held back when no break-glass source reaches it. Where the agent's
own `deny_*` withholds the named entry, the wildcard does not reach it, and a
grant writes the explicit entry, as on `dev` before this rule; that case is
left to a separate change.

## Rules

- `ravi permissions allow --apply` (and `ravi permissions resolve --apply`, which
  uses the same plan) MUST refuse, before any write, every profile whose effective
  capabilities include break-glass, or that is an admin profile by name, for every
  caller: agent turn, Console and the local operator terminal alike. The refusal
  is `FULL_ACCESS_APPROVAL_REQUIRED`, exit 3, and points to
  `ravi permissions request full-access`.
- The effective capabilities are the built-in profile's, the stored definition's
  and the explicit `--capabilities`, merged: a stored profile that already carries
  break-glass is refused too. A profile whose runtime ceiling drops capabilities
  (`chat-only`) is judged on what it actually confers.
- A contact gets break-glass power only through an approved
  `ravi permissions request full-access` (operator approval, identity from the
  verified sender of the channel).
- An agent turn or a Console invocation MUST NOT confer break-glass power by
  tagging (`contacts tag`, `contacts set tags`, `tags attach`), in any spelling of
  the slug, even when it holds `admin:system:*` itself. Removing such a tag is
  the owner's write too: an agent turn that is not the owner is refused, the
  owner's own turn and the operator terminal remove it
  (`permissions/agent-identity`, writes to a contact's authority).
- The local operator terminal keeps one bootstrap path: tagging a contact
  `permission-owner|admin|superadmin`, so a fresh install can have an owner.
- An agent turn or a Console invocation MUST NOT make an identity resolve to a
  contact holding break-glass power, nor activate such a contact: `contacts
  link`, `contacts merge` (either side), `contacts set <contact> email`,
  `contacts allow`, `contacts approve`, `contacts add` of an existing contact and
  `contacts set <contact> opt-out false` are refused when the contact holds
  break-glass by an admin tag, a break-glass permission tag or a break-glass chat
  grant, dormant or not. Holding admin does not lift this.
- An agent turn or a Console invocation MUST NOT raise another agent to
  break-glass through any writer of agent runtime permissions:
  `ravi agents permissions <other> full-access` (or explicit `admin:system:*` /
  `execute:executable:*`), `ravi agents set <other> defaults` carrying such a
  `runtimePermissions`, and a Library install or update whose profile is
  `full-access`. The check runs before any write (no half-installed agent). The
  operator terminal does it. One rule, `assertAgentBreakGlassRaiseAllowed` in
  `src/permissions/break-glass.ts`, serves every writer.
- The operator terminal is the installed CLI with no runtime context. When it
  resolves the local default credential (`~/.ravi/credentials.json`, an
  `admin-bootstrap` key bound to the `bootstrap` identity; `contextOrigin:
  default-credential`), that identity MUST NOT count as an agent for
  break-glass, provided stdin and stdout are both a TTY. The same key through the
  gateway (no `contextOrigin`) and the same file resolved by a shell with no TTY
  (a full-access agent that dropped its `RAVI_*` env) stay agent/remote callers.
- `ravi instances pending approve` of a contact holding break-glass is refused
  like `contacts approve`.
- No caller may create or change a permission profile definition (kind `system`,
  source `permissions`) so that it carries break-glass capabilities
  (`tags create`, `tags set`). Admin profiles need no definition and
  `full-access` is built in.
- Grants that already exist are not revoked by this rule; it blocks new grants.
- The guard is core: it MUST NOT name any channel.

## Sinks (what holds)

Command guards give the good error first; the storage sinks are what hold,
whatever code path writes. From an agent turn or a Console invocation, outside
an operator approval, each sink refuses a new write that confers break-glass:

- `dbUpsertTagBinding` (`src/tags/tag-db.ts`): a new contact tag binding.
- `upsertCanonicalContactPolicy` (`src/contacts.ts`): new tags in
  `contact_policies.tags_json`, and activating a contact that holds
  break-glass (status becomes `allowed` or opt-out is cleared), judged before
  the write on the contact actually written. `createContact` and
  `updateContact` check tags before writing anything else.
- Slugs are judged the way the provider reads them: admin names in any
  spelling, and the definition under the normalized slug
  (`permission.legacy.root` is `permission-legacy-root`).
- Agent configs are judged two ways. Effective: a stored `chat-only` config
  confers nothing, so it never counts as already holding break-glass. Stored:
  break-glass written even dormant (`chat-only` with `admin:system:*`) counts,
  because a later profile change wakes it. From an agent turn, a write is
  refused when break-glass becomes effective (a raise, or a dormant one woken)
  or when new break-glass is stored; adjusting an agent that already stores the
  same dormant break-glass is not refused. Invariant: nothing an agent writes
  carries break-glass, not even dormant.
- `dbEnsureContactChatGrant` (`src/permissions/contact-chat-grants.ts`): a new
  contact chat grant.
- `dbUpdateAgent` (`src/router/router-db.ts`): agent defaults that raise
  another agent to break-glass (either stored form of `runtimePermissions`).

The approved path (`applyPermissionGrant`, used by an approved
`permissions request`) runs inside
`runApprovedBreakGlassGrant`, the only thing that opens the sinks for an agent
turn. The operator terminal is not refused (owner bootstrap).

- Instance default tags never carry permission tags: `instances set
  defaultContactTags` refuses them from any caller, and the inbound intake
  drops them on read, so a new sender never arrives with power.

## Follow-up rules (#950 review N7, N9–N11; #952 review N3, N5, N6)

- A contact merge never carries break-glass: the source's break-glass tags are
  dropped (with a warning on stderr), not moved, as its break-glass chat grants
  are dropped (#952). The merged `tags_json` never receives them either.
- `ensureAgentDefaultsCapability`, which writes `agents.defaults` by SQL outside
  `dbUpdateAgent`, runs the same agent rule.
- `runApprovedBreakGlassGrant` refuses an asynchronous body, so the approved
  scope never crosses an `await`.
- Malformed capabilities in a definition are ignored, as the provider ignores
  them; the sinks never throw on them.
- One predicate: the merge grant reassignment uses `slugBreakGlassReasons`.
- The operator is warned on stderr when a terminal write wakes dormant
  break-glass on an agent or activates a contact that holds it.

## The refusal says where the power is (NBA, 01/12/2026)

A blocked contact kept `permission-global-admin` through a grant in another
chat. Agents were refused activating it, and nothing showed where the power
was: three agents and a person tried for about four hours.

- The refusal of a contact change names every origin of the power: a global
  tag (`tag <slug> (global)`) or a grant (`grant <id>: <profile> in
  chat:<id>|chat-tag:<tag>`), with the break-glass each carries. It gives the
  exact revoke of each origin (`ravi permissions deny <profile> --to
  contact:<id> --chat <chat>|--chat-tag <tag>|--force --apply`, also in
  `details.suggestions`). Revoking is a decision for the person responsible for
  that access, never a retry step: the text says to ask first and run the revoke
  only if they want the power removed, and warns when the grant is the last
  contact grant governing its chat (revoking it widens access there; the origin
  carries `widensChatAccess`). The revoke itself is the owner's write (from the
  owner's own turn or the operator terminal; another agent turn is refused,
  `permissions/agent-identity`), and the text says so. Keeping the power is for
  the operator at the host terminal. The free text never carries the owner's name or id; the structured
  `details.refusal` carries `ownerContacts` (ids only), `revokeNeedsDecision` and
  the same `origins` list. What is refused does not change: the reasons are the
  union of the origins, read as before.
- `ravi permissions list --to contact:<id>` with no scope flag lists that
  contact's grants in every scope (global tags, every chat, every chat tag),
  blocked or pending included, with `everyScope: true` and a revoke hint for each
  break-glass grant. Writes (`allow`, `deny`) and an unfiltered `list` still
  require a scope.
- `ravi permissions materialize --subject-type contact` returns `chatGrants`:
  the contact's grants bound to a chat or chat tag, with their capabilities and
  the break-glass each carries. `capabilities` stays the global scope.

## A preview is never refused by break-glass (Console bug 91c4bcf9, 02/12/2026)

An operator's turn asked `ravi agents permissions <agent> full-access` without
`--execute` to review the change. The preview writes nothing, yet it failed with
`FULL_ACCESS_APPROVAL_REQUIRED` and no plan, as if the write had been tried.

- A command with a write brake (dry-run by default) runs the same break-glass
  check its write runs; on the preview the refusal becomes part of the plan,
  never the result. The plan carries `approvalRequired: true` and
  `approvalMode` (flat, typed keys the remote relay keeps): `owner-request`
  when the owner can approve it in their own channel (raising an agent:
  `ravi permissions request full-access --to agent:<id>`; turning on an
  agent's explicit `contactSandbox restricted`: `ravi permissions request contact-sandbox
  --to agent:<id>`), `operator-terminal` when only the host terminal applies it
  today (a break-glass contact merge). The message and `suggestedAction` say who applies
  it and how, not "re-run with --execute". Today: `agents permissions`
  and `contacts merge` (`previewBreakGlassRefusal`, `breakGlassPreviewPlanFields`).
- The write path is unchanged: `--execute` from an agent turn is still refused
  with `FULL_ACCESS_APPROVAL_REQUIRED`, and only break-glass refusals turn into a
  plan. Any other refusal (admin authority, usage) still stops the preview.
- The remote relay, for a `WRITE_REQUIRES_EXECUTE` whose plan has
  `approvalRequired: true`, keeps the plan and replaces the "re-run with
  --execute" copy with "applying this change needs the operator".
- Commands without a write brake (`contacts approve|allow|tag`, `agents set
  <id> defaults`) have no preview to fix; a verified channel approval for them
  is the follow-up design (one approval path for break-glass operations).

## Out of scope

- The approval card of a denial is no longer created: since 04/12/2026 a
  runtime turn without a capability is refused and nobody is asked
  (`permissions/provider-runtime`). Its click handler was removed with the
  rest of that dead code (#1379); a click on a card posted before that change
  is answered that this click made no changes to permissions.
- The terminal is recognized by the absence of an agent identity in the process
  (`getScopeContext().agentId`, which falls back to `RAVI_AGENT_ID`). For an
  agent's Bash this holds because the Bash hook refuses unsetting `RAVI_*`.
- An agent raising its OWN ceiling is not refused by this rule (review N5; it
  needs `agents` mutate authority). Follow-up.
- Break-glass is a fixed list (`admin:system:*`, `execute:executable:*`); a new
  total wildcard must be added to it.
- A caller that already runs arbitrary host commands (`execute:executable:*`)
  can write the database directly. This rule governs the command surface; it
  does not make a full-access agent less than root.

## The owner approves an agent's contact sandbox (02/12/2026)

The contact sandbox is off by default since 02/12/2026 (Luís: "temos que
desativar o sandbox. ele não funciona."): the people who talk to an agent run in
the agent's own sandbox, with its disk, and `contactSandbox: "agent"` is no
longer break-glass of its own (`agentConfigBreakGlassReasons` does not count
it). Only an explicit `contactSandbox: "restricted"` turns the contact sandbox
on, and anyone may set it, since it only narrows. Lifting it gives the contacts
the agent's disk again, so it is turned off by the operator terminal, or by the
owner's approval of that exact change in their own channel. Asking for an agent
whose contacts already run in its own sandbox is refused with
`CONTACT_SANDBOX_ALREADY_HELD` and asks nobody.

- `ravi permissions request contact-sandbox --to agent:<id> --execute` records a plan
  (without `--execute` it only shows the plan and notifies no one)
  `agent-contact-sandbox` (agent, sandbox mode when asked) and offers it only to
  the owner (`installationOwnerContactIds`), checked again at the decision; another admin
  cannot decide it. TTL, single use, cooldown after a rejection and the audit
  event (`intent: contact-sandbox`) are the ones of every grant request.
- The write runs inside an approval scope of kind `agent-contact-sandbox`, a
  typed field set by `runApprovedAgentContactSandboxChange`, never read from the
  approval id: an id that looks like one opens nothing. Only that scope opens the contact-sandbox guard
  (`assertContactSandboxChangeAllowed`); a full-access approval or any other
  approval does not. An agent turn alone is still refused, and told to
  ask the owner.
- If the agent's sandbox mode changed between the request and the approval,
  nothing is applied; if it is already on, nothing is written.

## The owner approves app install and trust (02/12/2026)

`apps trust` and `apps install` are `@CliOnly`: a turn could only be sent to the
operator's terminal, so an owner on WhatsApp was told to SSH into the server
(NBA, 02/12 18:11Z). Installing or trusting an app widens what restricted turns
and agents may run, so it follows the same owner request as raising an agent:

- `apps trust` and `apps install` are no longer `@CliOnly` (direction of
  02/12 18:19Z: nothing in the CLI is refused for being CLI-only). From a turn,
  `ravi apps trust <id>` and `ravi apps install --from <absolute folder>
  [--allow <agents>] [--trust]` build plans `app-trust` and `app-install` in
  the grant-request core and return `pending`; from the operator's terminal
  they apply directly. Both need the owner
  (`installationOwnerContactIds`). The plan pins what the owner reads: manifest path and
  SHA-256 (and what was trusted before); folder tree hash, version, the version
  it replaces, the grants added and dropped, the agents that will see it, and
  whether it is trusted.
- Both adapters render the plan from one core description (`describe-app.ts`):
  the core does not know the channel.
- Applying re-reads the disk; any difference from the plan applies nothing and
  records the reason on the request (`request-status` shows it).
- Request identity is a key per profile and every pinned field
  (`planExactKey`); the cooldown after a "no" is per app (`planTargetKey`), so a
  refused trust cannot be asked again through `install --trust`.
- `apps allow` (`app-allow`), official-index install and `update`
  (`app-install`, `origin: official`) and `rollback` (`app-install`, `origin:
  rollback`) go through the same owner request (spec apps/store).
- Operator commands a turn asks to run use one generic plan, `owner-command`
  (`command`, `target`, `pins`). The core does not know the command: the
  module that owns it registers a definition (`owner-commands.ts`) that
  describes it to the owner, says whether it is already in place, and applies
  it after re-checking every pin. A plan for a command with no definition in
  the runtime fails closed. The cooldown after a "no" is per command and
  target. Registered: `bridge.init`, `bridge.enroll`, `bridge.revoke` (spec
  runtime/human-bridge), `apps.index.sign` (spec apps/store) and `db.prune`.
- A definition whose work is asynchronous returns a promise from `apply`. The
  approval is recorded at once with no outcome; the adapters say the work
  started (the definition's `running` text), and the outcome (`applied`, or
  `failed` with its cause) is recorded when the promise settles.
- The request's `reason` is also a state field for background work: while it
  runs it reads `running in process <pid> (started <iso>) since <iso>`; when it
  settles it becomes the failure cause, a note about a success (for example
  rows left for another prune), or empty. Every sweep and status read marks
  `failed` ("interrupted; run it again") an approved request whose process is
  gone, or whose pid now belongs to a process that started at another time (a
  reused pid), so a restart never leaves it waiting forever. Readers MUST NOT
  treat a `running in process …` reason as a failure.
- `db prune` from a turn is an owner request: the card shows the rows a dry
  run counts per table when asked, and that it cannot be undone; the approval
  deletes what is past retention at that moment, in batches that yield to the
  daemon, then runs the WAL checkpoint and VACUUM the request named. The plan
  pins a ceiling (twice the rows shown plus 1000): if more rows are past
  retention at approval, nothing is deleted and the request must be asked
  again. The deletes themselves stop at the ceiling (rows that expire while it
  runs); the outcome then says how many rows remain for another prune. One prune runs at a time per process; a second approval while one runs
  is recorded `failed` with the reason. `db prune
  --dry-run` from a turn only counts and asks nobody.
- Not covered here (follow-ups, design in the PR): ending `CLI_ONLY_COMMAND`
  for every other command.
