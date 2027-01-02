---
id: console/auth/single-tenant-oidc
title: Single-tenant OIDC
kind: feature
domain: console
capability: auth
status: draft
normative: true
---

# Single-tenant OIDC

An installation configured with `RAVI_AUTH_MODE=oidc` MUST use OIDC, never
anonymous auth or a WorkOS fallback. Its configured Ravi organization ID is the
only selectable organization. Existing resource/role/feature authorization stays
authoritative. The user, org and membership IDs remain Ravi-owned.

OIDC MUST use HTTPS discovery of the exact issuer, code + S256 PKCE, state and
nonce, issuer/audience/expiry/signature validation. Only verified-email identities
explicitly provisioned by issuer and subject may sign in. Claims MUST NOT grant
roles or operator privileges, or create users or memberships: the IdP only
authenticates and the role is kept in the Console. Email matching MUST NOT link
identities implicitly.
Unknown identities, suspended users/orgs, and revoked memberships MUST fail closed.

Bootstrap is an explicit installation operation, not a login side effect. Its
manifest MUST match the configured issuer/org, name user IDs/subjects/roles, and
MUST NOT overwrite existing links, reactivate membership, or grant global operator.
People are added after installation only by the operator command
`scripts/add-single-tenant-member.ts` (a removed member can still be re-added through
the settings API), which records one person in the manifest and applies these rules to
that person alone. In this mode invite links, adding a
member by a new email and sharing a page or meeting with an email that has no user
MUST be refused (`invites_managed_by_operator`, `members_managed_by_operator`);
outside it they are unchanged.

Browser sessions MUST have high-entropy opaque tokens, stored only as hashes in a
dedicated table, bounded expiry, and per-request active user/org/membership checks.
Cookies MUST be Secure, HttpOnly, host-only, SameSite=Lax and Path=/; authentication
transaction cookies MUST be encrypted, purpose-bound, expire in five minutes, and
be consumed on callback. No IdP tokens may reach client component props or logs.

All browser-session mutations, including internal approval endpoints outside
`/api/console`, MUST require the exact configured Console Origin. Missing/null,
other Page origins and sibling subdomains MUST fail closed. Public machine
endpoints remain separate and MUST authenticate their own scoped credentials.

Behind a reverse proxy, browser redirect URLs, organization referer checks and
CLI device verification URLs MUST use the configured Console HTTPS origin in
OIDC mode. The container request URL, Host and forwarded headers MUST NOT set
that authority. Local redirect paths MUST reject absolute/protocol-relative
targets. Browser mutation Origin MUST match that configured origin exactly;
the internal transport origin is not an allowed browser origin.

Logout MUST revoke the local session and clear its cookie before redirecting via
the IdP end-session endpoint. Failure of discovery MUST NOT prevent local logout.
The signed-out screen MUST NOT immediately restart login. Back-channel IdP logout
is not implemented.

Browser subresource/iframe/fetch requests carrying Fetch Metadata MUST NOT start
or end an interactive session; only document navigation is accepted. This prevents
an absent static resource redirect from silently restarting sign-in after logout.

## Login lineage

Sign-in requests `openid profile email` and needs the IdP to return a refresh
token with the authorization code, as Keycloak does for a client with the
standard flow. `offline_access` is not requested: the bundled Keycloak realm
does not allow it for the Console client, and a realm imported by an earlier
version is not changed by an upgrade. An IdP that returns no refresh token gets
no session (`idp_refresh_unavailable`). Each interactive sign-in
creates a login lineage that keeps the IdP refresh token sealed on the server;
it never reaches the UI, a log, an audit event or a route response.

The browser session, a CLI device approval made from it and the CLI session that
approval becomes, and a Pages claim code requested from it and the Pages session
that code becomes, carry the lineage. After a sign-in's lineage is revoked
(member removal, re-admission, an IdP refresh refused with `invalid_grant`,
`invalid_client`, `unauthorized_client` or `access_denied`, an IdP answer for
another subject, or a sealed refresh token that no longer opens because
`RAVI_AUTH_SECRET` changed: each affected lineage is revoked when its next due
renewal attempts to open the sealed refresh token and fails), none of those
credentials is renewed or accepted after V, where V is the last successful IdP
confirmation plus 300 seconds. A confirmation counts from the instant its IdP
request was sent (the code exchange at sign-in, the refresh afterwards), never
from a later database write; a sign-in whose V has already passed when its
session would be written gets no session. This is a ceiling, not "on the next
request":

