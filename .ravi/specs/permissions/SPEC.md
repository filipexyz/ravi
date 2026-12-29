---
id: permissions
title: "Permissions"
kind: domain
domain: permissions
capabilities:
  - provider-runtime
  - cli-command-access
  - delegation
  - resource-visibility
  - profiles
  - tag-policy
  - user-overlay
  - runtime-context
  - operator-control
  - least-privilege
  - explain
  - production-readiness
  - enterprise
tags:
  - permissions
  - provider-runtime
  - runtime
  - security
applies_to:
  - src/permissions
  - src/runtime
  - src/tags
  - src/tag-rules
  - src/contacts.ts
  - src/omni/consumer.ts
  - src/router/router-db.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Permissions

## Intent

Ravi permissions define who can cause Ravi to read, execute, mutate, deliver, or
disclose state.

The Permission Provider Runtime is the only authorization surface for Ravi
core. Ravi core MUST NOT embed a native permission graph as policy.

## Active Chain

Authorization providers:

- `operator-control`
- `context-capabilities`

Capability materializers:

- `runtime-bootstrap`
- `agent-default-capabilities`
- `agent-identity-permissions`
- `contact-policy-permissions`

The command surface for permissions has two layers:

Inspection:

```bash
ravi permissions status
ravi permissions check --permission <perm> --object-type <type> --object-id <id>
ravi permissions materialize --subject-type <type> --subject-id <id>
```

Provider-owned orchestration:

```bash
ravi permissions allow <profile> --to agent:<agent-id> --capabilities <perm>:<type>:<id>
ravi permissions allow <profile> --to contact:<id> --chat <chat-id> --agent <agent-id> --capabilities <perm>:<type>:<id>
ravi permissions deny <profile> --to contact:<id> --chat <chat-id>
ravi permissions list --to contact:<id> --chat <chat-id>
ravi permissions resolve <denial-id>
```

`ravi permissions allow`, `deny`, `list`, and `resolve` MUST NOT write to a
native permission graph. They are orchestration commands that mutate only the
provider-owned surfaces already used by materializers:

- permission-scoped tags: `kind=system`, `source=permissions`;
- `agent.defaults.runtimePermissions` consumed by
  `agent-default-capabilities` and projected into
  `agent-identity-permissions`;
- chat-scoped contact grants (`permission_contact_chat_grants`) consumed by
  `contact-policy-permissions` for the chat-scoped user overlay
  (`permissions/user-overlay`);
- global contact permission tags consumed by `contact-policy-permissions`,
  reachable from the CLI only with `--force`.

`allow`, `deny`, and `resolve` MUST dry-run by default and require `--apply` to
persist changes. `list` is read-only. Direct agent-only authority mutation MAY
still use `ravi agents permissions`, but operator and agent guidance SHOULD
prefer `ravi permissions allow/resolve` for recurring user/workflow access
because it updates the agent identity in one explainable plan.

Contact targets MUST carry a chat scope: `--chat <chat-id|current>`,
`--chat-tag <tag>`, or the explicit global `--force`. Without one, `allow`,
`deny`, and `list` MUST refuse with `CHAT_SCOPE_REQUIRED`. Their JSON output
MUST include a structured `confirmation` (subject, scope, profile,
capabilities, `global`, `force`) so the caller can verify it did not go global
by accident. See `permissions/user-overlay`.

`operator-control` is the explicit operator authorization provider for local
management actions. It MUST NOT be used as agent tool authority and MUST NOT
materialize agent capabilities. The current CLI compatibility flag
`--local-operator` MAY continue to request this path, but provider ids,
diagnostics, doctor checks, and specs MUST name the provider `operator-control`.

## Agent-Facing Authorization UX

Agents MUST be guided toward explainable least-privilege requests.

- Permission denials MUST expose the canonical missing capability in
  `<permission>:<objectType>:<objectId>` form.
- Permission denials, approval prompts, and CLI JSON outputs SHOULD use the
  shared authorization guidance envelope instead of hand-written local hints.
  The envelope MUST include:
  - `canonicalCapability`;
  - subject when known;
  - scope (`current-context`, `recurring`, or `diagnostic`);
  - inspection command(s);
  - preferred provider-owned profile/tag path;
  - raw capability fallback;
  - break-glass warning;
  - request shape for agents to ask operators.
- Denial output, audit payloads, and CLI hints SHOULD recommend a
  provider-owned permission profile/tag before suggesting raw capability
  grants.
- When an existing provider-owned permission tag matches the missing
  capability, the guidance SHOULD name that tag explicitly.
- Raw capability grants are acceptable only when no profile exists yet, or when
  an operator is intentionally creating a new narrow profile.
- `full-access` MUST be described as break-glass in prompts, CLI hints, specs,
  and skills. It MUST NOT appear as the normal next step after creating an
  agent or diagnosing a denial.
- Recurring access MUST be modeled as a provider-owned profile/tag, granted
  ahead of time.
