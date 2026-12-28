---
id: console/github
title: "Console GitHub Integration"
kind: capability
domain: console
capability: github
tags:
  - github
  - provider-connections
owners:
  - ravi-console
status: draft
normative: true
---

# Console GitHub Integration

## Intent

GitHub integration lets Ravi Console discover repositories that contain Ravi metadata and turn selected repositories into managed Console projects.

The integration exists to reduce setup friction: a user connects GitHub, Ravi discovers `.ravi/` directories, and the Console presents real projects, agents, artifacts, automations, and configuration that already live in the repository.

## Provider Boundary

GitHub is a source provider, not a source of Ravi business identity.

Console MUST own internal IDs for:

- organizations;
- projects;
- artifacts;
- agents;
- Pages sites;
- Pages routes;
- audit events.

GitHub IDs MUST live in provider mapping/link tables or source repository records only.

## Authentication And Installation

The preferred integration model SHOULD be a GitHub App installation.

The integration SHOULD request the smallest viable permissions:

- read repository metadata;
- read repository contents for selected repositories;
- read pull request metadata when needed later;
- write repository contents only when a future writeback feature is explicitly enabled.

OAuth user identity MAY be used to connect the GitHub account, but repository access SHOULD be scoped through GitHub App installations.

The Console MUST support selecting repositories instead of requiring access to every repository in a GitHub account or organization.

## WorkOS Boundary

WorkOS MAY be used for GitHub social login and MAY help bootstrap a GitHub-authenticated user.

GitHub social login MUST NOT be treated as repository access.

If WorkOS returns GitHub OAuth tokens, the Console MUST route them through `console/provider-connections` and store only vault references plus safe token metadata.

For repository discovery and long-lived project linkage, a GitHub App installation SHOULD remain the canonical access model because it supports granular app permissions and selected repositories.

GitHub OAuth user tokens MAY be used for future user-scoped actions only when the action explicitly requires user authorization and Ravi policy permits it.

## Connection Model

The Console SHOULD model:

- provider connection: GitHub account or app installation connected to a Ravi organization;
- provider installation: GitHub App installation state and selected resource grants;
- provider resource: repository-level access under that provider connection;
- source repository: normalized repo record with owner, name, default branch, visibility, provider provenance, and last scan state;
- repository scan: a point-in-time discovery pass.

A repository MAY be visible in discovery without being imported as a Console project.

A Console project MAY link to one primary source repository and MAY later link additional repositories if a product need emerges.

## Discovery

Discovery MUST be explicit and auditable.

The first discovery pass SHOULD:

- list accessible repositories;
- detect whether `.ravi/` exists at the repository root;
- read only allowlisted files inside `.ravi/`;
- parse Ravi metadata into a temporary scan result;
- present import/link candidates to the user.

Discovery MUST NOT execute repository code.

Discovery MUST NOT read arbitrary repository content beyond what is needed to identify and parse `.ravi/` metadata.

Discovery SHOULD support private repositories when the GitHub installation grants access.

## Repo Privacy

Repository visibility MUST be preserved as metadata.

Private repositories MUST NOT imply private hosted artifacts. Artifact visibility remains a Ravi policy configured on the project, artifact, or Pages route.

Public repositories MUST NOT imply public hosted artifacts.

## Sync Direction

Initial scope is read-only discovery from GitHub into Console.

The following are deferred:

- writing `.ravi/` changes back to GitHub;
- opening pull requests for generated Ravi config;
- running GitHub Actions;
- publishing automatically on push;
- bidirectional conflict resolution.

The data model MUST leave room for future sync state, last scanned commit, last applied `.ravi/` snapshot, and conflict metadata.

## Agent Discovery

If `.ravi/` declares agents, the Console SHOULD show those agents as discovered capabilities under the project.

Agent discovery MUST NOT create runnable hosted agents automatically.

Connecting a discovered agent to hosted/runtime behavior MUST require an explicit action and permission check.

## Audit

The integration MUST audit:

- GitHub connection created/removed;
- repository access granted/revoked;
- repository scan started/completed/failed;
- `.ravi/` metadata discovered;
- project imported from repository;
- project linked/unlinked from repository;
- any future writeback to GitHub.

Writeback MUST use an explicitly granted provider capability and MUST NOT reuse login-only GitHub identity.

Audit metadata MUST NOT store GitHub access tokens, refresh tokens, webhooks secrets, or raw installation credentials.

## Security

The integration MUST validate webhook signatures before accepting GitHub webhook events.

Repository scan inputs MUST be treated as untrusted data.

YAML/JSON parsing MUST use safe parsers and strict schemas.

The scanner MUST impose size limits on `.ravi/` files.

Errors returned to users SHOULD be coarse. Detailed provider errors SHOULD be available to operators through audit/observability.

## Acceptance Criteria

- A user can connect GitHub to a Ravi organization.
- A user can list repositories available to the installation.
- The Console can identify repositories containing `.ravi/`.
- The Console can show discovered `.ravi/` project and agent metadata without importing yet.
- Importing a repository creates/links Ravi-owned project records.
- Provider tokens are never exposed to client code or audit metadata.
- GitHub login, GitHub App installation, repository import, and future GitHub writeback remain separate auditable events.
