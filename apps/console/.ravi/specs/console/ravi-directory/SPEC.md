---
id: console/ravi-directory
title: "Ravi Directory Contract"
kind: capability
domain: console
capability: ravi-directory
tags:
  - ravi-directory
  - github
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Directory Contract

## Intent

`.ravi/` is the repo-local contract that lets Ravi Console understand what a repository contains without guessing from framework conventions alone.

It is the bridge between local Ravi development and Ravi Cloud: users and agents can keep project, agent, artifact, automation, and publish intent close to the source code, while the Console discovers and manages that intent.

## Location

The canonical directory name is `.ravi/` at the repository root.

No alternate directory names are supported.

Import tools MUST only scan `.ravi/` at the repository root.

## Source Of Truth

`.ravi/` is repo-local source metadata.

The Console remains the source of truth for:

- billing;
- hosted Pages state;
- private asset authorization;
- runtime secrets;
- provider credentials;
- audit events;
- cloud-only quotas and entitlements.

Repository metadata MUST NOT contain secrets or provider tokens.

## File Allowlist

Initial discovery SHOULD read only allowlisted files.

Recommended MVP allowlist:

- `.ravi/project.json`
- `.ravi/project.yaml`
- `.ravi/agents/*.json`
- `.ravi/agents/*.yaml`
- `.ravi/artifacts/*.json`
- `.ravi/artifacts/*.yaml`
- `.ravi/automations/*.json`
- `.ravi/automations/*.yaml`

The scanner MUST ignore files outside `.ravi/`.

The scanner MUST ignore unsupported file extensions.

The scanner MUST impose per-file and total scan size limits.

## Project Manifest

`.ravi/project.json` or `.ravi/project.yaml` SHOULD describe the repo-level Ravi project intent.

MVP fields SHOULD include:

- `name`;
- `slug`;
- `description`;
- `defaultVisibility`;
- `framework`;
- `artifacts`;
- `agents`;
- `automations`;

`slug` MUST follow `console/slugs`.

Manifest `slug` is a requested slug, not guaranteed availability. The Console MUST validate it server-side and MAY require a different slug when importing.

## Agent Manifests

Agent manifests under `.ravi/agents/` MAY declare:

- display name;
- slug;
- description;
- intended role;
- capabilities;
- required skills;
- entrypoint/reference;
- runtime hints;
- safe metadata for Console display.

Agent manifests MUST NOT include:

- provider API keys;
- OAuth tokens;
- private customer data;
- runtime secrets.

Discovered agents MUST be shown as discovered metadata until explicitly connected to a runtime.

## Artifact Manifests

Artifact manifests under `.ravi/artifacts/` MAY declare:

- name;
- slug;
- description;
- source path or build output path;
- default visibility;
- asset include/exclude hints.

Artifact manifests MUST NOT cause a publish by being discovered.

Artifact import or publish MUST be explicit and audited.

## Automation Manifests

Automation manifests MAY declare future workflow intent, but the MVP MUST treat them as read-only discovered metadata.

No automation from `.ravi/` may run during discovery.

## Parsing

All `.ravi/` files are untrusted input.

The scanner MUST:

- use safe JSON/YAML parsing;
- validate through strict schemas;
- reject unknown dangerous shapes where appropriate;
- collect non-fatal validation errors per file;
- avoid executing scripts, shell commands, package managers, or repository code.

## Snapshotting

Each scan SHOULD produce a `ravi_directory_snapshot` containing:

- repository provider link;
- commit SHA or branch/ref;
- scan timestamp;
- files read;
- parsed project metadata;
- parsed agent metadata;
- parsed artifact metadata;
- validation warnings/errors;
- content hashes for allowlisted files.

Snapshots SHOULD be immutable.

New scans create new snapshots.

## Import Behavior

Importing from `.ravi/` MUST be explicit.

The user or agent SHOULD see what will be created or linked before mutation.

Import MUST create or update Console records only through Ravi-owned services and permissions.

Import MUST NOT blindly trust `.ravi/` slugs, visibility, or runtime hints.

## Audit

The Console MUST audit:

- `.ravi/` scan started/completed/failed;
- snapshot created;
- validation warning/error counts;
- project imported from snapshot;
- agent connected from snapshot;
- artifact linked from snapshot.

Audit metadata MUST include source repository and commit/ref when available.

## Acceptance Criteria

- A repository with `.ravi/project.json` can be discovered without executing code.
- A repository with `.ravi/agents/*` can show discovered agents in the Console.
- Invalid `.ravi/` metadata produces scan warnings/errors, not partial silent corruption.
- Discovery does not publish artifacts or create runtime agents automatically.
- Console import remains explicit, permissioned, and audited.
