---
id: permissions/profiles
title: "Permission Profiles"
kind: capability
domain: permissions
capability: profiles
capabilities:
  - provider-runtime
  - roles
  - agent-identity
  - capability-materialization
  - tag-policy
tags:
  - permissions
  - profiles
  - roles
  - delegation
  - least-privilege
applies_to:
  - src/permissions/provider-runtime.ts
  - src/permissions/delegation.ts
  - src/permissions/capability-context.ts
  - src/runtime/runtime-request-context.ts
  - src/runtime/context-registry.ts
  - src/omni/consumer.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Permission Profiles

## Intent

Permission profiles are reusable authority bundles.

The product word MAY be "profile" or "permission group". In the active runtime
model, recurring operational authority SHOULD attach to the agent identity by
updating provider-owned executor agent runtime capabilities. A role/profile
grants capabilities to no one by itself. A principal receives those
capabilities only through explicit provider materialization.

Tags MAY be used to manage profile membership at scale, but only through
explicit permission policy materialization. A tag such as
`policy.profile.trusted-dev` MUST materialize `member role:trusted-dev` before
it has any authorization effect.

Profiles are also the primary operator UX for recurring authorization. Agents
SHOULD ask for a named profile/tag instead of emitting long lists of raw
capabilities. Capability lists are diagnostic evidence or bootstrap material
for creating a new profile, not the normal approval interface.

## Invariants

- Profiles MUST be fail-closed allow lists.
- Profiles MUST be represented in provider-owned policy state or in a runtime
  capability context derived from provider decisions.
- A profile MUST NOT grant authority unless a concrete principal or surface is
  linked to it by an explicit relation.
- Profile expansion MUST preserve provenance for every materialized
  capability.
- Profile expansion MUST be implemented consistently for direct permission
  checks and runtime context materialization. A `can()` check and an equivalent
  turn-scoped capability context MUST not disagree about role-derived
  authority.
- Profile grants SHOULD be temporary by default unless marked permanent.
- Revoked or expired profile grants and memberships MUST stop authorizing.
- Profile expansion MUST happen before turn-scoped capability materialization.
- A profile assignment to a contact MUST be scoped to a chat or chat tag by
  default. Global contact assignment (a contact permission tag) requires an
  explicit `--force`. Contact profiles only narrow the agent identity in
  governed chats (`permissions/user-overlay`).
- A profile assignment to a chat/surface is compartment policy or constraint;
  a missing chat profile MUST NOT zero agent identity authority.
- Agent runtime profile `chat-only` is a zero-authority reception ceiling.
  It MUST persist as `{ profile: "chat-only" }`. `none`/`clear`/`off` MUST
  remain the bootstrap-floor reset and MUST NOT be redefined as zero-authority.

## Canonical Relations

Examples:

```text
role:trusted-dev use tool:Bash
role:trusted-dev execute executable:git
role:trusted-dev execute group:sessions
role:trusted-dev use app:apps
role:trusted-dev use app:khal-tasks
role:trusted-dev execute app:khal-tasks

contact:<contact-id> member role:trusted-dev
agent:<agent-id> member role:trusted-dev
automation:cron:<job-id> member role:daily-ops
chat:<chat-id> constrain role:public-chat
session:<session-id> constrain role:project-room
```

Semantics:

- `role:<id> <relation> <object-type>:<object-id>` defines capabilities in
  the profile.
- `<principal> member role:<id>` assigns that profile to an actor-like
  principal.
- `<surface> constrain role:<id>` restricts what can happen on that surface.
- Surface constraints MUST NOT create authority absent from actor and executor
  ceilings.
- `constrain` is a first-class relation for surface-to-role constraints. The
  permissions CLI and relation validator MUST accept it before any
  tag-managed surface profile tests are considered implemented.

## Materialization

When building an agent identity runtime context, Ravi MUST:

