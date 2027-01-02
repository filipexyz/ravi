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
  - `src/server/console/access/oidc-lineage.db.test.ts` (Login lineage; the IdP token
    endpoint is a test double, the global `fetch` is refused):
    - P1: an IdP that returns no refresh token yields no session and no lineage;
    - P2: near V the browser session asks the IdP; a refusal revokes the lineage and the
      session reads as signed out;
    - P3: an unreachable IdP extends nothing; the session holds until V, is refused after
      it without being revoked, and a later successful confirmation moves V; P3b: a CLI
      renewal past V with the IdP unreachable answers 503 and keeps the login, and renews
      once the IdP answers;
    - P4: a CLI session exchanged from a device approval carries the lineage; once the
      lineage is revoked by an IdP refusal (no removal), its access token, its refresh and
      a pending exchange are refused;
    - P5: the CLI access token `exp` is never later than V, on exchange and on refresh;
    - P7: a Pages claim code carries the lineage and, once it is revoked, issues no Pages
      session; P7b: an open Pages session of a revoked lineage is refused on its next use;
    - P8: removing a member revokes every open lineage of the person (two sign-ins);
    - B2: a sign-in racing a removal that holds the members lock waits, sees the removal
      and is refused; no lineage of the person is open after the removal commits;
    - P9: two renewals of the same lineage at once ask the IdP once and keep the rotated
      refresh token; P9b: a refusal during a renewal revokes the lineage for both callers
      and the IdP is asked once;
    - P10: the refresh token appears in no audit event, no read result, and is stored sealed.
    - P11: V of a sign-in is the IdP confirmation plus 300 s, not the session write; a
      confirmation already past 300 s creates no session and no lineage;
    - P12: V of a renewal counts from when the IdP request was sent, and while the IdP is
      asked the lineage row is claimed (database clock, claim id) and not locked
      (`for update nowait` succeeds);
    - P13: the Pages-session read a Page Chat turn uses (`defaultSessionActive`) and the
      Salas cutoff helper (`pagesSessionLineageCutoff`) read the lineage: the cutoff is V
      and a revoked lineage refuses both (the room check itself, `roomAccess`, is not
      exercised here); `turn.test.ts` shows `ask_ravi` creates no request when the session
      read fails;
    - P14: in OIDC mode a person's credential without a lineage is refused and issues
      nothing: a CLI device approval, a CLI session (access and refresh), a Pages claim
      code and a Pages session (route and Page Chat).
    - P15: a revocation committed while the IdP is unreachable wins over the old deadline;
    - P16: a renewer whose claim was taken writes nothing, and an IdP refusal it sees
      revokes nothing;
    - P17: the background cutoff (`renew: "background"`) never waits for the IdP: it
      answers the stored deadline and, inside the refresh window, renews in the
      background (the helper, not `roomAccess` itself);
    - P19: a sealed refresh token that no longer opens (auth secret changed) revokes the
      lineage and reads as signed out, with no IdP call.
    - P20: a claim that ended less than the takeover grace ago is not taken and its holder
      is waited for through the rest of the grace (shortened grace); after it, it is taken;
    - P21: a slow IdP is aborted at the end of the claim (shortened claim): nothing is
      extended and the claim ends, keeping its id (not released);
    - P22: a browser session without a lineage reads as signed out;
    - P23: after a renewal that presented the token and got no answer, no one presents it
      again during the takeover grace (the second caller waits the grace out and answers
      the stored deadline; the claim id is kept); after the grace, it is presented again;
    - P26: the IdP call is cut at the end of the claim (shortened claim);
    - P27: a confirmation whose new deadline passed while it ran decides nothing, and the
      rotated token is still stored;
    - P28: a Page Chat operation is refused when the Pages session's own expiry passes
      while its lineage is confirmed.
    - P29: a Pages session revoked while its lineage is confirmed is refused for the Page
      Chat (the session is read again after the confirmation).
    - P32: a CLI refresh whose due renewal gets no IdP answer answers 503 and writes
      nothing (hash, lineage version and V unchanged); with an answer, it rotates and the
      access token ends by the new V;
    - P35: a CLI refusal already decided keeps its status while what it needs is held:
      the rotated-away refresh token presented again within 2 minutes is 409 and after
      them 401 with the session revoked, both with the role table held; a pending device
      code is 409 and an expired one 401 (written `expired`) with the code row held; an
      unknown refresh token is 401 with the audit table held, and its audit row is written.
      Each is still pending while held (no 503 replaces it).
    - P36: a CLI refresh waiting for its installation row sees its deadline pass (controlled
      clock) and gets `SERVER_UNAVAILABLE`; one waiting for its audit write after the recheck
      sees it pass and gets `SERVER_UNAVAILABLE` from the check before the commit, the
      rotation rolled back; an exchange waiting for its audit write the same, the approval
      still approved and no session created; a revocation committed while a refresh waits
      for its installation row and an exchange for its approval row gives `AUTH_EXPIRED` to
      both. In each, the session's hash, JTI and status and the sessions of the lineage are
      unchanged and the refresh's only audit row is the denial. (Error codes; the HTTP status
      comes from the code in `cliApiError`.)
    - P37: a fourth transaction holds the installation row; an installation revocation and a
      CLI refresh of that installation both wait for it, and the person is removed (with a
      pending connector consent of that installation). The removal commits while the two
      still wait: the refresh holds no lock on the lineage (with a shared lock on it, as on
      `340d3e9`, the removal stays blocked). After the barrier is released, the refresh gets
      `AUTH_EXPIRED`, and the lineage and the CLI session are revoked, the consent expired,
      the installation revoked and the membership removed. It does not show which of the two
      revoked the session and expired the consent (the installation revocation does both
      too), nor the review's literal order (the revocation already holding the installation
      and the sessions), nor every order between a removal and an installation revocation.
  - `.github/workflows/standalone-e2e.yml`, step `idp-session-lifetime` (real Keycloak of
    the standalone package): the realm keeps a session 30 days idle and 365 days at most;
    a CLI refresh whose renewal is due is confirmed by Keycloak (lineage version + 1);
    with the realm's maximum session lifespan passed, the same renewal is refused, the
    lineage revoked (`idp_refused:invalid_grant`) and the refresh answers 401.
  - `deploy/standalone/test_prepare.py`: the installer's realm carries those two values
    and no shorter client session setting.
  - `src/lib/auth/oidc.test.ts`: a token request through the real openid-client is
    aborted by the renewal's signal (through `customFetch`), well before its own 10 s
    timeout.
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
    whatever Accept it carries" proves the same answer for a valid navigation with
    `application/json`, HTML, `*/*` or `text/html;q=0`. That `Accept` is never read is shown by
    reading `oidc-request-policy.ts` and `proxy.ts`, not by this test.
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
- Naming the origin variable (`src/lib/console-origin-config.test.ts`): "only the helper names
  RAVI_CONSOLE_ORIGIN outside tests" proves the SPEC rule for every shipped file not in the
  exception list; "a shipped file that names RAVI_CONSOLE_ORIGIN is not excused, and every
  exception is live" proves the proxy proof is a named exception that still names the variable.
