---
id: console/auth/local-ravi-link
title: "Local Ravi Link"
kind: feature
domain: console
capability: auth
status: draft
normative: true
owners:
  - ravi-console
applies_to:
  - src/app/api
  - src/server/console
  - src/server/db/schema.ts
  - WorkOS AuthKit
  - WorkOS CLI Auth
tags:
  - auth
  - workos
  - cli
  - artifacts
  - publish
---

# Local Ravi Link

## Intent

Local Ravi Link lets a user's local `ravi` CLI bind to a Ravi Console account so
the local runtime can publish artifacts into Ravi Cloud without copying browser
session cookies or provider secrets.

WorkOS proves the human identity and organization context. Ravi Console owns the
operational authorization, token lifecycle, artifact publish policy, and audit
trail.

## Product Boundary

- This is a Ravi Console capability.
- Full server storage, product policy, artifact publish rules, quotas, billing,
  hosted URLs, and private asset auth MUST live in the Console app
  (`apps/console`), never in the CLI.
- Open-source `ravi.bot` MAY contain the public CLI client contract needed to
  request a link, store local credentials, refresh a Ravi API token, and call
  stable Console APIs.
- Open-source `ravi.bot` MUST NOT contain Ravi Cloud commercial policy,
  `ravi.page` hosting rules, billing enforcement, or private asset serving
  implementation.

## Flow

The default link flow MUST be browser-based OAuth for a public CLI client:

1. User runs `ravi login`.
2. CLI requests Console auth configuration.
3. CLI starts the Console-owned OAuth device authorization flow.
4. CLI prints a user code and opens the Console verification URL when possible.
5. User authenticates at `console.ravi.bot` through WorkOS AuthKit.
6. Console shows an organization picker whenever the user has more than one
   active Ravi organization membership.
7. User approves the CLI device code for the selected Ravi organization.
8. CLI polls the Console exchange endpoint with the device code.
9. Console consumes the approved device code, resolves Ravi-owned user,
   organization, and membership records, then creates or updates a local
   installation.
10. Console issues Ravi-owned CLI credentials scoped to that installation.
11. CLI stores only Ravi CLI credentials locally.
12. Publish and project APIs use Ravi CLI credentials, not browser cookies.

The Console MUST treat WorkOS tokens as identity bootstrap material. It MUST NOT
use WorkOS as the durable authorization store for artifact publishing.

CLI sessions are always organization-scoped. The CLI MUST NOT require users to
pass an organization slug or id in the terminal during login. Console MUST
resolve a real Ravi organization during browser approval, and MUST show a picker
whenever more than one active Ravi membership is available. Console MUST NOT
invent or silently select a fallback organization for CLI auth.

## Ravi-Owned Identity

Every linked CLI session MUST resolve to Ravi-owned records:

- `user`
- `organization`
- `organization_membership`
- `local_installation`
- `cli_session`

Product code MUST authorize against Ravi-owned IDs. WorkOS IDs MAY be stored
only as provider mapping/provenance fields.

## Local Installation Model

The server model SHOULD include:

```text
local_installations
  id
  user_id
  name
  hostname
  platform
  machine_fingerprint_hash
  ravi_version
  status active|revoked
  capabilities_json
  metadata_json
  first_seen_at
  last_seen_at
  revoked_at
  created_at
  updated_at
```

`machine_fingerprint_hash` MAY help humans recognize a device, but it MUST NOT
be the sole authorization factor.

The Console UI SHOULD let users list, rename, and revoke local installations.

Legacy installation rows MAY carry an `organization_id` provenance field, but
that field MUST NOT authorize multi-org Console access or remote-control
streams. Organization access belongs to an explicit CLI session or relay
organization grant.

## Relationship To `ravi link`

`ravi login` enrolls a local installation and issues organization-scoped CLI
credentials. It does not bind a local contact identity to the Console user.

`ravi link` is a separate command. After ambient local resolution, the CLI
calls `console/ravi-link` to persist `console_user_id` ↔ `contact_id` on the
installation. That binding is how later turns select the user's Console
connectors. It MUST NOT store connector tokens and MUST NOT replace login,
refresh, or device authorization.

## Relationship To Remote Control Relay

CLI linking establishes Ravi account, installation, and organization-scoped
API credentials. It does not itself expose the installation for remote control.

Relay enrollment, controller pairing, organization grants, and relay
credentials are separate capabilities governed by `console/event-plane`.
Console MAY reuse the authenticated account and `local_installation_id` during
enrollment, but MUST issue a distinct relay-scoped credential. CLI access or
refresh tokens, browser cookies, pairing artifacts, and relay credentials MUST
NOT be interchangeable.

Revoking the complete local installation MUST revoke its CLI sessions and relay
enrollments. Logging out or revoking one organization CLI profile MUST NOT
silently revoke unrelated profiles or relay grants unless the user explicitly
requests that broader operation.

## CLI Session Model

The server model SHOULD include:

```text
cli_sessions
  id
  local_installation_id
  organization_id
  user_id
  refresh_token_hash
  access_token_jti
  scopes_json
  status active|revoked|expired
  expires_at
  last_used_at
  revoked_at
  created_at
  updated_at
```

Access tokens SHOULD be short-lived. Refresh tokens MUST be high entropy,
rotated on use, and stored server-side only as hashes.

Refresh token reuse outside a short local race grace MUST revoke the affected
CLI session and SHOULD emit a security audit event. Duplicate refresh attempts
inside that race grace SHOULD fail without revoking the session, because local
Ravi daemons and one-off CLI commands may briefly overlap while sharing the same
installation credentials.

## Scopes

Initial CLI scopes SHOULD be Ravi-owned capabilities:

- `console.me.read`
- `console.projects.read`
- `console.projects.link`
- `artifacts.read`
- `artifacts.publish`
- `artifacts.versions.read`

Scopes MUST be checked with organization and project permissions. A valid CLI
token alone MUST NOT authorize cross-organization or cross-project access.

When more than one Ravi organization is available to the user and the WorkOS
token does not carry an organization claim, CLI login MUST fail with a clear
instruction to pass an organization slug or id.

## API Surface

The Console SHOULD expose a versioned CLI API:

```text
GET  /api/cli/auth/config
POST /api/cli/auth/exchange
POST /api/cli/auth/refresh
POST /api/cli/auth/logout
GET  /api/cli/me
GET  /api/cli/projects
POST /api/cli/projects/link
POST /api/cli/artifacts/publish
GET  /api/cli/artifacts/:id
GET  /api/cli/artifacts/:id/versions
```

`/api/cli/auth/config` MUST return only public client metadata and endpoint
configuration.

`/api/cli/auth/exchange` MUST validate the WorkOS token server-side before
creating a Ravi CLI session.

When the WorkOS token is org-scoped, Console MUST map common role claim
shapes (`role`, `roles[]`, `{ slug }`, `organization_role`) using the
WorkOS boundary rules in `console/workos`. `member` maps to `viewer`. If
the mapped role is missing, Console MUST try an existing Ravi membership
linked to that WorkOS organization before failing. First-time org sync
MUST NOT invent `owner` or otherwise elevate privilege. The denied error
MUST keep code `ORG_ACCESS_DENIED` and MUST be actionable.

`/api/cli/auth/refresh` MUST rotate refresh tokens.

Mutation endpoints MUST emit audit events.

## Publish Authorization

`POST /api/cli/artifacts/publish` MUST verify:

- CLI session is active.
- Local installation is active.
- User membership is active.
- Organization matches the token and target project.
- Target project exists and belongs to the organization.
- User has permission to publish to the target project.
- Requested artifact visibility is allowed by organization/project policy.
- Request payload satisfies size, asset, manifest, and content validation.

Publish MUST create immutable artifact versions. Updating an artifact MUST NOT
overwrite prior versions.

Denied publish attempts SHOULD emit audit events with a safe reason code.

## Token Storage Boundary

The Console MUST NOT expose WorkOS API keys, WorkOS client secrets, provider
tokens, browser cookies, refresh tokens, or vault secrets to the CLI.

The CLI SHOULD store Ravi refresh credentials in the OS keychain when available.
File fallback MUST be permissioned to the current user only.

## Audit Events

The Console MUST audit:

- local installation created;
- local installation renamed;
- local installation revoked;
- CLI session created;
- CLI session refreshed when useful for security analysis;
- refresh token reuse detected;
- CLI logout/revocation;
- artifact publish allowed;
- artifact publish denied;
- project link action from CLI.

Audit events MUST include organization id, user id, local installation id,
actor type, target type, target id when safe, request id, and safe metadata.

Audit events MUST NOT include raw tokens, auth cookies, provider secrets, local
filesystem paths that reveal sensitive user data, or raw artifact contents.

## Failure Model

User-facing errors SHOULD be stable and safe:

- `AUTH_REQUIRED`
- `AUTH_PENDING`
- `AUTH_EXPIRED`
- `INSTALLATION_REVOKED`
- `ORG_ACCESS_DENIED`
- `PROJECT_ACCESS_DENIED`
- `PUBLISH_NOT_ALLOWED`
- `PAYLOAD_INVALID`
- `RATE_LIMITED`
- `SERVER_UNAVAILABLE`

Internal logs MAY keep richer diagnostic details if secrets are redacted.

## Acceptance Criteria

- A user can run `ravi login` and link the local CLI without handling client
  secrets.
- Console can map the WorkOS-authenticated user to Ravi-owned user,
  organization, and membership records.
- Console can show and revoke linked local installations.
- CLI can refresh Ravi-owned credentials without repeating browser login.
- A revoked installation cannot publish artifacts.
- Artifact publish creates an immutable version and emits audit events.
- Browser sessions, provider connections, and CLI credentials remain separate
  security domains.
