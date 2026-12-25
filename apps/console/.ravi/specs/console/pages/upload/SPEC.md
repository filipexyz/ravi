---
id: console/pages/upload
title: "Ravi Pages Upload"
kind: feature
domain: console
capability: pages
feature: upload
tags:
  - ravi-pages
  - upload
  - object-storage
  - artifacts
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Upload

## Intent

Upload is the data plane between local artifact files and private object
storage.

The Console MUST keep publish authorization, audit, validation, and release
activation in the control plane. Artifact bytes SHOULD go from the CLI directly
to private object storage so large sites do not flow through Next.js request
bodies.

## Phase 1 Contract

Phase 1 MUST implement direct staged uploads to private object storage:

```text
CLI builds package manifest
CLI creates upload session in Console
Console returns scoped upload policy per file
CLI PUTs files directly to storage staging keys
CLI finalizes upload session in Console
Console verifies staged objects
Console promotes staged objects to immutable final keys
Console writes immutable manifest object
Console creates artifact version and optional site release
Worker serves final object keys through route resolution
```

The CLI source MAY be either a filesystem package or a local Ravi artifact
version. In both cases the upload data plane receives the same package manifest
shape. Filesystem sources are an ergonomic input. Local artifact sources are the
preferred semantic path when a Ravi artifact/version already exists.

The Console MUST NOT activate a Pages release until every required staged object
has been verified and promoted.

## API Boundary

The CLI-facing API MUST use bearer-authenticated `/api/cli/*` endpoints:

```text
POST /api/cli/artifacts/upload-sessions
POST /api/cli/artifacts/publish
```

`POST /api/cli/artifacts/upload-sessions` MUST accept:

```json
{
  "projectRef": "project-slug-or-id",
  "siteRef": "optional-site-slug-or-id",
  "idempotencyKey": "optional-client-key",
  "packageManifest": {
    "entrypoint": "index.html",
    "basePath": "/",
    "files": [
      {
        "path": "index.html",
        "sha256": "...",
        "sizeBytes": 1234,
        "contentType": "text/html; charset=utf-8"
      }
    ]
  }
}
```

The response MUST include a per-file upload policy:

```json
{
  "uploadSession": {
    "id": "upl_...",
    "expiresAt": "2026-05-10T14:00:00.000Z"
  },
  "uploadPolicy": {
    "driver": "object_storage",
    "directUpload": true,
    "stagingPrefix": "staging/org/.../upload/upl_...",
    "files": [
      {
        "path": "index.html",
        "stagingKey": "staging/org/.../upload/upl_.../index.html",
        "method": "PUT",
        "url": "https://...",
        "headers": {
          "content-type": "text/html; charset=utf-8"
        }
      }
    ]
  }
}
```

The exact URL signing implementation MAY use a provider-specific API, but the
policy MUST be short-lived and scoped to the upload session's staging prefix.
Clients MUST treat returned upload headers and URLs as opaque one-time upload
instructions.

Signed upload URLs, authorization query parameters, request signatures, and
temporary upload credentials are secrets. They MUST be returned only in the
immediate upload policy response, MUST NOT be persisted in durable product
tables, MUST NOT be copied into audit metadata, and MUST NOT be printed in CLI
publish results after upload/finalize completes.

Durable upload session records MAY persist a redacted policy summary containing
driver, direct-upload mode, staging prefix, expiry, file paths, staging keys,
methods, and non-secret header names or values needed for debugging. They MUST
NOT persist presigned URLs or provider credential material.

`POST /api/cli/artifacts/publish` MUST finalize the session using the same
manifest shape. Finalize MUST treat the upload session as the source of truth
for organization, project, site, actor, staging prefix, and expiry.

## Storage Driver

Production MUST use a durable private object storage driver.

The storage driver MUST support:

- generating per-file staged upload policies;
- verifying staged object existence before finalize;
- checking staged object size against the submitted manifest;
- checking staged object metadata for the submitted `sha256`;
- copying/promoting staged objects to immutable final keys;
- writing the immutable package manifest object;
- returning final object keys for every artifact file.

HTTP object-storage writes for JSON manifest objects MUST send an explicit byte
length, such as `content-length`, and MUST NOT rely on chunked transfer when the
provider requires known-length PUT requests.

Multi-file finalize SHOULD verify and promote staged objects with bounded
concurrency instead of strictly serial object-storage I/O. The bound MUST be
configurable and capped so large packages finish within request time budgets
without creating unbounded fan-out against the storage provider.

