---
id: console/ravi-control
title: "Ravi Control"
kind: capability
domain: console
capability: ravi-control
tags:
  - ravi-control
  - governance
  - managed-runtime
  - remote-control
  - organizations
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control

## Intent

Ravi Control is the organization-level Console workspace for governing Ravi
installations. It lets an authorized team discover, talk to, operate, secure,
and audit managed or linked Ravi installations without exposing local runtime
administration surfaces to the internet.

The product route is `/org/control`. Ravi Control is not a VM dashboard, a raw
SDK explorer, a terminal, or a replacement for local Ravi authority.

## Final Outcome

An authorized organization member can:

- create or enroll a Ravi installation with one bounded flow;
- see only installations and features they may discover;
- talk to an agent through Ravi's canonical chat surface;
- inspect health, version, capabilities, connection, work, and activity;
- perform explicitly granted lifecycle and runtime operations;
- request or decide approvals according to role and policy;
- understand why an action was allowed, denied, or unavailable;
- revoke access or an installation and observe the effect promptly;
- recover through backup, restore, reconciliation, and documented runbooks.

## Product Identity

Ravi Control MUST use Ravi-owned identity:

```text
organization
  -> Ravi installation
     -> optional project associations
     -> connection adapter
     -> local agents
     -> canonical chats and sessions
     -> capabilities
     -> governed operations
```

One installation belongs to exactly one organization trust domain at a time.
A human MAY belong to multiple organizations, but every request MUST resolve
one organization and one installation before authorization. Moving an
installation requires audited revoke and re-enrollment; it is not a mutable
organization id update.

Provider ids, Deck VM ids, guest addresses, context keys, relay cell ids,
provider thread ids, and display names MUST NOT become product identity.

## Installation Kinds

Ravi Control recognizes one product model with multiple connection kinds:

- `managed`: a persistent Ravi installation provisioned by Console, currently
  one Codex Ravi in one Firecracker microVM through Ravi Deck;
- `linked`: an existing local or customer-hosted Ravi enrolled into the
  organization and connected outbound;
- future placement kinds MAY be added without changing installation, chat,
  access, operation, or audit identity.

Managed runtime is the provisioning substrate for `managed` installations.
The remote relay is a connection adapter for `linked` installations. Neither
is the top-level product model.

## Authority Boundary

Console owns:

- organization, user, group, membership, product role, and resource binding;
- installation registry, enrollment, revocation, desired state, and placement;
- operation policy, risk classification, grants, approvals, and kill switches;
- encrypted delivery mirrors, safe projections, activity, audit, and usage;
- compatibility policy, entitlements, incidents, and retention controls.

Each Ravi installation owns:

- local agents, sessions, chats, messages, files, tools, apps, skills,
  automations, providers, and credentials;
- canonical runtime state and event production;
- local agent identity ceilings and Permission Provider Runtime decisions;
- final enforcement of every requested operation;
- installation private keys and local secret custody.

Connection adapters own bounded transport only. They MUST NOT own organization
policy, local behavior, provider credentials, long-term content history, or
operation authorization.

## Dual Authorization

Every remote action MUST pass both authorities:

```text
effective remote authority =
  Console actor/resource grant
  INTERSECT local Ravi agent-identity ceiling
  INTERSECT operation-scoped turn capabilities
  INTERSECT active approval constraints
```

Console MAY narrow local authority and MUST NOT broaden it. A denial from
either boundary is terminal. Network reachability, organization membership,
local data possession, or a connection credential alone is not permission.

Accepted mutations MUST carry a short-lived, signed, operation-scoped grant
bound to organization, installation, actor, resource, action, capability set,
policy version, risk class, expiry, nonce, and operation id. Local Ravi MUST
validate the grant and re-evaluate current local authority immediately before
execution.

## Canonical Models

The provider-neutral model SHOULD materialize:

```text
ravi_installations
  organization, optional project associations, kind, display name
  enrollment, desired/observed state, version, identity, last seen

ravi_actor_bindings
  Console actor to local platform identity/contact binding per installation.
  Materialized by `console/ravi-link`. Identity ids only; connector tokens
  stay in the existing vault.

ravi_chat_bindings
  Console conversation to canonical local chat, agent, and session

ravi_capability_snapshots
  signed safe registry/App projection, version, compatibility, expiry

ravi_access_roles / ravi_access_bindings
  product role bundles and scoped user/group/service bindings

ravi_policy_versions
  compiled grants, source bindings, hash, activation, revocation

ravi_operations
  actor, target, action, risk, idempotency, TTL, decisions, delivery, outcome

ravi_operation_grants
  one signed capability grant for one actor, operation, and installation

ravi_approvals
  operation, reviewer policy, request, decision, expiry, evidence

ravi_activity
  payload-free correlated audit and operational timeline

ravi_presence
  safe connection, cursor, compatibility, health, and age projection
```

