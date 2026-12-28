---
id: console/pages/private-auth
title: "Ravi Pages Private Auth"
kind: feature
domain: console
capability: pages
feature: private-auth
tags:
  - ravi-pages
  - private-assets
  - workos
  - cloudflare
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Private Auth

## Intent

Private Ravi Pages MUST be safe enough for production customer data.

The goal is to let a user visit a private artifact hosted on `*.ravi.page`,
reuse their authenticated Console identity when available, and receive access
only when Ravi-owned policy currently allows that user to read the target
project/site/route/artifact.

## Boundary

WorkOS AuthKit proves browser user identity for the Console.

Ravi Console owns product authorization, project membership, Pages visibility,
session issuance, session revocation, audit, and abuse control.

The Cloudflare Worker owns the edge serving boundary. It MUST NOT serve private
R2 bytes unless Console has authorized the request or a Console-issued Pages
session is valid for the requested host and resource.

R2 remains private. R2 keys, artifact ids, release ids, or hard-to-guess URLs
MUST NOT be treated as authorization.

## Production Auth Flow

Production private auth MUST use a one-time claim code. A bearer token, JWT, or
long-lived session secret MUST NOT be placed directly in the URL.

The required flow is:

```text
1. Browser requests https://site.ravi.page/private/path.
2. Worker asks Console resolve API for host/path, without exposing object data
   when the route is private.
3. If no valid Pages session cookie is present, Worker redirects to Console
   private auth start with a signed return target.
4. Console authenticates the browser through WorkOS AuthKit when needed.
5. Console resolves the WorkOS session to Ravi user/org/membership records.
6. Console checks current Ravi policy for the requested project/site/route.
7. Console creates a one-time Pages claim code with a short TTL.
8. Console redirects the browser to
   https://site.ravi.page/_ravi/auth/claim?code=...
9. Worker sends the code to Console over the internal control boundary.
10. Console validates and consumes the code exactly once.
11. Console returns session material only to the Worker.
12. Worker sets a host-only Pages session cookie and redirects to the clean
    original URL.
13. Browser retries the private route with the host-only Pages session cookie.
14. Worker forwards the Pages session id/token to Console resolve.
15. Console revalidates current authorization and returns object metadata only
    when allowed.
16. Worker reads the private R2 object and returns it with private cache policy.
```

Any failure to validate user identity, return URL, code, session, site, route,
organization, project, visibility, or current policy MUST fail closed.
When an existing Pages session cookie is denied or expired during route
resolution, the Worker SHOULD clear that cookie and restart the Console private
auth flow for the same return target. It MUST NOT keep serving a stale opaque
404 for a user who may regain access by re-authenticating.

## Return Targets

The Console private auth start endpoint MUST accept only allowlisted Pages
return targets. Valid targets are active Ravi-owned Pages hostnames and active
Pages custom hostnames resolved through the domain binding registry.

Private auth start MUST resolve the return target before selecting a Console
workspace. When a user belongs to multiple organizations, the endpoint MUST use
the organization attached to the active Pages site as the workspace selection
hint, then still run normal Ravi-owned membership and project authorization
before issuing a claim code. The currently selected Console organization cookie
MUST NOT be required for a private Pages link to work.
User identity matching for the auth start path MUST be email-case-insensitive
when linking a WorkOS login to an existing Ravi user or membership.

Return targets MUST:

- use `https:`;
- target a registered active Ravi Pages host;
- allow active `page_domain_bindings.hostname` records whose corresponding
  `domain_bindings` row is `product=pages` and `status=active`;
- not rely only on `hostname.endsWith(".ravi.page")`;
- include the original path and query needed to return to the user;
- exclude any auth code, token, or session query parameter;
- be signed or bound to the one-time code so an attacker cannot swap the target
  after authorization.

The Console MUST NOT redirect to arbitrary URLs.

## Auth Start Failure UX

`GET /api/pages/auth/start` is the browser-facing continuation after WorkOS
login. It MUST distinguish authorization failures from invalid return targets.

