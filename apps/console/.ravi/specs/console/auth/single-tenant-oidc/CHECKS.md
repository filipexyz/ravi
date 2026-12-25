# Single-tenant OIDC checks

- `bun test src/lib/auth` verifies code+PKCE request, expected state/nonce, issuer,
  audience, expiry and RSA signature with isolated fixtures, plus transaction JWE
  binding/expiry and verified-email policy. Fixtures are NOT real IdP acceptance.
- `bun test src/server/console/platform-operator.test.ts` verifies OIDC claims and
  dev allowlists cannot create central platform-operator grants.
- `bun scripts/bootstrap-single-tenant.ts <manifest.json>` requires explicit
  DATABASE_URL and bootstrap flag; only coordinator runs it against disposable
  staging. Re-run must preserve IDs/status/roles, fail on subject reassignment,
  conflicting existing email, revoked membership, or another organization.
- Real IdP acceptance: seeded owner and viewer sign in through Keycloak code flow,
  callback host matches canonical origin, Secure/HttpOnly/__Host cookies are set,
  no IdP tokens appear in client props/network payloads beyond the OIDC exchange.
- Unknown subject and unverified email fail without creating a user/membership.
- After membership/user/org revocation, existing browser session and runtime
  issuer+subject resolver both refuse access. Login MUST NOT reactivate anything.
- Logout revokes the session row, clears cookie, follows IdP end-session and shows
  signed-out state; replaying the old cookie fails. Local revocation must still
  work when IdP discovery is unavailable.
- Expired/revoked/unknown session tokens cannot access Console APIs; wrong-org
  header/URL/cookie never authorizes another org. Browser mutations from another
  origin are forbidden even with the valid cookie.
- Restart must preserve still-valid sessions through Postgres and static secret,
  while expired/revoked sessions stay refused. Actual client IdP remains pending.
