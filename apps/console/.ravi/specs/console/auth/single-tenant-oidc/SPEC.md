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
roles or operator privileges. Email matching MUST NOT link identities implicitly.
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
is not yet implemented; local authorization revocation is immediate and sessions
have a bounded lifetime.
Browser subresource/iframe/fetch requests carrying Fetch Metadata MUST NOT start
or end an interactive session; only document navigation is accepted. This prevents
an absent static resource redirect from silently restarting sign-in after logout.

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
