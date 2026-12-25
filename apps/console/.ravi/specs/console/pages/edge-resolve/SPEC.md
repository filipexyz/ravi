---
id: console/pages/edge-resolve
title: "Ravi Pages Edge Resolve"
kind: feature
domain: console
capability: pages
feature: edge-resolve
tags:
  - ravi-pages
  - edge
  - cost
  - cloudflare
  - r2
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Edge Resolve

## Intent

Ravi Pages MUST keep the Console as the control plane and move public serving
decisions to the edge data plane whenever possible.

The hot path for public pages SHOULD be:

```text
browser -> Cloudflare Worker -> edge site manifest -> R2 object
```

The hot path for public pages SHOULD NOT be:

```text
browser -> Cloudflare Worker -> Vercel API -> Postgres -> R2 object
```

## Boundary

The Console remains authoritative for:

- project, site, route, artifact, and release writes;
- private authorization;
- billing, quotas, and entitlements;
- audit and operator-visible events;
- repairing or regenerating edge manifests.

The Worker is authoritative only for serving decisions that are present in a
signed or trusted edge manifest written by the Console.

## Edge Site Manifest

Every activated Pages release SHOULD write an active site manifest to private
R2.

The active manifest MUST be scoped by hostname:

```text
sites/{hostname}/active.json
```

The active manifest MUST include:

- schema version;
- edge manifest state;
- generated timestamp;
- site id, organization id, project id, hostname, status, and default
  visibility;
- active release id, release number, and manifest hash;
- route bindings for the active release;
- artifact id, artifact version id, entrypoint, and asset base per route;
- artifact version file lists deduplicated at manifest level when possible;
- file metadata needed for public serving: path, R2 key, content type, cache
  mode, sha256, etag, and size.

Valid edge manifest states are:

- `pending`: a barrier manifest that contains no servable route metadata and
  forces the Worker to fall back to Console resolve;
- `ready`: a servable manifest for the active release;
- `failed`: a non-servable manifest or persisted state indicating the edge
  manifest write failed and Console fallback is required.

The active manifest MUST NOT include:

- WorkOS tokens;
- Ravi session cookies;
- Pages session tokens;
- R2 credentials;
- presigned upload URLs;
- private user identity;
- billing provider secrets.

## Public Resolve

For a request to a public route, the Worker SHOULD resolve from the active site
manifest without calling the Console.

The Worker MUST serve from an edge manifest only when the manifest state is
`ready`. Manifests without a valid state MUST fall back to Console resolve.

The Worker MUST still enforce:

- hosted hostname shape;
- safe path normalization;
- reserved `/_ravi/*` namespace;
- final R2 key prefix ownership;
- route matching priority and specificity;
- public visibility.

If the manifest is missing, invalid, stale beyond the local cache window, or
does not contain enough information to serve safely, the Worker MAY fall back to
the Console resolve endpoint.

When falling back from a public edge miss, the Worker SHOULD send a coarse
edge-miss reason to the Console resolve endpoint. Valid reasons are operational
states such as manifest missing, manifest unreadable, manifest invalid, host
mismatch, route miss, reserved asset miss, file miss, and private session
authorization.

The Console resolve endpoint MAY repair the active edge manifest after a
successful public fallback resolve. Repair MUST be server-side, must use the
current database active release, and must write the same ready manifest format
as release activation. The Worker MUST NOT write or mutate active site
manifests.

Automatic repair MUST NOT change the HTTP response semantics of the fallback
request. The Console SHOULD schedule repair after the fallback response is
created so the first request does not block on a manifest rewrite. If repair
fails, the resolved request may still be served through the control plane, and
the failure MUST be persisted through edge manifest state or audit when
possible.

Automatic repair SHOULD use a short cooldown for recently failed or pending
manifest states so storage failures do not turn public traffic into repeated
write attempts.

## Activation Consistency

Release activation MUST NOT expose an uncommitted release through the edge
manifest.

Release activation MUST NOT leave a stale public edge manifest serving an old
release when the authoritative Console database has moved to a newer release or
to private visibility.