- the browser session, the CLI session and the Pages session read the lineage
  on every use, and a revoked or past-V lineage is refused. A Pages session is
  read on every use the Console decides: a private route, each Salas room
  check (the decision it returns also ends at V; the check never waits for the
  IdP and, inside the refresh window, renews in the background), and each
  operation of a Page Chat turn and each request it sends to the installation
  agent in the person's name (`ask_ravi`);
- the CLI access token is a JWT checked against the CLI session on each request;
  its `exp` is never later than V, and the request also reads the lineage;
- a use or renewal within 90 seconds of V refreshes at the IdP first, one
  renewer per lineage; a later successful confirmation legitimately moves V.
  The renewer claims the lineage (a claim id, valid 30 seconds on the database
  clock) and calls the IdP with no row lock and no database connection held.
  Every IdP call of the renewal (discovery, token request, key set) is aborted
  by the end of the claim, counted on the renewer's monotonic clock from before
  it asked for the claim; an aborted or unanswered renewal is unreachable. A
  claim can be taken by another caller only 15 seconds after it ended, so its
  holder can still write the outcome. Only the
  claim holder writes the outcome (new deadline, revocation on refusal); other
  callers wait for that renewal and never present the refresh token again. A
  revocation written during the IdP call wins. A renewal that presented the token
  and got no answer ends its claim instead of releasing it, so the grace still
  applies. A person's CLI session is issued or rotated in one transaction that
  reads the lineage again (a plain read, after the installation row it locks
  anyway, before it writes the session): a revocation committed before that
  read, or a deadline the credential carries that has passed (waits since the
  confirmation count), rolls the transaction back and the CLI gets 401 or 503.
  The clock is checked again before the commit. A revocation that commits at
  the same time can still let that rotation commit: its access token already
  ends by V, and the next refresh reads the revocation;
- a CLI credential carries the deadline, so a CLI exchange or refresh issues or
  rotates only on an IdP answer: when a renewal is due (within 90 seconds of V or
  past it) and no answer was recorded, by this request or another one, it answers
  503 and writes nothing for the CLI session (the lineage keeps its version,
  token and V; at most its renewal claim changes). A recorded answer and the rotation are
  separate commits; a rotation that then fails leaves the new V stored and the
  refresh token valid, and the next refresh uses that V.

A CLI exchange or refresh has no deadline of its own. It waits for the
database and, when a renewal is due, for the IdP renewal (the 30-second claim, or
up to 46 seconds when it waits for another caller's renewal). A refusal already
decided (an unknown or reused refresh token, a pending or expired device code, a
revoked lineage) keeps its 401 or 409 even when a read or write it needs is
held: it is delayed, never turned into 503, and a reuse revocation is written.
Limit: when the IdP or the database takes longer than the CLI's 30-second client
timeout, the CLI records the refresh as uncertain and stops presenting that
refresh token; the person runs `ravi login` again.

A lineage lives only while the IdP keeps renewing its refresh token. When the
IdP ends the session behind it (its idle timeout or maximum lifespan, a logout at
the IdP, the person disabled), the next renewal is refused and every credential
of that sign-in ends with it, the Ravi daemon's CLI login included (the daemon
reports the lost login and the person approves `ravi login` again). Signing out
of the Console sends the browser to the IdP's logout: confirming it there ends
that session, so within 300 seconds the daemon login approved from that browser
sign-in ends too. The
standalone package's Keycloak realm keeps a session 30 days idle (the CLI
login's own idle limit) and 365 days at most; with Keycloak's defaults (30
minutes idle, 10 hours at most) the daemon would be logged out daily. An
installation made before this realm setting keeps its realm until the operator
updates it (README, Upgrade); `upgrade.sh` prints a notice when the installation's
realm file was made without these settings. Another IdP is used with its own session limits.

Other limits of the renewal, accepted as they are:

- after a renewal that presented the token and got no answer, no one presents it
  again for the 15-second takeover grace, even if the IdP is back: a use in that
  time answers from the stored state (signed out or CLI 503 once V has passed),
  and the next use after the grace renews;
- a renewer that stops after writing its claim (a crash) leaves the claim to
  lapse: other callers wait for it as for a stalled renewer (30 seconds, then the
  15-second grace).

In OIDC mode every person's credential carries a lineage. A CLI device
approval, a CLI session, a Pages claim code or a person's Pages session without
one (made before login lineages existed) is refused and issues nothing; the
person signs in again. A browser session without a lineage is refused too.

An unreachable IdP extends nothing: the lineage holds until its current V and
is refused after it, without being revoked. A CLI renewal refused for that
reason answers 503 `SERVER_UNAVAILABLE` (retry; the login is kept, and a later
confirmation recovers it while the IdP still accepts the refresh token), while a
revoked lineage answers 401 `AUTH_EXPIRED`. If the IdP rotated the refresh token
and the answer was lost, the next refresh is refused and the person signs in
again.

Not part of this contract:

- installation credentials: they belong to the organization, even when an owner
  or admin creates one from their own CLI login, and do not follow the lineage of
  the person who created them (they outlive that person's removal); daemon and
  operator tokens; MCP OAuth tokens;
- signed storage URLs already handed out: a Pages file read URL lives until its
  own expiry, at most 300 seconds after it was issued; a Pages upload policy
  900 seconds by default; an MCP upload link at most 60 minutes. These may outlive V
  by up to their own lifetime;
- a chat contact linked to the person with `ravi link`: the Ravi daemon acts as
  the person through that link (`x-ravi-actor-contact`) with its own login, and
  the link holds until the person is removed in the Console, not when they are
  disabled at the IdP. To end it, remove the person in the Console;
- a Pages viewer assertion, issued while the Pages session holds and valid for
  at most 60 seconds after it was issued, which may outlive V by that much;
- a Pages capture session (`pages.capture`), made from a CLI request while its
  lineage holds and carrying no lineage, valid for at most 120 seconds;
- a consumer that keeps authorization from the Console without contacting it;
- the IdP ending a session on its own (back-channel logout, CAEP or SCIM).

A private Pages link opened with no Console session MUST lead the person to the login
screen and back, in OIDC mode. The rule applies to a protected `/api/*` request that
reaches the session check: the proxy answers earlier for the public auth paths (they pass,
for example `/api/pages/auth/optional`), for an incomplete OIDC configuration (a redirect
to `/login?auth=missing-config`) and for a mutation whose `Origin` is not the Console's
(403). Of the requests that do reach it with no session, exactly one kind is turned into a
login redirect (`/login?returnTo=<the same path and query>`): a GET or HEAD to
`/api/pages/auth/start` that carries `Sec-Fetch-Mode: navigate` AND
`Sec-Fetch-Dest: document`. Every other such request keeps the JSON 401, including the
same route called by a script (cors, same-origin fetch, iframe, image), by a client with
no Fetch Metadata, or by a POST from the Console's own origin.

`Accept` is never read: whatever it carries, a navigation is decided by its Fetch Metadata
alone. The query key `format` counts by one rule: the FIRST value of the exact lower-case
key `format`, percent-decoded, equal to the lower-case word `json` keeps the JSON 401 even
on a navigation (`format=json`, `format=%6Ason`, `format=json&format=html`). Anything else
redirects (`format=JSON`, `Format=json`, `format=html&format=json`). A `format=json` inside
the page URL carried in `returnTo` is data and changes nothing.
`returnTo` MUST pass `safeAuthReturnTo` (no absolute or protocol-relative target, no
backslash, no control character) and is the request path on this Console's own origin.
A very old browser that sends no Fetch Metadata still sees the JSON 401 on this link.

Only the origin helper MAY name `RAVI_CONSOLE_ORIGIN` in shipped code. The two exceptions are
named in `console-origin-config.test.ts` with their reason: a database harness and the proxy
proof `src/proxy.oidc.proof.ts`, which sets the variable in a synthetic environment. Any other
file that names it fails the test.

OIDC sign-up and provider org switching MUST NOT create another organization.
No production behavior, client IdP certification or remote test result is implied
by unit tests or a local UI preview.
