---
id: console
title: "Console"
kind: domain
domain: console
capabilities:
  - auth
  - workos
  - projects
  - artifacts
  - pages
  - agent-inbox
  - event-plane
  - channels
  - connectors
  - provider-connections
  - provider-resources
  - provider-registry
  - managed-runtime
  - data-plane
  - domains
  - cloud-sync
  - runtime-traces
  - ravi-link
  - access
  - watches
  - github
  - automations
  - business-brain
  - action-registry
  - surfaces
tags:
  - console
  - ravi-cloud
owners:
  - ravi-console
status: draft
normative: true
---

# Console

## Intent

Ravi Console is the authenticated web app for operating Ravi Cloud.

Ravi Cloud is the commercial platform around managed artifacts, hosted pages, private/public assets, billing, quotas, logs, permissions, and future cloud sync.

Ravi Console is also the business brain for Ravi Cloud. It owns the commercial, operational, customer, provider, billing, automation, and project intelligence that turns generic Ravi primitives into a business.

## Canonical Names

- `Ravi Cloud` MUST name the commercial platform.
- `Ravi Console` MUST name the authenticated management app.
- `Ravi Pages` MUST name the artifact/site hosting product exposed through `ravi.page`.
- `Ravi Artifacts` MUST remain the generic technical primitive. It MAY exist in open-source Ravi without commercial hosting rules.

## Boundaries

- Console specs MUST live in `apps/console/.ravi/specs/console` of the `ravi` repository. The Console is MIT-licensed like the rest of the repository (product owner decision, 2026-12-28).
- Business-brain logic MUST live in `apps/console`, not in the core runtime (everything outside `apps/console`).
- The core runtime MAY contain generic foundations: artifacts, versions, assets, lineage, metadata, events.
- The core runtime specs (`.ravi/specs` at the repository root) MUST NOT contain normative specs for Ravi Cloud product packaging, billing, hosted runtime, private asset auth, cloud sync, `ravi.page` operations, or commercial quotas; those live under `apps/console`.
- Console product code SHOULD consume generic core runtime APIs through explicit service boundaries instead of sharing internal storage directly.

## Product Surface

The Console MVP MUST include:

- authenticated access at `console.ravi.bot`;
- organization selection;
- project list;
- GitHub repository discovery for projects that opt into Ravi metadata;
- provider connection foundations for GitHub and future external services;
- Project Lens foundations for generated project understanding and knowledge base;
- project overview;
- artifact list for a project;
- artifact detail;
- version history;
- site release activation/deactivation action;
- Ravi Pages publish and route foundations;
- basic logs/events;
- settings for members, tokens, and billing placeholders;
- automation foundations that can later connect user intent, provider events, agents, and Ravi project operations.

## Frontend Stack

Ravi Console SHOULD use Next.js for the application shell and server/runtime integration.

Ravi Console SHOULD use the TanStack ecosystem as the default toolkit for stateful product UI, including server state, tables, forms, virtualized logs/lists, and development tooling.

Detailed frontend stack rules live in `console/next-app` and `console/tanstack`.

## Domain Model

The Console domain MUST own these concepts:

- `user`
- `organization`
- `organization_membership`
- `project`
- `project_membership`
- `artifact`
- `artifact_version`
- `asset`
- `page_site`
- `page_route`
- `page_publish`
- `page_site_release`
- `page_release_route`
- `domain`
- `api_key`
- `agent_inbox_item`
- `agent_inbox_subscription`
- `agent_inbox_receipt`
- `relay_installation`
- `relay_organization_grant`
- `relay_enrollment`
- `relay_client`
- `relay_client_grant`
- `relay_session`
- `relay_stream_checkpoint`
- `event_plane_policy_version`
- `event_plane_usage_sample`
- `channel_host`
- `channel_instance`
- `channel_instance_credential`
- `channel_instance_event`
- `bug_report`
- `runtime_host`
- `runtime_image`
- `runtime_lease`
- `managed_runtime_session`
- `managed_runtime_event`
- `runtime_trace_session`
- `runtime_trace_turn`
- `runtime_trace_event`
- `runtime_trace_blob`
- `ravi_actor_binding`
- `cloud_sync_event`
- `cloud_sync_cursor`
- `data_plane_token`
- `audit_event`
- `quota_usage`
- `billing_account`
- `entitlement`
- `provider_connection`
- `provider_installation`
- `provider_resource`
- `console_watch`
- `source_repository`
- `ravi_directory_snapshot`
- `project_lens_source`
- `project_lens_snapshot`
- `project_lens_page`
- `project_knowledge_chunk`
- `project_lens_generation_job`
- `automation_definition`
- `automation_trigger`
- `automation_step`
- `automation_run`
- `automation_run_step`

