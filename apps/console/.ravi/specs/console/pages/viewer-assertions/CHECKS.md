---
id: console/pages/viewer-assertions
mode: checks
---

# Pages Viewer Assertion Checks

- Mint goes through `POST /_ravi/connectors/exec` action `ravi.identity.assertion`. No parallel auth stack.
- The action is implemented in the Pages connector catalog and is absent from the curated platform fallback. Exec requires the release `uses` snapshot.
- Output is the connector envelope with `output` exactly `{ token }`. The token is not injected into HTML, the operator toolbar, or another JSON field.
- `iss` is the public Console origin (`https://console.ravi.bot` unless `RAVI_PAGES_VIEWER_ASSERTION_ISSUER` is set). JWKS is `GET /api/public/pages/viewer-assertions/jwks`.
- Signing is ES256 P-256 with kids `pages-viewer-assertion-*`. CLI HMAC and Pages session secrets are not used.
- TTL is 60 seconds. No refresh.
- `sub` equals `raviUserId`. `raviOrgId` is the site's organization, not the Console active-org cookie.
- Claims `consoleUserId` and `consoleOrgId` are not present.
- Audiences are site-scoped. `aud` and origins reject wildcards. Origins must be `https` origins of that site.
- CLI list/set/remove uses the existing CLI session and this audience registry. It does not mint assertions. See `cli/CHECKS.md`.
- Capture sessions and password-only visitors do not receive a token.
- Audit metadata may include `jti`, `kid`, `audience`, and `expiresAt`. It must not include the token or private key.