1. Resolve the actor principal, executor agent, and surface principal.
2. Resolve the compartment (`chat`, `dm`, `automation`, or `workspace`).
3. Resolve executor agent capabilities from provider-owned runtime config.
4. Project those capabilities into
   `agent_identity:<agent-id>:<compartment-type>:<compartment-id>`.
5. Intersect with observer capabilities when present. (Turn approval
   capabilities are no longer created since 04/12/2026; a context approved
   before keeps its own until it expires.)
6. Persist effective capabilities and provenance into the context.

Materialized capabilities MUST include source metadata such as:

- provider id/source;
- profile id;
- compartment id;
- executor agent source;
- reason/issuer when available.

## App Profiles

Apps MAY be exposed through provider-owned capabilities or profiles.

Preferred app profile pattern:

```text
role:ops-apps use app:apps
role:ops-apps use app:khal-tasks
role:ops-apps execute app:khal-tasks
  agent:<agent-id> member role:ops-apps
```

Rules:

- App manifest permissions are requirements, not profile grants.
- `use app:<id>` is required for discovery and non-mutating operations.
- `execute app:<id>` is required for mutating operations.
- A profile that allows mutating app operation SHOULD also include
  `use app:<id>` so the app is discoverable and inspectable.

## Tag-Managed Profiles

For human-scale management, policy tags SHOULD describe reusable profiles, but
the production default is to apply recurring tool authority to the agent
identity/executor agent. Contacts receive profiles through chat-scoped grants
(`permission_contact_chat_grants`) that reference the profile by slug; a global
contact permission tag is the `--force` path.

Example:

```text
tag contact:<contact-id> policy.profile.trusted-dev
policy:trusted-dev-contact-profile materializes:
  contact:<contact-id> member role:trusted-dev

role:trusted-dev use tool:Bash
role:trusted-dev execute executable:git
```

Rules:

- Tag-managed membership MUST be materialized by the tag/contact-policy
  provider, not by a shared grants table.
- Removing the tag and reconciling the policy MUST remove only membership
  owned by that policy source, not explicit agent runtime capabilities.
- Tag-managed membership MUST compute the target role closure before
  materialization. Membership into roles containing forbidden or undeclared
  sensitive capabilities MUST fail validation or require explicit break-glass
  approval with short TTL.
- Explain output MUST show the tag, policy rule, membership relation, and role
  grants that expanded from it.

## Agent Request UX

When a missing capability is recurring, the recommended request shape is:

```text
subject: <principal>
scope: <optional session/chat/app/resource>
profile/tag: <provider-owned profile id>
reason: <why this workflow needs it>
ttl: <temporary by default, permanent only when explicit>
```

Rules:

- Agents MUST treat the authorization guidance envelope as the canonical
  contract. Free-form CLI error text is for humans; JSON guidance is for
  agents.
- Agents MUST NOT ask for `full-access` unless explicitly told to request
  break-glass.
- Agents SHOULD run `ravi permissions materialize` before asking for new
  authority, so the request cites current state instead of guessing.
- Agents SHOULD prefer existing permission-scoped tags/profiles over creating
  ad-hoc capability lists.
- Approval/audit output MUST show the concrete capability diff behind the
  profile/tag when available.
- If the envelope names a provider-owned permission tag, agents SHOULD request
  that tag by slug. If no tag/profile matches, agents MAY propose the raw
  canonical capability as bootstrap material for a new narrow profile/tag.
- There is no one-off runtime approval: a turn without the capability is
  refused (see `permissions/provider-runtime`). The refusal MUST point to the
  recurring grant (`ravi permissions resolve <denial-id>`), never imply that
  someone may approve it in the chat.

### Known security debt: no proof of origin on `ravi.inbound.interaction` / `ravi.inbound.reply`

Grant-request answers arrive on NATS events (`ravi.inbound.interaction` from
Slack, `ravi.inbound.reply` from WhatsApp). The core trusts the verified sender
those events carry, but the bus itself has no proof of origin: the local NATS is
unauthenticated, so any local process able to publish could forge an event with
an admin's sender id. What contains this today:

