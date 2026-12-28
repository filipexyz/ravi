---
id: console/managed-runtime/installations
title: "Organization Installation Identity And Desired State"
kind: feature
domain: console
capability: managed-runtime
feature: installations
tags:
  - managed-runtime
  - installations
  - bootstrap
  - desired-state
  - cli
owners:
  - ravi-console
status: draft
normative: true
---

# Organization Installation Identity And Desired State

## Decision Snapshot

A Ravi installation can belong to the organization instead of a person.

- `ravi login` keeps issuing person credentials: `subject_type = user`,
  `user_id` set, membership required.
- An organization installation is created by an owner/admin, receives a
  single-use bootstrap token, and exchanges it for an installation credential:
  `subject_type = installation`, `user_id = null`, no membership.
- The Console stores the desired manifest (`install.yaml` as JSON) and the last
  derived summary the installation reported. It never stores provider
  credentials, message content, prompts, tool payloads, or raw logs.
- Revocation of an organization installation is a tombstone
  (`status = decommissioned`). The machine fingerprint is burned inside the
  organization, so the same machine cannot bootstrap a new installation.
- The Console screen shows state, version, last seen, applied hash, and drift.
  It never shows a bootstrap token after creation and never shows message
  content.

This specification is the source of truth for the Console half. The OSS CLI
(`ravi install` / reconciler) is a separate delivery and MUST consume this
contract without reimplementing policy, authorization, or redaction.

## Identity Model

`local_installations.user_id` and `cli_sessions.user_id` are nullable.
Both tables carry `subject_type`:

| subject_type | user_id | membership | Accepted routes |
| --- | --- | --- | --- |
| `user` | required | required and active | every person `/api/cli/**` route |
| `installation` | null | none | `/api/cli/installations/<own-id>/desired`, `/api/cli/installations/<own-id>/state`, `/api/cli/auth/refresh` |

Rules:

1. A person credential is never accepted on installation routes.
2. An installation credential is never accepted on person routes, including
   `/api/cli/me`, `/api/cli/auth/logout`, projects, artifacts, inbox, and traces.
3. An installation credential is scoped to its own installation id. Any other
   id answers `403 INSTALLATION_MISMATCH`.
4. Installation scopes are exactly `console.installations.read`,
   `console.installations.write`, and `console.projects.link`.
5. Organization identity, status, authorization, hashes, TTLs, and audit stay in
   Console. The installation only pulls desired state and reports a summary.
6. An `installation` credential without a person MUST NOT be used for
   publishing attribution that requires a member's project grants.

## Bootstrap Tokens

`installation_bootstrap_tokens` stores only the SHA-256 hash of a token.

| Field | Rule |
| --- | --- |
| `token` | `ravi_bst_` + 32 random bytes, base64url; returned once, never stored |
| `token_hash` | unique, `sha256:<hex>` |
| `organization_id` | organization that owns the installation |
| `installation_id` | the installation being bootstrapped |
| `created_by_user_id` | owner/admin who created it; `null` if the person is deleted |
| `expires_at` | 15 minutes after creation |
| `used_at` | set inside the exchange transaction; a second use answers 409 |
| `revoked_at` | set when the Console revokes the token |

Rules:

1. Exchange is single-use and transactional (`SELECT ... FOR UPDATE`).
2. An invalid, expired, used, or revoked token never creates a session.
3. Bootstrap refuses `403 INSTALLATION_REVOKED` when the installation is not
   `active`/`decommissioned` or the organization is not active.
4. When the caller supplies a machine fingerprint that matches a
   `decommissioned` installation of the same organization, bootstrap refuses
   `403 INSTALLATION_REVOKED`. This is the burned fingerprint.
5. Tokens are never logged, audited verbatim, or returned by a read endpoint.

## State Model

`local_installations` adds:

- `install_state`: `requested`, `bootstrapped`, `configured`, `healthy`,
  `live`, `blocked_human`, `drifted`, `degraded`, `revoked`,
  `decommissioned`;
- `install_state_reason`: short machine reason, never free text from the host;
- `desired_json`, `desired_version`, `desired_hash`;
- `applied_hash`;
- `observed_json` (the last accepted state payload);
- `state_reported_at`;
- `decommissioned_at`, `decommission_reason`.

Rules:

1. Creation starts at `requested` with `desired_version = 1`.
2. Bootstrap moves the installation to `bootstrapped`.
3. Reporting `healthy` while `applied_hash != desired_hash` is stored as
   `drifted` with reason `applied_hash_differs_from_desired`.
4. A decommissioned installation cannot bootstrap, report, or refresh.
5. `revoked` remains the terminal status for a person's computer, because a new
   `ravi login` can revive it. `decommissioned` is terminal for an organization
   installation.

## Payload Contracts

### Create (person credential, organization owner/admin)

`POST /api/cli/installations` `201`

```json
{
  "name": "cliente-acme",
  "desired": { "version": 1, "runtime": {}, "channels": {} }
}
```

```json
{
  "version": 1,
  "installation": {
    "id": "uuid",
    "name": "cliente-acme",
    "organizationId": "uuid",
    "subjectType": "installation",
    "installState": "requested"
  },
  "bootstrapToken": "ravi_bst_…",
  "bootstrapTokenExpiresAt": "2026-10-20T21:48:10.000Z",
  "desired": { "version": 1, "hash": "sha256:…", "desired": {} }
}
```

The response is the only time the plaintext bootstrap token exists.

### Bootstrap (no credential)

`POST /api/cli/installations/bootstrap` `200`

