---
id: console/projects/import
title: "Console Project Import"
kind: feature
domain: console
capability: projects
feature: import
tags:
  - projects
  - import
  - github
owners:
  - ravi-console
status: draft
normative: true
---

# Console Project Import

## Intent

Project import turns a discovered source repository into a Ravi-owned Console project, preserving GitHub and `.ravi/` provenance without letting provider data become business identity.

## Inputs

Project import MAY start from:

- a GitHub repository selected by the user;
- a `.ravi/` directory snapshot from a repository scan;
- a future local upload/sync source.

The MVP SHOULD focus on GitHub repositories with `.ravi/` metadata.

## Import Preview

Before creating or linking records, the Console SHOULD show an import preview containing:

- repository owner/name;
- repository visibility;
- default branch/ref;
- detected `.ravi/` project name/slug/description;
- discovered agents;
- discovered artifact declarations;
- validation warnings/errors;
- proposed Console project slug;
- what will and will not be created.

The preview MUST make clear that Pages publishes, hosted assets, runtime agents, domains, secrets, and API keys are not created automatically.

## Project Matching

Import SHOULD detect whether the repository is already linked to a Console project in the active organization.

If already linked, the user SHOULD be taken to the existing project or offered a rescan.

If the `.ravi/` slug conflicts or is unavailable, the UI SHOULD ask for a different Console project slug using the `console/slugs` public error contract.

## Creation

When creating a new project from a repository, import MUST run in a transaction that creates:

- one `projects` row;
- one `project_memberships` row for the actor;
- one source repository link;
- one `.ravi/` snapshot link when available;
- one `audit_events` row with `action = "project.imported"`.

Import MAY also create read-only discovered child records if their schemas exist, such as discovered agents or artifact declarations.

Import MUST NOT create:

- Pages publishes;
- domains;
- billing accounts;
- quota usage rows;
- API keys;
- runnable hosted agents;
- private asset policies beyond defaults.

## Linking Existing Projects

The Console MAY support linking a GitHub repository to an existing project.

Linking MUST:

- require project-level admin permission;
- avoid changing project slug/name unless explicitly requested;
- create an audit event with `action = "project.repository_linked"`;
- preserve provider provenance and selected branch/ref.

## Slugs

Repository names and `.ravi/` manifests MAY suggest project slugs, but the server MUST validate final slugs through `console/slugs`.

The public client response MUST only expose `slug_unavailable` for rejected slugs.

Internal slug rejection reasons MUST be audited.

## Agent Discovery

Agents discovered in `.ravi/agents/` SHOULD appear on the imported project as discovered-but-not-connected.

Connecting an agent to an actual runtime MUST be a separate explicit action.

The import flow MUST NOT grant a discovered agent permissions automatically.

## Sync State

Imported projects SHOULD record:

- provider;
- repository owner/name;
- repository id;
- installation id when available;
- default branch;
- last scanned ref/commit;
- last snapshot id;
- import source and actor.

Future sync MAY compare new `.ravi/` snapshots against the last imported snapshot.

## Authorization

Only users allowed to create projects in the active organization MAY import a repository as a new project.

Only users with project admin access MAY link a repository to an existing project.

Provider access alone is insufficient; Ravi authorization MUST also pass.

## Audit

Import MUST audit:

- import preview requested;
- import created project;
- import linked repository;
- import rejected due to slug;
- import rejected due to authorization;
- import failed due to provider/scanner error.

Provider tokens, webhook secrets, and raw credential payloads MUST NOT be included in audit metadata.

## Acceptance Criteria

- A connected GitHub repository with `.ravi/` can be previewed before import.
- Import creates a real project in Postgres and links repository provenance.
- Import does not publish artifacts or create runnable agents automatically.
- Slug failures expose only `slug_unavailable` publicly.
- Every import attempt is audit/event visible.