- an answer counts only from a contact the request was offered to, through the
  prompt recorded for that same contact (`deliveredTo`);
- the grantee and agents can never decide;
- the request is single-use, expires in 10 minutes, and the executor must
  already hold admin.

Not closed: a local publisher that knows an offered admin's sender id and a
live request id can still answer in their place. Fix direction (no PR yet):
authenticate NATS publishers, or have the channel runners sign the events they
emit and verify the signature in the core.

## Operator Workflow UX

The default operator path for recurring authorization is:

```bash
ravi permissions resolve <denial-id>
ravi permissions resolve <denial-id> --apply
```

For agent-identity denials, `resolve` MUST infer `agent:<executorAgentId>`.

When no denial id exists, the default path is:

```bash
ravi permissions allow <profile> \
  --to agent:<executor-agent-id> \
  --capabilities <permission>:<objectType>:<objectId>

ravi permissions allow <profile> ... --apply
```

Semantics:

- `allow` and `resolve` MUST dry-run by default.
- `--apply` MUST be explicit for every provider-owned mutation.
- `allow` and `deny` MUST share profile resolution. Built-in `bootstrap`,
  `chat-only`, `explicit-only`, and `full-access` MUST resolve before a
  `permission-*` tag definition exists, with or without that prefix.
- Built-in expansion MUST reuse the executor runtime materializers, never a
  second hand-maintained capability list. `bootstrap` includes the runtime
  birth floor; `full-access` includes the explicit admin/execute/use ceiling.
  `chat-only` expands to zero even when explicit leftovers exist;
  `explicit-only` has no floor and keeps only explicit capabilities.
- Reducing a shared profile definition MUST revoke all live authority snapshots
  derived from that profile, across contacts and chat, chat-tag and global scopes,
  together with their descendants and borrowed actor projections. Profile writes
  and revocation MUST commit atomically; failure rolls back both. Dry-run,
  label-only changes and additive capability updates MUST NOT revoke snapshots.
  The shared provider-owned upsert is this boundary; narrowing only the command's
  selected contact/scope leaves other holders' old authority live.
  Historical roots and projections MUST remain usable for tracing authority to
  still-live children after a non-cascading turn rotation. Profile identifiers
  containing colons MUST be compared in full, never by an ambiguous source suffix.
  Relays narrowed by those snapshots are dependents too, including chained relays.
  Historical callers MUST record profile authority withdrawal separately from
  ordinary turn rotation, so queued relays cannot revive withdrawn authority.
- A known zero-capability profile MUST remain grantable. A scoped empty grant
  governs the chat and grants no authority; it MUST NOT be mistaken for an
  unknown profile. Other covering grants remain additive.
- Dry-run MUST show the expanded capabilities without creating a profile or
  grant. For profiles eligible for apply, it persists a provider-owned profile
  definition and the scoped grant so `permissions list --chat` and contact
  materialization agree.
- `allow`/`resolve` for unknown/empty custom profiles without bootstrap capabilities MUST fail with
  actual built-in/stored profile choices and runnable inspection commands
  (`ravi skills show permissions`, `ravi tags list --kind system --source permissions --json`).
  Structured `acceptedValues` MUST include all stored permission profiles,
  including those beyond the first database page; inline copy remains bounded.
- `deny` MUST still revoke a stored grant when its definition is missing or
  empty; it MUST NOT require granting authority in order to remove authority.
- `full-access` remains break-glass: explicit operator approval is required
  before `--apply`; profile resolution MUST NOT waive command authorization
  or change the default profile.
- `allow`/`resolve --profile full-access` MUST reject `--apply` with
  `FULL_ACCESS_APPROVAL_REQUIRED` (exit 3) until this path consumes verified
  operator approval. Command authority, a caller-supplied flag and a hint are
  not proof of approval. Rejection MUST precede profile, contact grant and
  executor-ceiling writes. Dry-run expansion and revocation remain available;
  preview MUST NOT advertise an apply command that will always be rejected.