Existing managed runtime records MAY be referenced or migrated incrementally.
Migration MUST preserve stable managed instance and operation identity.

## Connection Architecture

Managed P0 uses the existing private adapter:

```text
Browser -> Console API/policy/operation ledger
        -> runtime-control claim/report on the dedicated host
        -> private @ravi-os/sdk inside host/guest boundary
        -> canonical local Ravi authority
```

Linked installations use a later outbound adapter:

```text
Browser -> Console API/policy/operation ledger
        -> short-lived controller/operation ticket
        -> assigned long-lived WSS relay cell
        -> outbound installation connection
        -> canonical local Ravi authority
```

Both adapters MUST implement the same installation, chat, operation, access,
activity, and failure semantics. Vercel remains the stateless web/control
plane. Long-lived relay cells run independently. Tailscale is operator
infrastructure only and MUST NOT become product authorization.

## Workspace

Ravi Control has seven top-level areas:

1. `Overview`: installation health, version, lifecycle, incidents, backups,
   updates, policy drift, and pending approvals.
2. `Chat`: canonical chats, agent selection, live turns, structured approvals,
   interrupt, and durable history.
3. `Agents`: agents plus their effective apps, skills, tools, commands, models,
   profiles, and Ravi App composition.
4. `Operations`: active work, sessions, tasks, workflows, automations, lifecycle
   commands, retries, and terminal evidence.
5. `Connections`: managed/private and linked/relay presence, channels, routes,
   enrollment, compatibility, and safe diagnostics.
6. `Access`: team roles, resource bindings, grants, approval rules, denials,
   break-glass, and permission explanation.
7. `Activity`: correlated user actions, policy decisions, local enforcement,
   approvals, runtime outcomes, incidents, and audit export.

Runtime and backup controls belong in Overview/installation details rather than
a separate Runtime page. Capability discovery belongs in Agents rather than a
separate Capabilities page. Audit is presented as Activity.

## API Boundaries

Product APIs SHOULD use Ravi Control namespaces:

```text
/api/console/organizations/:orgRef/control/*
/api/internal/ravi-control/*
/api/internal/ravi-relay/*
```

The existing project-scoped Managed Runtime API MAY remain during migration,
but `/org/control` MUST resolve organization authorization first and apply
project scope as an optional narrowing filter. Browser APIs MUST never expose
private endpoints, runtime contexts, relay credentials, bootstrap grants,
provider credentials, raw capability tokens, or host/VM internals.

## Security And Privacy Invariants

- All discovery, counts, search, autocomplete, streams, errors, and activity
  MUST enforce organization and resource scope.
- Sensitive content MUST be encrypted at rest with organization,
  installation, chat/session, and record-bound authenticated encryption.
- Safe audit MUST exclude prompts, message bodies, tool arguments, file
  content, credentials, tokens, private keys, and secret values.
- Revocation MUST reject new work immediately and close affected live control
  within the readiness SLO.
- Duplicate messages, grants, or operations MUST NOT repeat a turn or mutation.
- Large or binary content MUST travel through Ravi Artifacts using authorized
  references; transport frames remain bounded.
- Local Ravi MUST remain usable when Console or relay is unavailable.

## Explicit Exclusions

The Ravi Control objective explicitly excludes:

- organization-wide NATS or JetStream;
- Agent Inbox and Ravi Mail delivery;
- agent-to-agent communication;
- raw shell, SSH, terminal, arbitrary tool invocation, or blanket SDK access;
- multi-organization installations or implicit cross-organization sharing;
- public Ravi SDK/daemon/NATS listeners;
- provider-specific identity as product identity;
- copying proprietary Console policy into OSS.

Local private NATS MAY continue as an installation implementation detail. It is
not a Console topology, tenancy model, or delivery prerequisite.

## Capability Map

- `console/ravi-control/workspace`: seven-area product shell and UX rules.
- `console/ravi-control/chat`: canonical actor/chat/message/session contract.
- `console/ravi-control/agents`: signed capability and agent projection.
- `console/ravi-control/operations`: durable actions and lifecycle semantics.
- `console/ravi-control/connections`: private SDK and outbound relay adapters.
- `console/ravi-control/access`: roles, scopes, grants, approvals, and explain.
- `console/ravi-control/activity`: safe activity, audit, and correlation.
- `console/ravi-control/readiness`: delivery phases and Definition of Done.
- `console/ravi-link`: Console user ↔ local contact binding for an
  installation (`ravi_actor_bindings`).

Managed runtime, runtime traces, local Ravi link, and relay specs MUST reference
this capability for product identity and governance semantics.
