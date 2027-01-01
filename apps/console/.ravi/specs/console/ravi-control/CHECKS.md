---
id: console/ravi-control
mode: checks
---

# Ravi Control Checks

## Product Boundary

- The product is named Ravi Control and its canonical route is `/org/control`.
- Installation identity is organization-scoped and provider-neutral.
- Managed Runtime is a provisioning substrate, not the top-level UI model.
- Relay is a connection adapter, not policy authority or a reverse proxy.
- One installation cannot belong to multiple organization trust domains.

## Authorization

- Every read, count, search, stream, chat, operation, approval, and audit query
  resolves actor, organization, installation, and optional project scope.
- Console and local Ravi decisions are both required for execution.
- Organization membership alone does not grant all installations or local
  capabilities.
- Revocation rejects new work and closes affected control within the readiness
  SLO.
- Hidden resources do not leak through errors, autocomplete, counts, timing,
  activity, or streams.

## Data Safety

- No browser/API response exposes context keys, private addresses, bootstrap
  grants, provider credentials, installation private keys, or relay secrets.
- Safe activity excludes prompts, message bodies, tool arguments, file content,
  credentials, and secret values.
- Sensitive mirrors are encrypted with bound authenticated context.
- Duplicate message, grant, or operation delivery cannot repeat a side effect.

## Workspace

- Exactly seven top-level areas exist: Overview, Chat, Agents, Operations,
  Connections, Access, and Activity.
- Runtime/backup/version detail is contextual to Overview.
- Apps/skills/tools/commands are contextual to Agents and effective authority.
- Every unavailable, incompatible, denied, degraded, or approval-required
  state has a safe actionable representation.

## Explicit Negative Scope

- No organization-wide NATS/JetStream dependency or client credential exists.
- Agent Inbox and Ravi Mail are not used for Ravi Control chat or commands.
- No agent-to-agent behavior is introduced.
- No public SDK, daemon, NATS, shell, SSH, terminal, or arbitrary invocation
  surface is exposed.
- Console policy and operator configuration are not copied into the local runtime (`src/`, the daemon, the CLI); Console code lives in `apps/console`.