To preserve consistency, activation SHOULD use this sequence:

```text
1. Write a pending barrier manifest to sites/{hostname}/active.json.
2. Start a short database transaction.
3. Create or activate the site release.
4. Commit the database transaction.
5. Write the ready active site manifest for the committed release.
6. Persist ready or failed edge manifest state and audit the result.
```

R2 writes MUST NOT happen while holding a database transaction open. For a new
release, the Console SHOULD allocate the intended release id before the
transaction, write the pending barrier using that id, and then create the
release with that id inside the transaction.

HTTP writes for pending and ready active site manifests MUST send an explicit
byte length, such as `content-length`, because S3-compatible object stores may
reject chunked JSON PUT requests.

The pending barrier manifest MUST contain no servable object metadata.

If the pending barrier manifest cannot be written, activation MUST fail before
the database active release pointer changes.

If any later step fails after a pending barrier was written but before the
ready manifest is written, the Console SHOULD immediately repair
`sites/{hostname}/active.json` from the current database active release when one
exists.

If the ready manifest write fails after the database commit, the active release
MUST remain authoritative in the Console, the edge manifest state MUST be marked
`failed`, an audit event MUST be emitted, and the Worker MUST fall back to
Console resolve instead of serving stale edge content.

Ready manifest writers MUST re-check the current database active release before
and after writing `active.json`. If a newer activation superseded the writer,
the writer MUST NOT persist a ready state for the old release and SHOULD rewrite
a non-servable pending barrier for the newer active release.

Re-activating an existing release MUST follow the same barrier-then-ready
sequence.

The Console SHOULD provide or retain an operator repair path that rewrites the
ready active site manifest for the current database active release.

## Private Resolve

Private routes MUST NOT be served only from the edge manifest.

If the edge manifest identifies a route as private and the request has no Pages
session cookie, the Worker MAY redirect to Console private auth without first
calling Console resolve.

If the request has a Pages session cookie, the Worker MUST call Console resolve
so Ravi-owned permissions are rechecked against current server-side state.

## Cache And Cost Policy

The Worker MAY keep a short in-isolate cache of the active site manifest.

Until explicit purge or versioned pointer invalidation exists, the default
manifest cache window MUST be `0` seconds. Operators MAY configure a positive
TTL only when they accept the freshness window or have an invalidation path.
The cache TTL MUST be configurable and capped.

Public immutable asset URLs under:

```text
/_ravi/assets/{artifact_id}/{artifact_version_id}/{asset_path}
```

are the safest high-cache path.

Entrypoints such as `/` and `/pitch` SHOULD use conservative cache headers
unless explicit purge or versioned route URLs are implemented.

## Enterprise-First Rollout

Ravi Pages billing starts enterprise-first.

Enterprise customers MAY receive manually negotiated quotas, allowlists, and
operational limits before self-serve plans exist.

Self-serve plan names MUST NOT be hardcoded into serving code. Serving code
SHOULD consume entitlement and quota decisions from the Console control plane.

## Acceptance Criteria

- A public request can be served from the Worker and R2 without invoking the
  Console resolve API.
- A private request with no Pages session redirects to Console auth without
  exposing R2 object metadata.
- A private request with a Pages session still calls Console resolve.
- A missing or invalid edge manifest falls back to Console resolve.
- Activating a release writes an active site manifest.
- Re-activating an existing release rewrites the active site manifest without
  re-uploading artifact files.
- Activation never serves an uncommitted release through the edge manifest.
- R2 manifest writes do not run inside database transactions.
- Failed post-barrier publishes repair the active edge manifest from the current
  database active release when one exists.
- Failed ready manifest writes are visible through persisted state and audit,
  and public traffic falls back to Console resolve.
- Public fallback resolves for missing or stale edge manifests can repair the
  active manifest for the current active release without user intervention.
- Superseded ready manifest writers do not leave an older release marked ready
  at the edge.
- Edge manifests avoid duplicating artifact version file lists across multiple
  route bindings.
- Specs describe enterprise-first cost and plan policy.