```json
{
  "token": "ravi_bst_…",
  "installation": {
    "name": "cliente-acme",
    "hostname": "acme-vm",
    "platform": "linux-x64",
    "raviVersion": "3.270101.1",
    "machineFingerprint": "machine-key"
  }
}
```

```json
{
  "version": 1,
  "subjectType": "installation",
  "installation": {
    "id": "uuid",
    "name": "cliente-acme",
    "hostname": "acme-vm",
    "platform": "linux-x64",
    "raviVersion": "3.270101.1",
    "status": "active",
    "installState": "bootstrapped",
    "lastSeenAt": "2026-10-20T21:33:10.000Z"
  },
  "organization": { "id": "uuid", "slug": "acme", "name": "Acme" },
  "cliSession": {
    "id": "uuid",
    "status": "active",
    "expiresAt": "2026-11-19T21:33:10.000Z",
    "lastUsedAt": "2026-10-20T21:33:10.000Z"
  },
  "scopes": [
    "console.installations.read",
    "console.installations.write",
    "console.projects.link"
  ],
  "tokenType": "Bearer",
  "accessToken": "…",
  "accessTokenExpiresAt": "2026-10-20T21:48:10.000Z",
  "expiresIn": 900,
  "refreshToken": "ravi_crt_…",
  "refreshTokenExpiresAt": "2026-11-19T21:33:10.000Z",
  "desired": {
    "organizationId": "uuid",
    "installationId": "uuid",
    "name": "cliente-acme",
    "version": 1,
    "hash": "sha256:…",
    "desired": {}
  }
}
```

### Desired (installation credential)

`GET /api/cli/installations/<id>/desired` `200`

```json
{
  "organizationId": "uuid",
  "installationId": "uuid",
  "name": "cliente-acme",
  "version": 1,
  "hash": "sha256:…",
  "desired": { "version": 1, "runtime": {}, "channels": {} }
}
```

`hash` is `sha256` of the desired JSON with object keys sorted recursively by
Unicode code point and array order preserved. It is NOT locale collation:
the same manifest must hash the same in every environment.

Canonical vector (`canonicalDesiredJson` in `src/server/cli/installations.ts`):

```
input:  { "channels": { "slack": { "enabled": true }, "Slack-Alerts": { "enabled": false } },
          "runtime": { "provider": "claude", "model": "sonnet" },
          "version": 1, "_notes": ["b", "a"], "a": 1, "A": 2 }
string: {"A":2,"_notes":["b","a"],"a":1,"channels":{"Slack-Alerts":{"enabled":false},"slack":{"enabled":true}},"runtime":{"model":"sonnet","provider":"claude"},"version":1}
hash:   sha256:5c39eb28ed0460c3ae11fa469219febf785bc0e61b211f92b2587ce0dde21ed2
```

### State (installation credential)

`POST /api/cli/installations/<id>/state` `200`

Request (strict schema; unknown fields are rejected):

```json
{
  "state": "healthy",
  "raviVersion": "3.270101.1",
  "appliedHash": "sha256:…",
  "desiredVersion": 1,
  "drift": [{ "resource": "config", "key": "channels.slack", "field": "enabled" }],
  "doctor": { "checks": [{ "id": "nats_reachable", "ok": true }] },
  "gates": [{ "id": "slack_installed", "state": "blocked", "requires": "human" }],
  "instances": 1,
  "channels": 1
}
```

`doctor` is a nested object: `{ "checks": [{ "id", "ok", "error"? }] }`.

Response:

```json
{
  "installation": {
    "id": "uuid",
    "name": "cliente-acme",
    "hostname": "acme-vm",
    "platform": "linux-x64",
    "raviVersion": "3.270101.1",
    "status": "active",
    "installState": "healthy",
    "lastSeenAt": "2026-10-20T21:34:10.000Z"
  },
  "drift": false,
  "desired": {
    "organizationId": "uuid",
    "installationId": "uuid",
    "name": "cliente-acme",
    "version": 1,
    "hash": "sha256:…",
    "desired": {}
  }
}
```

Allowed `state` values in a report: `bootstrapped`, `configured`, `healthy`,
`blocked_human`, `drifted`, `degraded`. `requested`, `live`, `revoked`, and
`decommissioned` are Console-owned.

The payload never carries chat messages, prompts, tool inputs/outputs, provider
tokens, secrets, or logs. Doctor entries are ids plus a short bounded error.

### Refresh (installation credential)

`POST /api/cli/auth/refresh` with `{ "refreshToken": "ravi_crt_…" }` returns the
same shape as bootstrap for `subject_type = installation`. Rotating an already
rotated token revokes the session (`401 AUTH_EXPIRED`), as in the person path.

## Revocation And Tombstone

Revoking an organization installation in Console:

1. sets `status = decommissioned`, `installState = decommissioned`,
   `decommissioned_at`, and a bounded `decommission_reason`;
2. revokes its CLI sessions, actor bindings, consents, and pending approvals;
3. writes `local_installation.decommissioned` audit;
4. keeps `machine_fingerprint_hash`, which burns that machine for the
   organization.

A `decommissioned` installation cannot bootstrap again, cannot refresh, and
cannot report state. A bootstrap token issued before revocation is refused.

## Console Surface

The installations list (Console billing/manage screen) shows for each
organization installation: name, organization, subject type, state badge,
`ravi` version, last seen, desired version, applied hash, and drift/state reason.
It shows no bootstrap token after creation and no message content.

## Out Of Scope

Provisioning the VM, multi-tenant placement, Omni, provider broker, billing
policy, and the OSS reconciler. Those consume this contract but do not change
it without a spec update.