Metadata-only storage MAY exist for local tests and development, but MUST be
explicitly enabled by environment. It MUST NOT be the production default.

## Object Keys

Staging keys MUST be upload-session scoped:

```text
staging/org/{organization_id}/project/{project_id}/upload/{upload_session_id}/{path}
```

Final keys MUST be immutable artifact-version keys:

```text
org/{organization_id}/project/{project_id}/artifact/{artifact_id}/version/{artifact_version_id}/{path}
```

Manifest keys SHOULD use:

```text
org/{organization_id}/project/{project_id}/artifact/{artifact_id}/version/{artifact_version_id}/manifest.json
```

The Worker MUST only serve final keys returned by Console route resolution. It
MUST NOT serve staging keys.

## Validation

Upload session creation MUST validate:

- actor can publish to the project;
- site belongs to the project when `siteRef` is provided;
- when publish intent is present and `siteRef` is omitted, the server resolves
  the project's default Pages host;
- package paths follow `console/pages/routing` and reserved namespace rules;
- entrypoint exists in the package manifest;
- object count and total size are within configured limits;
- content types are safe or safely defaulted;
- idempotency key returns the existing active, unexpired session for the same
  actor, operation, and manifest.

Finalize MUST validate:

- upload session exists, belongs to the actor's organization, and is not expired;
- upload session is not already failed;
- repeated finalize with the same idempotency key returns the original result;
- every manifest file has a matching staged object;
- staged object size matches `sizeBytes`;
- staged object metadata contains the submitted `sha256`;
- no release is activated until promotion and artifact version creation succeed.

When direct upload is enabled, the CLI MUST fail before finalize if the Console
does not provide an upload request for every manifest file. Skipping files is
allowed only when the upload policy explicitly disables direct upload, such as
metadata-only local development mode.

If validation fails, the publish MUST be marked failed, the upload session MUST
be marked failed or expired, and `page_sites.active_release_id` MUST NOT change.

Finalize failures that map to internal 5xx-style public errors, such as
`publish_storage_failed`, MUST emit safe operator telemetry in addition to
audit/log records. Telemetry SHOULD include the request id, finalize phase,
duration, organization/project/site ids, object count, total bytes, coarse
public error code, sanitized provider reason/status, and release/publish ids
when known. Telemetry MUST NOT include upload URLs, provider credentials, raw
HTML, raw manifests, bearer tokens, or unredacted customer content.

## Limits

Phase 1 SHOULD start with simple single-part PUT uploads.

Multipart upload MAY be deferred until file sizes require it. The first
implementation SHOULD set conservative limits for:

- max files per artifact;
- max total bytes per artifact;
- max bytes per file;
- upload session TTL.

These limits MUST be enforced before signed upload URLs are issued.

## CLI Behavior

`ravi pages publish` MUST:

- build and validate the package manifest locally before creating the upload
  session;
- accept a local artifact id source when available, resolve its selected local
  version, and publish that version's local file/blob assets;
- preserve local artifact identity as `localArtifactId` when the source is a
  Ravi artifact;
- send the manifest summary when creating the upload session;
- upload every file in `uploadPolicy.files`;
- include all required signed headers in each upload;
- fail before finalize if any upload fails;
- call finalize only after every required file upload returns success;
- print the published URL when the Console returns one.

`ravi artifacts publish` MAY continue to expose the generic artifact publish
primitive, but Pages-oriented docs, prompts, and operator runbooks SHOULD use
`ravi pages publish`.

The CLI MUST NOT require a `--console` flag for the default Console. It MAY keep
`--console` as an override for non-default environments.

## Error Model

Public CLI errors MUST remain coarse:

- `PAYLOAD_INVALID` for manifest/path/entrypoint issues;
- `PAYLOAD_INVALID` with an actionable Pages-site message when the requested
  site/host does not exist in the authorized project;
- `PROJECT_ACCESS_DENIED` for unavailable project scope or true project access
  denial;
- `PUBLISH_NOT_ALLOWED` for publish permission failures;
- `SERVER_UNAVAILABLE` for storage signing, object storage, or control-plane outages.

Detailed storage provider errors, rejected path reasons, and slug details MUST
stay in audit events or operator logs.

## Acceptance Criteria

- A local directory with `index.html` can be uploaded directly to object storage and
  finalized as an immutable artifact version.
- A site route can be activated only after every object exists in final storage.
- Opening `https://{site}.ravi.page/` returns bytes from private storage through
  the Worker.
- Staging objects are never served publicly.
- Failed upload or finalize does not activate a new release.
- Retrying with the same idempotency key does not create duplicate versions.