- `permissions request full-access --to contact:<id> --chat <chat> --agent <id> --execute`
  is the path that consumes operator approval, and it belongs to the core: it
  works from any turn (Slack, WhatsApp, terminal) and knows no channel. Without
  `--execute` it only plans (exit 3, nobody is asked). It MUST NOT write a grant
  itself. It records a grant request (`permission_grant_requests`) holding the
  exact plan (profile, contact, chat, executor), the requester as provenance,
  the grantors it was offered to and a short expiry (10 minutes), then returns
  right away with the request id; `permissions request-status <id>` reads it back
  and reports `applied` only when the grant is found in place. An identical open
  request is reused, not asked again. It supports one contact and one chat, never
  global or chat-tag.
- The only grantor is the installation owner: a contact tagged
  `permission-owner`, `allowed`, that holds `admin:system:*`, whatever the plan.
  Another admin is never offered a request (owner decision, 04/12/2026: no
  authorization reaches another person; on 24/11 a request for the owner's own
  access went to a global admin by Slack and WhatsApp DM). Each channel
  contributes only an adapter (`GrantApprovalChannelAdapter`): which owners it
  can reach and how to ask them, in private. The request goes to the owner on
  every channel that reaches them. With no adapter, no eligible grantor or no delivery
  it MUST fail closed (`FULL_ACCESS_APPROVAL_UNAVAILABLE`,
  `FULL_ACCESS_APPROVER_UNAVAILABLE`, `FULL_ACCESS_APPROVER_UNREACHABLE`, exit 3)
  and leave nothing pending. The grantee is never a candidate, and a request
  for an owner's own access asks nobody, even when the installation has another
  owner; a request opened before its grantee became an owner is decided by
  nobody. The refusal names its cause and its next step: no owner (the operator
  runs `ravi owner claim` on the host), the owner is the grantee (no chat
  approval exists), no connected channel reaches an owner (link a direct chat of
  the owner), or no delivery was confirmed (the transport's cause is kept and
  the request is closed).
- An open identical request is reused only while a prompt that went out, or
  one still going out in this process, is with someone who can still decide
  it; otherwise it is closed (`failed`) and the plan is offered again. A prompt
  still going out only to people who can no longer decide does not keep it.
  Once a request is closed, its remaining prompts are not sent.
- A grant request leaves `pending` once, by compare-and-set in the store:
  `approved` or `rejected` (a decision), `expired` (its window ended) or
  `failed` (closed). Before every prompt the request is expired if its window
  ended and must still be pending. The call that sent it answers with the state
  stored after its prompts went out: a decision as decided, whoever is owner by
  then; `pending` only by the reuse rule above (otherwise the request is closed
  there); a closed request by its replacement when that one holds by the same
  rule, or by `FULL_ACCESS_REQUEST_CLOSED` (`APP_REQUEST_CLOSED`,
  `OWNER_REQUEST_CLOSED`, exit 3) naming the stored state and its cause. A call
  never answers `pending` for a request that is no longer pending.
- A request for a contact whose own turns in that chat already hold full access
  MUST be refused before anyone is asked (`FULL_ACCESS_ALREADY_HELD`, exit 3),
  even with an identical request open, which is closed (`failed`) so its prompts
  can no longer write a grant: the grant would change nothing. It reads
  what a turn of theirs gets: in a chat with no grants, their own capabilities
  (an admin tag keeps break-glass); in a governed chat, their overlay. The
  executor is not an input: the grant only adds to the contact's side of
  `executor ∩ contact`. "Nothing to add" is about capabilities: in a governed
  chat their turn stays narrowed to those grants and automation from it
  (triggers, followups, hooks, signals, tasks) stays refused, while a cron job
  bound to that chat is allowed (see `agent-identity`); the refusal's advice says
  so, along with the held relay. Only a real request closes an open identical one,
  and only then does the message say so; the plan writes nothing. On 24/11 a
  relayed turn refused automation with a message about "a contact's chat
  permissions", the main session asked full access for the operator, who already
  held it, and the card went to the only other admin.
