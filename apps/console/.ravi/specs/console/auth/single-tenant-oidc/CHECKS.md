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
- Database suites run by `bun scripts/test-console-db.ts` in the `Console app` CI job
  (each with `ACCESS_TEST_DATABASE_URL` on its own migrated database):
  - `src/server/console/access/oidc-single-tenant.db.test.ts`: an invite still pending from
    before invites were refused lets nobody in and links nobody; member removal refuses the
    open browser session and the CLI token on the next request and a new sign-in; members
    are linked by issuer and subject only; an unverified email never opens a session.
  - `src/server/console/access/member-sessions.db.test.ts`: removal revokes the member's
    browser sessions, CLI sessions and approved CLI device logins, and adding them back
    (through the settings service and API, or with an invite issued before invites were
    refused in this mode) restores none. On this installation the members screen has no
    form that adds a removed person back; that is done through the settings API.
  - `src/server/console/access/single-tenant-people.db.test.ts`: the operator command
    provisions a new person by subject and a re-run changes nothing; it refuses the same
    email under another subject, another role for an existing subject, a removed member, a
    database holding another organization (before writing) and a run without OIDC mode,
    the bootstrap flag or a database URL. In OIDC mode, invite links, adding a new email
    and sharing a page with a new email are refused and create nothing; outside OIDC mode
    invites and adding by email work as before.
  - `src/lib/auth/oidc.test.ts`: the manifest gains a person once, never by email, and
    never rewrites an existing subject's email or role, and a subject with whitespace at
    either end is refused instead of trimmed.
  User and organization suspension, bootstrap re-runs, logout replay and restart have no
  test that runs in CI. `scripts/test-oidc-store.ts` was written for them, but the store
  harness does not run in CI, it references a missing migration and it omits the role schema
  required by bootstrap, so it provides no evidence for these cases.
- Real IdP acceptance: seeded owner and viewer sign in through Keycloak code flow,
  callback host matches canonical origin, Secure/HttpOnly/__Host cookies are set,
  no IdP tokens appear in client props/network payloads beyond the OIDC exchange.
- Unknown subject and unverified email fail without creating a user/membership.
- After membership/user/org revocation, existing browser session and runtime
  issuer+subject resolver both refuse access. Login MUST NOT reactivate anything.
- Removing a member revokes their browser sessions, CLI sessions and approved CLI
  device logins in that organization, and adding them back (through the settings service
  and API, or an invite issued before invites were refused in this mode) restores none
  of those, while a role change revokes nothing. On this installation the members screen
  has no form that adds a removed person back:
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
- Private Pages link with no session, OIDC mode (`src/lib/auth/oidc-request-policy.test.ts`,
  `src/proxy.oidc.proof.ts`, and the "Standalone E2E with Pages" job):
  - "a browser navigation to the Pages auth start goes to login and comes back to the same URL"
    proves the redirect to `/login?returnTo=` for navigate + document on GET;
    "only GET and HEAD navigate; a POST stays a JSON 401" proves the method limit.
  - "a script, or a client that does not say it is a browser, keeps the JSON 401" proves cors
    and no Fetch Metadata keep the 401. "a navigation is decided by its Fetch Metadata alone,
    whatever Accept it carries" proves `Accept` is not read: a valid navigation with
    `application/json`, HTML, `*/*` or `text/html;q=0` redirects.
  - "every other /api route without a session stays a JSON 401, even as a navigation" proves
    no other route changes.
  - "format on the start query keeps the JSON 401 ..." and "format counts by its first decoded
    value, exact key and exact lower-case value" prove the `format` rule above (first value,
    decoded, case-sensitive, repeated keys); "a format=json inside the page URL is data in
    returnTo" proves the `returnTo` case.
  - "the returnTo validator is what stops an unsafe query" proves `safeAuthReturnTo` is applied.
  - The proxy proof repeats, through the real proxy, the redirect, the `format=json` 401, other
    routes, a POST from the Console's own origin (which reaches the decision and gets the 401),
    a page path and the with-session pass-through. It does not cover the public auth paths,
    the incomplete configuration or the 403 for a foreign `Origin`: those answers come before
    the decision and are the proxy's existing behavior. The E2E follows the real chain page
    to start to login and checks each Location's origin, path and `returnTo`.
  - Not covered: the return to the page after the IdP login (no loggable browser user in the
    E2E); it was proved by hand on AWS on 02/01/2027.
- The origin key constant (`src/lib/console-origin-config.test.ts`): "only the helper and the
  declared proofs name STANDALONE_ORIGIN_KEY" and "no shipped file outside the helper looks
  the raw origin up through STANDALONE_ORIGIN_KEY" prove the SPEC rule above for every shipped
  file; in the declared proof only the import and a string-valued object key count, so an alias,
  a destructuring or a lookup through another variable fail the same test, and "the writer check
  tells a write from every way of reading the key" proves that classification on sample sources.
