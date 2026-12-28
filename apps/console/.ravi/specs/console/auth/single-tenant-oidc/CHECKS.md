# Single-tenant OIDC checks

- `bun test src/lib/auth` verifies code+PKCE request, expected state/nonce, issuer,
  audience, expiry and RSA signature with isolated fixtures, plus transaction JWE
  binding/expiry and verified-email policy. Fixtures are NOT real IdP acceptance.
- `bun test src/server/console/operators.db.test.ts`, with `PLATFORM_TEST_DATABASE_URL`
  and `DATABASE_URL` on a migrated disposable database, signs in through the open
  composition: an identity carrying the operator metadata key, an OIDC ID token with
  operator claims (it opens a browser session that reads back) and an email and user
  id on the dev allowlist in development each sign in, and none of them leaves a
  `platform_operators` row, a `platform_operator.*` audit event or
  `isPlatformOperator` true.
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
- Removing a member revokes their browser sessions, CLI sessions and approved CLI
  device logins in that organization, and adding them back (settings or invite)
  restores none of those, while a role change revokes nothing:
  `src/server/console/access/member-sessions.db.test.ts` (Console database tests).
  Not covered: MCP OAuth tokens of the member are not revoked on removal or
  re-admission (their use still requires an active membership).
- Logout revokes the session row, clears cookie, follows IdP end-session and shows
  signed-out state; replaying the old cookie fails. Local revocation must still
  work when IdP discovery is unavailable.
- Expired/revoked/unknown session tokens cannot access Console APIs; wrong-org
  header/URL/cookie never authorizes another org. Browser mutations from another
  origin are forbidden even with the valid cookie.
- Restart must preserve still-valid sessions through Postgres and static secret,
  while expired/revoked sessions stay refused. Actual client IdP remains pending.