Provider-specific IDs MUST live only in mapping tables, provider connection tables, source repository tables, or provider resource tables.

Raw provider credentials MUST NOT live in product tables. Product tables MAY store vault references and safe token metadata.

## WorkOS

WorkOS is the default auth platform for Ravi Console.

WorkOS MAY support social login, organization membership bootstrap, enterprise SSO, WorkOS Connect, and MCP authorization.

WorkOS MUST NOT be treated as the durable provider connection store for GitHub, Slack, Google, Microsoft, or other external services. Provider access grants are Ravi-owned records governed by `console/provider-connections`.

Detailed WorkOS boundary rules live in `console/workos`.

Business-brain rules live in `console/business-brain`.

## Source Providers

GitHub is the first source provider for discovering repositories that contain Ravi metadata.

Source provider integrations MUST treat provider IDs as provenance only. Console project identity MUST remain Ravi-owned.

Repositories MAY become Console projects only through explicit user or agent authorization.

The local `.ravi/` directory is the canonical repo-local contract for Ravi-aware project, agent, artifact, and automation metadata.

Generic external provider connection rules live in `console/provider-connections`.

Automation rules live in `console/automations`.

Project Lens rules live in `console/project-lens`.

Managed runtime rules live in `console/managed-runtime`.

Outbound remote control relay, installation/client tenancy, Agent Inbox delivery
bridge, and readiness rules live in `console/event-plane`.

Cloud data access rules live in `console/data-plane`.

Structured databases (bases), views as access contracts, forms, and charts
live in `console/bases`. The Console serves the Bases APIs and has one
read-only operator screen per project; every end-user Bases UI is a Ravi Page
that an agent generates over views.

Cloud sync rules live in `console/cloud-sync`.

Runtime trace persistence rules live in `console/runtime-traces`.

Console API, SDK, CLI, and tool generation rules live in
`console/action-registry`.

Console host/URL-specific experiences, navigation projection, and user-visible
tool discovery rules live in `console/surfaces`.

## Publish Topology

Runtime rollout and stage modeling is deferred.

The Console MVP MUST NOT expose runtime rollouts as a project primitive and MUST NOT assume every project has fixed `development`, `preview`, or `production` stages.

Ravi Pages Phase 1 MUST model hosted artifact availability through publish records, route assignments, and active site releases. Hosted runtime placement and server-side process topology should be modeled only when a future runtime product exists.

## URL Model

- The Console app SHOULD use `console.ravi.bot`.
- Hosted public artifacts SHOULD use subdomains under `ravi.page`.
- Ravi Pages route policy lives in `console/pages`.
- URL allocation MUST be treated as a future hosting concern, not as artifact identity.
- Custom domains MUST use shared organization domain claims plus product-specific
  bindings. Default `ravi.page` URLs remain a separate Ravi-managed Pages
  namespace.

## Agent Access

Agents MAY create and update artifacts and project metadata only through explicit project-scoped permissions.

Agent actions MUST emit audit events with:

- actor type;
- actor id;
- organization id;
- project id when available;
- target resource;
- action;
- request id;
- before/after metadata where safe.

## Deferred Scope

The following are intentionally deferred but MUST be accounted for in the model:

- full local-to-cloud sync;
- conflict resolution between local and cloud artifacts;
- bidirectional `.ravi/` cloud sync;
- repository writeback of generated Ravi metadata;
- custom domains;
- paid billing enforcement;
- managed long-running runtimes;
- enterprise SSO and Directory Sync onboarding flows;
- full provider catalog and custom connector builder;
- automatic Project Lens publication or arbitrary repository indexing.

## Acceptance Criteria

- A new engineer can identify what belongs in Console versus open-source Ravi.
- Product code does not depend on WorkOS IDs as primary business identifiers.
- A project can eventually publish, update, and reactivate hosted artifact releases without changing the artifact primitive in `ravi.bot`.
- Billing and quotas can be added without rewriting project or artifact identity.