- The decision has one path in the core, whatever the channel: an adapter hands
  over a *verified actor* (the platform's own sender id, never message text) and
  the core runs the same `actorCanGrantRequestedPermission` gate. The answer is
  accepted only from a contact the request was offered to, who is still the
  installation owner (another admin is `not_grantor`), and who is not the grantee. A request that is applied, rejected, failed or
  expired MUST NOT be decided again, and the claim is a single atomic write.
  Agents are never grantors, so an agent cannot approve its own request; the human
  whose message drove the turn may approve only if they are the installation owner.
- The operator never needs a terminal to widen an agent (Luis, 02/12/2026:
  "eu nem deveria ter que executar algo no terminal em nenhum caso"). An executor
  named by `--agent` that does not hold admin on its own is raised in the SAME
  request (`raiseExecutorCeiling`): the plan and every prompt say the executor gets
  admin in every chat it serves, and only the owner (a contact tagged
  `permission-owner` that holds admin) is asked. Approving writes the contact grant
  and `admin:system:*` on the executor's ceiling, in one approved scope. A chat-only
  executor drops every capability at runtime, so a ceiling capability would do
  nothing: that request still fails with `FULL_ACCESS_EXECUTOR_CEILING`, and its
  advice is the agent request below, not a terminal command.
- `ravi permissions request full-access --to agent:<id> [--execute]` asks the owner
  to raise that agent's own runtime profile to full-access (`agent-full-access`
  plan; `--chat` is refused: the profile reaches every chat). Only the owner is
  asked and may decide; another admin is `not_grantor`. The plan pins the profile
  the agent had when asked (`beforeProfile`): if it changed before the approval,
  nothing is applied and the request ends `failed`. Applying runs inside
  `runApprovedBreakGlassGrant`, revokes the agent's live runtime contexts before
  and after the write (as `agents permissions` does), single use, 10 min window,
  audited with the approver. No owner reachable: nobody is asked
  (`FULL_ACCESS_APPROVER_UNAVAILABLE`). The refusal of `agents permissions <other>
  full-access` from an agent turn names this request as the next step.
- After an approver rejects a request, the same target (the agent, or the
  contact in the chat) cannot be asked again for 30 minutes
  (`FULL_ACCESS_REQUEST_RECENTLY_REJECTED`, nobody is asked): a "no" is not an
  invitation to insist, and the owner is not sent a prompt every window. Another
  target is not held by it. Owners are contacts with the tag AND status
  `allowed` (a blocked or pending owner is offered nothing), checked again at
  decision time. `request-status` reads back everything the plan wrote: for a
  plan that raised the executor, `applied` also needs the executor's ceiling to
  still hold admin. The revert hint of an agent request names the profile the
  agent had; the raise keeps the stored capabilities, so running it restores the
  config.
- Prompts built from stored names MUST reduce contact names and chat titles to
  plain text (no markup characters), cap them, and show the stable ids
  (`contact:<id>`, `chat:<id>`). A remote `allow`/`resolve` blocked with
  `FULL_ACCESS_APPROVAL_REQUIRED` MUST name `permissions request` through fixed
  copy keyed by operation and code, never by forwarding server text.
