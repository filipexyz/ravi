---
id: console/artifacts
title: "Console Artifacts"
kind: capability
domain: console
capability: artifacts
tags:
  - artifacts
  - pages
owners:
  - ravi-console
status: draft
normative: true
---

# Console Artifacts

## Intent

Console artifacts are cloud-owned records for versioned, auditable outputs that
may later be published through Ravi Pages.

Detailed hosted routing, `ravi.page`, private access, and edge serving rules
live in `console/pages`.

Detailed artifact-to-Pages publish rules live in `console/pages/publish`.

## Artifact Identity

- A cloud artifact MUST have a stable internal `artifact_id`.
- A cloud artifact MAY link to a local Ravi artifact ID.
- Artifact identity MUST NOT be the public URL.
- Artifact identity MUST NOT be the active Pages route or site release.

## Versions

- Artifact versions MUST be immutable.
- Updating artifact content MUST create a new version.
- Restoring an old version MUST create a new version representing the restore.
- Version history MUST be preserved.
- Artifact versions intended for Pages SHOULD have a package manifest that maps
  logical file paths to immutable storage objects.

## Publishes And Releases

A publish is the act of making an immutable artifact version available to Ravi
Pages.

Publishing records SHOULD include:

- artifact id;
- artifact version id;
- project id;
- status;
- visibility;
- created by actor;
- source metadata;
- URL assignments;
- logs summary;
- timestamps.

A site release MAY make a published version active for a Pages route.
Site releases and routes MUST remain separate from artifact identity.

For Ravi Pages, the active web surface is modeled by site releases under
`console/pages`, not by mutating the artifact or artifact version.

## Visibility

Artifacts and assets SHOULD support:

- `public`
- `private`
- `protected_link`
- future custom policy modes.

Private assets MUST require an authorization path at the serving boundary.

## URL Shape

- Default hosted pages SHOULD use `ravi.page`.
- Project or artifact slugs MAY map to subdomains under `ravi.page`.
- Route assignments MAY use stable or generated preview URLs when a future
  preview model exists.
- URL assignment MUST be modeled separately from artifact identity.

## Local Sync Readiness

Full sync is deferred, but the model MUST track:

- local artifact id when known;
- source session or agent;
- source commit or workspace metadata when known;
- last cloud version;
- last local version;
- sync status;
- conflict markers.

When a Console artifact is created from a local Ravi artifact, Console MUST
preserve `localArtifactId` as provenance and sync identity. It MUST NOT assume
that a local artifact id is globally unique across organizations or projects.

When the CLI publishes a local artifact version, the local Ravi ledger SHOULD
record the returned Console artifact, artifact version, publish, release, route,
and URL metadata as a local publish event. The artifact's primary lifecycle
status SHOULD remain about content generation state, not remote publication
state.

The Console artifact remains the cloud source of truth for hosted state. The
local artifact ledger is the user's local mirror and audit trail for what was
published from that machine/session.

## Acceptance Criteria

- A project can list artifacts.
- An artifact can show versions.
- A version can be published.
- A Pages site can be rolled back by activating a previous site release.
- Public/private visibility can be represented before edge auth is implemented.
- Sync metadata can be stored without enabling cloud sync yet.
