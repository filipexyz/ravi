---
id: console/auth/local-ravi-link
mode: checks
---

# Local Ravi Link / CHECKS

## Static Checks

- No WorkOS client secret is exposed through `/api/cli/auth/config`.
- No raw token is written to Postgres, audit events, logs, or browser payloads.
- Refresh tokens are stored only as hashes.
- Token refresh rotates refresh token material.
- Local installation revocation is checked on every CLI request.
- Organization and project authorization are checked server-side.
- Org-scoped WorkOS CLI tokens with `member`, `{ slug }`, or `roles[]`
  either map without elevation or fail with actionable `ORG_ACCESS_DENIED`.
- `/cli/authorize` shows `ORG_ACCESS_DENIED` and empty-membership recovery
  text instead of a generic blank failure.
- CLI linking does not enable remote control or mint a relay credential.
- Relay enrollment reuses Ravi-owned installation identity but issues a distinct
  scoped credential and explicit organization/client grants.
- Revoking the installation revokes all associated CLI and relay access;
  revoking one CLI profile does not revoke unrelated relay grants implicitly.

## Login Smoke

```bash
ravi login --console https://console.ravi.bot
ravi whoami --json
```

Expected:

- browser auth completes through WorkOS;
- when multiple Ravi organizations are available, the Console browser approval
  screen shows an organization picker before approving the CLI device code;
- CLI receives Ravi-owned credentials;
- `whoami` returns user, organization, and local installation id;
- credentials are not printed to stdout.

## Revocation Smoke

1. Link a CLI.
2. Revoke the local installation in Console.
3. Run:

```bash
ravi whoami --json
ravi artifacts publish <artifact> --project <project>
```

Expected:

- CLI receives `INSTALLATION_REVOKED` or equivalent safe auth error;
- no artifact version is created;
- denial is audited.

## Publish Smoke

```bash
ravi artifacts publish <artifact> --project <project> --visibility private --json
```

Expected:

- publish creates or updates a cloud artifact;
- content update creates an immutable new version;
- project and organization ids match the authenticated CLI session;
- audit event records actor, installation, project, artifact, and version.
