---
id: console/pages/local-sync
title: "Ravi Pages Local Publish Sync"
kind: feature
domain: console
capability: pages
feature: local-sync
tags:
  - ravi-pages
  - artifacts
  - publish
  - sync
  - cli
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Local Publish Sync

## Intent

Users and agents MUST be able to understand, from the local Ravi artifact
ledger, whether a local artifact version has been published, where it is
published, which remote artifact/version/release it maps to, and what the last
known remote state was.

Publishing MUST NOT leave the local artifact and the remote Console state
opaque to each other.

## Boundary

Ravi Pages hosting, `ravi.page`, site releases, private access, quotas, billing,
and edge policy are proprietary Console concerns.

Open-source `ravi.bot` MAY store generic local artifact publish metadata and
events. It MUST NOT own Ravi Pages product policy. The local ledger only records
what the Console returned and enough provenance to let humans and agents inspect
or reconcile state later.

## Sources Of Truth

The Console is the source of truth for:

- cloud artifact identity;
- cloud artifact versions;
- page publish records;
- site release activation;
- hosted URLs;
- private/public access policy;
- route resolution;
- object storage state.

The local Ravi artifact ledger is the source of truth for:

- local artifact identity;
- local artifact versions and assets;
- local generation lifecycle;
- local provenance;
- a local timeline of publish attempts and successful remote mappings.

Local publish metadata is a mirror, not authority over hosted state.

## Local Artifact Publication

When the CLI publishes a local artifact id such as:

```bash
ravi pages publish demo art_123 --route /
```

the CLI MUST:

1. Resolve the selected local artifact version.
2. Package that immutable version's assets.
3. Send `localArtifactId`, local version id, and local version number as source
   provenance to the Console.
4. Finalize the Console publish.
5. Persist the successful remote mapping back into the local artifact ledger.

The default local version SHOULD be the latest local artifact version unless the
caller selects a specific version.

## Local Publish Record

For every successful publish from a local artifact, the local ledger SHOULD add
an append-only event with event type:

```text
published
```

The event source SHOULD be:

```text
ravi pages publish
```

Generic artifact publish flows MAY record `ravi artifacts publish`; Pages
publish docs and operator flows SHOULD record `ravi pages publish`.

The event payload SHOULD include:

```json
{
  "consoleUrl": "https://console.ravi.bot",
  "project": {
    "ref": "demo",
    "id": "proj_..."
  },
  "site": {
    "ref": null,
    "id": "site_...",
    "hostname": "acme-demo.ravi.page"
  },
  "route": {
    "path": "/",
    "matchType": "spa",
    "visibility": "public"
  },
  "local": {
    "artifactId": "art_123",
    "versionId": "artv_...",
    "versionNumber": 4
  },
  "remote": {
    "artifactId": "art_...",
    "artifactSlug": "landing-page",
    "artifactVersionId": "ver_...",
    "artifactVersionNumber": 7,
    "publishId": "pub_...",
    "publishStatus": "completed",
    "releaseId": "rel_...",
    "releaseNumber": 3,
    "url": "https://demo.ravi.page/"
  },
  "upload": {
    "sessionId": "ups_...",
    "attempted": 12,
    "skipped": 0
  },
  "idempotencyKeyHash": "sha256:...",
  "syncedAt": "2026-05-10T13:34:00.000Z"
}
```

The local ledger MAY also merge a compact summary into artifact metadata for
fast reads. The summary SHOULD be namespaced under a key such as
`publish.current` or `cloud.publish.current`.

The summary MUST NOT replace the event timeline. The event timeline is the
audit trail.

## Local Release Activation Record

When the CLI activates a previously published site release for a local artifact
version, it SHOULD add an append-only event with event type:

```text
release_activated
```

The event source SHOULD be:

```text
ravi artifacts release activate
```

The event payload SHOULD preserve the selected local artifact/version, Console
site, Console release, active route summary, hosted URL, and `syncedAt`.

This event MUST NOT include upload session metadata because no upload is
performed. It MUST NOT imply that a new cloud artifact version, local artifact
version, or publish record was created.

The CLI MUST fail before calling the Console when `--version` selects a local
artifact version with no recorded Pages release. The caller SHOULD publish that
version first or provide an explicit `--release` and `--site`.

## Lifecycle Semantics

Local artifact lifecycle status MUST continue to describe local content state,
for example `pending`, `running`, `completed`, `failed`, or `archived`.

Remote publish state MUST be represented separately.

Examples:

- A generated artifact can be locally `completed` and remotely published.
- A local artifact can be published to multiple sites/routes.
- A local artifact can have old publish events even after a newer remote release
  supersedes it.
- A failed remote publish attempt MUST NOT make the local content generation
  status `failed`.

## Attempts And Failures

The CLI SHOULD record failed publish attempts when the publish reached the
Console or created an upload session.

Failed attempt events SHOULD use event type:

```text
publish_failed
```

Failure payloads MUST be safe:

- include coarse error codes and request ids when available;
- include upload session id when safe;
- include local version id/number;
- include project/site/route refs;
- MUST NOT include WorkOS tokens, Ravi access tokens, upload signed URLs, R2
  credentials, cookies, or raw file contents.

If the publish fails before the CLI can identify a local artifact, no local
event is required.

## Re-Sync And Drift

The local ledger can become stale because remote state may change from another
machine, a browser, an automation, or a future GitHub integration.

The CLI SHOULD eventually support a refresh operation that asks the Console for
remote publish mappings by local artifact id, cloud artifact id, project, and
site.

Refresh MUST treat Console state as authoritative for:

- active site release;
- route bindings;
- artifact version status;
- publish status;
- URL/hostname state;
- visibility.

Refresh SHOULD append a local event when it observes drift, for example:

```text
publish_synced
publish_superseded
publish_missing_remote
publish_conflict
```

A local event saying "published" means "this was the successful remote mapping
returned at that time." It does not guarantee that the mapping is still active.

## Multi-Route And Multi-Site

A single local artifact version MAY be published to:

- multiple routes in one site;
- multiple sites in one project;
- multiple projects when the user has access.

The local ledger MUST represent each successful remote mapping separately.

The compact metadata summary SHOULD prefer a `lastPublished` pointer plus an
array or map of known remote mappings. It SHOULD NOT assume there is only one
published URL.

## Agent UX

Agents should be able to answer:

- which local version was published;
- where it was published;
- whether it activated a site release;
- which remote artifact/version/release ids were created;
- what URL the user can open;
- whether the local view is fresh or only last-known;
- what command should be run to refresh remote state when freshness matters.

CLI output for a successful local artifact publish SHOULD include both the
remote URL and the local sync result.

## Security

Local publish metadata MUST be safe to inspect in terminal output and local
artifact details.

Local metadata MUST NOT store:

- WorkOS access tokens or refresh tokens;
- Ravi CLI access tokens;
- presigned upload URLs;
- signed upload headers;
- raw idempotency keys;
- R2 access keys or secrets;
- cookies;
- raw uploaded file contents;
- private page access tickets.

Public URLs MAY be stored. Private URLs MAY be stored as route references, but
the local ledger MUST NOT store credentials that grant access to them.

## Acceptance Criteria

- Publishing a local Ravi artifact records a local `published` event after
  Console finalization succeeds.
- The local event includes local version identity and remote artifact/version,
  publish, release, route, and URL identity when returned.
- Local artifact lifecycle status remains independent from remote publish
  status.
- A directory/file publish can still work without a local artifact record.
- Agents can inspect local artifact details and understand the last-known
  publish mappings.
- Local metadata never stores tokens, cookies, signed upload URLs, R2 secrets,
  or raw file contents.