The endpoint MUST NOT collapse authorization failures to `{ error: "not_found" }`.
Workspace selection required MUST NOT be labeled `not_found`.

Browser navigations MUST receive a styled HTML page when auth start fails.
Treat the request as a browser navigation when `Accept` includes `text/html`,
`Sec-Fetch-Mode` is `navigate`, or the client does not explicitly prefer JSON.
The page MUST:

- say that login/identity succeeded when access is denied, or use distinct copy
  when the return target is invalid or the site is missing;
- show the requested host from `returnTo` when that host can be displayed
  safely;
- give an actionable next step for `org_forbidden`, `project_forbidden`,
  `workspace_selection_required`, and `invalid_return_to`;
- offer a primary action back to a safe `returnTo` and a secondary action to
  Console home (`/`).

JSON clients MUST keep a machine-readable body when they clearly want JSON
(`Accept: application/json` without `text/html`, or `?format=json`). JSON
authorization failures MUST use:

```text
{ "error": "pages_access_denied", "reason": "org_forbidden" | "project_forbidden" | "workspace_selection_required" }
```

Invalid, missing, or unresolvable return targets MUST use `invalid_return_to`
and MUST NOT pretend the user was denied access.

HTML and JSON denials MUST NOT leak other organizations' names or ids. Showing
the requested hostname is allowed. Fail closed on copy and metadata.

This surface does not change `private` / `protected_link` visibility, Worker
resolve coarseness, or private object metadata rules.

## People Given Access

A person outside the site's organization (or a member without project read)
may open a `private` or `protected_link` route that was shared with them, as
defined in `console/access`. Auth start tries that path only after the member
path is denied, and issues the claim code only when the requested path matches
a route they were given; otherwise the member denial above is returned
unchanged. Resolve admits such a session on that route alone, with no toolbar.
Every other Pages surface (operator, connectors, Bases) keeps requiring an
active membership with project read, with one exception: guest Page Chat on
routes marked for page viewers.

### Guest Page Chat on marked routes

A guest MAY talk to Page Chat only on an HTML route whose `page_routes` row has
an active Knowledge mark listing `page_viewers` (`console/knowledge/marks`),
when `console.pages.chat` is available to the organization and the site did not
turn Page Chat off. The mark MUST be read from `page_routes` by
`page_release_routes.route_id`, never from the release copy.

- `resolvePagesGuestViewer` names the person behind an active `human_viewer`
  session of the site (same session checks as the route-scoped guest check,
  minus the grant). It MUST NOT build a workspace or a role.
- Resolve adds `guestChat: { enabled: true }` for such a guest; `toolbar`
  stays absent. The Worker then shows one "Falar com o assistente" button and
  allows same-origin framing (`console/pages/chat`).
- The guest's only data action is the site built-in `ravi.knowledge.search`
  (`console/pages/connectors`); every other connector action answers a guest
  401 `connector_unauthorized` as before.

The HTML "Access denied" screen for `org_forbidden` and `project_forbidden`
links to `/access/request?returnTo=<page URL>` ("Pedir acesso"), where a
signed-in person asks the page's managers for access (`console/access`, Access
Requests). The JSON answer is unchanged.

## One-Time Claim Codes

Pages claim codes MUST be opaque, random, high entropy values.

Claim codes MUST be stored server-side with:

```text
pages_claim_codes
  id
  code_hash
  organization_id
  project_id
  site_id
  route_id nullable
  artifact_id nullable
  artifact_version_id nullable
  user_id
  return_url
  requested_host
  requested_path
  status
  expires_at
  consumed_at nullable
  consumed_by_colocation nullable
  consumed_request_id nullable
  created_at
```

The raw claim code MUST NOT be stored. Store only a keyed hash or equivalent
non-reversible verifier.

Claim codes MUST:

- expire quickly, default 60 seconds and maximum 5 minutes;
- be single-use;
- be consumed atomically;
- be scoped to one host and one return URL;
- be scoped to one user and organization;
- produce only coarse public errors;
- emit audit/security events for created, consumed, expired, replayed, invalid,
  and denied states.

## Pages Sessions

Pages sessions MUST be revocable and server-visible.

The Console SHOULD store:

```text
pages_sessions
  id
  session_token_hash
  organization_id
  project_id nullable
  site_id
  user_id
  status
  issued_for_host
  issued_from_claim_code_id
  expires_at
  revoked_at nullable
  last_used_at nullable
  last_request_id nullable
  created_at
```

The raw session token MUST NOT be stored. Store only a keyed hash or equivalent
non-reversible verifier.

Pages sessions MUST:

- be bound to one hosted site/host;
- be bound to the Ravi user and organization;
- be short lived, default 30 to 60 minutes for private customer content;
- be revocable by user logout, organization membership removal, project access
  removal, site disable, or incident response;
- refresh only through an explicit server-side policy;
- never authorize cross-organization access;
- never authorize a different `*.ravi.page` host.

Possessing a Pages session cookie is not enough. Console resolve MUST check
current Ravi access on every private resolve, or use an explicitly documented
cache with a TTL short enough to satisfy revocation requirements.

## See also: Pages connectors

The same Pages session is the **viewer identity** for platform connector
exec (`console/pages/connectors`). `POST /_ravi/connectors/exec` MUST
re-check current membership and project access the same way private
resolve does. The session MUST NOT be treated as a publisher credential,
CLI bearer, or OAuth grant.

Password-visitor sessions from `console/pages/password-access` prove route
access only. They MUST NOT satisfy `auth: platform` or `auth: oauth`
connector exec.

Raw session tokens still MUST NOT appear in catalog/exec JSON, logs, or
audit events.

## Cookie Policy

The Worker MUST set a host-only cookie:

```text
Set-Cookie: __Host-ravi_page_session=<opaque>; Path=/; Secure; HttpOnly; SameSite=Lax
```

The cookie MUST NOT include `Domain`.

The cookie SHOULD use the `__Host-` prefix to let browsers enforce host-only
scope requirements.

The cookie value SHOULD be opaque. If a signed token is used, it MUST include
only non-sensitive ids and MUST still be checked against server-side revocation
state before private content is served.

The cookie MUST be cleared when Console returns `private`, `unauthorized`,
`forbidden`, `session_expired`, `session_revoked`, or `session_invalid`.

## Resolve Contract

The Worker-to-Console resolve API MUST remain the policy boundary.

For private requests, the Worker MAY send:

```json
{
  "host": "site.ravi.page",
  "path": "/private/path",
  "method": "GET",
  "pagesSession": "<opaque session value>"
}
```

Console resolve MUST:

- validate the internal Worker bearer token;
- validate host/site/release/route/artifact state;
- validate the Pages session cryptographically or by database hash lookup;
- verify session host/site/user/org binding;
- verify session status and expiration;
- re-check current Ravi project/site/route read access;
- return object metadata only when allowed.

If access is denied, Console MUST return a state such as `private`,
`unauthorized`, or `forbidden` without R2 key, artifact file path, or private
object metadata.

## Cache Policy

Private responses MUST NOT be stored in shared public cache.

Private HTML, JSON, and route entrypoints MUST use:

```text
Cache-Control: private, no-store
```

Private static assets MAY use browser-private caching only if all of these are
true:

- the response is still gated by Pages session;
- Cloudflare shared cache is bypassed;
- cache key cannot be reused by a different user or host;
- revocation behavior is explicitly accepted for that asset class.

The default for Phase 1 private assets is no shared cache and no edge cache.

Responses that set cookies MUST NOT be configured with Cloudflare cache rules
that strip `Set-Cookie` or cache the response.

## Secrets

Pages private auth MUST use separate secrets for separate jobs:

- Worker-to-Console control token;
- Pages session signing or hashing secret;
- one-time code hashing secret when different;
- R2 write credentials;
- R2 read binding.

