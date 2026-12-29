---
id: console/project-lens
title: "Console Project Lens"
kind: capability
domain: console
capability: project-lens
tags:
  - project-lens
  - knowledge
owners:
  - ravi-console
status: draft
normative: true
---

# Console Project Lens

## Intent

Project Lens is the Console feature that turns repository metadata, `.ravi/` manifests, specs, artifacts, Pages state, and safe project signals into a navigable project view.

It should feel closer to an operational project map than static documentation: a user can understand what a project is, which agents, artifacts, and automations exist, where specs live, what changed, and what an agent can safely use as context.

## Boundary

Project Lens is generated, Ravi-owned project knowledge.

It MUST NOT be treated as the source of truth for project configuration.

The source of truth remains:

- Console product tables for cloud state;
- `.ravi/` snapshots for repo-local Ravi metadata;
- source provider metadata for repository provenance;
- artifact and Pages records for hosted state;
- user-approved edits for curated notes.

Generated lens content MUST be traceable back to source snapshots and content hashes.

## Source Inputs

Project Lens MAY use:

- `.ravi/project.json` or `.ravi/project.yaml`;
- `.ravi/agents/*`;
- `.ravi/artifacts/*`;
- `.ravi/automations/*`;
- Console project metadata;
- artifact and Pages metadata;
- safe repository metadata such as repo name, owner, default branch, visibility, and last scanned commit;
- allowlisted project docs such as `README.md` when a later scan policy permits it;
- specs imported or linked through `.ravi/` or Console.

Project Lens MUST NOT read arbitrary repository content unless a scan policy explicitly allows that source class.

Project Lens MUST NOT execute repository code.

## Generated Outputs

Project Lens SHOULD produce:

- project overview page;
- spec index;
- agent catalog;
- artifact catalog;
- automation catalog;
- Pages publish and route map;
- source provenance timeline;
- open questions and missing metadata;
- agent-usable knowledge index.

Generated pages MAY be rendered in Console UI and MAY later be published as private or public artifacts only through explicit user action.

## Data Model

The Project Lens domain SHOULD support:

```text
project_lens_sources
  id
  organization_id
  project_id
  source_type
  source_ref
  source_hash
  visibility
  metadata_json
  created_at
  updated_at

project_lens_snapshots
  id
  organization_id
  project_id
  ravi_directory_snapshot_id nullable
  source_repository_id nullable
  status
  source_manifest_json
  generation_policy_json
  created_by_actor_type
  created_by_actor_id
  created_at

project_lens_pages
  id
  project_lens_snapshot_id
  slug
  title
  page_type
  content_json
  provenance_json
  status
  created_at
  updated_at

project_knowledge_chunks
  id
  organization_id
  project_id
  project_lens_snapshot_id nullable
  source_id
  chunk_type
  content_hash
  text
  metadata_json
  visibility
  created_at
  updated_at

project_lens_generation_jobs
  id
  organization_id
  project_id
  project_lens_snapshot_id nullable
  status
  model_provider
  model_name
  prompt_version
  cost_metadata_json
  started_at
  finished_at nullable
```

Embeddings MAY be added later, but the knowledge chunk model MUST be permission-aware before agents can query it.

## LLM Generation

The generation pipeline MAY use a low-cost coding-capable model when quality is sufficient.

The model choice MUST be an implementation detail behind a model adapter.

Generated content MUST:

- cite or reference source records internally through provenance metadata;
- mark unknown information as unknown instead of inventing facts;
- preserve permission boundaries from the source material;
- avoid storing secrets in generated output;
- emit generation metadata including model, prompt version, source snapshot, and created actor.

LLM output MUST be treated as a draft projection until validated by schema checks and source provenance checks.

## Knowledge Base

Project Lens knowledge chunks SHOULD become the first project-scoped knowledge base for agents.

Agents MAY query Project Lens knowledge only when they have permission to the project and the chunk visibility allows it.

Knowledge retrieval MUST return provenance metadata so agents can distinguish:

- user-authored source;
- `.ravi/` manifest;
- Console state;
- generated summary;
- stale or superseded snapshot.

Generated summaries SHOULD NOT be used as the only evidence for risky mutations. Agents SHOULD fall back to source records for high-impact actions.

## Visibility

Project Lens output is private by default.

Private repository input MUST produce private Project Lens output unless explicitly published otherwise.

Publishing Project Lens content as a public artifact MUST be a separate action with review, visibility confirmation, and audit.

Public repository input MUST NOT automatically publish Project Lens output.

## Regeneration

A new `.ravi/` snapshot or source repository scan MAY mark the current Project Lens as stale.

Regeneration SHOULD be explicit for MVP.

Future automatic regeneration MAY run when policy allows it, but it MUST preserve old snapshots and show which snapshot is active.

Generated pages SHOULD be versioned by `project_lens_snapshot_id`.

## User Editing

Users MAY add curated notes or corrections.

Curated user notes MUST be stored separately from generated pages.

Regeneration MUST NOT silently overwrite user-authored notes.

When generated content conflicts with curated notes, the Console SHOULD surface the conflict instead of silently choosing one.

## Audit

The Console MUST audit:

- Project Lens generation requested;
- generation started/completed/failed;
- sources included/excluded;
- generated snapshot activated;
- generated snapshot published;
- generated content edited or curated by a human;
- agent knowledge query when sensitive or mutation-related.

Audit metadata MUST include project, source snapshot, actor, model metadata when available, and request id.

## Acceptance Criteria

- A project imported from GitHub can show a generated Project Lens from `.ravi/` metadata without scanning arbitrary code.
- Generated project pages are traceable to source snapshots.
- Private source material remains private by default.
- Agents can query project knowledge with provenance and permissions.
- A stale lens can coexist with newer source snapshots until a user or policy activates regeneration.
