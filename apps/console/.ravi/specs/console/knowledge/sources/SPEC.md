---
id: console/knowledge/sources
title: "Knowledge Sources"
kind: feature
domain: console
capability: knowledge
feature: sources
tags:
  - knowledge
  - sources
  - governance
  - artifacts
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Sources

## Intent

A `KnowledgeSource` is the enrolled origin of canonical knowledge.

The Console MUST know what data is allowed to become searchable before it is
parsed, chunked, embedded, or exposed to agents.

## Source Types

Initial source types SHOULD include:

- `artifact`;
- `meeting`;
- `file_upload`;
- `manual_note`;
- `mail_thread`;
- `calendar_event`;
- `github_repository`;
- `ravi_page`;
- `provider_resource`;
- `external_rag_collection`.

`external_rag_collection` is for transitional or experimental services. It MUST
still map external ids back to Console-owned documents/chunks before results are
shown to users or agents.

## Ownership Scope

Every source MUST have one owner scope:

- `organization`;
- `project`;
- `user`;
- `service`.

Project-owned sources are visible only through project membership and project
policy unless promoted.

User-owned sources require explicit delegation before agents or other members
can retrieve them. This is the future model for personal Gmail, Calendar, Drive,
local machine data, and per-user provider credentials.

Service-owned sources are system-generated and MUST specify the service actor
and target organization/project.

## Enrollment Contract

Source enrollment MUST record:

- source id;
- source type;
- owner scope and owner id;
- organization id;
- project id when project-scoped;
- creator actor;
- allowed consumers: UI, agents, automations, public APIs, or internal only;
- sensitivity;
- retention policy;
- default retrieval policy;
- source-specific provenance;
- current status.

Sources MUST start as private to their owner scope unless explicitly promoted or
delegated.

## Document Versions

A source MAY produce multiple document versions.

Each `KnowledgeDocument` version MUST record:

- source id;
- source version or cursor;
- content hash;
- parser version;
- created/ingested timestamps;
- source location metadata;
- lineage to artifact, provider object, file upload, meeting id, or external id.

Re-indexing a document MUST NOT erase historical retrieval audit records.

## Producer sources (origin keys)

Sources the Console captures by itself are keyed by `origin_key`, unique per
organization, and written only through the producer path (`ingestForProducer`,
one transaction under an advisory lock per origin):

| Origin key | Source type | Trust tier | Captured from |
| --- | --- | --- | --- |
| `meeting:<meetingBotId>` | `meeting` | `said` | a recorded call (`knowledge/meetings`) |
| `page:<siteId>:<path>` | `ravi_page` | `published`, or `approved` for the Console's own `/faq` bytes | the active release of a Ravi Pages site |

Trust tiers rank `approved` > `published` > `said` > `inferred`. A producer
capture with the same content as the current version is `unchanged` (only a
tier change reaches the chunks). New content writes a new version and archives
the previous ones. A source a person deleted is never revived by a capture.

## Page capture

- **Trigger.** Every time a site's active edge manifest is written (create,
  finalize, activate, repair), publish calls its `knowledgeHook`. It schedules
  the release step after the response and never throws or delays publish.
  Nothing is captured unless Knowledge is enabled for the site's organization;
  route marks are checked first either way (see `../marks/SPEC.md`).
- **Release step.** For the site's active release, one job per `exact` or `spa`
  route whose entrypoint is HTML
  (`page_release:<releaseId>:<routeId>:<activatedAt ms>`: activating an older
  release again captures it again). When an `exact` and an `spa` route share a
  path, only the `exact` one is captured (one path is one origin key).
  `prefix` routes are skipped. Then every active `page:<siteId>:*` source whose
  path the active release does not serve is revoked and its route mark
  suspended (`route_removed`). Revocation compares against the active set, so
  activating an older release revokes the paths only the newer one had.
- **Capture.** Only the release that is still active is read (a late job of a
  replaced release stores nothing). The version's content hash covers the entry
  HTML's sha256 as well as the sections, and the document records
  `artifactVersionId` and `htmlSha256`, so other bytes are a new version even
  when the text reads the same. The job row records the job's own trigger
  (`page_release`, `page_backfill`, `faq`) and the document it wrote. The entry HTML (at most 2 MiB) is
  extracted to Markdown and split at h1-h3. `stableKey` is `h:` plus the
  heading path joined by `>`, with `#2`, `#3` for parts of a section over 1200
  characters. The anchor is the heading's `id`, else `:~:text=` with its first
  six words. Chunk metadata carries `baseViews` from `<ravi-view view>` and
  `[data-ravi-view]`.
- **Tier.** `approved` only when the entry HTML's sha256 equals the hash the
  Console's `/faq` write passes, or the route's mark is `managedBy:"faq"` with
  that same hash. Anyone else's bytes at `/faq` are `published`.
- **Marks.** New content suspends the route's mark (`new_version`) when it is a
  web mark, or a faq mark whose hash did not match.
- **Reserved key.** Publish strips `knowledge` from caller route config, so
  only the marks module writes marks.

## Site move

Moving a site to another organization or project (admin `pages` move) deletes,
in the same transaction, the content of every `page:<siteId>:*` source of the
old organization (reason `site_moved`) and removes `knowledge` from the site's
route config, since those marks pin the removed documents. The sources are left
`revoked`, not `deleted` (`deleted` is only for a person's deletion and
retention), so within the same organization the next capture revives them under
the new project; in another organization the next publish creates them there.
A move that only changes whether the site is its project's default (same
organization and project) touches no knowledge.

## Retention (Console tick)

| Data | Rule |
| --- | --- |
| retrieval runs' `query_text` and `normalized_query` | null after 30 days |
| retrieval runs | deleted after 13 months (citations cascade) |
| sources past `retain_until` | content deleted, source kept as `deleted` (reason `retention`) |
| archived documents | deleted after 90 days unless any route mark (active or suspended) pins them |
| pending proposals past `expires_at` | `expired`, body purged (`body` null, `body_hash` kept) |
| gap and transcript proposals closed 30 days ago | body purged (a transcript's already at its decision) |
| completed or canceled ingestion jobs | deleted after 90 days |

The tick (`GET /api/internal/admin/knowledge/tick`, Vercel cron every 10
minutes with `Bearer $CRON_SECRET`; `POST` with the admin token) drains jobs,
repairs meetings, fills missing search vectors, applies retention and drains
again, each step only with at least 5 s of its 240 s budget left. GET answers
503 when `CRON_SECRET` is unset and never accepts the admin token.