`RAVI_PAGES_CONTROL_TOKEN` MUST NOT be reused as the Pages session signing
secret in production.

Production deploy MUST fail closed if the dedicated Pages auth/session secret
is missing or shorter than the required entropy threshold.

Secrets MUST be rotatable. Rotation MUST support accepting the previous signing
secret during a short transition window or revoking all Pages sessions.

## Abuse Control

Console and Worker MUST rate-limit:

- private auth start by IP, host, user, organization, and site;
- claim-code exchange by IP, code hash, host, and site;
- resolve API calls by Worker token and host;
- repeated denied/private responses;
- upload/publish/finalize paths separately through publish specs.

Rate-limit events MUST be observable without logging raw codes, cookies, or
tokens.

## Audit And Observability

Console MUST emit structured events for:

- private auth started;
- WorkOS auth required;
- return target rejected;
- claim code created;
- claim code consumed;
- claim code replayed;
- Pages session created;
- Pages session refreshed;
- Pages session expired;
- Pages session revoked;
- private route allowed;
- private route denied;
- private resolve failed;
- Worker control auth failed.

Audit metadata MUST include safe ids when available: organization, project,
site, route, artifact, artifact version, release, user, request id, host, path
hash or normalized path according to privacy policy, status, and reason code.

Audit metadata MUST NOT include raw claim codes, session cookies, WorkOS
tokens, R2 credentials, signed upload URLs, or file contents.

The Worker SHOULD propagate a request id to Console. Console SHOULD return a
request id for operator correlation.

## Logout And Revocation

Console sign-out SHOULD revoke all active Pages sessions for the browser user
when practical.

At minimum, losing Ravi access MUST stop future private resolves. That means
current Ravi policy must be checked after session validation.

The Console SHOULD support:

- revoke all Pages sessions for user;
- revoke all Pages sessions for organization;
- revoke all Pages sessions for site;
- revoke all Pages sessions created before timestamp;
- clear Pages session cookie on denied/expired/revoked responses.

## Production Requirements

Private Pages auth requires the one-time claim code flow, `__Host-` cookie,
dedicated secret, server-side session revocation, current authorization
re-checks, rate limits, audit events, and private cache policy described here.

## Acceptance Criteria

- Anonymous private access redirects to Console auth and does not return private
  object metadata.
- Authenticated users with current project read access can load private pages.
- Authenticated users without current access receive a coarse deny/not-found
  response from resolve/edge and no private object metadata.
- Browser navigations to private auth start without access receive a styled
  HTML denial page with a precise reason, not bare `{ error: "not_found" }`.
- JSON auth-start clients receive `pages_access_denied` (with reason) or
  `invalid_return_to`, not a collapsed `not_found` for authorization failures.
- Raw WorkOS cookies/tokens are never sent to `*.ravi.page`.
- Raw Pages session secrets are never stored in database, logs, audit events, or
  response JSON.
- A claim code can be consumed exactly once.
- Replaying a consumed code fails and emits an event.
- Revoking project access prevents future private resolves even before the
  Pages cookie expires.
- The Pages cookie is host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`,
  and preferably `__Host-` prefixed.
- Private responses are not stored in shared Cloudflare cache.
- Production deploy fails closed when dedicated Pages auth/session secrets are
  missing.

## External References

- WorkOS AuthKit Next.js: `https://workos.com/docs/authkit/nextjs`
- WorkOS AuthKit Next.js SDK: `https://workos.com/docs/sdks/authkit-nextjs`
- OAuth 2.0 Security BCP RFC 9700: `https://www.rfc-editor.org/rfc/rfc9700`
- OWASP Session Management Cheat Sheet:
  `https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html`
- Cloudflare Workers Headers:
  `https://developers.cloudflare.com/workers/runtime-apis/headers/`
- Cloudflare Cache and Set-Cookie behavior:
  `https://developers.cloudflare.com/cache/concepts/cache-behavior/`
