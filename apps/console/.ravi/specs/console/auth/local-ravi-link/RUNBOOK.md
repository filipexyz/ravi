---
id: console/auth/local-ravi-link
mode: runbook
---

# Local Ravi Link / RUNBOOK

## Debug A Failed Login

1. Confirm Console auth is configured.

```bash
curl -i https://console.ravi.bot/login
```

2. Confirm the CLI config endpoint returns public OAuth metadata and does not
   leak secrets.

```bash
curl -sS https://console.ravi.bot/api/cli/auth/config
```

3. Check WorkOS redirect/client configuration for the CLI application.

4. Check server logs for token validation failures. Logs must not print raw
   tokens.

## Debug A Failed Exchange

Check:

- WorkOS issuer and audience match expected values.
- Token signature validates against WorkOS JWKS.
- Token is not expired.
- Token identifies a user.
- Organization context is present or can be selected by Console.
- Role claim shape/slug is Console-compatible or is WorkOS `member`
  (mapped to `viewer`). Look for structured logs:
  `WorkOS CLI organization role was missing or unmapped`.
- If the role is unmapped, an existing Ravi membership linked to that
  WorkOS organization can still authorize the exchange.
- Ravi user, organization, and membership records can be synced.
- Local installation can be created or updated.

If the user can reach the sandbox through a Cloudflare tunnel but CLI
auth still returns `ORG_ACCESS_DENIED`, treat it as claims/membership,
not `HOST_UNREACHABLE`. Have them approve `ravi login` at
`/cli/authorize?user_code=…` or ask an org owner to set a Console role.

## Debug A Failed Refresh

Check:

- CLI session exists.
- Refresh token hash matches.
- Session is active.
- Local installation is active.
- Refresh token has not been reused after rotation outside the short local race
  grace.
- User membership is still active.

Refresh token reuse outside the local race grace should revoke the session and
require `ravi login`. Reuse inside the grace should not revoke; the local CLI
should re-read stored credentials and retry with the newer token.

## Debug A Failed Artifact Publish

Check:

- `ravi whoami` resolves user, organization, and installation.
- Target project belongs to the resolved organization.
- User has publish permission for the project.
- Installation has not been revoked.
- Payload manifest is valid.
- Asset paths are Ravi-relative and do not include absolute paths or `..`.
- Size limits and visibility policy allow the request.

The user-facing error may be intentionally generic. Use audit events and server
logs for operator detail.
