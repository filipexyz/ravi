---
id: console/managed-runtime/installations
title: "Organization Installation Identity Checks"
kind: checks
domain: console
capability: managed-runtime
feature: installations
owners:
  - ravi-console
status: draft
normative: false
---

# Organization Installation Identity Checks

## Contract Checks

- `local_installations.user_id` and `cli_sessions.user_id` are nullable; both
  tables default `subject_type = user`.
- A `user` session still requires an active user, active organization, and
  active membership on every person route.
- An `installation` session has `user_id = null` and scopes exactly
  `console.installations.read`, `console.installations.write`,
  `console.projects.link`.
- A person credential on an installation route answers `401 AUTH_REQUIRED`.
- An installation credential on a person route answers `401 AUTH_REQUIRED` and
  is audited as `installation_subject_on_user_route`.
- Desired and state routes answer `403 INSTALLATION_MISMATCH` for any id other
  than the credential's own installation.
- A bootstrap token is stored only as `sha256:<hex>`, is unique, expires in 15
  minutes, and is consumed inside one transaction.
- Second use answers `409 BOOTSTRAP_TOKEN_USED`; expired answers `401
  BOOTSTRAP_TOKEN_EXPIRED`; unknown answers `401 BOOTSTRAP_TOKEN_INVALID`.
- A revoked organization installation answers `403 INSTALLATION_REVOKED` on
  bootstrap, desired, state, and refresh.
- A burned machine fingerprint in the organization answers `403
  INSTALLATION_REVOKED` on bootstrap.
- Reporting `healthy` with a different `appliedHash` stores `drifted`.
- A state report with unknown fields, message text, logs, secrets, or provider
  tokens answers `400 PAYLOAD_INVALID`.
- Revoking an organization installation sets `decommissioned`, revokes its CLI
  sessions and bindings, and keeps the fingerprint hash.
- The installations list shows state, version, last seen, desired version,
  applied hash, and reason; it never shows a bootstrap token after creation.
- `ravi login` continues to issue `subject_type = user` and pass `/api/cli/me`.
- Installation refresh returns the bootstrap credential shape; refresh-token
  reuse revokes the session.

## Focused Validation

```bash
bun test src/server/cli/installations.test.ts src/server/cli/tokens.test.ts src/server/cli/errors.test.ts
bun run typecheck
bun run lint
```

Database-backed checks, when a migrated test database is available:

```bash
CONNECTORS_TEST_DATABASE_URL=postgres://… DATABASE_URL=postgres://… \
  bun test src/server/connectors/installations.db.test.ts
```

Manual negative checks (never with production data):

1. Create an installation, bootstrap it, confirm desired is readable and state
   is writable.
2. Try desired/state with another installation id → `INSTALLATION_MISMATCH`.
3. Try `/api/cli/me` with the installation token → `AUTH_REQUIRED`.
4. Revoke, then retry bootstrap with the same machine fingerprint → refused.
5. Reuse the consumed bootstrap token → `BOOTSTRAP_TOKEN_USED`.