- A runtime turn that lacks a capability (`authorizeRuntimeContext`, outside a
  Console bridge turn) MUST be refused at once and MUST NOT ask anyone: no prompt in a group, a direct chat,
  a Slack channel or thread, and nothing to the owner (owner decision,
  04/12/2026: "essas autorizações não podem mais chegar. ou passa, ou falha").
  The ordinary refusal names the missing capability and, when a denial was
  recorded, its id (`ravi permissions resolve <id>`; a context without an
  identifiable subject records none); an actor that resolves to no contact is
  refused earlier with its own reason (link the identity). The rule reads no
  channel name. A Console bridge turn keeps its own path (`bridge`).
  Leaving plan or spec mode is asked of the verified installation owner alone, in the
  owner's own private chat (on Slack, a card only the owner sees, in their DM or ephemeral in the channel; even when the owner spoke in a group), and every other turn is
  refused with a code and nothing posted; a job with no chat and no person behind it passes,
  audited (D-005);
  `ravi permissions request` and a write after a turn read unapproved Knowledge content
  still ask for approval and change in later PRs.
- Agents asking for authorization MUST include: the missing canonical
  capability, the blocking branch when known, the profile/tag they recommend,
  the command used for inspection, and whether the fallback is break-glass.
- Agents MUST ask in product terms first:
  "I need profile/tag X for workflow Y in scope Z." Raw capability strings are
  supporting evidence, not the main request body.
