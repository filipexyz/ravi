---
id: console/automations
title: "Console Automations"
kind: capability
domain: console
capability: automations
tags:
  - automations
owners:
  - ravi-console
status: draft
normative: true
---

# Console Automations

## Intent

Console automations let users and agents define repeatable workflows that operate on Ravi projects, artifacts, Pages publishes, provider resources, and future hosted runtime capabilities.

Automations are the bridge between user intent, connected providers, `.ravi/` metadata, and agent-executed work.

## Boundary

Automations MUST be Ravi-owned records.

Automations MUST NOT live only as provider webhooks, GitHub Actions, cron jobs, or ad hoc agent prompts.

Provider integrations MAY trigger automations, but provider state is not the source of truth for automation identity, policy, or audit.

`.ravi/automations/*` MAY declare automation intent, but importing or enabling an automation MUST be explicit and audited.

## Data Model

The automation domain SHOULD support:

```text
automation_definitions
  id
  organization_id
  project_id nullable
  slug
  name
  description
  status
  source
  created_by_actor_type
  created_by_actor_id
  policy_json
  created_at
  updated_at

automation_triggers
  id
  automation_id
  trigger_type
  provider_connection_id nullable
  event_type nullable
  schedule_json nullable
  filter_json
  status
  created_at
  updated_at

automation_steps
  id
  automation_id
  position
  step_type
  capability
  provider_connection_id nullable
  config_json
  approval_policy_json
  created_at
  updated_at

automation_runs
  id
  automation_id
  trigger_id nullable
  organization_id
  project_id nullable
  actor_type
  actor_id
  status
  idempotency_key
  input_json
  output_summary_json
  started_at
  finished_at nullable
  created_at

automation_run_steps
  id
  automation_run_id
  automation_step_id nullable
  position
  status
  capability
  provider_connection_id nullable
  input_summary_json
  output_summary_json
  error_code nullable
  started_at
  finished_at nullable
```

Large payloads, raw provider webhook bodies, logs, and artifacts SHOULD be stored outside hot relational rows with references from the run records.

## Triggers

Initial trigger types SHOULD include:

- manual;
- schedule;
- Ravi project event;
- Ravi artifact event;
- Ravi Pages publish event;
- provider webhook event;
- `.ravi/` snapshot import event.

Triggers MUST validate the Ravi organization/project context before creating a run.

Provider webhook triggers MUST validate provider signatures before accepting the event.

## Execution Identity

Each automation run MUST record:

- who or what triggered it;
- which Ravi organization and project it operated in;
- whether it ran as a human, agent, service, schedule, or provider webhook;
- which capabilities it requested;
- which provider connections it used.

Automation execution MUST be authorized against Ravi-owned policy at run time, not only at definition time.

## Provider Usage

Automations MUST call providers through provider connections and Ravi capability checks.

Automation steps MUST NOT embed provider credentials.

Automation definitions MUST NOT store provider tokens, OAuth refresh tokens, webhook secrets, or API keys.

If a provider connection is revoked, expired, suspended, or missing a required capability, the automation run MUST fail or block before the provider call.

## Agent-Authored Automations

Agents MAY propose automation definitions.

Agents MAY create disabled draft automations if they have project permission.

Agents MUST NOT enable automations that can mutate external providers, publish artifacts to Pages, spend money, or send external messages without an approval policy that allows it.

Agent-authored automation drafts MUST include an explanation of:

- trigger;
- target resources;
- provider capabilities required;
- mutation risk;
- approval needs;
- release/deactivation or disable path.

## Safety Classes

Automation actions SHOULD be classified:

- read-only;
- Ravi-internal write;
- external provider write;
- external message send;
- Pages publish;
- billing or quota affecting;
- destructive.

External provider writes, external messages, Pages publishes, billing/quota changes, and destructive actions SHOULD require explicit approval until the user or organization configures a narrower policy.

## Approvals

Approvals MAY be required at definition time or run time.

Run-time approvals SHOULD be supported for sensitive steps.

Approval records MUST include:

- approver actor;
- approved action or step;
- expiry;
- scope;
- request id;
- before/after summary when available.

Approval bypasses MUST be explicit policy, not implicit agent authority.

## Idempotency And Replay

Automation triggers and provider webhooks MUST support idempotency keys.

Repeated provider webhook delivery MUST NOT create duplicate external writes.

Automation runs SHOULD be replayable for diagnostics when replay does not repeat unsafe external side effects.

Unsafe replay MUST require an explicit new approval.

## Observability

Each automation run MUST produce:

- structured status;
- step-level status;
- correlation/request id;
- safe input summary;
- safe output summary;
- error code;
- audit events for mutations and denied actions.

Logs MUST redact secrets, tokens, private keys, webhook signatures, and provider credentials.

## `.ravi/` Integration

`.ravi/automations/*` MAY define draft automation intent.

Discovery MUST NOT enable or run automations.

Importing an automation from `.ravi/` MUST:

- validate strict schema;
- show a preview;
- map provider references to existing Ravi provider connections or mark them missing;
- create disabled drafts unless explicitly enabled by an authorized actor;
- emit audit events.

## Error Model

User-facing automation errors SHOULD use stable coarse codes:

- `automation_unavailable`
- `automation_policy_denied`
- `automation_approval_required`
- `automation_provider_connection_required`
- `automation_provider_permission_required`
- `automation_rate_limited`
- `automation_step_failed`

Detailed provider and runtime errors SHOULD stay in secure diagnostics and operator-visible logs.

## Acceptance Criteria

- A user can understand which provider connections an automation needs before enabling it.
- An agent can propose an automation without automatically granting itself provider authority.
- A provider webhook can trigger a Ravi-owned run without making provider state the source of truth.
- Revoked provider connections block future provider calls.
- Every mutation is traceable to actor, automation, run, step, capability, and provider connection when applicable.