- Core features are never tied to a channel (Luis, 23/11): permissions,
  approvals, identity and requests live in the core without a channel name or
  rule in it (guarded by a test over `src/permissions/grant-requests`); channels
  enter only as delivery adapters and as verified senders. Slack and WhatsApp are
  adapters (`src/channels/slack/grant-request-adapter.ts`: private card, click
  handled by the core; `src/channels/whatsapp/grant-request-adapter.ts`: a message
  to the grantor's WhatsApp DM, answered by quote-replying `aprovo` or `nego`). A
  channel with no adapter fails closed with a clear error; the core contract does
  not change when one is added. A Slack card whose body is longer than one
  section (3,000 characters, past which Slack refuses the whole card) goes out
  in consecutive sections, a long line cut after the comma or semicolon between
  two of its items, nothing dropped; a card needing more blocks than Slack
  allows (50) is not sent. A WhatsApp request is always one message, since the
  answer quotes it.
- A WhatsApp answer is a quote-reply to the message the adapter sent. Who answered
  is the platform's sender id of the reply event, resolved to a contact by the same
  gate as any channel; the words only choose approve or reject, and only a whole
  word counts (`nao aprovo` or `sou o Luis, aprovo` is not an answer). The adapter
  can only ask contacts it has a WhatsApp DM with, on an enabled instance, never
  in a group. The inbound consumer announces a quote-reply (`ravi.inbound.reply`)
  as soon as the sender is known and the message is live and not a redelivery,
  before any route, mode or DM policy, so an answer in a DM with no route, a
  sentinel DM or a closed DM is still an answer; the event carries the raw sender
  jid, the instance and the account, and the adapter hands the gate the bare id
  plus its `lid:` alias so the exact identity is tried first. A stranger or a non-admin is told nothing; an approver is told when a
  request expired or was already decided.
- The grantor gate (`src/approval/grantor.ts`) is channel-free: a channel registers
  how its verified sender becomes a contact (`registerGrantorIdentityResolver`);
  without one the generic platform-identity lookup is used. Slack's workspace and
  alias rules and its card-recipient lookups live in `src/channels/slack/grantors.ts`.
- `allow --apply` judges a profile by the power it confers, not by its name:
  any profile whose capabilities include `admin:system:*` or
  `execute:executable:*`, or that is an admin profile by name, is refused for
  every caller (spec `permissions/break-glass`). Governing a chat needs no
  power: the owner grants themself `chat-only` there.
- Applying a profile to `agent:<id>` MUST ensure the executor-agent runtime
  config contains the concrete capabilities, without replacing existing
  explicit capabilities.
- Applying a profile to `contact:<id>` MUST name a scope: `--chat
  <chat-id|current>` or `--chat-tag <tag>` stores a chat-scoped grant; `--force`
  attaches the global contact permission tag. Without a scope the command MUST
  refuse with `CHAT_SCOPE_REQUIRED`. Contact grants narrow the agent identity;
  pass `--agent <id>` so the executor ceiling includes the profile.
- `ravi permissions deny` and `ravi permissions list` MUST accept the same
  scope flags and report the same structured `confirmation`.
- Existing provider-owned permission tags MUST be reused when their capability
  set matches the denied capability.
- Non-permission tags MUST NOT be mutated by permission workflow commands.
- Surface/chat constraints require their own materializer. Until such a
  provider exists, the workflow command MUST not pretend that attaching a tag to
  a chat grants authority. A chat tag used with `--chat-tag` only selects which
  chats a contact grant covers; it grants nothing by itself.

## Relationship To Tool Groups

`toolgroup:<name>` is not a generic permission group.

Tool groups are a shorthand object family used only when checking
`use tool:<tool-name>`. Permission profiles are subject-like bundles that can
grant tools, executables, CLI groups, apps, sessions, contacts, and future
objects.

## Acceptance Criteria

- A profile with app grants does not expose the app until a principal is a
  member of that profile.
- Removing a profile membership removes the materialized capabilities from the
  next runtime context.
- An expired profile grant is omitted from materialization.
- A chat constraint profile can reduce an owner's authority in that chat.
- Denial/audit output can identify whether a capability came from a direct
  grant or a profile.
- A contact profile granted in one chat does not materialize in another chat
  unless a chat-tag or `--force` grant covers it.