- Agents SHOULD use `ravi permissions resolve <denial-id>` when a denial id is
  available. The resolve command MUST infer the missing capability from the
  recorded denial and produce the least-privilege provider-owned plan. Applying
  a plan that writes a contact's authority or an agent's ceiling is the owner's
  write (their own turn or the operator terminal); from another agent turn it
  is refused with `FULL_ACCESS_APPROVAL_REQUIRED` (`permissions/agent-identity`),
  except a turn held below the agent, which is refused earlier with
  `PERMISSION_DENIED`. The tests drive `allow --apply`
  (`src/cli/commands/permissions.test.ts`, "refuses ${capabilities} to a
  contact from an agent turn, before any write" and "refuses any grant written
  from a person's turn held below the agent, even one with the admin
  shortcut"); `resolve` applies through the same plan
  (`src/cli/commands/permissions.ts`, read, not a separate test).
- Agents SHOULD use `ravi permissions allow <profile> --to <subject> --agent
  <agent-id>` for recurring access instead of emitting long raw command lists.
  Raw capabilities belong in `--capabilities` as profile bootstrap evidence.
  The same owner rule applies to `--apply`.
- CLI hints MUST present `ravi permissions allow/resolve` before lower-level
  `ravi agents permissions` or tag mutation commands.
- When granting a user/contact, agents MUST scope the grant to the chat where
  it was asked for (`--chat current` inside a chat turn). Before using
  `--force` (global), agents MUST ask the human whether the grant is meant for
  this chat/group only. After `allow`/`deny`, agents SHOULD check
  `confirmation.scopes`, `confirmation.global`, and `confirmation.force`.

## Invariants

- Ravi MUST fail closed when the effective principal, action, object, or context
  cannot be resolved.
- Permission checks MUST use canonical Ravi subjects and objects, not raw
  provider ids, display names, phone numbers, or chat titles.
- Contacts, agents, chats, sessions, automations, observers, roles, and system
  actors are distinct principals.
- External shared-surface execution MUST be authorized by
  `agent_identity:<agent>:<compartment>` and any explicit turn caps. The
  actor/contact is required provenance and invocation context, not a default
  tool-authority branch.
- In a chat governed by chat-scoped contact grants, the contact becomes an
  additional branch: `agent_identity ∩ contact_chat_caps ∩ turn_caps`. The
  contact MUST NOT exceed the executor agent ceiling. Rules live in
  `permissions/user-overlay`.
- Unknown or unresolved external actors MUST fail closed and receive no
  materialized agent identity capabilities.
- Groups/chats/threads select the agent identity compartment by default. A
  surface with no provider-owned policy MUST NOT zero the agent identity.
  Threads inherit their container chat's contact grants.
- User/contact-level checks are implemented only as the chat-scoped user
  overlay on top of agent identity. They MUST NOT replace the agent identity
  model.
- Contact grants MUST be chat-scoped (chat or chat tag) by default. Global
  contact grants require an explicit `--force`.
- `contact_policies` status controls intake/reply eligibility. It MUST NOT be
  treated as tool, executable, CLI, session, contact, app, or gateway authority.
- Tags are selectors and metadata. Tags MUST NOT grant authority unless a
  configured provider explicitly consumes the permission-scoped tag.
- Runtime contexts MUST carry structured authority provenance for audit and
  denial diagnosis.
- Runtime providers MUST request authorization through the Permission Provider
  Runtime and MUST NOT read unrelated provider storage directly.
- `ravi agents permissions <id> none` (aliases `clear`/`off`) MUST clear the
  overlay and restore the `runtime-bootstrap:agent` floor. It MUST NOT mean
  zero-authority. `chat-only` is the first-class reception profile: persist
  `{ profile: "chat-only" }`, suppress bootstrap injection for that agent and
  derived `agent_identity`, and host-deny tools on every runtime. Birth of
  normal agents/daemon/main/automation stays bootstrap.
- Discovery is disclosure. List, show, search, check, autocomplete, alias
  resolution, SDK discovery, and UI picker surfaces MUST filter to resources
  visible to the effective context.

## Subject Types

- `agent`: Ravi agent identity and maximum technical authority.
- `agent_identity`: effective Ravi agent identity scoped to a compartment such
  as `chat:<id>`, `dm:<id>`, `automation:<id>`, or `workspace:<id>`.
- `contact`: canonical human or organization from `chat.db.contacts`.
- `platform_identity`: channel-specific identity linked to a contact or agent.
- `chat`: canonical communication surface from `ravi.db.chats`.
- `session`: runtime session.
- `role`: reusable authority bundle.
- `automation`: cron, trigger, observer, workflow, or daemon-originated actor.
- `system`: break-glass or platform-owned actor.

## Resource Visibility

Resources MUST be isolated by default.

Canonical visibility capabilities:

- `view agent:<id>` for agent discovery beyond self.
- `access session:<id>` for session read/trace/list visibility beyond own
  session.
- `modify session:<id>` for session mutation beyond own session.
- `use app:<id>` for app discovery, manifest inspection, checks, help, and
  non-mutating app operations.
- `execute app:<id>` for mutating app operations.
- Contact reads require explicit contact-read capabilities or contact-policy
  provider output.

Direct local CLI execution without a resolved principal MAY remain an explicit
operator-control path requested by compatibility metadata such as
`localOperator=true`. Runtime execution with an agent context MUST NOT use
local discovery as an authorization bypass.

## Agent Visibility Migration

- DB initialization MUST ensure the default agent materializes `view agent:*`
  from provider-owned config.
- `agents create` under a runtime creator MUST persist
  `view agent:<created-agent-id>` for that creator through provider-owned
  config.
- WhatsApp group creation with `--create-agent` MUST apply the same creator
  visibility rule.
- The migration MUST be idempotent.
- `doctor --domain permissions` MUST detect when the default operator agent
  cannot view registered agents.

## Agent Identity

For an external resolved turn:

```text
effective_caps =
  agent_identity_caps
  INTERSECT contact_chat_caps_when_chat_is_governed
  INTERSECT turn_caps_when_present
```

Rules:

- The default authority mode is `agent-identity`.
- `agent_identity` capabilities are materialized from the executor agent's
  provider-owned runtime config and runtime bootstrap.
- `actorPrincipal` and `surfacePrincipal` MUST be present in metadata when
  resolved. Outside governed chats their materialized capability counts are
  audit snapshots and do not gate tool authority.
- A chat is governed when at least one chat or chat-tag contact grant covers
  it. Then `actorAuthorizationMode=user-overlay` and the contact's chat
  capabilities gate the turn (`permissions/user-overlay`), unless the
  contact's own power (global permission tags) holds full access: the overlay
  is then lifted and the turn keeps the agent-identity result.
- `ravi permissions resolve <denial-id>` for an agent-identity denial MUST
  target `agent:<executorAgentId>`. For a `user-overlay` denial it MUST plan a
  chat-scoped grant for `contact:<actorId>` in the denied chat, plus the agent
  ceiling.

## Retired Delegation

The previous delegated intersection is retired from runtime context creation.
It remains only as historical spec context and isolated test fixtures.

Retired formula:

```text
effective_caps =
  agent_caps
  INTERSECT (actor_caps OR actor_overrides)
  INTERSECT (surface_constraints OR surface_overrides OR inherited_actor_caps_when_no_surface_decision)
  INTERSECT turn_caps
```

Rules:

- Explicit deny on any branch vetoes the capability.
- A surface with no explicit decision for the same object inherits the actor
  branch.
- Surface constraints bound the surface to expanded constraint capabilities.
- Delegation overrides cannot exceed the executor-agent ceiling.
- Automation and unresolved actors do not receive human delegation overrides.

Specs, skills, prompts, and CLI guidance MUST NOT present this legacy
intersection as the production default.

## Profiles And Tags

Profiles are reusable capability bundles. A profile grants authority only when
a provider materializes the profile membership or equivalent capability into
the subject branch.

Permission tags are valid selectors only when a provider explicitly consumes
them. Generic CRM, classification, tier, or state tags MUST NOT authorize
runtime behavior.

## Audit

Denied authorization events MUST include safe provenance: provider id, reason
code, canonical action, canonical object, context kind, branch metadata when
available, and snapshot capability counts clearly labeled as snapshots.

Audit records MUST NOT include context keys, raw secret env values,
credentials, or arbitrary private runtime metadata.
